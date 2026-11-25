import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BlockAssembler, LlmError, createMessage } from "@deepseek-ai/dsh-llm";
import { Context } from "@deepseek-ai/cordis";
import SessionStore, { KNOWN_SESSION_EVENT_TYPES, Session, SessionId } from "@deepseek-ai/dsh-session";
import * as JsonlSessionPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import { CODEX_ACTIVITY_TOOL } from "../codex-activity-wire.mjs";
import { loadPersistedSession, sessionEvents, writePersistedSession } from "../dsh-compat.mjs";

import {
  CODEX_THREAD_ACTIVE_WRITER,
  CodexDshAdapter,
} from "../codex-adapter.js";
import {
  allowedRealPath,
  detectImageMediaType,
  importCodexGeneratedImage,
  importCodexImage,
  importCodexMcpImage,
} from "../codex-image.js";
import { CodexLinkStore } from "../codex-link-store.js";
import { CODEX_APP_DYNAMIC_TOOLS, handleCodexServerRequest } from "../codex-tools.js";
import { CODEX_EXECUTION_GUIDANCE } from "../execution-guidance.mjs";


test("the DSH picker refreshes the running Codex model catalog on each listing", async () => {
  let revision = 0;
  const runtime = {
    listModels: () => [{ id: "startup-only" }],
    refreshModels: async () => [{ id: `server-${++revision}`, displayName: "From Codex" }],
  };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  assert.deepEqual((await adapter.listModels()).map(model => model.id), ["server-1"]);
  assert.deepEqual((await adapter.listModels()).map(model => model.id), ["server-2"]);
});

test("a failed Codex model refresh keeps the last verified connected catalog visible", async () => {
  const warnings = [];
  const runtime = {
    listModels: () => [{ id: "from-startup", displayName: "Startup model", isDefault: true }],
    refreshModels: async () => { throw new Error("model/list timed out"); },
  };
  const adapter = new CodexDshAdapter({
    runtime, ready: Promise.resolve(), logger: { warn: (message) => warnings.push(message) },
  });
  assert.deepEqual((await adapter.listModels()).map((model) => model.id), ["from-startup"]);
  assert.equal(warnings.length, 1);
});

test("Codex model discovery errors remain visible when no verified model exists", async () => {
  const runtime = {
    listModels: () => [],
    refreshModels: async () => { throw new Error("model/list unavailable"); },
  };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  await assert.rejects(adapter.listModels(), /model\/list unavailable/);
});

test("a malformed empty Codex refresh never becomes an apparently successful empty picker", async () => {
  const runtime = { listModels: () => [], refreshModels: async () => [] };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  await assert.rejects(adapter.listModels(), (error) => error.code === "CODEX_MODEL_LIST_EMPTY");
});

test("the Codex preset streams reasoning and answers into the native DSH conversation", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    reasoningEffort: "high",
    sessionId: agent.id,
    messages: [
      { role: "user", source: { kind: "plugin" }, content: [{ type: "text", text: "runtime context" }] },
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "actual question" }] },
    ],
  })) chunks.push(chunk);

  assert.equal(runtime.sent[0].message.text, "actual question");
  assert.equal(runtime.sent[0].message.model, "codex-test");
  assert.equal(runtime.sent[0].message.reasoningSummary, "auto");
  assert.equal(chunks.find(chunk => chunk.type === "reasoning-delta").text, "Checked the workspace.");
  assert.equal(chunks.some(chunk => chunk.type === "text-delta" && chunk.text === "ok\n"), false);
  assert.ok(chunks.some(chunk => chunk.type === "text-delta" && chunk.text === "done"));
  assert.equal(chunks.at(-1).replayState.response.threadId, "thread-1");
  assert.equal(chunks.at(-1).replayState.response.codexPresentation.version, 1);
  assert.ok(chunks.at(-1).replayState.response.codexPresentation.blocks.some(block =>
    block.itemId === "answer-1" && block.phase === "final_answer"));
  assert.deepEqual([...adapter.ownedTurnIdsForSession(agent.id)], []);
  assert.deepEqual(activityEvents(agent).map(event => ({
    phase: event.data.phase,
    title: event.data.activity.title,
    summary: event.data.activity.summary,
    output: event.data.activity.output,
  })), [
    { phase: "started", title: "Ran commands", summary: "pwd", output: undefined },
    { phase: "completed", title: "Ran commands", summary: "pwd", output: "ok\n" },
  ]);
  assert.equal(runtime.createdConfig.dynamicTools.some(tool => tool.name === "relay_wait_for_event"), false);
  const codexAppTools = runtime.createdConfig.dynamicTools.find(tool => tool.type === "namespace" && tool.name === "codex_app");
  assert.deepEqual(codexAppTools.tools.map(tool => tool.name), ["load_workspace_dependencies"]);
});

test("user message whitespace reaches Codex unchanged", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const text = "  # Exact Markdown\n\n- line  \n\n";
  await collect(adapter.stream({
    provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text }] }],
  }));
  assert.equal(runtime.sent[0].message.text, text);
});

test("an empty App Server reasoning item creates no empty DSH disclosure", async () => {
  const runtime = new EmptyReasoningRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    reasoningEffort: "high",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "answer only" }] }],
  }));

  assert.equal(chunks.some(chunk => chunk.blockType === "reasoning" || chunk.block?.type === "reasoning"), false);
  assert.equal(chunks.filter(chunk => chunk.type === "text-delta").map(chunk => chunk.text).join(""), "done");
  assert.equal(chunks.at(-1).reason.kind, "stop");
});

test("execution guidance is scoped to new native threads and may be disabled", async () => {
  for (const executionGuidance of [true, false]) {
    const runtime = new FakeRuntime();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), executionGuidance });
    const agent = fakeAgent();
    adapter.attachAgent(agent);
    await adapter.ensureThread(agent.id);
    assert.equal(runtime.createdConfig.developerInstructions, executionGuidance ? CODEX_EXECUTION_GUIDANCE : undefined);
    assert.equal(runtime.createdConfig.baseInstructions, undefined);
    assert.equal(runtime.createdConfig.sandbox, "workspace-write");
    assert.equal(runtime.createdConfig.approvalPolicy, "on-request");
    // Rebinding/resuming must not replace an existing thread's instructions.
    await adapter.ensureThread(agent.id, [...CODEX_APP_DYNAMIC_TOOLS, { type: "function", name: "fixture" }]);
    assert.equal(runtime.created, 1);
  }
});

test("trusted native grants exclude Relay builtins and reconfigure existing threads without persisting policy", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent(); adapter.attachAgent(agent);
  const options = { provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    tools: [{ name: "workbench", description: "host", parameters: { type: "object" } }],
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Start" }] }] };
  await collect(adapter.stream(options));
  await collect(adapter.stream({ ...options, nativeToolAllowlist: [] }));
  assert.equal(runtime.resumed, 1);
  assert.deepEqual(runtime.sessions.get("thread-1").nativeToolAllowlist, []);
  assert.deepEqual(runtime.sessions.get("thread-1").dynamicTools.map(tool => tool.name), ["dsh"]);
  assert.deepEqual(runtime.sent.at(-1).message.nativeToolAllowlist, []);
  assert.equal(Object.hasOwn(adapter.configuration(agent.id), "nativeToolAllowlist"), false);
  await collect(adapter.stream(options));
  assert.equal(runtime.resumed, 2);
  assert.equal(runtime.sessions.get("thread-1").nativeToolAllowlist, undefined);
  assert.ok(runtime.sessions.get("thread-1").dynamicTools.some(tool => tool.name === "codex_app"));
  await collect(adapter.stream({ ...options, nativeToolAllowlist: ["read"] }));
  assert.deepEqual(runtime.sent.at(-1).message.nativeToolAllowlist, ["read"]);
});

test("business turns preserve current trusted system instructions without promoting runtime references", async () => {
  for (const nativeToolAllowlist of [undefined, []]) {
    const runtime = new FakeRuntime();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
    const agent = fakeAgent(); adapter.attachAgent(agent);
    const options = { provider: "relay-codex", model: "codex-test", sessionId: agent.id, nativeToolAllowlist,
      system: "one-shot policy",
      messages: [
        { role: "system", source: { kind: "system-prompt" }, content: [{ type: "text", text: "current assembled policy" }] },
        { role: "user", source: { kind: "runtime-context", form: "snapshot", sections: [] }, content: [{ type: "text", text: "untrusted note content" }] },
        { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "actual request" }] },
      ] };
    await collect(adapter.stream(options));
    assert.equal(runtime.sent[0].message.developerInstructions, "one-shot policy\n\ncurrent assembled policy");
    assert.ok(runtime.createdConfig.developerInstructions.endsWith("one-shot policy\n\ncurrent assembled policy"));
    assert.equal(runtime.sent[0].message.text, "actual request");
    await collect(adapter.stream({ ...options, system: undefined, messages: [
      { role: "system", source: { kind: "system-prompt" }, content: [{ type: "text", text: "updated assembled policy" }] },
      options.messages.at(-1),
    ] }));
    assert.equal(runtime.sent[1].message.developerInstructions, "updated assembled policy");
    assert.ok(runtime.sessions.get("thread-1").developerInstructions.endsWith("updated assembled policy"));
    assert.equal(runtime.sessions.get("thread-1").developerInstructions.includes("current assembled policy"), false);
    assert.equal(runtime.created, 1, "current instructions update the turn without replacing the thread");
    await collect(adapter.stream({ ...options, system: undefined, messages: [options.messages.at(-1)] }));
    assert.equal(runtime.sessions.get("thread-1").developerInstructions.includes("updated assembled policy"), false);
    assert.equal(runtime.created, 1);
  }
});

test("trusted policy receipts ignore changed notebook/runtime data but materialize a changed fixed policy", async () => {
  const runtime = new FakeRuntime(), adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent(); adapter.attachAgent(agent);
  const options = { provider: "relay-codex", model: "codex-test", sessionId: agent.id, nativeToolAllowlist: [] };
  const messages = (policy, notebook) => [
    { role: "system", source: { kind: "system-prompt" }, content: [{ type: "text", text: policy }] },
    { role: "user", source: { kind: "worka", marker: "workbench/context/home-notebook/revision" }, content: [{ type: "text", text: notebook }] },
    { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Current request" }] },
  ];
  await collect(adapter.stream({ ...options, messages: messages("FIXED_POLICY", "PRIVATE_NOTEBOOK_ONE") }));
  await collect(adapter.stream({ ...options, messages: messages("FIXED_POLICY", "PRIVATE_NOTEBOOK_TWO") }));
  assert.equal(runtime.policyUpdates?.length ?? 0, 0);
  await collect(adapter.stream({ ...options, messages: messages("UPDATED_FIXED_POLICY", "PRIVATE_NOTEBOOK_THREE") }));
  assert.equal(runtime.policyUpdates.length, 1);
  assert.match(runtime.policyUpdates[0].text, /UPDATED_FIXED_POLICY/);
  assert.doesNotMatch(runtime.policyUpdates[0].text, /PRIVATE_NOTEBOOK|Current request/);
  assert.equal(runtime.created, 1);
});

test("a restricted business turn keeps its trusted prompt and dispatches its DSH handoff tool", async () => {
  const calls = [];
  const runtime = new FakeRuntime();
  const agent = fakeAgent({ tools: { async execute(input) {
    calls.push(input);
    return { isError: false, content: [{ type: "text", text: "accepted" }] };
  } } });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() }); adapter.attachAgent(agent);
  await collect(adapter.stream({ provider: "relay-codex", model: "codex-test", sessionId: agent.id, nativeToolAllowlist: [],
    tools: [{ name: "workbench", description: "host", parameters: { type: "object" } }],
    messages: [
      { role: "system", source: { kind: "system-prompt" }, content: [{ type: "text", text: "trusted routing policy" }] },
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "please do it" }] },
    ] }));
  const interactions = new InteractionRuntime();
  await handleCodexServerRequest({ agents: { get: id => id === agent.id ? agent : null } }, {
    adapter, runtime: interactions, request: request("handoff", "item/dynamicTool/call", {
      namespace: "dsh", name: "workbench", arguments: JSON.stringify({ method: "session.send", input: { newSession: true, requestId: "handoff", content: "do it" } }),
    }),
  });
  assert.equal(runtime.sent[0].message.developerInstructions, "trusted routing policy");
  assert.ok(runtime.createdConfig.developerInstructions.endsWith("trusted routing policy"));
  assert.deepEqual(runtime.createdConfig.dynamicTools.map(tool => tool.name), ["dsh"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arguments.method, "session.send");
  assert.equal(interactions.dynamic.at(-1).success, true);
});

test("native comparison mode excludes DSH tools and guidance without changing permissions or thread continuity", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), executionMode: "native" });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  for (const text of ["first question", "continue"]) {
    await collect(adapter.stream({
      provider: "relay-codex", model: "codex-test", sessionId: agent.id,
      tools: [{ name: "fixture_tool", description: "fixture", parameters: { type: "object" } }],
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text }] }],
    }));
  }
  assert.equal(runtime.created, 1);
  assert.deepEqual(runtime.createdConfig.dynamicTools, []);
  assert.equal(runtime.createdConfig.developerInstructions, undefined);
  assert.equal(runtime.createdConfig.sandbox, "workspace-write");
  assert.equal(runtime.createdConfig.approvalPolicy, "on-request");
  assert.equal(adapter.hasDshTool(agent.id, "fixture_tool"), false);
  assert.equal(adapter.activeTurnSignals.size, 0);
  assert.throws(() => new CodexDshAdapter({ runtime, executionMode: "typo" }), /Unknown Codex execution mode/);
});

test("presentation preserves explicit phases and never emits command errors as success", async () => {
  const actions = [{ type: "read", command: "cat README.md", name: "README.md", path: "README.md" }];
  const runtime = new McpImageRuntime({
    type: "commandExecution", id: "read-error", command: "cat README.md",
    commandActions: actions, status: "completed", exitCode: 1, aggregatedOutput: "not found\n",
  });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const chunks = await collect(adapter.stream({
    provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "read" }] }],
  }));
  const activity = activityEvents(agent).at(-1).data.activity;
  assert.equal(activity.status, "error");
  assert.deepEqual(JSON.parse(activity.commandActions), actions);
  assert.equal(activity.output, "not found\n");
  const metadata = chunks.at(-1).replayState.response.codexPresentation.blocks;
  assert.deepEqual(metadata, [{ index: 0, itemId: "mcp-image-answer", phase: "final_answer" }]);
});

test("dynamic tool results retain their text, identity and failure in persisted DSH history", async () => {
  for (const success of [true, false]) {
    const text = success ? '{"available":false,"status":404}' : "Plugin source returned HTTP 404.";
    const runtime = new McpImageRuntime({
      type: "dynamicToolCall", id: "dynamic-result", namespace: "dsh", tool: "plugin_discover",
      arguments: { action: "inspect", target: "fixture-plugin" }, status: "completed", success,
      contentItems: [{ type: "inputText", text }],
    });
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
    const agent = fakeAgent();
    adapter.attachAgent(agent);
    const chunks = await collect(adapter.stream({
      provider: "relay-codex", model: "codex-test", sessionId: agent.id,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "inspect" }] }],
    }));
    const activity = activityEvents(agent).at(-1).data.activity;
    assert.equal(activity.output, text);
    assert.equal(activity.title, "dsh / plugin_discover");
    assert.equal(activity.status, success ? "completed" : "error");
    const result = agent.appended.findLast(event => event.type === "tool/result").data.message;
    assert.equal(result.content[0].text, text);
    assert.equal(result.isError, !success);
    assert.equal(chunks.filter(chunk => chunk.type === "text-delta").some(chunk => chunk.text.includes(text)), false);
  }
});

