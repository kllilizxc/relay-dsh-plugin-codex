import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { zstdCompressSync } from "node:zlib";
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

test("compressed multi-generation history resolves stale paths and freezes decompressed UTF-8 prefixes", async t => {
  const root = await mkdtemp(join(tmpdir(), "relay-fork-compressed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source"), runtimeHome = join(root, "private");
  await mkdir(join(sourceHome, "sessions"), { recursive: true });
  await mkdir(join(sourceHome, "archived_sessions")); await mkdir(runtimeHome);
  const grandparent = [head("grandparent"), { ordinal: 1, type: "response_item", payload: { type: "reasoning", encrypted_content: "opaque-preserved" } }];
  const grandparentPath = join(sourceHome, "archived_sessions", "grandparent.jsonl");
  const parent = [
    head("parent", { thread_id: "grandparent", end_byte_offset: Buffer.byteLength(encode(grandparent)), end_ordinal_exclusive: 2 }),
    { ordinal: 2, type: "response_item", payload: { type: "function_call_output", call_id: "done", output: "工具结果 🌲" } },
    { ordinal: 3, type: "compacted", payload: { message: "checkpoint", replacement_history: [{ type: "message", role: "user", content: [{ type: "input_text", text: "retained-context" }] }] } },
  ];
  const parentPath = join(sourceHome, "sessions", "parent.jsonl");
  const child = [
    head("child", { thread_id: "parent", end_byte_offset: Buffer.byteLength(encode(parent)), end_ordinal_exclusive: 4 }),
    { ordinal: 4, type: "response_item", payload: { type: "message", role: "user", content: "child-work" } },
  ];
  const childPath = join(sourceHome, "sessions", "child.jsonl");
  const originals = new Map([
    [grandparentPath + ".zst", zstdCompressSync(Buffer.from(encode([...grandparent, { ordinal: 2, type: "response_item", payload: "excluded-grandparent-work" }])) )],
    [parentPath + ".zst", zstdCompressSync(Buffer.from(encode([...parent, { ordinal: 4, type: "response_item", payload: "excluded-parent-work" }])) )],
    [childPath + ".zst", zstdCompressSync(Buffer.from(encode(child)))],
  ]);
  for (const [path, bytes] of originals) await writeFile(path, bytes);
  const reads = [];
  const snapshot = await forkSource({ id: "child", path: childPath }, {
    sourceHome, runtimeHome, readThread: async id => {
      reads.push(id);
      return { id, path: id === "parent" ? parentPath : grandparentPath };
    },
  });
  const exported = (await readFile(snapshot.path, "utf8")).trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(reads, ["parent", "grandparent"]);
  assert.deepEqual(exported.slice(1).map(row => row.payload), [...grandparent.slice(1), ...parent.slice(1), ...child.slice(1)].map(row => row.payload));
  assert.deepEqual(exported.map(row => row.ordinal), [0, 1, 2, 3, 4]);
  assert.equal(exported[0].payload.history_base, undefined);
  assert.equal(exported[0].payload.history_mode, "paginated");
  for (const [path, bytes] of originals) assert.deepEqual(await readFile(path), bytes);
});

test("legacy compressed rollouts resolve both canonical and explicit compressed paths", async t => {
  const root = await mkdtemp(join(tmpdir(), "relay-fork-legacy-compressed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source"), runtimeHome = join(root, "private");
  await mkdir(join(sourceHome, "sessions"), { recursive: true }); await mkdir(runtimeHome);
  const path = join(sourceHome, "sessions", "legacy.jsonl");
  await writeFile(path + ".zst", zstdCompressSync(Buffer.from(encode([{ type: "session_meta", payload: { id: "legacy" } }]))));
  const options = { sourceHome, runtimeHome, readThread: () => assert.fail("Legacy has no parent") };
  for (const suppliedPath of [path, path + ".zst"]) {
    assert.deepEqual(await forkSource({ id: "legacy", path: suppliedPath }, options), { path: await realpath(path + ".zst") });
  }
});

test("compressed fallback rejects foreign links, corruption and invalid frozen boundaries", async t => {
  const root = await mkdtemp(join(tmpdir(), "relay-fork-compressed-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source"), runtimeHome = join(root, "private");
  await mkdir(join(sourceHome, "sessions"), { recursive: true }); await mkdir(runtimeHome);
  const path = join(sourceHome, "sessions", "thread.jsonl"), foreign = join(root, "foreign.zst");
  const options = { sourceHome, runtimeHome, readThread: async id => ({ id, path }) };
  await writeFile(foreign, zstdCompressSync(Buffer.from(encode([head("thread")]))));
  await symlink(foreign, path + ".zst");
  await assert.rejects(forkSource({ id: "thread", path }, options), /outside/);
  await rm(path + ".zst");
  await writeFile(path + ".zst", "invalid compressed bytes");
  await assert.rejects(forkSource({ id: "thread", path }, options), /(?:zstd|frame|decompress|Unknown)/i);
  const childPath = join(sourceHome, "sessions", "child.jsonl");
  const parent = encode([head("thread"), { ordinal: 1, type: "response_item", payload: "parent" }]);
  await writeFile(path + ".zst", zstdCompressSync(Buffer.from(parent)));
  await writeFile(childPath, encode([head("child", { thread_id: "thread", end_byte_offset: Buffer.byteLength(parent), end_ordinal_exclusive: 1 })]));
  await assert.rejects(forkSource({ id: "child", path: childPath }, options), /boundaries disagree/);
  assert.deepEqual(await readdir(runtimeHome), []);
});

test("an unfinished source turn cannot be adopted or silently replaced", async () => {
  const controller = new CodexRuntimeController({ storage: {} });
  controller.invoke = async () => { throw new Error("thread not loaded: source"); };
  controller.withSourceRuntime = async operation => operation({ readThread: async () => ({ id: "source", threadSource: "relay.codex", turns: [{ id: "turn", status: "inProgress" }] }) });
  await assert.rejects(controller.isolateSession("source", { bindingMode: "native" }), error => error.code === "CODEX_SOURCE_TURN_ACTIVE");
});
