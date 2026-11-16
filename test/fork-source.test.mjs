import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { forkSource } from "../codex-fork-source.mjs";
import { CodexRuntimeController } from "../plugin.mjs";

const encode = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const head = (id, base) => ({ ordinal: 0, type: "session_meta", payload: { id, history_mode: "paginated", ...(base ? { history_base: base } : {}) } });

test("paginated export retains opaque model/tool/compaction data and excludes later parent work", async t => {
  const root = await mkdtemp(join(tmpdir(), "relay-fork-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source"), runtimeHome = join(root, "private");
  await mkdir(join(sourceHome, "sessions"), { recursive: true }); await mkdir(runtimeHome);
  const inherited = [
    head("parent"),
    { ordinal: 1, type: "response_item", payload: { type: "reasoning", encrypted_content: "opaque-preserved" } },
    { ordinal: 2, type: "response_item", payload: { type: "function_call_output", call_id: "done", output: "completed-tool-result" } },
    { ordinal: 3, type: "compacted", payload: { message: "checkpoint", replacement_history: [{ type: "message", role: "user", content: [{ type: "input_text", text: "retained-context" }] }] } },
  ];
  const parentPath = join(sourceHome, "sessions", "parent.jsonl");
  const parentText = encode([...inherited, { ordinal: 4, type: "response_item", payload: { type: "message", role: "user", content: "excluded-late-parent-work" } }]);
  await writeFile(parentPath, parentText);
  const base = { thread_id: "parent", end_byte_offset: Buffer.byteLength(encode(inherited)), end_ordinal_exclusive: 4 };
  const childRows = [head("child", base), { ordinal: 5, type: "response_item", payload: { type: "message", role: "user", content: "child-work" } }];
  const childPath = join(sourceHome, "sessions", "child.jsonl"); await writeFile(childPath, encode(childRows));
  const snapshot = await forkSource({ id: "child", path: childPath }, { sourceHome, runtimeHome, readThread: async id => { assert.equal(id, "parent"); return { id, path: parentPath }; } });
  const exported = (await readFile(snapshot.path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(exported[0].payload.history_mode, "paginated");
  assert.notEqual(exported[0].payload.id, "child");
  assert.equal(exported[0].payload.forked_from_id, "child");
  assert.equal(exported[0].payload.history_base, undefined);
  assert.deepEqual(exported.slice(1).map(row => row.payload), [...inherited.slice(1), ...childRows.slice(1)].map(row => row.payload));
  assert.equal(await readFile(parentPath, "utf8"), parentText);
  assert.deepEqual(await readdir(runtimeHome), ["sessions"]);
  assert.ok((await readFile(snapshot.path, "utf8")).includes("completed-tool-result"));
});

test("incomplete or foreign rollout history is rejected without an export", async t => {
  const root = await mkdtemp(join(tmpdir(), "relay-fork-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source"), runtimeHome = join(root, "private");
  await mkdir(join(sourceHome, "sessions"), { recursive: true }); await mkdir(runtimeHome);
  const path = join(sourceHome, "sessions", "thread.jsonl");
  await writeFile(path, JSON.stringify(head("thread")));
  const options = { sourceHome, runtimeHome, readThread: () => assert.fail("No parent exists") };
  await assert.rejects(forkSource({ id: "thread", path }, options), /incomplete final row/);
  await writeFile(path, encode([head("different")]));
  await assert.rejects(forkSource({ id: "thread", path }, options), /does not match/);
  const foreign = join(root, "foreign.jsonl"); await writeFile(foreign, encode([head("thread")]));
  await assert.rejects(forkSource({ id: "thread", path: foreign }, options), /outside/);
  assert.deepEqual(await readdir(runtimeHome), []);
});

test("an unfinished source turn cannot be adopted or silently replaced", async () => {
  const controller = new CodexRuntimeController({ storage: {} });
  controller.invoke = async () => { throw new Error("thread not loaded: source"); };
  controller.withSourceRuntime = async operation => operation({ readThread: async () => ({ id: "source", threadSource: "relay.codex", turns: [{ id: "turn", status: "inProgress" }] }) });
  await assert.rejects(controller.isolateSession("source", { bindingMode: "native" }), error => error.code === "CODEX_SOURCE_TURN_ACTIVE");
});