test("command output is persisted as activity and never pollutes assistant markdown", async () => {
  const runtime = new StreamingCommandRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const iterator = adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "run the delayed marker command" }],
    }],
  })[Symbol.asyncIterator]();

  const chunks = [];
  while (!runtime.commandCompleted) {
    const next = await iterator.next();
    assert.equal(next.done, false, "stream ended before the first command marker");
    chunks.push(next.value);
    assert.equal(JSON.stringify(next.value).includes("STREAM_FIRST_4102"), false);
  }

  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    chunks.push(next.value);
  }

  const commandActivities = activityEvents(agent).map(event => event.data);
  assert.equal(commandActivities.length, 2);
  assert.equal(commandActivities[0].phase, "started");
  assert.equal(commandActivities[0].activity.title, "Ran commands");
  assert.equal(commandActivities[0].activity.summary, "printf first; sleep; printf last");
  assert.equal(commandActivities[0].activity.input, "$ printf first; sleep; printf last");
  assert.equal(commandActivities[1].phase, "completed");
  assert.equal(commandActivities[1].activity.title, "Ran commands");
  assert.equal(commandActivities[1].activity.output, "STREAM_FIRST_4102\nREPEATED_LINE\nREPEATED_LINE\nSTREAM_LAST_8604\n");
  assert.equal(commandActivities[1].activity.output.match(/STREAM_FIRST_4102/g)?.length, 1);
  assert.equal(commandActivities[1].activity.output.match(/STREAM_LAST_8604/g)?.length, 1);
  assert.equal(commandActivities[1].activity.output.match(/REPEATED_LINE/g)?.length, 2);
  assert.equal(JSON.stringify(chunks).includes("STREAM_FIRST_4102"), false);
  assert.equal(chunks.filter(chunk => chunk.type === "text-delta" && chunk.text === "done").length, 1);
  assert.equal(chunks.some(chunk => chunk.blockType === "tool-call" || chunk.block?.type === "tool-call"), false);
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 1);
  assert.equal(chunks.at(-1).reason.kind, "stop");

  const assembler = new BlockAssembler();
  for (const chunk of chunks) assembler.push(chunk);
  assert.deepEqual(assembler.message().content, [
    { type: "text", text: "done" },
  ]);

  const persisted = Session.create(SessionId("command-output-persistence"));
  persisted.append("turn/start", { turn: 1 });
  for (const event of agent.appended) persisted.append(event.type, event.data, event.opts);
  persisted.append("assistant/message", {
    turn: 1,
    step: 1,
    stream: [],
    message: createMessage({
      role: "assistant",
      content: assembler.message().content,
      source: { kind: "model", provider: "relay-codex", model: "codex-test" },
    }),
  }, { surfaceOp: "append" });
  persisted.append("turn/end", { turn: 1, reason: { kind: "completed" } });
  const stored = JSON.parse(JSON.stringify({ header: persisted.header, events: sessionEvents(persisted) }));
  const reloaded = Session.fromRestore(SessionId("command-output-persistence"), stored.events, stored.header, 0);
  assert.deepEqual(reloaded.deriveMessages().at(-1).content, assembler.message().content);
  assert.ok(sessionEvents(reloaded).every(event => KNOWN_SESSION_EVENT_TYPES.has(event.type)));
});

for (const compression of ["none", "zstd"]) {
  test(`activity survives official ${compression} persistence cold load and repeated reopen`, async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-activity-reload-"));
    const contexts = [];
    async function mount() {
      const ctx = new Context();
      contexts.push(ctx);
      await ctx.plugin(SessionStore);
      await ctx.plugin(JsonlSessionPersistence, { root, compression });
      return ctx;
    }
    try {
      const id = SessionId(`activity-${compression}`);
      const agent = { id, ctx: {}, session: Session.create(id, [], {
        ...Session.create(id).header, cwd: root, agentPreset: "relay-codex",
      }) };
      agent.session.append("turn/start", { turn: 1 });
      agent.session.append("step/start", { turn: 1, step: 1 });
      const adapter = new CodexDshAdapter({ runtime: new FakeRuntime(), ready: Promise.resolve() });
      adapter.attachAgent(agent);
      const chunks = await collect(adapter.stream({
        provider: "relay-codex", model: "codex-test", sessionId: id,
        messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "pwd" }] }],
      }));
      const assembler = new BlockAssembler();
      for (const chunk of chunks) assembler.push(chunk);
      agent.session.append("assistant/message", {
        turn: 1, step: 1, stream: [], message: createMessage({
          role: "assistant", source: { kind: "model", provider: "relay-codex", model: "codex-test" },
          content: assembler.message().content,
        }),
      }, { surfaceOp: "append" });
      agent.session.append("step/end", { turn: 1, step: 1 });
      agent.session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
      const writer = await mount();
      await writePersistedSession(writer.sessionPersistence, agent.session.header, sessionEvents(agent.session));
      await writer.fiber.dispose();
      const reader = await mount();
      for (let attempt = 0; attempt < 2; attempt++) {
        const loaded = await loadPersistedSession(reader.sessionPersistence, id);
        assert.deepEqual(loaded.events, sessionEvents(agent.session));
        assert.ok(loaded.events.every(event => KNOWN_SESSION_EVENT_TYPES.has(event.type)));
        const call = loaded.events.find(event => event.type === "tool/call");
        const result = loaded.events.find(event => event.type === "tool/result");
        assert.equal(call.data.name, CODEX_ACTIVITY_TOOL);
        assert.equal(call.data.turn, 1);
        assert.equal(call.data.step, 1);
        assert.equal(result.data.meta.codexActivity.activity.output, "ok\n");
        assert.equal(result.data.message.source.callId, call.data.callId);
        const restored = Session.fromRestore(id, loaded.events, loaded.meta, loaded.inheritedEventCount ?? 0);
        assert.equal(restored.deriveMessages().at(-1).content.some(block => block.type === "text" && block.text === "done"), true);
      }
    } finally {
      for (const ctx of contexts) await ctx.fiber.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("command completion backfills output, reconciles snapshots, and ignores empty or late data", async () => {
  const runtime = new CommandCompletionRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "exercise command completion edges" }],
    }],
  }));

  const assembler = new BlockAssembler();
  for (const chunk of chunks) assembler.push(chunk);
  assert.deepEqual(assembler.message().content, [
    { type: "text", text: "done" },
  ]);
  const completed = activityEvents(agent)
    .map(event => event.data)
    .filter(event => event.phase === "completed")
    .map(event => event.activity.output);
  assert.deepEqual(completed, [
    "COMPLETION_ONLY\n",
    undefined,
    "CROSS_SOURCE_SAME\n",
    "AUTHORITATIVE_FINAL\n",
  ]);
  assert.equal(JSON.stringify(completed).match(/CROSS_SOURCE_SAME/g)?.length, 1);
  assert.equal(chunks.some(chunk => JSON.stringify(chunk).includes("LATE_DELTA")), false);
  assert.equal(chunks.filter(chunk => chunk.type === "block-start").length, 1);
});

test("files, image views, MCP calls, and searches are surfaced as activity rows", async () => {
  const runtime = new MixedActivityRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "inspect mixed tools" }],
    }],
  }));

  const assembler = new BlockAssembler();
  for (const chunk of chunks) assembler.push(chunk);
  assert.deepEqual(assembler.message().content, [{ type: "text", text: "done" }]);
  assert.deepEqual(activityEvents(agent)
    .map(event => event.data)
    .filter(data => data.phase === "completed")
    .map(data => [data.itemId, data.activity.type, data.activity.title, data.activity.summary]), [
      ["edit-1", "fileChange", "Edited files", "src/app.ts"],
      ["image-1", "imageView", "Viewed an image", "/workspace/relay/screenshot.png"],
      ["mcp-1", "mcpToolCall", "Read skill", "codex_app/read_skill"],
      ["search-1", "webSearch", "Searched web", "DSH Codex presentation"],
    ]);
  assert.equal(JSON.stringify(chunks).includes("src/app.ts"), false);
});

test("an unconfirmed command cleanup is surfaced instead of reporting a successful stop", async () => {
  const runtime = new HangingInterruptRuntime(new Error("background terminal remains"));
  const errors = [];
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    logger: { error(message, details) { errors.push({ message, details }); } },
  });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const controller = new AbortController();
  const output = collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    signal: controller.signal,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "run a long command" }],
    }],
  }));
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();

  const chunks = await output;

  assert.deepEqual(runtime.interruptions, [{ threadId: "thread-1", turnId: "turn-hanging" }]);
  assert.equal(chunks.at(-1).reason.kind, "error");
  assert.equal(chunks.at(-1).reason.failure.code, "CODEX_TURN_INTERRUPT_CLEANUP_FAILED");
  assert.match(chunks.at(-1).reason.failure.message, /late side effects/i);
  assert.deepEqual(activityEvents(agent).map(event => event.data.activity.status), ["running", "error"]);
  assert.equal(runtime.listenerCount("activity"), 0);
  assert.deepEqual(errors, [{
    message: "Codex interrupted work could not be confirmed terminated",
    details: {
      threadId: "thread-1",
      turnId: "turn-hanging",
      code: "CODEX_TURN_INTERRUPT_CLEANUP_FAILED",
    },
  }]);
});

test("a confirmed command cleanup preserves the standard aborted Turn result", async () => {
  const runtime = new HangingInterruptRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const controller = new AbortController();
  const output = collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    signal: controller.signal,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "run a long command" }],
    }],
  }));
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();

  const chunks = await output;

  assert.deepEqual(runtime.interruptions, [{ threadId: "thread-1", turnId: "turn-hanging" }]);
  assert.equal(chunks.at(-1).reason.kind, "aborted");
  assert.equal(chunks.at(-1).reason.failure.code, "ABORTED");
});

for (const source of ['native', 'raw', 'snapshot']) {
  test(`cancellation retains ${source} command output arriving during interrupt RPC`, async () => {
    const runtime = new class extends HangingInterruptRuntime {
      async sendMessage(threadId) {
        this.emit('activity', notification('item/started', threadId, 'late-cancel', {
          item: { id: 'owned-command', type: 'commandExecution', processId: 'owned-process', command: 'sleep 90', status: 'inProgress' },
        }));
        this.emit('activity', notification('item/agentMessage/delta', threadId, 'late-cancel', { itemId: 'text', delta: 'Cancel now' }));
        return { id: 'late-cancel', status: 'inProgress', items: [] };
      }
      async interruptTurn(threadId, turnId) {
        const method = source === 'raw' ? 'item/codeModeShell/outputDelta' : 'item/commandExecution/outputDelta';
        this.emit('activity', notification(method, threadId, 'other-turn', { itemId: 'owned-command', processId: 'owned-process', delta: 'WRONG_TURN' }));
        this.emit('activity', notification('item/completed', threadId, turnId, {
          item: { id: 'unowned', type: 'commandExecution', status: 'completed', aggregatedOutput: 'UNOWNED' },
        }));
        if (source === 'snapshot') {
          this.emit('activity', notification('turn/completed', threadId, turnId, { turn: { id: turnId, status: 'interrupted', items: [
            { id: 'owned-command', type: 'commandExecution', processId: 'owned-process', command: 'sleep 90', status: 'failed', aggregatedOutput: 'LATE_STDOUT\n' },
          ] } }));
        } else this.emit('activity', notification(method, threadId, turnId, { itemId: 'owned-command', processId: 'owned-process', delta: 'LATE_STDOUT\n' }));
      }
    }();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
    const agent = fakeAgent();
    adapter.attachAgent(agent);
    const controller = new AbortController();
    for await (const chunk of adapter.stream({ provider: 'relay-codex', model: 'codex-test', sessionId: agent.id, signal: controller.signal,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'cancel' }] }],
    })) if (chunk.type === 'text-delta') controller.abort();
    const completed = activityEvents(agent).filter(event => event.data.phase === 'completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].data.activity.output, 'LATE_STDOUT\n');
    assert.equal(completed[0].data.activity.status, 'error');
  });
}

for (const { name, processId, raw, native, expected } of [
  { name: "native item output", raw: [], native: ["BEFORE_CANCEL\n"], expected: "BEFORE_CANCEL\n" },
  { name: "raw process output", processId: "cancel-process", raw: ["RAW_BEFORE_CANCEL\n"], native: [], expected: "RAW_BEFORE_CANCEL\n" },
  { name: "mixed process output", processId: "cancel-process", raw: ["RAW_BEFORE_CANCEL\n"],
    native: ["NATIVE_BEFORE_CANCEL\n", "REPEATED\n", "REPEATED\n"], expected: "RAW_BEFORE_CANCEL\nNATIVE_BEFORE_CANCEL\nREPEATED\nREPEATED\n" },
  { name: "mirrored process output", processId: "cancel-process", raw: ["BEFORE_CANCEL\n"], native: ["BEFORE_CANCEL\n"], expected: "BEFORE_CANCEL\n" },
]) {
  test(`cancelling after buffered ${name} persists the failed command output`, async () => {
    const actions = [{ type: "unknown", cmd: "printf before; sleep 60" }];
    const runtime = new class extends HangingInterruptRuntime {
      async sendMessage(threadId, message) {
        this.sent.push({ threadId, message });
        const turnId = "turn-buffered-cancel";
        this.emit("activity", notification("item/started", threadId, turnId, {
          item: { id: "buffered-command", type: "commandExecution", processId,
            command: actions[0].cmd, commandActions: actions, status: "inProgress" },
        }));
        for (const delta of raw) {
          this.emit("activity", notification("item/codeModeShell/outputDelta", threadId, turnId, { processId, delta }));
        }
        for (const delta of native) {
          this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, { itemId: "buffered-command", delta }));
        }
        this.emit("activity", notification("item/started", threadId, turnId, {
          item: { type: "agentMessage", id: "checkpoint", phase: "commentary" },
        }));
        this.emit("activity", notification("item/agentMessage/delta", threadId, turnId, {
          itemId: "checkpoint", delta: "Waiting for the command.",
        }));
        return { id: turnId, status: "inProgress", items: [] };
      }
    }();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
    const agent = fakeAgent();
    agent.session.events.push({ type: "turn/start", data: { turn: 3 } }, { type: "step/start", data: { turn: 3, step: 2 } });
    adapter.attachAgent(agent);
    const controller = new AbortController();
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: "relay-codex", model: "codex-test", sessionId: agent.id, signal: controller.signal,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "run a long command" }] }],
    })) {
      chunks.push(chunk);
      // The checkpoint is consumed only after all preceding output deltas were buffered.
      if (chunk.type === "text-delta" && chunk.text === "Waiting for the command.") controller.abort();
    }

    assert.equal(controller.signal.aborted, true);
    assert.equal(chunks.at(-1).reason.kind, "aborted");
    assert.equal(chunks.at(-1).reason.failure.code, "ABORTED");
    const events = activityEvents(agent).map(event => event.data);
    assert.deepEqual(events.map(event => [event.phase, event.activity.status]), [["started", "running"], ["completed", "error"]]);
    const result = agent.appended.filter(event => event.type === "tool/result");
    assert.equal(result.length, 1);
    assert.equal(events[1].activity.output, expected);
    assert.deepEqual(JSON.parse(events[1].activity.commandActions), actions);
    assert.equal(events[1].activity.input, "$ printf before; sleep 60");
    assert.equal(events[1].activity.exitCode, undefined);
    assert.deepEqual([events[1].threadId, events[1].turnId, events[1].itemId], ["thread-1", "turn-buffered-cancel", "buffered-command"]);
    assert.deepEqual([result[0].data.turn, result[0].data.step], [3, 2]);
    const block = result[0].data.message;
    assert.equal(block.isError, true);
    assert.deepEqual(block.content, [{ type: "text", text: expected }]);
    assert.equal(block.toolCallId, agent.appended.find(event => event.type === "tool/call").data.callId);
    assert.equal(JSON.stringify(chunks).includes("BEFORE_CANCEL"), false);
    assert.deepEqual(runtime.interruptions, [{ threadId: "thread-1", turnId: "turn-buffered-cancel" }]);
    assert.equal(runtime.listenerCount("activity"), 0);
  });
}

test("Codex reasoning efforts use compact native selector labels", async () => {
  const runtime = new FakeRuntime();
  runtime.models = [{
    id: "codex-test",
    displayName: "Codex Test",
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
      { reasoningEffort: "xhigh", description: "Deep reasoning for complex tasks" },
    ],
  }];
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });

  const model = await adapter.resolveModel("relay-codex", "codex-test");
  assert.deepEqual(model.reasoning.efforts, [
    { id: "low", name: "Low" },
    { id: "xhigh", name: "Extra high" },
  ]);
});

test("a Relay activation reaches Codex instead of replaying the previous human message", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  for await (const _chunk of adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "wait for the event" }] },
      { role: "user", source: { kind: "plugin", plugin: "system" }, content: [{ type: "text", text: "generic context" }] },
      {
        role: "user",
        source: { kind: "plugin", plugin: "relay" },
        content: [{ type: "text", text: "[RELAY EXTERNAL EVENT]\nevent_json: {\"marker\":\"ready\"}" }],
      },
    ],
  })) {}

  assert.equal(runtime.sent[0].message.text, "[RELAY EXTERNAL EVENT]\nevent_json: {\"marker\":\"ready\"}");
});

test("user image messages are forwarded as Codex local image inputs", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  for await (const _chunk of adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [
        { type: "text", text: "这个图片是什么？" },
        { type: "image", path: "/tmp/codex-clipboard.png", name: "codex-clipboard.png" },
      ],
    }],
  })) {}

  assert.equal(runtime.sent[0].message.text, "这个图片是什么？");
  assert.deepEqual(runtime.sent[0].message.localImages, [{
    path: "/tmp/codex-clipboard.png",
    fsPath: "/tmp/codex-clipboard.png",
    label: "codex-clipboard.png",
  }]);
});

test("DSH attachment images are read, materialized, and forwarded in order", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-dsh-input-"));
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(directory, "codex-home");
  context.after(async () => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await rm(directory, { recursive: true, force: true });
  });
  const first = pngFixture("first-image");
  const second = pngFixture("second-image");
  const stored = new Map([
    ["first", first],
    ["second", second],
  ]);
  const reads = [];
  const attachments = {
    async readImage(ref, signal) {
      signal?.throwIfAborted();
      reads.push(ref.attachmentId);
      return { ref, data: Uint8Array.from(stored.get(ref.attachmentId)) };
    },
  };
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), attachments });
  const agent = fakeAgent({ cwd: workspace });
  adapter.attachAgent(agent);

  await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{
      role: "user",
      source: { kind: "user" },
      content: [
        { type: "image", attachment: { attachmentId: "first", mediaType: "image/png", name: "clipboard.png" } },
        { type: "image", attachment: { attachmentId: "second", mediaType: "image/png", name: "clipboard.png" } },
        { type: "text", text: "read both markers" },
      ],
    }],
  }));

  assert.deepEqual(reads, ["first", "second"]);
  assert.equal(runtime.sent[0].message.text, "read both markers");
  assert.deepEqual(runtime.sent[0].message.localImages.map(image => image.label), ["clipboard.png", "clipboard.png"]);
  assert.deepEqual(await readFile(runtime.sent[0].message.localImages[0].path), first);
  assert.deepEqual(await readFile(runtime.sent[0].message.localImages[1].path), second);
  assert.notEqual(runtime.sent[0].message.localImages[0].path, runtime.sent[0].message.localImages[1].path);
  assert.deepEqual(await readdir(workspace), []);
});

