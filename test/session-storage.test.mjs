import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexDshAdapter } from "../codex-adapter.js";
import { CodexLinkStore } from "../codex-link-store.js";
import { prepareCodexHome } from "../codex-home.mjs";

test("private Codex home shares user configuration but never thread state", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-home-"));
  try {
    const source = join(root, "desktop"), home = join(root, "relay");
    const initial = prepareCodexHome(source, join(root, "missing"));
    writeFileSync(join(source, "auth.json"), "fixture-credential");
    writeFileSync(join(source, "config.toml"), 'model="fixture"');
    const storage = prepareCodexHome(home, source);
    assert.equal(storage.env.CODEX_HOME, realpathSync(home));
    assert.equal(storage.env.CODEX_SQLITE_HOME, realpathSync(home));
    assert.equal(realpathSync(join(home, "auth.json")), realpathSync(join(source, "auth.json")));
    assert.equal(readFileSync(join(home, "config.toml"), "utf8"), 'model="fixture"');
    assert.equal(existsSync(join(home, "sessions")), false);
    assert.equal(existsSync(join(home, "state_5.sqlite")), false);
    assert.equal(initial.runtimeHome, realpathSync(source));
    assert.throws(() => prepareCodexHome(source, source), /separate/);
    assert.throws(() => prepareCodexHome(join(source, "child"), source), /separate/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function fixture(t, { saveFails = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "relay-storage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new CodexLinkStore(join(directory, "links.json"));
  store.set("session", { threadId: "old", config: { cwd: directory, model: "fixture" }, bindingMode: "native" });
  const sessions = new Map(), isolated = [], resumed = [], forked = [];
  const runtime = {
    models: [{ id: "fixture", isDefault: true }],
    hasSession: id => sessions.has(id), getSession: id => sessions.get(id),
    async isolateSession(id) {
      isolated.push(id);
      await new Promise(resolve => setTimeout(resolve, 2));
      return { threadId: "private", sourceThreadId: id };
    },
    async resumeSession(id, config) { resumed.push(id); sessions.set(id, { id, ...config }); },
    async forkSession(id) { forked.push(id); return { id: "child" }; },
    async applyTrustedPolicy() {},
  };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), linkStore: store, isolatedStorage: true, executionGuidance: false });
  if (saveFails) store.set = () => { throw new Error("synthetic full disk"); };
  return { adapter, store, runtime, isolated, resumed, forked, directory };
}

test("concurrent continuation keeps the DSH session, commits one private fork, and survives reopen", async t => {
  const { adapter, store, runtime, isolated, resumed, directory } = fixture(t);
  const ids = await Promise.all([adapter.ensureThread("session", []), adapter.ensureThread("session", [])]);
  assert.deepEqual(ids, ["private", "private"]);
  assert.deepEqual(isolated, ["old"]);
  assert.deepEqual(resumed, ["private"]);
  assert.equal(adapter.bindingForThread("old").sessionId, "session");
  assert.equal(store.entries()[0][1].sourceThreadId, "old");
  const reopened = new CodexDshAdapter({ runtime, ready: Promise.resolve(), linkStore: new CodexLinkStore(join(directory, "links.json")), isolatedStorage: true, executionGuidance: false });
  assert.equal(await reopened.ensureThread("session", []), "private");
  assert.deepEqual(isolated, ["old"]);
});

test("failed binding commit preserves the original thread and sends no continuation", async t => {
  const { adapter, store, resumed } = fixture(t, { saveFails: true });
  await assert.rejects(adapter.ensureThread("session", []), /full disk/);
  assert.equal(adapter.threadFor("session"), "old");
  assert.equal(store.entries()[0][1].threadId, "old");
  assert.deepEqual(resumed, []);
});

test("source ownership failure preserves the binding without a blank-thread fallback", async t => {
  const { adapter, runtime, resumed } = fixture(t);
  runtime.isolateSession = async () => { throw new Error("unfinished source turn"); };
  runtime.createSession = () => assert.fail("a missing history cannot become a blank conversation");
  await assert.rejects(adapter.ensureThread("session", []), /unfinished source/);
  assert.equal(adapter.threadFor("session"), "old");
  assert.deepEqual(resumed, []);
});

test("an inherited fork follows its parent's isolated thread at the original turn", async t => {
  const { adapter, isolated, forked } = fixture(t);
  assert.equal(await adapter.ensureThread("child-session", [], { threadId: "old", turnId: "turn-1" }), "child");
  assert.deepEqual(isolated, ["old"]);
  assert.deepEqual(forked, ["private"]);
  assert.equal(adapter.threadFor("session"), "private");
  assert.equal(adapter.threadFor("child-session"), "child");
});
