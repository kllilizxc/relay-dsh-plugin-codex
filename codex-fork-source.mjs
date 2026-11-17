import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { contains } from "./codex-home.mjs";

/** Snapshot the canonical rollout, including frozen paginated prefixes, for a
 * cross-home native fork. SQLite/UI projections are never used as model context.
 * Source bytes remain untouched. Native paginated forks retain their immutable
 * private base, preserving both model context and full native history projection.
 */
export async function forkSource(thread, { sourceHome, runtimeHome, readThread }) {
  sourceHome = await realpath(sourceHome);
  const seen = new Set();
  async function readRollout(filename) {
    const path = await realpath(filename);
    if (!["sessions", "archived_sessions"].some(name => contains(join(sourceHome, name), path))) {
      throw new Error("The source rollout is outside its Codex home");
    }
    return { path, bytes: await readFile(path) };
  }
  async function segment(current, end) {
    if (seen.has(current.id)) throw new Error("Codex rollout lineage contains a cycle");
    seen.add(current.id);
    let rollout;
    try {
      rollout = await readRollout(current.path);
    } catch (error) {
      // Codex keeps the canonical .jsonl path after compressing a rollout.
      // Include readFile in the attempt: compression can race path resolution.
      if (error.code !== "ENOENT" || !current.path.endsWith(".jsonl")) throw error;
      rollout = await readRollout(current.path + ".zst");
    }
    let { path, bytes } = rollout;
    if (path.endsWith(".zst")) bytes = zlib.zstdDecompressSync(bytes);
    if (end !== undefined) {
      if (!Number.isSafeInteger(end.end_byte_offset) || end.end_byte_offset <= 0 || end.end_byte_offset > bytes.length) {
        throw new Error("Codex rollout lineage has an invalid frozen byte boundary");
      }
      bytes = bytes.subarray(0, end.end_byte_offset);
    }
    // A writer may append after thread/read. Never accept a partial final row.
    if (bytes.at(-1) !== 10) throw new Error("Codex rollout snapshot has an incomplete final row");
    const rows = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    const head = rows[0];
    if (head?.type !== "session_meta" || head.payload?.id !== current.id) {
      throw new Error("Codex rollout metadata does not match its thread binding");
    }
    if (end !== undefined && rows.some(row => row.ordinal >= end.end_ordinal_exclusive)) {
      throw new Error("Codex rollout frozen ordinal and byte boundaries disagree");
    }
    if (head.payload.history_mode && !["legacy", "paginated"].includes(head.payload.history_mode)) {
      throw new Error("Unsupported Codex rollout history mode");
    }
    const base = head.payload.history_base;
    if (!base) return { head, body: rows.slice(1), path, paginated: head.payload.history_mode === "paginated" };
    if (head.payload.history_mode !== "paginated" || typeof base.thread_id !== "string") {
      throw new Error("Invalid Codex rollout history base");
    }
    const parent = await segment(await readThread(base.thread_id), base);
    return { head, body: [...parent.body, ...rows.slice(1)], path, paginated: true };
  }
  const snapshot = await segment(thread);
  if (!snapshot.paginated) return { path: snapshot.path };
  const directory = await mkdtemp(join(runtimeHome, "transfer-"));
  try {
    const head = structuredClone(snapshot.head);
    const id = randomUUID(), now = new Date().toISOString();
    head.payload.id = id;
    head.payload.session_id = id;
    head.payload.forked_from_id = thread.id;
    head.payload.thread_source = "relay.codex.snapshot";
    head.timestamp = now;
    head.payload.timestamp = now;
    delete head.payload.history_base;
    const rows = [head, ...snapshot.body].map((row, ordinal) => ({ ...row, ordinal }));
    const temporary = join(directory, "snapshot.jsonl");
    await writeFile(temporary, rows.map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o400 });
    const destination = join(runtimeHome, "sessions", ...now.slice(0, 10).split("-"));
    await mkdir(destination, { recursive: true, mode: 0o700 });
    const path = join(destination, `rollout-${now.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`);
    await rename(temporary, path);
    await rm(directory, { recursive: true, force: true });
    return { path };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