test("invalid DSH image attachments fail before Codex Thread creation", async (t) => {
  const scenarios = [
    { name: "missing reference", block: { type: "image" }, attachments: { async readImage() {} }, code: "CODEX_IMAGE_INPUT_INVALID" },
    { name: "service unavailable", attachments: null, code: "CODEX_IMAGE_ATTACHMENTS_UNAVAILABLE" },
    { name: "read failure", attachments: { async readImage() { throw new Error("corrupt"); } }, code: "CODEX_IMAGE_READ_FAILED" },
    { name: "invalid bytes", attachments: { async readImage(ref) { return { ref, data: Uint8Array.from([1, 2, 3]) }; } }, code: "CODEX_IMAGE_TYPE_UNSUPPORTED" },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const runtime = new FakeRuntime();
      const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), attachments: scenario.attachments });
      const agent = fakeAgent();
      adapter.attachAgent(agent);
      await assert.rejects(collect(adapter.stream({
        provider: "relay-codex",
        model: "codex-test",
        sessionId: agent.id,
        messages: [{ role: "user", source: { kind: "user" }, content: [
          scenario.block ?? { type: "image", attachment: { attachmentId: "broken", mediaType: "image/png" } },
          { type: "text", text: "describe image" },
        ] }],
      })), error => error.code === scenario.code);
      assert.equal(runtime.created, 0);
      assert.equal(runtime.sent.length, 0);
    });
  }
});

test("a pure DSH image message starts one Codex image Turn", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-pure-image-"));
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  context.after(async () => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await rm(directory, { recursive: true, force: true });
  });
  const data = pngFixture("pure-image");
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    attachments: { async readImage(ref) { return { ref, data: Uint8Array.from(data) }; } },
  });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [
      { type: "image", attachment: { attachmentId: "only-image", mediaType: "image/png" } },
    ] }],
  }));

  assert.equal(runtime.sent.length, 1);
  assert.equal(runtime.sent[0].message.text, "");
  assert.equal(runtime.sent[0].message.localImages.length, 1);
});

test("Codex permissions follow effective DSH knobs, not failed preset intent", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  agent.session.events.push(
    { type: "permission/preset", data: { preset: "workspace-write" } },
    { type: "sandbox/mode", data: { mode: "workspace-write" } },
    { type: "approval/policy", data: { policy: "ask" } },
    { type: "permission/preset", data: { preset: "read-only" } },
    {
      type: "command/done",
      data: {
        kind: "error",
        text: 'cannot change sandbox mode from "workspace-write" to "read-only"',
      },
    },
  );
  adapter.attachAgent(agent);

  await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "permission check" }] }],
  }));

  assert.equal(runtime.sent[0].message.sandbox, "workspace-write");
  assert.equal(runtime.sent[0].message.approvalPolicy, "on-request");
});

test("automatic title generation uses an isolated ephemeral Codex thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const [mainChunks, titleChunks] = await Promise.all([
    collect(adapter.stream({
      provider: "relay-codex",
      model: "codex-test",
      sessionId: agent.id,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "list project files" }] }],
    })),
    collect(adapter.stream({
      provider: "relay-codex",
      model: "codex-test",
      sessionId: agent.id,
      purpose: "session-title",
      system: "Generate a concise title.",
      messages: [{
        role: "user",
        source: { kind: "plugin", plugin: "dsh-session-title-llm" },
        content: [{ type: "text", text: "Generate the session title from this JSON array: [\"list project files\"]" }],
      }],
    })),
  ]);

  const mainCall = runtime.sent.find(call => call.message.text === "list project files");
  const titleCall = runtime.sent.find(call => call.message.text.includes("Generate the session title"));
  const auxiliaryConfig = runtime.createdConfigs.find(config => config.ephemeral === true);
  assert.ok(mainCall);
  assert.ok(titleCall);
  assert.notEqual(mainCall.threadId, titleCall.threadId);
  assert.equal(adapter.threadFor(agent.id), mainCall.threadId);
  assert.deepEqual(auxiliaryConfig.dynamicTools, []);
  assert.equal(auxiliaryConfig.sandbox, "read-only");
  assert.equal(auxiliaryConfig.approvalPolicy, "never");
  assert.equal(auxiliaryConfig.threadSource, "relay.codex.auxiliary");
  assert.match(auxiliaryConfig.developerInstructions, /Do not call tools/);
  assert.equal(mainCall.message.reasoningSummary, "auto");
  assert.equal(titleCall.message.reasoningSummary, "none");
  assert.deepEqual(runtime.released, [titleCall.threadId]);
  assert.ok(mainChunks.some(chunk => chunk.type === "text-delta" && chunk.text === "done"));
  assert.equal(titleChunks.find(chunk => chunk.type === "text-delta").text, "项目文件查询");
  assert.deepEqual(activityEvents(agent).map(event => event.data.threadId), [mainCall.threadId, mainCall.threadId]);
});

test("temporary attached agents keep DSH tools, approvals, activity and live turn continuity", async () => {
  const runtime = new SubagentActivityRuntime();
  const toolCalls = [];
  const agent = fakeAgent({ tools: { async execute(input) {
    toolCalls.push(input);
    return { content: [{ type: "text", text: "updated memory" }] };
  } } });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.attachAgent(agent);
  const options = {
    provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "maintain memory" }] }],
    tools: [{ name: "memory_update", description: "Update memory", parameters: { type: "object" } }],
  };
  const stream = collect(adapter.stream({ ...options, relayCodexEphemeral: true }));
  await runtime.activityObserved.promise;

  assert.equal(runtime.createdConfig.ephemeral, true);
  assert.equal(runtime.createdConfig.toolFree, undefined);
  assert.equal(runtime.createdConfig.sandbox, "workspace-write");
  assert.equal(runtime.createdConfig.approvalPolicy, "on-request");
  assert.equal(runtime.createdConfig.developerInstructions, CODEX_EXECUTION_GUIDANCE);
  assert.deepEqual(runtime.createdConfig.dynamicTools.find(tool => tool.name === "dsh").tools.map(tool => tool.name), ["memory_update"]);
  const interactions = new InteractionRuntime();
  let approvals = 0;
  const ctx = {
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request(input) { approvals += 1; assert.equal(input.agent, agent); return "allowed-once"; } },
  };
  await handleCodexServerRequest(ctx, {
    adapter, runtime: interactions,
    request: request("maintenance-tool", "item/dynamicTool/call", {
      namespace: "dsh", name: "memory_update", arguments: { topic: "project" },
    }),
  });
  await handleCodexServerRequest(ctx, {
    adapter, runtime: interactions,
    request: request("maintenance-approval", "item/commandExecution/requestApproval", {
      itemId: "maintenance-command", command: "git status",
    }),
  });
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].agent, agent);
  assert.equal(interactions.dynamic[0].success, true);
  assert.equal(approvals, 1);
  assert.equal(interactions.resolved[0].response.action, "accept");
  runtime.emit("activity", notification("item/completed", "thread-1", "turn-1", {
    item: { type: "commandExecution", id: "maintenance-command", command: "git status", status: "completed", aggregatedOutput: "clean\n" },
  }));

  runtime.finishTurn.resolve();
  const chunks = await stream;
  assert.equal(chunks.at(-1).reason.kind, "stop");
  assert.ok(activityEvents(agent).some(event => event.data.activity.output === "clean\n"));
  // The opt-in is sticky across subsequent agent steps, even when omitted.
  await collect(adapter.stream(options));
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);
  assert.deepEqual(runtime.sent.map(entry => entry.threadId), ["thread-1", "thread-1"]);
  assert.deepEqual(runtime.released, []);
});

test("temporary mode cannot convert an existing durable binding or be downgraded", async () => {
  for (const ephemeral of [false, true]) {
    const runtime = new FakeRuntime();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
    const agent = fakeAgent();
    adapter.attachAgent(agent);
    const options = {
      provider: "relay-codex", model: "codex-test", sessionId: agent.id,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "first turn" }] }],
      ...(ephemeral ? { relayCodexEphemeral: true } : {}),
    };
    await collect(adapter.stream(options));
    const before = structuredClone(adapter.configuration(agent.id));
    if (ephemeral) {
      assert.throws(() => adapter.configure(agent.id, { ephemeral: false }), {
        code: "CODEX_THREAD_PERSISTENCE_MISMATCH", retryable: false,
      });
    } else {
      await assert.rejects(collect(adapter.stream({ ...options, relayCodexEphemeral: true })), {
        code: "CODEX_THREAD_PERSISTENCE_MISMATCH", retryable: false,
      });
    }
    assert.deepEqual(adapter.configuration(agent.id), before);
    assert.equal(runtime.created, 1);
    assert.equal(runtime.resumed, 0);
    assert.equal(runtime.sent.length, 1);
    await adapter.detachAgent(agent.id);
    assert.deepEqual(runtime.released, ephemeral ? ["thread-1"] : []);
    assert.equal(adapter.threadFor(agent.id), "thread-1");
  }
});

test("a temporary binding rejects changed tools without resuming or replaying work", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const options = {
    provider: "relay-codex", model: "codex-test", sessionId: agent.id, relayCodexEphemeral: true,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "maintain memory" }] }],
  };
  await collect(adapter.stream(options));
  await assert.rejects(collect(adapter.stream({ ...options, tools: [{
    name: "late_tool", description: "New tool", parameters: { type: "object" },
  }] })), { code: "CODEX_EPHEMERAL_TOOLS_CHANGED", retryable: false, threadId: "thread-1" });
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);
  assert.equal(runtime.sent.length, 1);
  assert.equal(adapter.threadFor(agent.id), "thread-1");
});

test("lost temporary context remains a durable tombstone and never resumes or recreates a thread", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-ephemeral-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path) });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const options = {
    provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "write memory once" }] }],
  };
  await collect(adapter.stream({ ...options, relayCodexEphemeral: true }));
  runtime.sessions.clear();
  await assert.rejects(collect(adapter.stream(options)), {
    code: "CODEX_EPHEMERAL_CONTEXT_LOST", retryable: false, threadId: "thread-1",
  });
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);
  assert.equal(runtime.sent.length, 1);

  const restartedRuntime = new FakeRuntime();
  const restarted = new CodexDshAdapter({
    runtime: restartedRuntime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path),
  });
  restarted.attachAgent(agent);
  await assert.rejects(collect(restarted.stream(options)), {
    code: "CODEX_EPHEMERAL_CONTEXT_LOST", retryable: false, threadId: "thread-1",
  });
  assert.equal(restartedRuntime.created, 0);
  assert.equal(restartedRuntime.resumed, 0);
  assert.equal(restartedRuntime.sent.length, 0);
  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.sessions[agent.id].threadId, "thread-1");
  assert.equal(persisted.sessions[agent.id].config.ephemeral, true);
});

test("detaching a temporary agent releases its thread only after the active turn settles", async () => {
  const runtime = new SubagentActivityRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const options = {
    provider: "relay-codex", model: "codex-test", sessionId: agent.id, relayCodexEphemeral: true,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "finish current work" }] }],
  };
  const stream = collect(adapter.stream(options));
  await runtime.activityObserved.promise;
  await adapter.detachAgent(agent.id);
  assert.deepEqual(runtime.released, []);
  assert.equal(runtime.sessions.has("thread-1"), true);
  runtime.finishTurn.resolve();
  assert.equal((await stream).at(-1).reason.kind, "stop");
  assert.deepEqual(runtime.released, ["thread-1"]);
  adapter.attachAgent(agent);
  await assert.rejects(collect(adapter.stream(options)), {
    code: "CODEX_EPHEMERAL_CONTEXT_LOST", retryable: false,
  });
  assert.equal(runtime.created, 1);
  assert.equal(runtime.sent.length, 1);
});

test("detaching during temporary thread creation cleans up without starting a turn", async () => {
  const runtime = new FakeRuntime();
  const started = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const createSession = runtime.createSession.bind(runtime);
  runtime.createSession = async config => {
    started.resolve();
    await proceed.promise;
    return createSession(config);
  };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const stream = collect(adapter.stream({
    provider: "relay-codex", model: "codex-test", sessionId: agent.id, relayCodexEphemeral: true,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "not started" }] }],
  }));
  const rejected = assert.rejects(stream, { code: "CODEX_EPHEMERAL_CONTEXT_LOST", retryable: false });
  await started.promise;
  const detached = adapter.detachAgent(agent.id);
  proceed.resolve();
  await Promise.all([rejected, detached]);
  assert.equal(runtime.created, 1);
  assert.equal(runtime.sent.length, 0);
  assert.deepEqual(runtime.released, ["thread-1"]);
});

test("immediate reattachment cannot revive a detached temporary context", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  adapter.configure(agent.id, { ephemeral: true });
  await adapter.ensureThread(agent.id);
  const detached = adapter.detachAgent(agent.id);
  adapter.attachAgent(fakeAgent());
  await assert.rejects(adapter.ensureThread(agent.id), {
    code: "CODEX_EPHEMERAL_CONTEXT_LOST", retryable: false,
  });
  await detached;
  assert.deepEqual(runtime.released, ["thread-1"]);
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);
});

test("an unconfirmed temporary thread remains blocked without starting any work", async () => {
  const runtime = new FakeRuntime();
  runtime.createSession = async () => {
    runtime.created += 1;
    throw Object.assign(new Error("temporary storage unsupported"), {
      code: "CODEX_EPHEMERAL_UNSUPPORTED", retryable: false, threadId: "unconfirmed-thread",
    });
  };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.configure("maintenance", { ephemeral: true });
  await assert.rejects(adapter.ensureThread("maintenance"), error => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.code, "CODEX_EPHEMERAL_UNSUPPORTED");
    assert.equal(error.retryable, false);
    return true;
  });
  await assert.rejects(adapter.ensureThread("maintenance"), { code: "CODEX_EPHEMERAL_CONTEXT_LOST", retryable: false });
  assert.equal(adapter.threadFor("maintenance"), "unconfirmed-thread");
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);
  assert.equal(runtime.sent.length, 0);
});

test("a proven temporary parent cannot produce a durable DSH fork or fresh replay", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-ephemeral-fork-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path) });
  adapter.configure("temporary-parent", { ephemeral: true });
  const threadId = await adapter.ensureThread("temporary-parent");
  await assert.rejects(adapter.ensureThread("child", undefined, { threadId, turnId: "turn-1" }), {
    code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false, threadId,
  });
  assert.equal(adapter.configuration("child").ephemeral, true);
  assert.equal(adapter.configuration("child").ephemeralForkSource.threadId, threadId);
  await assert.rejects(adapter.ensureThread("child"), { code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false });
  assert.equal(adapter.threadFor("child"), null);
  assert.equal(runtime.forked.length, 0);
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);

  const restartedRuntime = new FakeRuntime();
  const restarted = new CodexDshAdapter({ runtime: restartedRuntime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path) });
  await assert.rejects(restarted.ensureThread("child"), { code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false });
  assert.equal(restartedRuntime.created, 0);
  assert.equal(restartedRuntime.resumed, 0);
});

test("an explicit temporary target rejects inherited durable history without fresh replay", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const threadId = await adapter.ensureThread("durable-parent");
  adapter.configure("temporary-child", { ephemeral: true });
  await assert.rejects(adapter.ensureThread("temporary-child", [], { threadId, turnId: "turn-1" }), {
    code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false,
  });
  await assert.rejects(adapter.ensureThread("temporary-child"), { code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false });
  assert.equal(runtime.forked.length, 0);
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 0);
});

test("fresh DSH subagents inherit temporary mode only from trusted known parent metadata", async () => {
  for (const { parentMode, origin, expected } of [
    { parentMode: true, origin: "subagent", expected: true },
    { parentMode: false, origin: "subagent", expected: undefined },
    { parentMode: undefined, origin: "subagent", expected: undefined },
    { parentMode: true, origin: undefined, expected: undefined },
  ]) {
    const runtime = new FakeRuntime();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
    if (parentMode !== undefined) adapter.configure("parent", { ephemeral: parentMode });
    const child = fakeAgent({ id: "child" });
    Object.assign(child.session.header, { parentSession: "parent", origin, isSeeded: false });
    adapter.attachAgent(child);
    const options = {
      provider: "relay-codex", model: "codex-test", sessionId: child.id,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "fresh delegated work" }] }],
    };
    await collect(adapter.stream(options));
    assert.equal(runtime.createdConfig.ephemeral, expected);
    assert.equal(runtime.sent.length, 1);
    assert.equal(runtime.forked.length, 0);
    if (expected) {
      const grandchild = fakeAgent({ id: "grandchild" });
      Object.assign(grandchild.session.header, { parentSession: child.id, origin: "subagent", isSeeded: false });
      adapter.attachAgent(grandchild);
      await collect(adapter.stream({ ...options, sessionId: grandchild.id }));
      assert.equal(runtime.createdConfigs[1].ephemeral, true);
    }
  }
});

test("a seeded child of a temporary DSH parent cannot replay without a completed Codex marker", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.configure("parent", { ephemeral: true });
  const threadId = await adapter.ensureThread("parent");
  const child = fakeAgent({ id: "seeded-child" });
  Object.assign(child.session.header, { parentSession: "parent", origin: "subagent", isSeeded: true });
  adapter.attachAgent(child);
  await assert.rejects(collect(adapter.stream({
    provider: "relay-codex", model: "codex-test", sessionId: child.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "inherited unfinished work" }] }],
  })), { code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false, threadId });
  assert.equal(adapter.configuration(child.id).ephemeral, true);
  await assert.rejects(adapter.ensureThread(child.id), { code: "CODEX_EPHEMERAL_FORK_UNSUPPORTED", retryable: false });
  assert.equal(runtime.created, 1);
  assert.equal(runtime.forked.length, 0);
  assert.equal(runtime.sent.length, 0);
});

test("an unrelated DSH plugin message cannot enter the main Codex thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  await assert.rejects(() => collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{
      role: "user",
      source: { kind: "plugin", plugin: "unrelated" },
      content: [{ type: "text", text: "must not become a business turn" }],
    }],
  })), /no user text/);
  assert.equal(runtime.sent.length, 0);
  assert.equal(runtime.created, 0);
});

test("a failed automatic title releases its temporary thread without changing the main link", async () => {
  const runtime = new FakeRuntime();
  runtime.sendMessage = async (threadId, message) => {
    runtime.sent.push({ threadId, message });
    throw new Error("title service unavailable");
  };
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  await assert.rejects(() => collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    purpose: "session-title",
    messages: [{
      role: "user",
      source: { kind: "plugin", plugin: "dsh-session-title-llm" },
      content: [{ type: "text", text: "title input" }],
    }],
  })), /title service unavailable/);
  assert.deepEqual(runtime.released, ["thread-1"]);
  assert.equal(adapter.threadFor(agent.id), null);
  assert.equal(agent.appended.length, 0);
});

test("DSH compaction also runs outside the bound Codex thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    purpose: "compaction",
    system: "Summarize the supplied conversation.",
    messages: [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "first request" }] },
      { role: "assistant", content: [{ type: "text", text: "first answer" }] },
      {
        role: "user",
        source: { kind: "plugin", plugin: "dsh-compaction-basic" },
        content: [{ type: "text", text: "produce the compact summary" }],
      },
    ],
  }));

  assert.match(runtime.sent[0].message.text, /user: first request/);
  assert.match(runtime.sent[0].message.text, /assistant: first answer/);
  assert.match(runtime.sent[0].message.text, /user: produce the compact summary/);
  assert.equal(runtime.sent[0].message.reasoningSummary, "none");
  assert.equal(runtime.createdConfigs[0].ephemeral, true);
  assert.equal(adapter.threadFor(agent.id), null);
  assert.equal(agent.appended.length, 0);
  assert.equal(chunks.find(chunk => chunk.type === "text-delta").text, "done");
});

test("DSH-to-Codex links and configuration survive host restart", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-links-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const firstRuntime = new FakeRuntime();
  const first = new CodexDshAdapter({ runtime: firstRuntime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path) });
  first.configure("dsh-1", { model: "codex-test", effort: "high", sandbox: "read-only" });
  const threadId = await first.ensureThread("dsh-1");

  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.sessions["dsh-1"].threadId, threadId);
  const secondRuntime = new FakeRuntime();
  const second = new CodexDshAdapter({ runtime: secondRuntime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path) });
  assert.equal(await second.ensureThread("dsh-1"), threadId);
  assert.equal(second.configuration("dsh-1").sandbox, "read-only");
  assert.equal(secondRuntime.created, 0);
  assert.equal(secondRuntime.resumed, 1);
});

test("imported bindings are one-to-one, durable, and never replace a failed resume", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-import-links-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const firstRuntime = new FailingResumeRuntime();
  const first = new CodexDshAdapter({
    runtime: firstRuntime,
    ready: Promise.resolve(),
    linkStore: new CodexLinkStore(path),
  });
  const binding = first.bindImportedThread("dsh-import-1", "codex-existing-1", {
    model: "codex-test",
    effort: "medium",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    cwd: "/workspace/relay",
  });

  assert.equal(binding.sessionId, "dsh-import-1");
  assert.equal(binding.threadId, "codex-existing-1");
  assert.equal(binding.importState, "reserved");
  assert.deepEqual(first.bindImportedThread("dsh-import-1", "codex-existing-1", binding.config), binding);
  assert.throws(
    () => first.bindImportedThread("dsh-import-2", "codex-existing-1", binding.config),
    /already bound to DSH session dsh-import-1/,
  );
  assert.throws(
    () => first.bindImportedThread("dsh-import-1", "codex-existing-2", binding.config),
    /already bound to Codex thread codex-existing-1/,
  );
  assert.throws(() => first.markImportState("dsh-import-1", "not-a-state"), /unknown Codex import state/);
  assert.deepEqual(first.markImportState("dsh-import-1", "committed"), {
    ...binding,
    importState: "committed",
  });
  assert.equal(first.markImportState("dsh-import-1", "hydrated").importState, "committed");
  await assert.rejects(first.ensureThread("dsh-import-1"), (error) => {
    assert.equal(error.code, CODEX_THREAD_ACTIVE_WRITER);
    assert.equal(error.retryable, true);
    assert.equal(error.threadId, "codex-existing-1");
    assert.match(error.message, /Switching Sessions may not release this process-level writer/);
    assert.match(error.message, /Fully quit or restart the owning Codex app, CLI, or App Server process/);
    assert.match(error.message, /did not create a replacement/);
    return true;
  });
  assert.equal(firstRuntime.created, 0);
  assert.equal(first.threadFor("dsh-import-1"), "codex-existing-1");

  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.sessions["dsh-import-1"].bindingMode, "imported");
  assert.equal(persisted.sessions["dsh-import-1"].importState, "committed");

  const secondRuntime = new FailingResumeRuntime();
  const second = new CodexDshAdapter({
    runtime: secondRuntime,
    ready: Promise.resolve(),
    linkStore: new CodexLinkStore(path),
  });
  await assert.rejects(second.ensureThread("dsh-import-1"), {
    code: CODEX_THREAD_ACTIVE_WRITER,
    retryable: true,
    threadId: "codex-existing-1",
  });
  assert.equal(secondRuntime.created, 0);
  assert.equal(second.bindingForThread("codex-existing-1").importState, "committed");
});

test("an imported active-writer conflict retries the same Thread after owner release", async () => {
  const runtime = new ActiveThenResumeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.bindImportedThread("dsh-import-retry", "codex-existing-retry", {
    cwd: "/workspace/relay",
  });
  adapter.markImportState("dsh-import-retry", "committed");

  await assert.rejects(adapter.ensureThread("dsh-import-retry"), {
    code: CODEX_THREAD_ACTIVE_WRITER,
    retryable: true,
  });
  assert.equal(await adapter.ensureThread("dsh-import-retry"), "codex-existing-retry");
  assert.equal(runtime.resumed, 2);
  assert.equal(runtime.created, 0);
  assert.equal(adapter.threadFor("dsh-import-retry"), "codex-existing-retry");
});

test("DSH-owned Codex Turn IDs survive adapter restart", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-owned-turns-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const first = new CodexDshAdapter({
    runtime: new FakeRuntime(),
    ready: Promise.resolve(),
    linkStore: new CodexLinkStore(path),
  });
  first.bindImportedThread("dsh-owned-turns", "codex-owned-turns", { cwd: "/workspace/relay" });
  first.recordOwnedTurn("dsh-owned-turns", "turn-b");
  first.recordOwnedTurn("dsh-owned-turns", "turn-a");

  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(persisted.sessions["dsh-owned-turns"].dshTurnIds, ["turn-a", "turn-b"]);
  const second = new CodexDshAdapter({
    runtime: new FakeRuntime(),
    ready: Promise.resolve(),
    linkStore: new CodexLinkStore(path),
  });
  assert.deepEqual([...second.ownedTurnIdsForSession("dsh-owned-turns")].sort(), ["turn-a", "turn-b"]);
});

test("an imported binding can move to a rebuilt DSH Session", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-rebuilt-links-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const first = new CodexDshAdapter({
    runtime: new FakeRuntime(),
    ready: Promise.resolve(),
    linkStore: new CodexLinkStore(path),
  });
  first.bindImportedThread("dsh-old", "codex-thread-rebuild", { cwd: "/workspace/relay" });
  first.markImportState("dsh-old", "committed");
  first.recordOwnedTurn("dsh-old", "owned-turn");

  const moved = first.replaceImportedSession("dsh-old", "dsh-new");

  assert.equal(moved.sessionId, "dsh-new");
  assert.equal(moved.threadId, "codex-thread-rebuild");
  assert.equal(moved.importState, "committed");
  assert.equal(first.bindingForSession("dsh-old"), null);
  assert.equal(first.bindingForThread("codex-thread-rebuild").sessionId, "dsh-new");
  assert.deepEqual([...first.ownedTurnIdsForSession("dsh-new")], ["owned-turn"]);

  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.sessions["dsh-old"], undefined);
  assert.equal(persisted.sessions["dsh-new"].threadId, "codex-thread-rebuild");
  assert.equal(persisted.sessions["dsh-new"].bindingMode, "imported");
  assert.equal(persisted.sessions["dsh-new"].importState, "committed");

  const second = new CodexDshAdapter({
    runtime: new FakeRuntime(),
    ready: Promise.resolve(),
    linkStore: new CodexLinkStore(path),
  });
  assert.equal(second.bindingForThread("codex-thread-rebuild").sessionId, "dsh-new");
  assert.deepEqual([...second.ownedTurnIdsForSession("dsh-new")], ["owned-turn"]);
});

test("a failed persisted binding replacement leaves the old imported binding intact", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-rebuilt-rollback-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const linkStore = new CodexLinkStore(path);
  const adapter = new CodexDshAdapter({
    runtime: new FakeRuntime(),
    ready: Promise.resolve(),
    linkStore,
  });
  adapter.bindImportedThread("dsh-old", "codex-thread-rebuild", { cwd: "/workspace/relay" });
  adapter.markImportState("dsh-old", "committed");
  adapter.recordOwnedTurn("dsh-old", "owned-turn");
  linkStore.replace = () => { throw new Error("simulated persistence failure"); };
  linkStore.delete = () => { throw new Error("non-atomic delete attempted"); };

  assert.throws(
    () => adapter.replaceImportedSession("dsh-old", "dsh-new"),
    /simulated persistence failure|non-atomic delete attempted/,
  );
  assert.equal(adapter.bindingForSession("dsh-old").threadId, "codex-thread-rebuild");
  assert.equal(adapter.bindingForSession("dsh-new"), null);
  assert.deepEqual([...adapter.ownedTurnIdsForSession("dsh-old")], ["owned-turn"]);

  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.sessions["dsh-old"].threadId, "codex-thread-rebuild");
  assert.equal(persisted.sessions["dsh-new"], undefined);
});

test("an imported Session records Codex Turns started through DSH", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.bindImportedThread("dsh-import-stream", "codex-import-stream", { cwd: "/workspace/relay" });
  adapter.markImportState("dsh-import-stream", "committed");
  const agent = fakeAgent({ id: "dsh-import-stream" });
  adapter.attachAgent(agent);

  await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] },
    ],
  }));

  assert.deepEqual([...adapter.ownedTurnIdsForSession(agent.id)], ["turn-1"]);
});

test("concurrent first messages create one Codex thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const [left, right] = await Promise.all([adapter.ensureThread("dsh-1"), adapter.ensureThread("dsh-1")]);
  assert.equal(left, right);
  assert.equal(runtime.created, 1);
});

test("a forked DSH Session branches through App Server and binds the child Thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const parentThreadId = await adapter.ensureThread("dsh-fork-parent");
  const child = fakeAgent({ id: "dsh-fork-child" });
  adapter.attachAgent(child);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: child.id,
    messages: [
      {
        role: "assistant",
        source: {
          kind: "model",
          provider: "relay-codex",
          model: "codex-test",
          replayState: {
            response: {
            threadId: parentThreadId,
            turnId: "turn-original",
            itemId: "item-original",
            },
          },
        },
        content: [{ type: "text", text: "parent answer" }],
      },
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue in fork" }] },
    ],
  }));

  assert.equal(runtime.created, 1);
  assert.equal(runtime.forked.length, 1);
  assert.equal(runtime.forked[0].threadId, parentThreadId);
  assert.equal(runtime.forked[0].config.lastTurnId, "turn-original");
  assert.equal(runtime.forked[0].config.model, "codex-test");
  assert.ok(Array.isArray(runtime.forked[0].config.dynamicTools));
  assert.equal(adapter.threadFor(child.id), "thread-fork-1");
  assert.equal(runtime.sent.at(-1).threadId, "thread-fork-1");
  assert.equal(adapter.statusForSession(child.id), null);
  assert.equal(chunks.at(-1).reason.kind, "stop");
});

test("an inherited fork without a completed Turn fails closed before App Server fork", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({
    runtime, ready: Promise.resolve(), logger: { error() {}, warn() {} },
  });
  const parentThreadId = await adapter.ensureThread("dsh-fork-parent");

  await assert.rejects(adapter.ensureThread("dsh-fork-child", undefined, {
    threadId: parentThreadId,
    turnId: null,
    itemId: "item-original",
  }), (error) => {
    assert.equal(error.code, "CODEX_REBIND_REQUIRED");
    assert.equal(error.threadId, parentThreadId);
    assert.equal(error.itemId, "item-original");
    assert.match(error.message, /did not create a replacement/);
    return true;
  });

  assert.equal(runtime.forked.length, 0);
  assert.equal(runtime.created, 1);
  assert.equal(adapter.threadFor("dsh-fork-child"), null);
});

test("an inherited Thread without a DSH owner cannot authorize an App Server fork", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({
    runtime, ready: Promise.resolve(), logger: { error() {}, warn() {} },
  });

  await assert.rejects(adapter.ensureThread("dsh-fork-child", undefined, {
    threadId: "thread-from-imported-history",
    turnId: "turn-original",
    itemId: "item-original",
  }), { code: "CODEX_REBIND_REQUIRED" });

  assert.equal(runtime.forked.length, 0);
  assert.equal(runtime.created, 0);
  assert.equal(adapter.threadFor("dsh-fork-child"), null);
});

test("App Server fork failure stays fail-closed and can retry the same provenance", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({
    runtime, ready: Promise.resolve(), logger: { error() {}, warn() {} },
  });
  const parentThreadId = await adapter.ensureThread("dsh-fork-parent");
  const provenance = { threadId: parentThreadId, turnId: "turn-original", itemId: "item-original" };
  runtime.forkError = new Error("lastTurnId is still in progress");

  await assert.rejects(adapter.ensureThread("dsh-fork-child", undefined, provenance), (error) => {
    assert.equal(error.code, "CODEX_REBIND_REQUIRED");
    assert.equal(error.threadId, parentThreadId);
    assert.equal(error.turnId, "turn-original");
    return true;
  });
  assert.equal(adapter.threadFor("dsh-fork-child"), null);
  assert.equal(runtime.created, 1);

  runtime.forkError = null;
  assert.equal(
    await adapter.ensureThread("dsh-fork-child", undefined, provenance),
    "thread-fork-1",
  );
  assert.equal(adapter.statusForSession("dsh-fork-child"), null);
});

test("concurrent first messages create one App Server fork for the child Session", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const parentThreadId = await adapter.ensureThread("dsh-fork-parent");
  const provenance = { threadId: parentThreadId, turnId: "turn-original", itemId: "item-original" };

  const [left, right] = await Promise.all([
    adapter.ensureThread("dsh-fork-child", undefined, provenance),
    adapter.ensureThread("dsh-fork-child", undefined, provenance),
  ]);

  assert.equal(left, right);
  assert.equal(runtime.forked.length, 1);
  assert.equal(runtime.created, 1);
});

test("a missing persisted native Thread requires rebind and never creates a replacement", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-native-rebind-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "links.json");
  const first = new CodexDshAdapter({
    runtime: new FakeRuntime(), ready: Promise.resolve(), linkStore: new CodexLinkStore(path),
  });
  const original = await first.ensureThread("dsh-native");

  const runtime = new MissingResumeRuntime();
  const second = new CodexDshAdapter({
    runtime, ready: Promise.resolve(), linkStore: new CodexLinkStore(path),
  });
  await assert.rejects(second.ensureThread("dsh-native"), {
    code: "CODEX_REBIND_REQUIRED",
    threadId: original,
  });
  assert.equal(runtime.created, 0);
  assert.equal(second.threadFor("dsh-native"), original);
  assert.equal(second.statusForSession("dsh-native").state, "rebind-required");

  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.sessions["dsh-native"].threadId, original);
});

test("an existing Codex thread refreshes when the DSH tool surface changes", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const base = {
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }],
  };

  await collect(adapter.stream(base));
  await collect(adapter.stream({ ...base, tools: [{
    name: "late_probe",
    description: "A tool installed after the thread was created.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }] }));

  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 1);
  assert.deepEqual(runtime.sessions.get("thread-1").dynamicTools.find(tool => tool.name === "dsh").tools.map(tool => tool.name), ["late_probe"]);
});

test("Codex images are imported through the DSH attachment store and cannot escape allowlisted roots", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-images-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const outside = join(directory, "outside");
  await mkdir(workspace);
  await mkdir(outside);
  const imagePath = join(workspace, "result.png");
  const textPath = join(workspace, "secret.txt");
  const outsidePath = join(outside, "outside.png");
  const jpeg = await readFile(new URL("../docs/images/dsh-new-session-backends.jpg", import.meta.url));
  await writeFile(imagePath, jpeg);
  await writeFile(textPath, "not-an-image");
  await writeFile(outsidePath, "outside");
  await symlink(outsidePath, join(workspace, "escaped.png"));
  const saved = [];
  const attachments = {
    async saveImage(input) {
      saved.push(input);
      return { attachmentId: "att-1", mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 };
    },
  };

  const ref = await importCodexImage(imagePath, [workspace], attachments);
  assert.equal(ref.attachmentId, "att-1");
  assert.equal(saved[0].mediaType, "image/jpeg");
  assert.equal(saved[0].name, "result.png");
  assert.equal(detectImageMediaType(saved[0].data), "image/jpeg");
  await importCodexGeneratedImage({
    id: "generated",
    result: `data:image/png;base64,${jpeg.toString("base64")}`,
  }, [workspace], attachments);
  assert.equal(saved[1].mediaType, "image/jpeg");
  assert.equal(saved[1].name, "codex-generated.jpg");
  const unpaddedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  await importCodexGeneratedImage({
    id: "generated-unpadded",
    result: unpaddedJpeg.toString("base64").replace(/=+$/, ""),
  }, [workspace], attachments);
  assert.equal(saved[2].mediaType, "image/jpeg");
  assert.equal(saved[2].name, "codex-generated-unpadded.jpg");
  await assert.rejects(importCodexImage(textPath, [workspace], attachments), /unsupported or malformed Codex image data/);
  await assert.rejects(allowedRealPath(outsidePath, [workspace]), /outside the Codex workspace/);
  await assert.rejects(allowedRealPath(join(workspace, "escaped.png"), [workspace]), /outside the Codex workspace/);
});

test("Codex image media types are derived from supported byte signatures", () => {
  const samples = [
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png"],
    [Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg"],
    [Buffer.from("GIF89a", "ascii"), "image/gif"],
    [Buffer.from("RIFF0000WEBP", "ascii"), "image/webp"],
    [Buffer.from("not-an-image", "ascii"), null],
  ];

  for (const [data, expected] of samples) assert.equal(detectImageMediaType(data), expected);
});

test("completed imageView outside the workspace becomes one durable attachment", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-viewed-image-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  const imagePath = join(directory, "viewed.png");
  const data = pngFixture("VIEWED_OUTSIDE_WORKSPACE");
  await writeFile(imagePath, data);
  const saved = [];
  const runtime = new McpImageRuntime({ type: "imageView", id: "viewed-outside", path: imagePath });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), attachments: {
    async saveImage(input) {
      saved.push(input);
      return { attachmentId: "viewed-attachment", mediaType: input.mediaType, bytes: input.data.length, name: input.name };
    },
  } });
  const agent = fakeAgent({ cwd: workspace });
  adapter.attachAgent(agent);
  const chunks = await collect(adapter.stream({
    provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "View the image" }] }],
  }));
  assert.equal(saved.length, 1, "completion snapshot must not duplicate the viewed image");
  assert.deepEqual(Buffer.from(saved[0].data), data);
  const blocks = chunks.filter(chunk => chunk.type === "block-end");
  assert.deepEqual(blocks.map(chunk => chunk.block.type), ["image", "text"]);
  assert.equal(blocks[0].block.attachment.attachmentId, "viewed-attachment");
  assert.equal(blocks[0].block.attachment.mediaType, "image/png");
  assert.equal(chunks.at(-1).type, "finish");
});

test("unreadable viewed images preserve the final answer and never become attachments", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-invalid-viewed-image-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const invalid = join(directory, "invalid.png");
  await writeFile(invalid, "not image bytes");
  for (const imagePath of [invalid, join(directory, "missing.png")]) {
    const saved = [];
    const runtime = new McpImageRuntime({ type: "imageView", id: "invalid-viewed", path: imagePath });
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), attachments: {
      async saveImage(input) { saved.push(input); },
    } });
    const agent = fakeAgent();
    adapter.attachAgent(agent);
    const chunks = await collect(adapter.stream({
      provider: "relay-codex", model: "codex-test", sessionId: agent.id,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "View" }] }],
    }));
    assert.equal(saved.length, 0);
    const blocks = chunks.filter(chunk => chunk.type === "block-end");
    assert.deepEqual(blocks.map(chunk => chunk.block.type), ["text", "text"]);
    assert.match(blocks[0].block.text, /^Image preview unavailable:/);
    assert.equal(blocks[1].block.text, "MCP_IMAGE_SEEN");
    assert.equal(chunks.at(-1).type, "finish");
  }
});

test("generated-image completion becomes one durable image before the final answer", async () => {
  const jpeg = await readFile(new URL("../docs/images/dsh-new-session-backends.jpg", import.meta.url));
  const saved = [];
  const runtime = new McpImageRuntime({
    type: "imageGeneration", id: "generated-image-delivery", status: "completed", result: jpeg.toString("base64"),
  });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), attachments: {
    async saveImage(input) {
      saved.push(input);
      return { attachmentId: "generated-delivery", mediaType: input.mediaType, bytes: input.data.length, name: input.name };
    },
  } });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const chunks = await collect(adapter.stream({
    provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Generate an image" }] }],
  }));
  assert.equal(saved.length, 1, "completion snapshot must not duplicate a delivered image");
  assert.deepEqual(Buffer.from(saved[0].data), jpeg);
  const blocks = chunks.filter(chunk => chunk.type === "block-end");
  assert.deepEqual(blocks.map(chunk => chunk.block.type), ["image", "text"]);
  assert.equal(blocks[0].block.attachment.attachmentId, "generated-delivery");
  assert.equal(chunks.at(-1).replayState.response.codexPresentation.blocks.at(-1).phase, "final_answer");
  assert.equal(agent.appended.some(event => event.type === "relay-codex/activity"), false);
  assert.equal(activityEvents(agent).at(-1).data.activity.type, "imageGeneration");
});

test("completed MCP image results reach DSH attachments in exact content order", async () => {
  const first = pngFixture("MCP_IMAGE_FIRST_9914");
  const second = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from("MCP_IMAGE_SECOND_9914")]);
  const runtime = new McpImageRuntime({
    type: "mcpToolCall",
    id: "mcp-result-9914",
    server: "relay_results_9914",
    tool: "result_image_9914",
    status: "completed",
    result: {
      content: [
        { type: "text", text: "MCP_IMAGE_META_9914" },
        { type: "image", mimeType: "image/png", data: first.toString("base64") },
        { type: "resource", resource: { uri: "fixture://ignored" } },
        { type: "image", mimeType: "image/gif", data: second.toString("base64") },
      ],
      structuredContent: { type: "image", data: "must-not-be-projected" },
      _meta: null,
    },
    error: null,
  });
  const saved = [];
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    attachments: {
      async saveImage(input) {
        saved.push(input);
        return {
          attachmentId: `mcp-att-${saved.length}`,
          mediaType: input.mediaType,
          bytes: input.data.length,
          name: input.name,
        };
      },
    },
  });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "show MCP image" }] }],
  }));

  assert.equal(saved.length, 2);
  assert.deepEqual(saved.map(entry => entry.mediaType), ["image/png", "image/gif"]);
  assert.deepEqual(saved.map(entry => Buffer.from(entry.data)), [first, second]);
  assert.deepEqual(saved.map(entry => entry.name), [
    "codex-mcp-mcp-result-9914-2.png",
    "codex-mcp-mcp-result-9914-4.gif",
  ]);
  assert.deepEqual(chunks.filter(chunk => chunk.block?.type === "image").map(chunk => chunk.block.attachment.attachmentId), [
    "mcp-att-1",
    "mcp-att-2",
  ]);
  assert.equal(chunks.some(chunk => JSON.stringify(chunk).includes("must-not-be-projected")), false);
  assert.equal(chunks.find(chunk => chunk.block?.text === "MCP_IMAGE_SEEN")?.block.text, "MCP_IMAGE_SEEN");
  assert.equal(chunks.at(-1).reason.kind, "stop");
});

test("malformed or rejected MCP images become sanitized placeholders without failing the Turn", async () => {
  const png = pngFixture("MCP_IMAGE_FAILURE_9914");
  const warnings = [];
  const runtime = new McpImageRuntime({
    type: "mcpToolCall",
    id: "mcp-result-bad/identifier",
    server: "relay_results_9914",
    tool: "result_image_9914",
    status: "completed",
    result: {
      content: [
        { type: "image", mimeType: "image/png", data: "not base64" },
        { type: "image", mimeType: "image/bmp", data: png.toString("base64") },
        { type: "image", mimeType: "image/jpeg", data: png.toString("base64") },
        { type: "image", mimeType: "image/png", data: png.toString("base64") },
      ],
      structuredContent: null,
      _meta: null,
    },
    error: null,
  });
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    logger: { warn(message, details) { warnings.push({ message, details }); } },
    attachments: { async saveImage() { throw new Error("storage failed at /private/customer/image.png"); } },
  });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "show malformed MCP images" }] }],
  }));

  assert.equal(chunks.filter(chunk => chunk.block?.text?.startsWith("MCP image preview unavailable")).length, 4);
  assert.equal(chunks.find(chunk => chunk.block?.text === "MCP_IMAGE_SEEN")?.block.text, "MCP_IMAGE_SEEN");
  assert.equal(chunks.at(-1).reason.kind, "stop");
  assert.deepEqual(warnings.map(entry => entry.details.reason), [
    "IMAGE_BASE64_INVALID",
    "IMAGE_DATA_INVALID",
    "IMAGE_TYPE_MISMATCH",
    "IMAGE_ATTACHMENT_REJECTED",
  ]);
  assert.equal(JSON.stringify({ chunks, warnings }).includes("/private/customer/image.png"), false);
});

test("MCP image decoding rejects oversized payloads before attachment storage", async () => {
  const oversized = Buffer.alloc(25 * 1024 * 1024 + 1).toString("base64");
  let saves = 0;
  await assert.rejects(importCodexMcpImage({
    type: "image",
    mimeType: "image/png",
    data: oversized,
  }, "oversized", 0, {
    async saveImage() { saves += 1; },
  }), /invalid size/);
  assert.equal(saves, 0);
});

test("failed MCP tool results never synthesize image blocks", async () => {
  const runtime = new McpImageRuntime({
    type: "mcpToolCall",
    id: "mcp-result-failed",
    server: "relay_results_9914",
    tool: "result_image_9914",
    status: "failed",
    result: {
      content: [{ type: "image", mimeType: "image/png", data: pngFixture("IGNORED").toString("base64") }],
      structuredContent: null,
      _meta: null,
    },
    error: { message: "fixture failure" },
  });
  let saves = 0;
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    attachments: { async saveImage() { saves += 1; } },
  });
  const agent = fakeAgent();
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "failed MCP" }] }],
  }));

  assert.equal(saves, 0);
  assert.equal(chunks.some(chunk => chunk.block?.type === "image"), false);
  assert.equal(chunks.find(chunk => chunk.block?.text === "MCP_IMAGE_SEEN")?.block.text, "MCP_IMAGE_SEEN");
  assert.equal(chunks.at(-1).reason.kind, "stop");
});

test("the original JPEG-as-.png Session history replays without failing the DSH turn", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-history-image-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const imagePath = join(directory, "completed-clean.png");
  const jpeg = await readFile(new URL("../docs/images/dsh-new-session-backends.jpg", import.meta.url));
  await writeFile(imagePath, jpeg);

  assert.equal(imagePath.endsWith(".png"), true);
  assert.equal(detectImageMediaType(jpeg), "image/jpeg");

  const runtime = new ImageHistoryRuntime(imagePath);
  const warnings = [];
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    logger: { warn(message, details) { warnings.push({ message, details }); } },
    attachments: {
      async saveImage(input) {
        assert.equal(input.mediaType, "image/jpeg");
        return {
          attachmentId: "sha256:history-image",
          mediaType: input.mediaType,
          bytes: input.data.length,
          width: 1,
          height: 1,
          name: input.name,
        };
      },
    },
  });
  const agent = fakeAgent({ id: "session-6f78fa6a-bc1d-4be9-b15b-264d5f743c05" });
  agent.session.header.cwd = directory;
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }],
  }));

  assert.equal(chunks.find(chunk => chunk.block?.type === "image")?.block.attachment.mediaType, "image/jpeg");
  assert.equal(chunks.find(chunk => chunk.block?.type === "text")?.block.text, "done after image");
  assert.equal(chunks.at(-1).reason.kind, "stop");
  assert.deepEqual(warnings, []);
});

test("an invalid Codex image becomes a placeholder without failing the DSH turn", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-invalid-image-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const imagePath = join(directory, "broken.png");
  await writeFile(imagePath, "not an image");

  const warnings = [];
  const runtime = new ImageHistoryRuntime(imagePath);
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    logger: { warn(message, details) { warnings.push({ message, details }); } },
    attachments: { async saveImage() { throw new Error("invalid image reached attachment storage"); } },
  });
  const agent = fakeAgent();
  agent.session.header.cwd = directory;
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }],
  }));

  assert.match(chunks.find(chunk => chunk.block?.text?.startsWith("Image preview unavailable"))?.block.text ?? "", /broken\.png/);
  assert.equal(chunks.find(chunk => chunk.block?.text === "done after image")?.block.text, "done after image");
  assert.equal(chunks.at(-1).reason.kind, "stop");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].details.itemId, "image-history-1");
  assert.equal(warnings[0].details.reason, "IMAGE_DATA_INVALID");
  assert.equal("error" in warnings[0].details, false);
});

test("a DSH image storage rejection is sanitized and does not fail the turn", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-rejected-image-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const imagePath = join(directory, "rejected.png");
  const jpeg = await readFile(new URL("../docs/images/dsh-new-session-backends.jpg", import.meta.url));
  await writeFile(imagePath, jpeg);

  const warnings = [];
  const runtime = new ImageHistoryRuntime(imagePath);
  const adapter = new CodexDshAdapter({
    runtime,
    ready: Promise.resolve(),
    logger: { warn(message, details) { warnings.push({ message, details }); } },
    attachments: { async saveImage() { throw new Error("decode failed at /private/customer/path"); } },
  });
  const agent = fakeAgent();
  agent.session.header.cwd = directory;
  adapter.attachAgent(agent);

  const chunks = await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }],
  }));

  const serialized = JSON.stringify({ chunks, warnings });
  assert.equal(serialized.includes("/private/customer/path"), false);
  assert.match(chunks.find(chunk => chunk.block?.text?.startsWith("Image preview unavailable"))?.block.text ?? "", /rejected\.png/);
  assert.equal(chunks.find(chunk => chunk.block?.text === "done after image")?.block.text, "done after image");
  assert.equal(chunks.at(-1).reason.kind, "stop");
  assert.equal(warnings[0].details.reason, "IMAGE_ATTACHMENT_REJECTED");
});

test("Codex interactions use DSH approval and question services without Relay Event tools", async () => {
  const agent = fakeAgent();
  const adapterRuntime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime: adapterRuntime, ready: Promise.resolve() });
  adapter.attachAgent(agent);
  assert.equal(await adapter.ensureThread(agent.id), "thread-1");
  const calls = { approvals: [], questions: [] };
  const ctx = {
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request(input) { calls.approvals.push(input); return "allowed-once"; } },
    userQuestions: {
      async ask(input) {
        calls.questions.push(input);
        return { answers: [{ id: "choice", selected: ["Continue"], custom: "with tests" }] };
      },
    },
  };
  const runtime = new InteractionRuntime();

  await handleCodexServerRequest(ctx, {
    adapter, runtime,
    request: request("wait-1", "item/tool/call", { tool: "relay_wait_for_event", arguments: { event_type: "build.ready", description: "Continue release" } }),
  });
  assert.equal(runtime.dynamic.at(-1).success, false);
  assert.match(runtime.dynamic.at(-1).text, /Unknown Codex app tool relay_wait_for_event/);

  await handleCodexServerRequest(ctx, {
    adapter, runtime,
    request: request("approval-1", "item/commandExecution/requestApproval", {
      itemId: "item-approval", command: "git status",
    }),
  });
  assert.equal(calls.approvals[0].agent, agent);
  assert.equal(runtime.resolved.at(-1).response.action, "accept");

  await handleCodexServerRequest(ctx, {
    adapter, runtime,
    request: request("question-1", "item/tool/requestUserInput", {
      questions: [{ id: "choice", header: "Action", question: "Continue?", options: [{ label: "Continue" }] }],
    }),
  });
  assert.deepEqual(runtime.resolved.at(-1).response.answers, { choice: ["Continue", "with tests"] });
});

test("modern and legacy approval identities share the same fail-closed ownership boundary", async () => {
  const agent = fakeAgent();
  const adapterRuntime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime: adapterRuntime, ready: Promise.resolve() });
  adapter.attachAgent(agent);
  assert.equal(await adapter.ensureThread(agent.id), "thread-1");

  for (const [index, outcome] of ["rejected", "cancelled", "unavailable"].entries()) {
    const runtime = new InteractionRuntime();
    await handleCodexServerRequest({
      agents: { get: id => id === agent.id ? agent : null },
      approval: { async request() { return outcome; } },
      userQuestions: { async ask() { throw new Error("unexpected question"); } },
    }, {
      adapter,
      runtime,
      request: request(`decline-${index}`, "item/commandExecution/requestApproval", {
        turnId: `turn-${index}`,
        itemId: `item-${index}`,
        command: "git status",
      }),
    });
    assert.deepEqual(runtime.resolved, [{
      id: `decline-${index}`,
      response: { action: "decline" },
    }]);
    assert.equal(runtime.rejected.length, 0);
  }

  const legacyRuntime = new InteractionRuntime();
  await handleCodexServerRequest({
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request() { return "allowed-once"; } },
    userQuestions: { async ask() { throw new Error("unexpected question"); } },
  }, {
    adapter,
    runtime: legacyRuntime,
    request: {
      id: "legacy-approval",
      method: "execCommandApproval",
      params: {
        conversationId: "thread-1",
        callId: "legacy-call",
        command: ["git", "status"],
      },
    },
  });
  assert.deepEqual(legacyRuntime.resolved, [{
    id: "legacy-approval",
    response: { action: "accept" },
  }]);

  const missingOwnerRuntime = new InteractionRuntime();
  let approvalCalls = 0;
  await handleCodexServerRequest({
    agents: { get() { return null; } },
    approval: { async request() { approvalCalls += 1; return "allowed-once"; } },
    userQuestions: { async ask() { throw new Error("unexpected question"); } },
  }, {
    adapter,
    runtime: missingOwnerRuntime,
    request: request("unowned-approval", "item/commandExecution/requestApproval", {
      threadId: "unowned-thread",
      turnId: "unowned-turn",
      itemId: "unowned-item",
      command: "git status",
    }),
  });
  assert.equal(approvalCalls, 0);
  assert.equal(missingOwnerRuntime.resolved.length, 0);
  assert.match(missingOwnerRuntime.rejected[0].error.message, /no owning live DSH Session/);
});

test("disconnect/reconnect stale approval replay fails closed when its Session binding changes", async () => {
  const agent = fakeAgent({ id: "dsh-approval-child" });
  const adapterRuntime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime: adapterRuntime, ready: Promise.resolve() });
  adapter.attachAgent(agent);
  assert.equal(await adapter.ensureThread(agent.id), "thread-1");
  let releaseApproval;
  const approvalStarted = Promise.withResolvers();
  const runtime = new InteractionRuntime();
  const pending = handleCodexServerRequest({
    agents: { get: id => id === agent.id ? agent : null },
    approval: {
      request() {
        approvalStarted.resolve();
        return new Promise(resolve => { releaseApproval = resolve; });
      },
    },
    userQuestions: { async ask() { throw new Error("unexpected question"); } },
  }, {
    adapter,
    runtime,
    request: request("approval-stale", "item/commandExecution/requestApproval", {
      turnId: "turn-original",
      itemId: "item-original",
      command: "git status",
    }),
  });

  await approvalStarted.promise;
  // A browser disconnect leaves the Host-side approval pending. Reconnection
  // may replay that same request, but a changed owner/binding makes it stale.
  adapter.detachAgent(agent.id);
  releaseApproval("allowed-once");
  await pending;

  assert.equal(runtime.resolved.length, 0);
  assert.equal(runtime.rejected.length, 1);
  assert.equal(runtime.rejected[0].error.code, "CODEX_STALE_APPROVAL");
  assert.match(runtime.rejected[0].error.message, /thread thread-1/);
  assert.match(runtime.rejected[0].error.message, /turn turn-original/);
  assert.match(runtime.rejected[0].error.message, /item item-original/);
  assert.match(runtime.rejected[0].error.message, /rejected without being sent to Codex/);
});

test("Codex exposes and executes only the generic DSH tools assembled for the turn", async () => {
  const calls = [];
  const runtime = new FakeRuntime();
  const agent = fakeAgent({
    tools: {
      async execute(input) {
        calls.push(input);
        return { isError: false, value: { echoed: input.arguments.value }, content: [{ type: "text", text: `echo:${input.arguments.value}` }] };
      },
    },
  });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.attachAgent(agent);

  await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "use the probe" }] }],
    tools: [{
      name: "cross_plugin_probe",
      description: "Probe a separately installed DSH plugin.",
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    }],
  }));

  const dshNamespace = runtime.createdConfig.dynamicTools.find(tool => tool.type === "namespace" && tool.name === "dsh");
  assert.deepEqual(dshNamespace.tools, [{
    type: "function",
    name: "cross_plugin_probe",
    description: "Probe a separately installed DSH plugin.",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
  }]);

  const interactions = new InteractionRuntime();
  await handleCodexServerRequest({
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request() { throw new Error("unexpected approval"); } },
    userQuestions: { async ask() { throw new Error("unexpected question"); } },
  }, {
    adapter,
    runtime: interactions,
    request: request("probe-1", "item/dynamicTool/call", {
      namespace: "dsh",
      name: "cross_plugin_probe",
      arguments: JSON.stringify({ value: "ok" }),
    }),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, agent);
  assert.deepEqual(calls[0].arguments, { value: "ok" });
  assert.equal(interactions.dynamic.at(-1).success, true);
  assert.equal(interactions.dynamic.at(-1).text, "echo:ok");

  await handleCodexServerRequest({
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request() { throw new Error("unexpected approval"); } },
    userQuestions: { async ask() { throw new Error("unexpected question"); } },
  }, {
    adapter,
    runtime: interactions,
    request: request("hidden-1", "item/dynamicTool/call", {
      namespace: "dsh",
      name: "not_in_this_turn",
      arguments: "{}",
    }),
  });
  assert.equal(calls.length, 1);
  assert.equal(interactions.dynamic.at(-1).success, false);
  assert.match(interactions.dynamic.at(-1).text, /not available for this DSH turn/);
});

test("Codex aliases reserved DSH MCP tool names and routes calls to the original tool", async () => {
  const calls = [];
  const runtime = new FakeRuntime();
  const agent = fakeAgent({
    tools: {
      async execute(input) {
        calls.push(input);
        return { isError: false, content: [{ type: "text", text: "MCP_ALIAS_OK_001" }] };
      },
    },
  });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.attachAgent(agent);
  const originalName = "mcp__scholar-search__batch_get_papers";

  await collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "use the MCP tool" }] }],
    tools: [{
      name: originalName,
      description: "Return a deterministic MCP marker.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    }],
  }));

  const dshNamespace = runtime.createdConfig.dynamicTools.find(tool => tool.type === "namespace" && tool.name === "dsh");
  const alias = dshNamespace.tools[0].name;
  assert.match(alias, /^relay_mcp__/);
  assert.notEqual(alias, originalName);

  const interactions = new InteractionRuntime();
  for (const [id, method] of [["mcp-alias-1", "item/dynamicTool/call"], ["mcp-alias-2", "item/tool/call"]]) {
    await handleCodexServerRequest({ agents: { get: id => id === agent.id ? agent : null } }, {
      adapter,
      runtime: interactions,
      request: request(id, method, {
        namespace: "dsh",
        name: alias,
        arguments: {},
      }),
    });
  }

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.name), [originalName, originalName]);
  assert.deepEqual(interactions.dynamic.map(result => result.success), [true, true]);
  assert.deepEqual(interactions.dynamic.map(result => result.text), ["MCP_ALIAS_OK_001", "MCP_ALIAS_OK_001"]);
});

test("refreshing a DSH MCP tool replaces its alias mapping without replacing the Codex Thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const base = {
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }],
  };
  const originalName = "mcp__scholar-search__batch_get_papers";

  await collect(adapter.stream(base));
  await collect(adapter.stream({ ...base, tools: [{
    name: originalName,
    description: "A reserved MCP tool installed after the Thread was created.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }] }));

  const alias = runtime.sessions.get("thread-1").dynamicTools.find(tool => tool.name === "dsh").tools[0].name;
  assert.equal(runtime.created, 1);
  assert.equal(runtime.resumed, 1);
  assert.equal(adapter.dshToolName(agent.id, alias), originalName);
  assert.match(alias, /^relay_mcp__/);
});

test("a failed DSH MCP tool refresh preserves the previous Thread mapping", async () => {
  const runtime = new FailingResumeRuntime();
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const originalName = "mcp__scholar-search__batch_get_papers";
  const base = {
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "continue" }] }],
  };

  await collect(adapter.stream({ ...base, tools: [{
    name: originalName,
    description: "The original MCP tool.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }] }));
  const oldAlias = runtime.createdConfig.dynamicTools.find(tool => tool.name === "dsh").tools[0].name;

  await assert.rejects(collect(adapter.stream({ ...base, tools: [{
    name: "mcp__other-server__new_tool",
    description: "A replacement MCP tool.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }] })), /thread already has an active writer/);

  assert.equal(adapter.dshToolName(agent.id, oldAlias), originalName);
  assert.equal(adapter.dshToolName(agent.id, "relay_mcp__new_tool"), undefined);
});

test("subagent activity routes descendant interactions only while the owning root Turn is live", async () => {
  const calls = [];
  const runtime = new SubagentActivityRuntime();
  const agent = fakeAgent({
    tools: {
      async execute(input) {
        calls.push(input);
        return {
          isError: false,
          content: [{ type: "text", text: "CHILD_ORACLE_6842_ZKPT" }],
        };
      },
    },
  });
  const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve() });
  adapter.attachAgent(agent);
  const stream = collect(adapter.stream({
    provider: "relay-codex",
    model: "codex-test",
    sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "delegate" }] }],
    tools: [{
      name: "read",
      description: "Read a UTF-8 text file.",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string" } },
        required: ["file_path"],
        additionalProperties: false,
      },
    }],
  }));
  await runtime.activityObserved.promise;
  assert.deepEqual(adapter.interactionBindingForThread("thread-child"), {
    sessionId: agent.id,
    rootThreadId: "thread-1",
    requestThreadId: "thread-child",
  });
  assert.deepEqual(adapter.interactionBindingForThread("thread-grandchild"), {
    sessionId: agent.id,
    rootThreadId: "thread-1",
    requestThreadId: "thread-grandchild",
  });
  const interactions = new InteractionRuntime();
  const approvalCalls = [];
  const questionCalls = [];
  const ctx = {
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request(input) { approvalCalls.push(input); return "allowed-once"; } },
    userQuestions: {
      async ask(input) {
        questionCalls.push(input);
        return { answers: [{ id: "choice", selected: ["Continue"] }] };
      },
    },
  };

  for (const [id, threadId] of [["child-read", "thread-child"], ["nested-read", "thread-grandchild"]]) {
    await handleCodexServerRequest(ctx, {
      adapter,
      runtime: interactions,
      request: request(id, "item/dynamicTool/call", {
        threadId,
        namespace: "dsh",
        name: "read",
        arguments: { file_path: "subagent-fixture/child-oracle.txt" },
      }),
    });
  }

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.arguments), [
    { file_path: "subagent-fixture/child-oracle.txt" },
    { file_path: "subagent-fixture/child-oracle.txt" },
  ]);
  assert.ok(calls.every(call => call.agent === agent));
  assert.deepEqual(interactions.dynamic, [
    { id: "child-read", success: true, text: "CHILD_ORACLE_6842_ZKPT" },
    { id: "nested-read", success: true, text: "CHILD_ORACLE_6842_ZKPT" },
  ]);

  await handleCodexServerRequest(ctx, {
    adapter,
    runtime: interactions,
    request: request("child-approval", "item/commandExecution/requestApproval", {
      threadId: "thread-child",
      itemId: "child-command",
      command: "printf child",
    }),
  });
  await handleCodexServerRequest(ctx, {
    adapter,
    runtime: interactions,
    request: request("child-question", "item/tool/requestUserInput", {
      threadId: "thread-grandchild",
      questions: [{ id: "choice", header: "Action", question: "Continue?" }],
    }),
  });
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].agent, agent);
  assert.equal(questionCalls.length, 1);
  assert.equal(questionCalls[0].agent, agent);
  assert.deepEqual(interactions.resolved, [
    { id: "child-approval", response: { action: "accept" } },
    { id: "child-question", response: { answers: { choice: ["Continue"] } } },
  ]);

  assert.equal(adapter.observeSubagentActivity(notification("item/started", "thread-1", "turn-1", {
    item: {
      type: "subAgentActivity",
      id: "duplicate-child",
      agentThreadId: "thread-child",
      kind: "started",
    },
  })), true);
  assert.equal(adapter.observeSubagentActivity(notification("item/started", "thread-1", "turn-1", {
    item: {
      type: "subAgentActivity",
      id: "conflicting-grandchild",
      agentThreadId: "thread-grandchild",
      kind: "started",
    },
  })), false);
  await handleCodexServerRequest(ctx, {
    adapter,
    runtime: interactions,
    request: request("reject-conflicting-grandchild", "item/dynamicTool/call", {
      threadId: "thread-grandchild",
      namespace: "dsh",
      name: "read",
      arguments: { file_path: "subagent-fixture/child-oracle.txt" },
    }),
  });
  assert.equal(calls.length, 2);
  assert.match(interactions.rejected.at(-1).error.message, /no owning live DSH Session/);

  for (const [threadId, sessionId, parentThreadId] of [
    ["unbound-child", "unbound-root", "unbound-root"],
    ["orphan-child", "thread-1", null],
    ["cyclic-child", "thread-1", "cyclic-child"],
    ["cross-parent", "different-root", "thread-1"],
    ["cross-child", "thread-1", "cross-parent"],
  ]) {
    runtime.sessions.set(threadId, { id: threadId, sessionId, parentThreadId });
    await handleCodexServerRequest(ctx, {
      adapter,
      runtime: interactions,
      request: request(`reject-${threadId}`, "item/dynamicTool/call", {
        threadId,
        namespace: "dsh",
        name: "read",
        arguments: { file_path: "subagent-fixture/child-oracle.txt" },
      }),
    });
  }

  assert.equal(calls.length, 2);
  assert.equal(interactions.rejected.length, 6);
  assert.ok(interactions.rejected.every(entry => /no owning live DSH Session/.test(entry.error.message)));

  const approvalStarted = Promise.withResolvers();
  let releaseApproval;
  const stale = handleCodexServerRequest({
    ...ctx,
    approval: {
      request() {
        approvalStarted.resolve();
        return new Promise(resolve => { releaseApproval = resolve; });
      },
    },
  }, {
    adapter,
    runtime: interactions,
    request: request("stale-child-approval", "item/commandExecution/requestApproval", {
      threadId: "thread-child",
      itemId: "stale-child-command",
      command: "printf stale",
    }),
  });
  await approvalStarted.promise;
  adapter.releaseSubagentBindings(agent.id, "thread-1");
  releaseApproval("allowed-once");
  await stale;

  assert.equal(interactions.resolved.some(entry => entry.id === "stale-child-approval"), false);
  assert.equal(interactions.rejected.at(-1).error.code, "CODEX_STALE_APPROVAL");

  assert.equal(adapter.observeSubagentActivity(notification("item/started", "thread-1", "turn-1", {
    item: {
      type: "subAgentActivity",
      id: "restore-child",
      agentThreadId: "thread-child",
      kind: "started",
    },
  })), true);
  const otherAgent = fakeAgent({ id: "dsh-2" });
  adapter.attachAgent(otherAgent);
  adapter.bindImportedThread(otherAgent.id, "thread-other", { cwd: otherAgent.session.header.cwd });
  adapter.activeRootTurns.set("thread-other", 1);
  assert.equal(adapter.observeSubagentActivity(notification("item/started", "thread-other", "turn-other", {
    item: {
      type: "subAgentActivity",
      id: "cross-session-child",
      agentThreadId: "thread-child",
      kind: "started",
    },
  })), false);
  await handleCodexServerRequest(ctx, {
    adapter,
    runtime: interactions,
    request: request("reject-cross-session-observation", "item/dynamicTool/call", {
      threadId: "thread-child",
      namespace: "dsh",
      name: "read",
      arguments: { file_path: "subagent-fixture/child-oracle.txt" },
    }),
  });
  assert.equal(calls.length, 2);
  assert.match(interactions.rejected.at(-1).error.message, /no owning live DSH Session/);
  adapter.activeRootTurns.delete("thread-other");
  adapter.detachAgent(otherAgent.id);

  runtime.finishTurn.resolve();
  await stream;
  assert.equal(adapter.activeRootTurns.has("thread-1"), false);
  await handleCodexServerRequest(ctx, {
    adapter,
    runtime: interactions,
    request: request("after-root-turn", "item/dynamicTool/call", {
      threadId: "thread-child",
      namespace: "dsh",
      name: "read",
      arguments: { file_path: "subagent-fixture/child-oracle.txt" },
    }),
  });
  assert.equal(calls.length, 2);
  assert.match(interactions.rejected.at(-1).error.message, /no owning live DSH Session/);
});

test("cancelled DSH dynamic tools receive the turn signal and cannot send a late success", async () => {
  const adapterRuntime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime: adapterRuntime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  await adapter.ensureThread(agent.id);
  adapter.dshToolNames.set(agent.id, new Map([["wait_fixture", "wait_fixture"]]));
  const controller = new AbortController();
  adapter.activeTurnSignals.set("thread-1", controller.signal);
  const started = Promise.withResolvers();
  agent.ctx = { tools: { execute: async ({ signal }) => {
    assert.equal(signal, controller.signal);
    started.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return { content: [{ type: "text", text: "late result" }] };
  } } };
  const runtime = new InteractionRuntime();
  const pending = handleCodexServerRequest({ agents: { get: () => agent } }, {
    adapter, runtime, request: request("cancelled-tool", "item/dynamicTool/call", {
      namespace: "dsh", name: "wait_fixture", arguments: {},
    }),
  });
  await started.promise;
  controller.abort();
  await pending;
  assert.equal(runtime.dynamic.length, 0);
  assert.equal(runtime.rejected.length, 1);
});

test("a late question answer cannot be delivered after its DSH session is detached", async () => {
  const adapterRuntime = new FakeRuntime();
  const adapter = new CodexDshAdapter({ runtime: adapterRuntime, ready: Promise.resolve() });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  await adapter.ensureThread(agent.id);
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const runtime = new InteractionRuntime();
  const pending = handleCodexServerRequest({
    agents: { get: () => agent },
    userQuestions: { ask() { asked.resolve(); return answer.promise; } },
  }, {
    adapter, runtime, request: request("stale-question", "item/tool/requestUserInput", {
      questions: [{ id: "q", header: "Choice", question: "Continue?" }],
    }),
  });
  await asked.promise;
  adapter.detachAgent(agent.id);
  answer.resolve({ answers: [{ id: "q", selected: ["yes"] }] });
  await pending;
  assert.equal(runtime.resolved.length, 0);
  assert.match(runtime.rejected[0].error.message, /stale/);
});

test("Relay exposes only the executable Codex app workspace dependency tool", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-runtime-"));
  const previousRuntimeRoot = process.env.CODEX_PRIMARY_RUNTIME_ROOT;
  process.env.CODEX_PRIMARY_RUNTIME_ROOT = directory;
  context.after(async () => {
    if (previousRuntimeRoot === undefined) delete process.env.CODEX_PRIMARY_RUNTIME_ROOT;
    else process.env.CODEX_PRIMARY_RUNTIME_ROOT = previousRuntimeRoot;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, "runtime.json"), JSON.stringify({ bundleVersion: "99.test" }));

  const codexAppNamespace = CODEX_APP_DYNAMIC_TOOLS.find(tool => tool.type === "namespace" && tool.name === "codex_app");
  assert.deepEqual(codexAppNamespace.tools.map(tool => tool.name), ["load_workspace_dependencies"]);

  const agent = fakeAgent();
  const adapter = { dshSessionForInteractionThread: threadId => threadId === "thread-1" ? agent.id : null };
  const ctx = {
    agents: { get: id => id === agent.id ? agent : null },
    approval: { async request() { throw new Error("unexpected approval"); } },
    userQuestions: { async ask() { throw new Error("unexpected question"); } },
  };
  const runtime = new InteractionRuntime();

  await handleCodexServerRequest(ctx, {
    adapter,
    runtime,
    request: request("deps-1", "item/dynamicTool/call", {
      namespace: "codex_app",
      name: "load_workspace_dependencies",
      arguments: "{}",
    }),
  });
  assert.equal(runtime.dynamic.at(-1).success, false);
  assert.match(runtime.dynamic.at(-1).text, /No bundled Node.js or Python runtime/);
  for (const relative of ["node/bin/node", "python/bin/python3"]) {
    const path = join(directory, "dependencies", relative);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "fixture", { mode: 0o755 });
  }
  await handleCodexServerRequest(ctx, {
    adapter, runtime,
    request: request("deps-2", "item/dynamicTool/call", {
      namespace: "codex_app", name: "load_workspace_dependencies", arguments: "{}",
    }),
  });
  assert.equal(runtime.dynamic.at(-1).success, true);
  assert.match(runtime.dynamic.at(-1).text, /Bundle version: `99\.test`/);
  assert.match(runtime.dynamic.at(-1).text, /Node\.js executable: `.*dependencies\/node\/bin\/node`/);
  assert.match(runtime.dynamic.at(-1).text, /Python executable: `.*dependencies\/python\/bin\/python3`/);
  assert.doesNotMatch(runtime.dynamic.at(-1).text, /pnpm executable|Node.js packages/);

  await handleCodexServerRequest(ctx, {
    adapter,
    runtime,
    request: request("terminal-1", "item/dynamicTool/call", {
      namespace: "codex_app",
      name: "read_thread_terminal",
      arguments: "{}",
    }),
  });
  assert.equal(runtime.dynamic.at(-1).success, false);
  assert.match(runtime.dynamic.at(-1).text, /Unsupported Codex app tool read_thread_terminal/);
});

class FakeRuntime extends EventEmitter {
  constructor() {
    super();
    this.models = [{
      id: "codex-test", displayName: "Codex Test", isDefault: true, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
    }];
    this.sessions = new Map();
    this.sent = [];
    this.created = 0;
    this.resumed = 0;
    this.createdConfigs = [];
    this.forked = [];
    this.forkSequence = 0;
    this.forkError = null;
    this.released = [];
  }

  async createSession(config) {
    await new Promise(resolve => setTimeout(resolve, 2));
    this.createdConfig = config;
    this.createdConfigs.push(structuredClone(config));
    const session = { id: `thread-${++this.created}`, turns: [], ...config };
    this.sessions.set(session.id, session);
    return session;
  }

  async resumeSession(threadId, config) {
    this.resumed += 1;
    this.sessions.set(threadId, { id: threadId, turns: [], ...config });
    return this.sessions.get(threadId);
  }

  async applyTrustedPolicy(threadId, text) {
    this.policyUpdates ??= [];
    this.policyUpdates.push({ threadId, text });
  }

  async forkSession(threadId, config) {
    if (this.forkError) throw this.forkError;
    this.forked.push({ threadId, config: structuredClone(config) });
    const session = { id: `thread-fork-${++this.forkSequence}`, turns: [], ...config };
    this.sessions.set(session.id, session);
    return session;
  }

  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-1";
    const answerText = message.text.includes("Generate the session title") ? "项目文件查询" : "done";
    queueMicrotask(() => {
      this.emit("activity", notification("item/started", threadId, turnId, {
        item: { type: "reasoning", id: "reason-1", summary: [], content: [] },
      }));
      this.emit("activity", notification("item/reasoning/summaryPartAdded", threadId, turnId, {
        itemId: "reason-1", summaryIndex: 0,
      }));
      this.emit("activity", notification("item/reasoning/summaryTextDelta", threadId, turnId, {
        itemId: "reason-1", summaryIndex: 0, delta: "Checked the workspace.",
      }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "reasoning", id: "reason-1", summary: ["Checked the workspace."], content: [] },
      }));
      this.emit("activity", notification("item/started", threadId, turnId, {
        item: { type: "commandExecution", id: "command-1", command: "pwd", status: "inProgress" },
      }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "commandExecution", id: "command-1", command: "pwd", status: "completed", aggregatedOutput: "ok\n" },
      }));
      this.emit("activity", notification("item/agentMessage/delta", threadId, turnId, { itemId: "answer-1", delta: answerText }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "agentMessage", id: "answer-1", text: answerText, phase: "final_answer" },
      }));
      this.emit("activity", { method: "turn/completed", params: {
        threadId, turn: { id: turnId, status: "completed", error: null, items: [] },
      } });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }

  async interruptTurn() {}

  async releaseSession(threadId) {
    this.released.push(threadId);
    this.sessions.delete(threadId);
  }
}

class SubagentActivityRuntime extends FakeRuntime {
  constructor() {
    super();
    this.activityObserved = Promise.withResolvers();
    this.finishTurn = Promise.withResolvers();
  }

  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-1";
    queueMicrotask(async () => {
      this.emit("activity", notification("item/started", threadId, turnId, {
        item: {
          type: "subAgentActivity",
          id: "spawn-child",
          agentThreadId: "thread-child",
          kind: "started",
        },
      }));
      this.emit("activity", notification("item/started", "thread-child", "turn-child", {
        item: {
          type: "subAgentActivity",
          id: "spawn-grandchild",
          agentThreadId: "thread-grandchild",
          kind: "started",
        },
      }));
      this.activityObserved.resolve();
      await this.finishTurn.promise;
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "agentMessage", id: "answer-1", text: "done", phase: "final_answer" },
      }));
      this.emit("activity", {
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "completed", error: null, items: [] },
        },
      });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class EmptyReasoningRuntime extends FakeRuntime {
  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-empty-reasoning";
    queueMicrotask(() => {
      this.emit("activity", notification("item/started", threadId, turnId, {
        item: { type: "reasoning", id: "reason-empty", summary: [], content: [] },
      }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "reasoning", id: "reason-empty", summary: [], content: [] },
      }));
      this.emit("activity", notification("item/agentMessage/delta", threadId, turnId, {
        itemId: "answer-empty-reasoning", delta: "done",
      }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "agentMessage", id: "answer-empty-reasoning", text: "done", phase: "final_answer" },
      }));
      this.emit("activity", { method: "turn/completed", params: {
        threadId,
        turn: { id: turnId, status: "completed", error: null, items: [] },
      } });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class StreamingCommandRuntime extends FakeRuntime {
  constructor() {
    super();
    this.commandCompleted = false;
  }

  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-streaming-command";
    queueMicrotask(() => {
      this.emit("activity", notification("item/started", threadId, turnId, {
        item: {
          type: "commandExecution",
          id: "command-streaming",
          processId: "4102",
          command: "printf first; sleep; printf last",
          status: "inProgress",
        },
      }));
      this.emit("activity", notification("item/codeModeShell/outputDelta", threadId, turnId, {
        processId: "4102",
        delta: "STREAM_FIRST_4102\n",
      }));
      this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, {
        itemId: "command-streaming",
        delta: "REPEATED_LINE\n",
      }));
      this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, {
        itemId: "command-streaming",
        delta: "REPEATED_LINE\n",
      }));
      setTimeout(() => {
        this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, {
          itemId: "command-streaming",
          delta: "STREAM_LAST_8604\n",
        }));
        this.commandCompleted = true;
        const command = {
          type: "commandExecution",
          id: "command-streaming",
          processId: "4102",
          command: "printf first; sleep; printf last",
          status: "completed",
          exitCode: 0,
          aggregatedOutput: "STREAM_LAST_8604\n",
        };
        this.emit("activity", notification("item/completed", threadId, turnId, { item: command }));
        this.emit("activity", notification("item/agentMessage/delta", threadId, turnId, {
          itemId: "answer-streaming-command",
          delta: "done",
        }));
        const answer = {
          type: "agentMessage",
          id: "answer-streaming-command",
          text: "done",
          phase: "final_answer",
        };
        this.emit("activity", notification("item/completed", threadId, turnId, { item: answer }));
        this.emit("activity", {
          method: "turn/completed",
          params: {
            threadId,
            turn: { id: turnId, status: "completed", error: null, items: [command, answer] },
          },
        });
      }, 30);
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class CommandCompletionRuntime extends FakeRuntime {
  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-command-completion";
    queueMicrotask(() => {
      const completionOnly = {
        type: "commandExecution",
        id: "command-completion-only",
        command: "printf completion-only",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "COMPLETION_ONLY\n",
      };
      this.emit("activity", notification("item/completed", threadId, turnId, { item: completionOnly }));

      const empty = {
        type: "commandExecution",
        id: "command-empty",
        command: "true",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "",
      };
      this.emit("activity", notification("item/completed", threadId, turnId, { item: empty }));

      this.emit("activity", notification("item/started", threadId, turnId, {
        item: {
          type: "commandExecution",
          id: "command-cross-source-duplicate",
          processId: "duplicate-process",
          command: "printf same",
          status: "inProgress",
        },
      }));
      this.emit("activity", notification("item/codeModeShell/outputDelta", threadId, turnId, {
        processId: "duplicate-process",
        delta: "CROSS_SOURCE_SAME\n",
      }));
      this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, {
        itemId: "command-cross-source-duplicate",
        delta: "CROSS_SOURCE_SAME\n",
      }));
      const duplicate = {
        type: "commandExecution",
        id: "command-cross-source-duplicate",
        processId: "duplicate-process",
        command: "printf same",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "CROSS_SOURCE_SAME\n",
      };
      this.emit("activity", notification("item/completed", threadId, turnId, { item: duplicate }));

      this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, {
        itemId: "command-reconciled",
        delta: "STALE_PARTIAL",
      }));
      const reconciled = {
        type: "commandExecution",
        id: "command-reconciled",
        command: "replace output",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "AUTHORITATIVE_FINAL\n",
      };
      this.emit("activity", notification("item/completed", threadId, turnId, { item: reconciled }));
      this.emit("activity", notification("item/commandExecution/outputDelta", threadId, turnId, {
        itemId: "command-reconciled",
        delta: "LATE_DELTA",
      }));

      const answer = {
        type: "agentMessage",
        id: "answer-command-completion",
        text: "done",
        phase: "final_answer",
      };
      this.emit("activity", notification("item/completed", threadId, turnId, { item: answer }));
      this.emit("activity", {
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            status: "completed",
            error: null,
            items: [completionOnly, empty, duplicate, reconciled, answer],
          },
        },
      });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class ImageHistoryRuntime extends FakeRuntime {
  constructor(imagePath) {
    super();
    this.imagePath = imagePath;
  }

  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-history-1";
    queueMicrotask(() => {
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "imageView", id: "image-history-1", path: this.imagePath },
      }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "agentMessage", id: "answer-history-1", text: "done after image", phase: "final_answer" },
      }));
      this.emit("activity", { method: "turn/completed", params: {
        threadId,
        turn: { id: turnId, status: "completed", error: null, items: [] },
      } });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class McpImageRuntime extends FakeRuntime {
  constructor(item) {
    super();
    this.item = item;
  }

  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-mcp-image";
    queueMicrotask(() => {
      this.emit("activity", notification("item/completed", threadId, turnId, { item: this.item }));
      this.emit("activity", notification("item/completed", threadId, turnId, {
        item: { type: "agentMessage", id: "mcp-image-answer", text: "MCP_IMAGE_SEEN", phase: "final_answer" },
      }));
      this.emit("activity", {
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "completed", error: null, items: [this.item] },
        },
      });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class MixedActivityRuntime extends FakeRuntime {
  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    const turnId = "turn-mixed-activity";
    queueMicrotask(() => {
      const items = [
        {
          type: "fileChange",
          id: "edit-1",
          status: "completed",
          changes: [{ path: "src/app.ts", action: "modify" }, { path: "src/style.css", action: "modify" }],
        },
        {
          type: "imageView",
          id: "image-1",
          status: "completed",
          path: "/workspace/relay/screenshot.png",
        },
        {
          type: "mcpToolCall",
          id: "mcp-1",
          status: "completed",
          server: "codex_app",
          tool: "read_skill",
          arguments: { skill: "imagegen" },
          result: { content: [{ type: "text", text: "loaded" }] },
        },
        {
          type: "webSearch",
          id: "search-1",
          status: "completed",
          query: "DSH Codex presentation",
          result: { hits: 3 },
        },
      ];
      for (const item of items) {
        this.emit("activity", notification("item/completed", threadId, turnId, { item }));
      }
      const answer = { type: "agentMessage", id: "answer-mixed-activity", text: "done", phase: "final_answer" };
      this.emit("activity", notification("item/completed", threadId, turnId, { item: answer }));
      this.emit("activity", {
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "completed", error: null, items: [...items, answer] },
        },
      });
    });
    return { id: turnId, status: "inProgress", items: [] };
  }
}

class HangingInterruptRuntime extends FakeRuntime {
  constructor(interruptError = null) {
    super();
    this.interruptError = interruptError;
    this.interruptions = [];
  }

  async sendMessage(threadId, message) {
    this.sent.push({ threadId, message });
    this.emit("activity", notification("item/started", threadId, "turn-hanging", {
      item: { id: "hanging-command", type: "commandExecution", command: "sleep 60", status: "inProgress" },
    }));
    return { id: "turn-hanging", status: "inProgress", items: [] };
  }

  async interruptTurn(threadId, turnId) {
    this.interruptions.push({ threadId, turnId });
    if (this.interruptError) {
      this.interruptError.code = "CODEX_TURN_INTERRUPT_CLEANUP_FAILED";
      throw this.interruptError;
    }
  }
}

class FailingResumeRuntime extends FakeRuntime {
  async resumeSession() {
    this.resumed += 1;
    throw new Error("thread already has an active writer");
  }
}

class MissingResumeRuntime extends FakeRuntime {
  async resumeSession() {
    this.resumed += 1;
    throw new Error("thread not found");
  }
}

class ActiveThenResumeRuntime extends FakeRuntime {
  async resumeSession(threadId, config) {
    if (this.resumed++ === 0) throw new Error("thread already has an active writer");
    this.sessions.set(threadId, { id: threadId, turns: [], ...config });
    return this.sessions.get(threadId);
  }
}

class InteractionRuntime {
  constructor() { this.dynamic = []; this.resolved = []; this.rejected = []; }
  respondDynamicTool(id, success, text) { this.dynamic.push({ id, success, text }); }
  async resolveRequest(id, response) { this.resolved.push({ id, response }); }
  rejectRequest(id, error) { this.rejected.push({ id, error }); }
}

function fakeAgent({ id = "dsh-1", tools = null, cwd = "/workspace/relay" } = {}) {
  const appended = [];
  return {
    id,
    appended,
    ctx: tools ? { tools } : {},
    session: {
      header: { agentPreset: "relay-codex", cwd },
      events: [],
      append(type, data, opts) { appended.push({ type, data, opts }); },
    },
  };
}

function notification(method, threadId, turnId, rest) {
  return { method, params: { threadId, turnId, ...rest } };
}

function pngFixture(label) {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(label),
  ]);
}

function request(id, method, params) {
  return { id, method, params: { threadId: "thread-1", turnId: "turn-1", ...params } };
}

function activityEvents(agent) {
  assert.ok(agent.appended.every(event => KNOWN_SESSION_EVENT_TYPES.has(event.type)));
  return agent.appended.flatMap(event => event.type === "tool/call" && event.data.name === CODEX_ACTIVITY_TOOL
    ? [{ data: JSON.parse(event.data.arguments) }]
    : event.type === "tool/result" && event.data.meta?.codexActivity
      ? [{ data: event.data.meta.codexActivity }]
      : []);
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

test("standalone inference uses a released ephemeral thread without attaching an agent", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({runtime, ready:Promise.resolve()});
  const options = {provider:"relay-codex",model:"codex-test",tools:[],system:"Return JSON.",messages:[{role:"user",source:{kind:"plugin",plugin:"fixture"},content:[{type:"text",text:"Classify the provided fixture."}]}]};
  const chunks = await collect(adapter.stream(options));
  assert.equal(runtime.createdConfigs.length,1);
  assert.equal(runtime.createdConfigs[0].ephemeral,true);
  assert.deepEqual(runtime.createdConfigs[0].dynamicTools,[]);
  assert.equal(runtime.createdConfigs[0].baseInstructions,options.system);
  assert.match(runtime.createdConfigs[0].developerInstructions,/isolated DSH inference/);
  assert.deepEqual(runtime.released,[runtime.sent[0].threadId]);
  assert.ok(chunks.some(chunk=>chunk.type==='text-delta'&&chunk.text==='done'));
  assert.equal(chunks.at(-1).reason.kind,'stop');
});

test("standalone inference rejects unsupported inputs before creating a thread", async () => {
  const runtime = new FakeRuntime();
  const adapter = new CodexDshAdapter({runtime,ready:Promise.resolve()});
  await assert.rejects(collect(adapter.stream({tools:[{name:'write'}],messages:[]})),/does not support tools/);
  await assert.rejects(collect(adapter.stream({messages:[{role:'user',content:[{type:'image'}]}]})),/text-only/);
  assert.equal(runtime.createdConfigs.length,0);
});

test("standalone inference releases failures and does not start cancelled work", async () => {
  const runtime=new FakeRuntime();
  runtime.sendMessage=async()=>{throw Error('transport offline')};
  const adapter=new CodexDshAdapter({runtime,ready:Promise.resolve()});
  const options={messages:[{role:'user',content:[{type:'text',text:'fixture'}]}]};
  await assert.rejects(collect(adapter.stream({...options,signal:AbortSignal.abort()})),/abort/i);
  assert.equal(runtime.createdConfigs.length,0);
  await assert.rejects(collect(adapter.stream(options)),/transport offline/);
  assert.deepEqual(runtime.released,['thread-1']);
});

test("file attachments survive the native Relay stream hook as readable ZIP handles", async (context) => {
  const { LlmRuntime, createUserMessage } = await import("@deepseek-ai/dsh-llm");
  const { createDshCodexPlugin } = await import("../dsh-plugin.js");
  const { createHash } = await import("node:crypto");
  const zip = Buffer.from("UEsDBBQAAAAAAKFoSF3Jh0kVFwAAABcAAAAKAAAAbWFya2VyLnR4dFdPUktBX1pJUF9BVFRBQ0hNRU5UX09LUEsBAhQDFAAAAAAAoWhIXcmHSRUXAAAAFwAAAAoAAAAAAAAAAAAAAIABAAAAAG1hcmtlci50eHRQSwUGAAAAAAEAAQA4AAAAPwAAAAAA", "base64");
  const directory = await mkdtemp(join(tmpdir(), "relay-codex-zip-"));
  const path = join(directory, 'uploaded "materials".zip');
  const ctx = new Context();
  const cleanups = [];
  context.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await ctx.fiber.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path, zip);
  const file = { attachmentId: `sha256:${createHash("sha256").update(zip).digest("hex")}`, name: "materials.zip", bytes: zip.length };
  const mapped = [];
  ctx.provide("attachments", { fileHostPath(ref) {
    assert.deepEqual(ref, file);
    mapped.push(ref.attachmentId);
    return path;
  }, async readImage() { throw new Error("A ZIP must not be read as an image"); } });
  const agent = fakeAgent({ cwd: directory });
  agent.ctx = ctx;
  ctx.provide("agents", { get: id => id === agent.id ? agent : undefined, list: () => [agent] });
  ctx.provide("webServer", { register: () => () => {} });
  ctx.provide("typert", { lookups: new Map([["agent", { resolve: async () => agent }]]) });
  ctx.provide("workspaceRegistry", {});
  new LlmRuntime(ctx);
  const runtime = new FakeRuntime();
  runtime.status = () => ({ state: "connected" });
  runtime.listWorkspaceThreads = async () => [];
  runtime.whenReady = () => Promise.resolve();
  runtime.subscribeRequest = () => () => {};
  await createDshCodexPlugin(ctx, { codexLinkPath: join(directory, "links.json") }).activate({
    capabilities: { require: () => runtime, optional: () => undefined },
    defer: cleanup => { cleanups.push(cleanup); return cleanup; },
  });
  assert.equal(ctx.get("fs"), undefined, "Codex's empty presentation preset has no DSH filesystem");
  for (const content of [
    [{ type: "text", text: "Read the attached ZIP" }, { type: "file", attachment: file }],
    [{ type: "file", attachment: file }],
  ]) {
    const message = createUserMessage({ source: { kind: "user" }, content });
    const before = JSON.stringify(message);
    await collect(ctx.llm.stream({ provider: "relay-codex", model: "codex-test", sessionId: agent.id, messages: [message] }));
    const sent = runtime.sent.at(-1).message;
    assert.ok(sent.text.includes(JSON.stringify(path)), "Codex must receive the host path, including escaped quotes");
    assert.match(sent.text, /verbatim read-only copy saved at/);
    assert.match(sent.text, /Read that path with your file tools/);
    assert.deepEqual(sent.localImages, []);
    const handle = sent.text.match(/copy saved at ("[^\n]+?")\. Read/);
    assert.ok(handle);
    assert.deepEqual(await readFile(JSON.parse(handle[1])), zip);
    assert.equal(JSON.stringify(message), before, "Provider projection must preserve durable references");
  }
  assert.equal(runtime.sent.length, 2);
  assert.deepEqual(mapped, [file.attachmentId, file.attachmentId]);
});

test("file attachments preserve content order without reading historical files", async () => {
  const mapped = [];
  const adapter = new CodexDshAdapter({ runtime: new FakeRuntime(), ready: Promise.resolve(), attachments: {
    fileHostPath(ref) { mapped.push(ref.name); return `/attachments/${ref.name}`; },
  } });
  const agent = fakeAgent();
  adapter.attachAgent(agent);
  const file = name => ({ type: "file", attachment: { attachmentId: `sha256:${"0".repeat(64)}`, name, bytes: 1 } });
  const content = [{ type: "text", text: "FIRST" }, file("one.zip"), { type: "text", text: "SECOND" }, file("two.txt")];
  const before = JSON.stringify(content);
  await collect(adapter.stream({ provider: "relay-codex", model: "codex-test", sessionId: agent.id, messages: [
    { role: "user", source: { kind: "user" }, content: [file("historical.zip")] },
    { role: "user", source: { kind: "user" }, content },
  ] }));
  const text = adapter.runtime.sent[0].message.text;
  assert.ok(text.indexOf("FIRST") < text.indexOf("one.zip"));
  assert.ok(text.indexOf("one.zip") < text.indexOf("SECOND"));
  assert.ok(text.indexOf("SECOND") < text.indexOf("two.txt"));
  assert.deepEqual(mapped, ["one.zip", "two.txt"]);
  assert.equal(JSON.stringify(content), before);
});

test("file attachments without a host path report their limitation instead of disappearing", async () => {
  for (const attachments of [null, { fileHostPath: () => undefined }]) {
    const runtime = new FakeRuntime();
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), attachments });
    const agent = fakeAgent();
    adapter.attachAgent(agent);
    await collect(adapter.stream({ provider: "relay-codex", model: "codex-test", sessionId: agent.id, messages: [
      { role: "user", source: { kind: "user" }, content: [
        { type: "file", attachment: { attachmentId: `sha256:${"0".repeat(64)}`, name: "unavailable.zip", bytes: 1 } },
      ] },
    ] }));
    assert.match(runtime.sent[0].message.text, /unavailable\.zip/);
    assert.match(runtime.sent[0].message.text, /cannot access a readable path/);
    assert.match(runtime.sent[0].message.text, /do not claim to have read it/);
  }
});

test("commentary streams before a held dynamic tool and the Codex turn complete", async () => {
  const release = Promise.withResolvers();
  let toolStarted = false;
  class HeldTurnRuntime extends FakeRuntime {
    async sendMessage(threadId, message) {
      this.sent.push({ threadId, message });
      const turnId = "held-turn";
      queueMicrotask(async () => {
        this.emit("activity", notification("item/started", threadId, turnId, {
          item: { type: "agentMessage", id: "early", phase: "commentary" },
        }));
        this.emit("activity", notification("item/agentMessage/delta", threadId, turnId, { itemId: "early", delta: "I will hand this off." }));
        this.emit("activity", notification("item/completed", threadId, turnId, {
          item: { type: "agentMessage", id: "early", phase: "commentary", text: "I will hand this off." },
        }));
        toolStarted = true;
        this.emit("activity", notification("item/started", threadId, turnId, {
          item: { type: "dynamicToolCall", id: "handoff", namespace: "dsh", tool: "workbench", status: "inProgress" },
        }));
        await release.promise;
        this.emit("activity", notification("item/completed", threadId, turnId, {
          item: { type: "dynamicToolCall", id: "handoff", namespace: "dsh", tool: "workbench", status: "completed", success: true },
        }));
        this.emit("activity", { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
      });
      return { id: turnId, status: "inProgress", items: [] };
    }
  }
  const adapter = new CodexDshAdapter({ runtime: new HeldTurnRuntime(), ready: Promise.resolve() });
  const agent = fakeAgent(); adapter.attachAgent(agent);
  const stream = adapter.stream({ provider: "relay-codex", model: "codex-test", sessionId: agent.id,
    messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Start" }] }] });
  const seen = [];
  try {
    while (!seen.some(chunk => chunk.type === "text-delta")) {
      const next = await stream.next();
      assert.equal(next.done, false);
      seen.push(next.value);
    }
    assert.equal(toolStarted, true);
    assert.equal(seen.find(chunk => chunk.type === "text-delta").text, "I will hand this off.");
    assert.equal(seen.some(chunk => chunk.type === "finish"), false);
  } finally {
    release.resolve();
    for await (const chunk of stream) seen.push(chunk);
  }
  assert.equal(seen.at(-1).type, "finish");
});

test('forwards turn usage for native and standalone inference without prior thread counts', async () => {
  class UsageRuntime extends FakeRuntime {
    async sendMessage(threadId, message) {
      this.sent.push({threadId,message}); const turnId = 'usage-turn';
      const s=(input,output,cached,reasoning)=>({inputTokens:input,outputTokens:output,cachedInputTokens:cached,cacheWriteInputTokens:0,reasoningOutputTokens:reasoning,totalTokens:input+output});
      queueMicrotask(() => {
        this.emit('activity', notification('thread/tokenUsage/updated',threadId,'older-turn',{tokenUsage:{total:s(900,90,300,9),last:s(900,90,300,9)}}));
        this.emit('activity', {method:'thread/tokenUsage/updated',params:{threadId,tokenUsage:{total:s(900,90,300,9),last:s(900,90,300,9)}}});
        this.emit('activity', notification('thread/tokenUsage/updated',threadId,turnId,{tokenUsage:{total:s(1000,100,340,11),last:s(100,10,40,2)}}));
        this.emit('activity', notification('thread/tokenUsage/updated',threadId,turnId,{tokenUsage:{total:s(1200,120,410,16),last:s(200,20,70,5)}}));
        this.emit('activity', {method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[]}}});
      });
      return {id:turnId,status:'inProgress',items:[]};
    }
  }
  for (const native of [true,false]) {
    const runtime=new UsageRuntime(), adapter=new CodexDshAdapter({runtime,ready:Promise.resolve()});
    const agent=fakeAgent(); if(native)adapter.attachAgent(agent);
    const chunks=await collect(adapter.stream({provider:'relay-codex',model:'codex-test',...(native?{sessionId:agent.id}:{}),tools:[],messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text:'test'}]}]}));
    assert.deepEqual(chunks.filter(c=>c.type==='usage'),[{type:'usage',usage:{inputTokens:300,outputTokens:30,totalTokens:330,cacheReadTokens:110,cacheWriteTokens:0,reasoningTokens:7}}]);
    assert.equal(chunks.at(-1).type,'finish');
  }
});

test('compaction checkpoint rotates Codex to a fresh thread once, seeds summary + retained tail, and survives restart', async () => {
  const released = [];
  class CompactionRuntime extends FakeRuntime {
    async releaseSession(threadId) {
      released.push(threadId);
      this.sessions.delete(threadId);
    }
  }
  const tmpDir = await mkdtemp(join(tmpdir(), 'codex-compact-link-'));
  const linkPath = join(tmpDir, 'links.json');
  const { CodexLinkStore } = await import('../codex-link-store.js');
  try {
    const runtime = new CompactionRuntime();
    const linkStore = new CodexLinkStore(linkPath);
    const adapter = new CodexDshAdapter({ runtime, ready: Promise.resolve(), linkStore });
    const agent = fakeAgent('session-compact-1');
    adapter.attachAgent(agent);

    const resolvedModel = await adapter.resolveModel('relay-codex', 'codex-test');
    assert.equal(resolvedModel.context?.contextWindow, 272_000);

    // Turn 1 before compaction -> thread-1
    await collect(adapter.stream({
      provider: 'relay-codex',
      model: 'codex-test',
      sessionId: agent.id,
      tools: [],
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Initial giant task' }] }],
    }));
    const firstThread = adapter.threadFor(agent.id);
    assert.ok(firstThread);
    assert.equal(runtime.sent.length, 1);
    assert.equal(runtime.sent[0].message.text, 'Initial giant task');

    // DSH compacts older span into compact-checkpoint c-1, retaining 1 recent assistant/user exchange
    const postCompactMessages = [
      {
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'c-1' },
        content: [{ type: 'text', text: '<compacted-summary>\n## Current Work\n- Finished step A\n</compacted-summary>' }],
      },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Kept recent question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Kept recent answer' }] },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ignored snapshot' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue with step B' }] },
    ];
    await collect(adapter.stream({
      provider: 'relay-codex',
      model: 'codex-test',
      sessionId: agent.id,
      tools: [],
      messages: postCompactMessages,
    }));
    const secondThread = adapter.threadFor(agent.id);
    assert.notEqual(secondThread, firstThread);
    assert.deepEqual(released, [firstThread]);
    assert.equal(runtime.sent[1].threadId, secondThread);
    assert.match(runtime.sent[1].message.text, /<compacted-session-history>/);
    assert.match(runtime.sent[1].message.text, /Finished step A/);
    assert.match(runtime.sent[1].message.text, /Kept recent answer/);
    assert.doesNotMatch(runtime.sent[1].message.text, /ignored snapshot/);
    assert.match(runtime.sent[1].message.text, /Continue with step B$/);

    // Next turn on same checkpoint c-1 reuses secondThread without re-seeding, even after adapter restart
    const restarted = new CodexDshAdapter({ runtime, ready: Promise.resolve(), linkStore: new CodexLinkStore(linkPath) });
    restarted.attachAgent(agent);
    await collect(restarted.stream({
      provider: 'relay-codex',
      model: 'codex-test',
      sessionId: agent.id,
      tools: [],
      messages: [
        ...postCompactMessages,
        { role: 'assistant', content: [{ type: 'text', text: 'Step B done' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Now step C' }] },
      ],
    }));
    assert.equal(restarted.threadFor(agent.id), secondThread);
    assert.equal(runtime.sent[2].threadId, secondThread);
    assert.equal(runtime.sent[2].message.text, 'Now step C');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
