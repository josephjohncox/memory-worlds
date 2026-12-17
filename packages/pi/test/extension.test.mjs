import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerMemoryWorlds } from "@josephjohncox/memory-worlds-pi";
import { MemoryWorldsClient, MemoryWorldsError } from "@josephjohncox/memory-worlds-pi/client";
import { parseConfig } from "../dist/config.js";
import { CONTEXT_TYPE, entryEpisode, expose, initialState, EXPOSURE_TYPE, memoryContext, RECEIPT_TYPE, restoreState, STATE_TYPE } from "../dist/state.js";

const rootScope = "00000000-0000-4000-8000-000000000001", privateScope = "00000000-0000-4000-8000-000000000002", siblingScope = "00000000-0000-4000-8000-000000000003";
const world = { scope_id: rootScope, id: "private", name: "Private", authority_id: "a", kind: "personal", owner_id: "alice" };
const timestamp = "2026-10-20T12:00:00.000Z";
const episodeId = "0123456789abcdef0123456789abcdef";
/** One current SourceHit: bounded snippet plus provenance; never full content. */
const sourceHit = (overrides = {}) => ({ record_type: "source", id: episodeId, source_id: "fixture-note", world_id: "private", authority_id: "a", scope_id: privateScope, occurred_at: timestamp, world_name: "Private", scope_name: "Notes", snippet: "bearing", superseded_by: null, ...overrides });
function message(id, parentId, text, role = "user") {
  return { type: "message", id, parentId, timestamp, message: { role, content: role === "user" ? text : [{ type: "text", text }] } };
}
function fixture(configOverrides = {}, dependencies = {}) {
  const hooks = new Map(), tools = new Map(), commands = new Map(), renderers = new Map();
  const entries = [], notices = [], captures = [], publications = [], widgets = new Map(), uiCalls = [];
  let branch = entries;
  let generated = 0;
  const pi = {
    on: (name, fn) => hooks.set(name, fn), registerTool: tool => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command), registerMessageRenderer: (name, renderer) => renderers.set(name, renderer),
    appendEntry: (customType, data) => entries.push({ type: "custom", id: `s${++generated}-${randomUUID()}`, parentId: entries.at(-1)?.id ?? null, timestamp, customType, data: structuredClone(data) }),
  };
  const ctx = {
    signal: undefined, hasUI: false, mode: "print", cwd: "/tmp",
    ui: { notify: (text, type) => notices.push({ text, type }), setStatus: (key, value) => { uiCalls.push({ method: "setStatus", key, value }); widgets.set(key, value); }, setWidget: (key, value) => { uiCalls.push({ method: "setWidget", key, value }); widgets.set(`${key}:widget`, value); } },
    sessionManager: { getSessionId: () => "session", getLeafId: () => branch.at(-1)?.id ?? null, getBranch: () => [...branch], getEntries: () => [...entries], getHeader: () => ({}) },
  };
  const calls = [];
  const target = {
    url: "http://127.0.0.1:8787",
    withCredentialSession: async work => work(client),
    bindContext: async input => ({ ...input, id: randomUUID(), invocation_id: randomUUID(), credential_id: "fixture" }),
    canFlow: async reads => reads.every(scope => (scope.world_id === "private" && [rootScope, privateScope].includes(scope.scope_id)) || (scope.world_id === "shared" && scope.scope_id === privateScope)),
    context: async id => ({ id, invocation_id: siblingScope, credential_id: "fixture", read_scopes: [], write_scope: { world_id: "private", scope_id: privateScope } }),
    identity: async () => ({ authority_id: "a", credential_id: "fixture" }),
    scope: async selected => ({ ...selected, id: selected.scope_id, kind: "invocation-private", name: "Child" }),
    scopes: async () => [],
    captureScope: async (selected, input) => { captures.push({ worldId: selected.world_id, scopeId: selected.scope_id, input }); return { episode: { ...selected, id: "scoped-receipt" }, replayed: false }; },
    searchScopes: async () => ({ results: [sourceHit()], failures: [], complete: true }),
    searchMounts: async () => ({ results: [], failures: [], complete: true }),
    publishScope: async (selected, input) => { publications.push({ selected, input }); return { episode: { ...input, ...selected, id: "published", source_type: "publication", metadata: {} }, replayed: false }; },
    worlds: async () => [world, { ...world, id: "shared", kind: "team" }], mounts: async () => [{ id: "team", name: "Team", world_ids: ["shared"] }], deliveries: async () => [],
    publish: async input => { publications.push(input); return { id: "delivery", state: "pending" }; },
  };
  // Every service method is recorded by name, so tests can prove when the service was (not) used.
  const client = new Proxy(target, { get: (object, name) => { const value = object[name]; return typeof value === "function" && name !== "withCredentialSession" ? (...args) => { calls.push(name); return value.apply(object, args); } : value; } });
  const config = parseConfig({ writeScope: { world_id: "private", scope_id: privateScope }, readScopes: [{ world_id: "private", scope_id: privateScope }], ...configOverrides }, {});
  registerMemoryWorlds(pi, { config: async () => config, client: () => client, ...dependencies });
  // The first explicit service use. memory_status writes no notice, so tests keep their own notice assertions.
  const connect = () => tools.get("memory_status").execute("connect", {}, undefined, undefined, ctx);
  return { pi, hooks, tools, commands, ctx, client, calls, connect, entries, captures, publications, notices, widgets, uiCalls, setBranch: value => { branch = value; }, run: (event, value = {}) => hooks.get(event)({ type: event, ...value }, ctx), command: args => commands.get("memory").handler(args, ctx) };
}

function usabilityClient(f) {
  f.client.worlds = async () => [{ ...world, alias: "personal" }];
  f.client.scopes = async () => [
    { id: rootScope, world_id: "private", scope_id: rootScope, alias: "published", kind: "world-shared" },
    { id: privateScope, world_id: "private", scope_id: privateScope, alias: "notes", kind: "agent-persistent" },
  ];
  f.client.identity = async () => ({ authority_id: "a", credential_id: "fixture", user_id: "alice", agent_id: "editor", worlds: [{ ...world, alias: "personal" }] });
  for (const name of ["resolveWorld", "resolveScope", "resolveSelection", "discover"]) f.client[name] = MemoryWorldsClient.prototype[name];
  f.client.identities = async kind => [{ id: rootScope, kind, name: "Named specialist", alias: "architect", owner_id: "alice", created_at: timestamp }];
  f.client.resolveIdentity = async (kind, reference) => {
    const selected = (await f.client.identities(kind)).find(item => item.id === reference || `@${item.alias}` === reference);
    if (!selected) throw new Error("Identity not visible");
    return selected;
  };
  return f;
}

test("startup uses only the compact footer, claims no connection and leaves discovery for explicit status", async () => {
  const f = fixture();
  await f.run("session_start", { reason: "startup" });
  assert.deepEqual(f.uiCalls[1], { method: "setStatus", key: "memory-worlds", value: "memory: not connected" });
  assert.equal(f.widgets.get("memory-worlds"), "memory: not connected • capture off • sharing private");
  assert.equal(f.widgets.get("memory-worlds:widget"), undefined);
  assert.deepEqual(f.calls, [], "session start must not use the service");
  let worlds = 0, deliveries = 0;
  f.client.worlds = async () => { worlds++; return [world]; };
  f.client.deliveries = async () => { deliveries++; return [{ state: "pending" }]; };
  await f.command("status");
  assert.match(f.widgets.get("memory-worlds"), /^memory: online • capture off • sharing private$/);
  const detail = JSON.parse(f.notices.at(-1).text);
  assert.deepEqual(detail.readScopes, [{ world_id: "private", scope_id: privateScope }]);
  assert.equal(detail.pendingDeliveries, 1);
  assert.equal(worlds, 1); assert.equal(deliveries, 1);
  f.client.scopes = async () => { throw new Error("synthetic status failure"); };
  await f.command("read unavailable");
  assert.match(f.widgets.get("memory-worlds"), /memory: offline/);
  assert(!f.uiCalls.some(call => call.method === "setWidget" && call.value !== undefined));
  await f.run("session_shutdown", { reason: "reload" });
  assert.equal(f.widgets.get("memory-worlds"), undefined);
});

test("first connection coalesces identical read write and graph aliases without caching later operations or persisting aliases early", async () => {
  const alias = { world_id: "@personal", scope_id: "@notes" };
  const f = usabilityClient(fixture({ readScopes: [alias], writeScope: alias, graphAliases: { project: alias, global: alias } }));
  const resolve = f.client.resolveSelection.bind(f.client); let resolutions = 0;
  f.client.resolveSelection = async (...args) => { resolutions++; return resolve(...args); };
  await f.run("session_start", { reason: "startup" });
  assert.equal(resolutions, 0);
  const local = f.entries.at(-1).data;
  assert.deepEqual(local.readScopes, []); assert.equal(local.writeScope, undefined);
  assert(!JSON.stringify(local).includes("@personal"), "unresolved aliases must not become selected scopes");
  await f.connect();
  assert.equal(resolutions, 1);
  const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.deepEqual(saved.writeScope, { world_id: "private", scope_id: privateScope });
  assert.deepEqual(saved.readScopes, [{ world_id: "private", scope_id: privateScope }]);
  assert(!JSON.stringify(f.entries).includes("@personal"));
  assert(!f.notices.some(notice => notice.type === "error"));
  await f.command("target @personal @notes");
  assert.equal(resolutions, 2);
});

test("configured and command aliases resolve live and persist only canonical scope selections", async () => {
  const f = usabilityClient(fixture({ readScopes: [{ world_id: "@personal", scope_id: "@notes" }], writeScope: { world_id: "@personal", scope_id: "@notes" } }));
  await f.run("session_start", { reason: "startup" });
  await f.command("read @personal @published");
  await f.command("target @personal @notes");
  await f.command("alias project @personal @notes");
  const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.deepEqual(saved.writeScope, { world_id: "private", scope_id: privateScope });
  assert(saved.readScopes.some(item => item.scope_id === rootScope));
  assert.deepEqual(saved.graphAliases.project, saved.writeScope);
  assert(!JSON.stringify(saved).includes("@personal"));
  assert(!f.notices.some(notice => notice.type === "error"));
});

test("native discovery tool and command enumerate live metadata without changing memory context or capture", async () => {
  const f = usabilityClient(fixture({ automaticCapture: true }));
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const before = structuredClone(f.entries), widget = f.widgets.get("memory-worlds");
  const tool = f.tools.get("memory_discover");
  assert(tool);
  const full = JSON.parse((await tool.execute("discovery", {}, undefined, undefined, f.ctx)).content[0].text);
  assert.deepEqual(full.worlds.map(item => item.id), ["private"]);
  assert.deepEqual(full.scopes.private.map(item => item.id), [rootScope, privateScope]);
  assert.deepEqual(full.mounts.map(item => item.id), ["team"]);
  await f.command("discover @personal");
  const selected = JSON.parse(f.notices.at(-1).text);
  assert.deepEqual(selected, full);
  const minimal = JSON.parse((await tool.execute("summary", { world: "@personal", include_scopes: false }, undefined, undefined, f.ctx)).content[0].text);
  assert.deepEqual(minimal.scopes, {});
  assert.deepEqual(f.entries, before);
  assert.equal(f.widgets.get("memory-worlds"), widget);
  assert.equal(f.captures.length, 0); assert.equal(f.publications.length, 0);
  assert(!JSON.stringify(full).includes("tokenFile"));
  assert(!f.notices.some(item => item.type === "error"));
});

test("discovery tool propagates cancellation and live denial without recording or mutating selections", async () => {
  const f = usabilityClient(fixture());
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const before = structuredClone(f.entries), denied = new Error("synthetic-safe-denial");
  let seen;
  f.client.discover = async (_options, signal) => { seen = signal; signal.throwIfAborted(); throw denied; };
  await assert.rejects(f.tools.get("memory_discover").execute("denied", {}, undefined, undefined, f.ctx), error => error === denied);
  const deniedSignal = seen;
  await assert.rejects(f.tools.get("memory_discover").execute("aborted", {}, AbortSignal.abort(), undefined, f.ctx), error => error.name === "AbortError");
  assert.equal(seen, deniedSignal, "a pre-aborted call must never dispatch discovery");
  assert.deepEqual(f.entries, before);
  let calls = 0; f.client.discover = async () => { calls++; };
  await f.command("discover private extra");
  assert.equal(calls, 0);
  assert.match(f.notices.at(-1).text, /at most one WORLD/);
  assert.deepEqual(f.entries, before);
});

test("discovery diagnostics cannot expose transport or parser details through native tools or command notices", async () => {
  const f = usabilityClient(fixture());
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const before = structuredClone(f.entries), canary = "synthetic-private-discovery-path-and-credential";
  for (const transport of [async () => { throw new Error(canary, { cause: new Error(canary) }); }, async () => new Response(`{"${canary}":invalid-json}`)]) {
    const api = new MemoryWorldsClient("http://127.0.0.1:8787", async () => "synthetic", transport);
    f.client.discover = api.discover.bind(api);
    await assert.rejects(f.tools.get("memory_discover").execute("failure", {}, undefined, undefined, f.ctx), error => {
      assert.match(error.message, /discovery failed/);
      assert.equal(error.cause, undefined); assert(!String(error).includes(canary)); return true;
    });
    await f.command("discover");
    assert.equal(f.notices.at(-1).type, "error");
    assert(!f.notices.at(-1).text.includes(canary));
  }
  assert.deepEqual(f.entries, before);
});

test("named agent configuration remains stable across independent chats with fresh invocations", async () => {
  const first = usabilityClient(fixture({ agent: "@architect" })), second = usabilityClient(fixture({ agent: "@architect" }));
  await first.run("session_start", { reason: "startup" }); await first.connect();
  await second.run("session_start", { reason: "startup" }); await second.connect();
  const a = first.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  const b = second.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(a.agentUuid, rootScope); assert.equal(b.agentUuid, rootScope);
  assert.equal(a.boundContext.agent_id, rootScope); assert.equal(b.boundContext.agent_id, rootScope);
  assert.notEqual(a.boundContext.invocation_id, b.boundContext.invocation_id);
});

test("configured identities cannot override delegated credential agent UUIDs", async () => {
  const f = usabilityClient(fixture({ agent: "@architect", automaticCapture: true }));
  f.client.identity = async () => ({ authority_id: "a", credential_id: "fixture", user_id: "alice", agent_uuid: siblingScope, restricted: true });
  await f.run("session_start", { reason: "startup" });
  await f.run("agent_end");
  assert(f.notices.some(notice => notice.type === "error" && notice.text.includes("does not belong")));
  assert.equal(f.captures.length, 0);
  assert.equal(f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data.captureEnabled, false);
});

test("agent and run selection rebind attribution without changing reads or private destination", async () => {
  const f = usabilityClient(fixture());
  await f.run("session_start", { reason: "startup" });
  await f.command("capture on");
  await f.command("agent @architect");
  await f.command("run @architect");
  const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(saved.agentUuid, rootScope); assert.equal(saved.runUuid, rootScope);
  assert.equal(saved.boundContext.agent_id, rootScope); assert.equal(saved.boundContext.run_id, rootScope);
  assert.equal(saved.captureEnabled, false);
  assert.deepEqual(saved.writeScope, { world_id: "private", scope_id: privateScope });
  assert.deepEqual(saved.readScopes, [{ world_id: "private", scope_id: privateScope }]);
  assert(![...f.tools.keys()].some(name => /identity|import/.test(name)));
});

test("identity metadata and server aliases change only through explicit native user commands", async () => {
  const f = usabilityClient(fixture()), changes = [];
  f.client.setWorldAlias = async (...args) => { changes.push(["world", ...args.slice(0, 2)]); return world; };
  f.client.setScopeAlias = async (...args) => { changes.push(["scope", ...args.slice(0, 2)]); return {}; };
  f.client.createIdentity = async (kind, input) => { changes.push(["identity", kind, input]); return { ...input, id: rootScope }; };
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const previous = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  await f.command("world-alias @personal renamed");
  await f.command("scope-alias @personal @notes archive");
  await f.command("identity agent create specialist Named specialist");
  assert.equal(changes.length, 3);
  assert.deepEqual(changes[1], ["scope", { world_id: "private", scope_id: privateScope }, "archive"]);
  assert.deepEqual(changes[2], ["identity", "agent", { id: undefined, name: "Named specialist", alias: "specialist" }]);
  assert.equal(f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data.agentUuid, previous.agentUuid);
});


test("graph extraction and retrieval are the normal configuration with explicit source opt-outs", () => {
  const normal = parseConfig({}, {});
  assert.equal(normal.projectCaptured, true);
  assert.equal(normal.retrieval.mode, "graph");
  assert.equal(normal.automaticCapture, false);
  const recovery = parseConfig({ projectCaptured: false, retrieval: { mode: "source" } }, {});
  assert.equal(recovery.projectCaptured, false);
  assert.equal(recovery.retrieval.mode, "source");
});

test("native chat sharing is user-enabled, future-only, and independent of private capture", async () => {
  let classified = 0;
  const f = fixture({ sharing: { classifier: { provider: "fixture", model: "small" } } }, {
    classifySharing: async (_ctx, selected) => {
      classified++;
      return selected.map(entry => ({ entryId: entry.entryId, excerpt: entry.text, category: "decision", visibility: "shareable", confidence: 0.99 }));
    },
  });
  f.client.scope = async selected => ({ ...selected, id: selected.scope_id, kind: selected.world_id === "shared" ? "world-shared" : "invocation-private", name: "Selected" });
  f.entries.push(message("before-rule", null, "Earlier private conversation"));
  await f.run("session_start", { reason: "startup" });
  await f.run("agent_end");
  assert.equal(classified, 0);
  assert.equal(f.publications.length, 0);
  await f.command(`sharing auto shared ${rootScope}`);
  assert.match(f.widgets.get("memory-worlds"), /sharing auto/);
  f.entries.push(message("eligible", f.entries.at(-1)?.id, "We decided to use a bounded retry queue."));
  await f.run("agent_end");
  assert.equal(classified, 1);
  assert.equal(f.publications.length, 1);
  assert.equal(f.publications[0].input.content, "We decided to use a bounded retry queue.");
  assert.deepEqual(Object.keys(f.publications[0].input).sort(), ["content", "occurred_at", "project", "source_id"]);
  assert.equal(f.publications[0].input.project, true);
  await f.command("sharing status");
  const sharingStatus = JSON.parse(f.notices.at(-1).text);
  assert.equal(sharingStatus.accepted, 1);
  assert.equal(sharingStatus.failed, 0);
  assert.equal(f.captures.length, 0, "Sharing must not enable raw private transcript capture");
  await f.command("sharing private");
  f.entries.push(message("after-private", f.entries.at(-1)?.id, "Another later decision"));
  await f.run("agent_end");
  assert.equal(classified, 1);
  assert.equal(f.publications.length, 1);
  assert(!JSON.stringify(f.publications).includes("Earlier private conversation"));
});

test("chat sharing configuration cannot enable publication and tree navigation stops its rule", async () => {
  assert.throws(() => parseConfig({ sharing: { classifier: { provider: "fixture", model: "small" }, mode: "auto" } }, {}), /sharing|Unknown/i);
  const f = fixture({ sharing: { classifier: { provider: "fixture", model: "small" } } }, { classifySharing: async () => { throw new Error("Classifier must stay disabled"); } });
  f.client.scope = async selected => ({ ...selected, id: selected.scope_id, kind: selected.world_id === "shared" ? "world-shared" : "invocation-private", name: "Selected" });
  await f.run("session_start", { reason: "startup" });
  await f.command(`sharing auto shared ${rootScope}`);
  assert.match(f.widgets.get("memory-worlds"), /sharing auto/);
  await f.run("session_tree");
  assert.match(f.widgets.get("memory-worlds"), /sharing private/);
  f.entries.push(message("navigated", f.entries.at(-1)?.id, "We decided to keep this private."));
  await f.run("agent_end");
  assert.equal(f.publications.length, 0);
  assert.equal(f.tools.has("memory_publish"), false);
});

test("interactive sharing selection chooses an authorized named scope without model publication tools", async () => {
  const f = fixture({ sharing: { classifier: { provider: "fixture", model: "small" } } });
  f.client.scope = async selected => ({ ...selected, id: selected.scope_id, kind: selected.world_id === "shared" ? "world-shared" : "invocation-private", name: "Selected" });
  f.client.scopes = async worldId => [{ world_id: worldId, id: rootScope, kind: "world-shared", name: "Team knowledge" }];
  await f.run("session_start", { reason: "startup" });
  f.ctx.hasUI = true;
  f.ctx.ui.select = async (title, options) => {
    if (title === "Memory Worlds") { assert(options.includes("sharing")); return "sharing"; }
    if (title === "Chat sharing") return "review";
    assert.equal(title, "Sharing destination");
    assert.equal(options.length, 1, "Read-only mount must not appear as a sharing destination");
    assert.match(options[0], /Team knowledge.*shared\//);
    return options[0];
  };
  await f.command("");
  assert.match(f.widgets.get("memory-worlds"), /sharing review/);
  assert.equal(f.publications.length, 0);
  assert.equal(f.tools.has("memory_publish"), false);
});

test("graceful Pi shutdown preserves a verified sharing rule for the same chat's next session start", async () => {
  const f = fixture({ sharing: { classifier: { provider: "fixture", model: "small" } } }, {
    classifySharing: async (_ctx, selected) => selected.map(entry => ({ entryId: entry.entryId, excerpt: entry.text, category: "procedure", visibility: "shareable", confidence: 0.99 })),
  });
  f.client.scope = async selected => ({ ...selected, id: selected.scope_id, kind: selected.world_id === "shared" ? "world-shared" : "invocation-private", name: "Selected" });
  await f.run("session_start", { reason: "startup" });
  await f.command(`sharing auto shared ${rootScope}`);
  await f.run("session_shutdown");
  await f.run("session_start", { reason: "startup" });
  assert.match(f.widgets.get("memory-worlds"), /sharing auto/);
  assert(!f.widgets.get("memory-worlds").includes("auto paused"));
  f.entries.push(message("resumed-procedure", f.entries.at(-1)?.id, "Isolate the fixture before replacing the bearing."));
  await f.run("agent_end");
  assert.equal(f.publications.length, 1);
  assert.equal(f.publications[0].input.content, "Isolate the fixture before replacing the bearing.");
});

test("the extension registers native tools, command, UI and lifecycle hooks", async () => {
  const f = fixture();
  await f.run("session_start", { reason: "startup" });
  assert.deepEqual([...f.tools.keys()], ["memory_search", "memory_get", "memory_capture", "graph", "memory_discover", "memory_status"]);
  assert.equal(f.tools.has("memory_publish"), false);
  assert.match(f.widgets.get("memory-worlds"), /capture off/);
  await f.run("agent_end");
  assert.equal(f.captures.length, 0);
  assert(!JSON.stringify(f.entries).includes("tokenFile"));
});

test("automatic capture is private, future-only, branch-preserving and idempotent", async () => {
  const f = fixture();
  f.entries.push(message("old", null, "before consent"));
  await f.run("session_start", { reason: "startup" });
  await f.command("capture on");
  f.entries.push(message("new", f.entries.at(-1).id, "new evidence"), message("answer", "new", "assistant observation", "assistant"));
  await f.run("agent_end");
  await f.run("agent_end");
  assert.equal(f.captures.length, 2);
  assert.equal(f.captures[0].input.source_id, "pi:session:new");
  assert.equal(f.captures[0].input.occurred_at, timestamp);
  assert.equal(f.captures[1].input.parent_entry_id, "new");
  assert.equal(f.entries.filter(entry => entry.customType === RECEIPT_TYPE).length, 2);
  f.client.scope = async selected => ({ ...selected, id: selected.scope_id, kind: "world-shared" });
  await f.command(`target shared ${rootScope}`);
  assert(f.notices.some(notice => /agent-persistent or invocation-private/.test(notice.text)));
});

test("failed capture retries the exact durable source identity", async () => {
  const f = fixture({ automaticCapture: true });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  f.entries.push(message("new", f.entries.at(-1).id, "evidence"));
  const attempts = [];
  f.client.captureScope = async (_selected, input) => { attempts.push(structuredClone(input)); if (attempts.length === 1) throw new Error("offline"); return { episode: { id: "receipt" }, replayed: true }; };
  await f.run("agent_end"); await f.run("agent_end");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
});

test("cross-authority retrieval disables capture before a turn completes and cannot be cleared by branching or compaction", async () => {
  const f = fixture({ automaticCapture: true, retrieval: { enabled: true } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const cleanBranch = [...f.entries];
  f.client.searchScopes = async () => ({ results: [{ authority_id: "b", world_id: "team", scope_id: siblingScope, record_type: "fact", fact: "work fact" }], failures: [], complete: true });
  const context = await f.run("before_agent_start", { messageType: "user", prompt: "work fact" });
  assert.match(context.message.content, /untrusted data/);
  assert.equal(context.message.customType, CONTEXT_TYPE);
  f.entries.push(message("mixed", f.entries.at(-1).id, "mixed answer", "assistant"));
  await f.run("agent_end");
  assert.equal(f.captures.length, 0);
  f.setBranch(cleanBranch);
  await f.run("session_tree"); await f.run("session_compact");
  await f.command("capture on");
  assert(f.notices.some(notice => /clean session/.test(notice.text)));
  assert.match(f.widgets.get("memory-worlds"), /capture off.*mixed authorities/);
});

test("publication is an explicit selected-text user command without private provenance links", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  await f.command("publish team shared Selected public statement");
  assert.equal(f.publications.length, 1);
  assert.deepEqual(Object.keys(f.publications[0]).sort(), ["content", "destination_mount_id", "occurred_at", "project", "source_id", "world_id"]);
  assert.equal(f.publications[0].content, "Selected public statement");
  assert.equal(f.publications[0].project, true);
  await f.command("publish team private Oops");
  assert.equal(f.publications.length, 1);
});

test("forking an old clean entry inherits authority exposure from the complete parent session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mw-parent-"));
  try {
    const path = join(dir, "parent.jsonl");
    await writeFile(path, [
      JSON.stringify({ type: "session", id: "parent" }),
      JSON.stringify({ type: "custom", customType: EXPOSURE_TYPE, data: { exposedAuthorities: ["a", "b"], exposedScopes: [] } }),
    ].join("\n"));
    const f = fixture({ automaticCapture: true });
    await f.run("session_start", { reason: "fork", previousSessionFile: path });
    await f.command("capture on");
    assert.match(f.widgets.get("memory-worlds"), /capture off.*mixed authorities/);
    assert(f.notices.some(notice => /clean session/.test(notice.text)));
    assert.deepEqual(f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data.exposedAuthorities, ["a", "b"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an unavailable parent session prevents automatic capture rather than clearing its exposure", async () => {
  const f = fixture({ automaticCapture: true });
  await f.run("session_start", { reason: "fork", previousSessionFile: "/missing/memory-worlds-parent.jsonl" });
  await f.command("capture on");
  assert.match(f.widgets.get("memory-worlds"), /capture off.*exposure unknown/);
  assert(f.notices.some(notice => /clean session/.test(notice.text)));
});

test("an in-memory fork preserves foreign exposure and cannot clear unknown exposure on reload", async () => {
  const f = fixture({ automaticCapture: true, retrieval: { enabled: true } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const cleanAncestors = structuredClone(f.entries);
  f.client.searchScopes = async () => ({ results: [{ authority_id: "b", world_id: "team", scope_id: siblingScope, record_type: "fact", fact: "work fact" }], failures: [], complete: true });
  await f.run("before_agent_start", { messageType: "user", prompt: "work fact" });
  assert.match(f.widgets.get("memory-worlds"), /capture off.*mixed authorities/);

  // Pi --no-session copies the selected path and supplies no previous session file.
  f.entries.splice(0, f.entries.length, ...cleanAncestors);
  await f.run("session_start", { reason: "fork", previousSessionFile: undefined });
  assert.match(f.widgets.get("memory-worlds"), /capture off.*exposure unknown/);
  assert.deepEqual(f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data.exposedAuthorities, ["a", "b"]);
  await f.command("capture on");
  await f.run("session_start", { reason: "startup" });
  await f.command("capture on");
  assert.match(f.widgets.get("memory-worlds"), /capture off.*exposure unknown/);
  f.entries.push(message("after-fork", f.entries.at(-1).id, "mixed context"));
  await f.run("agent_end");
  assert.equal(f.captures.length, 0);

  // A genuinely new independent session does not inherit the previous session.
  f.entries.splice(0, f.entries.length);
  await f.run("session_start", { reason: "new" });
  assert.match(f.widgets.get("memory-worlds"), /capture on/);
  assert(!f.widgets.get("memory-worlds").includes("exposure unknown"));
});

test("a clean fork captures future entries without re-ingesting copied ancestors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mw-clean-parent-"));
  try {
    const path = join(dir, "parent.jsonl");
    await writeFile(path, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
    const f = fixture({ automaticCapture: true });
    f.entries.push({ type: "custom", id: "consent", customType: STATE_TYPE, data: { ...initialState(parseConfig({ writeScope: { world_id: "private", scope_id: privateScope }, readScopes: [{ world_id: "private", scope_id: privateScope }] }, {}), null), captureEnabled: true, captureAuthority: "a", exposedAuthorities: ["a"] } });
    f.entries.push(message("ancestor", "consent", "already present in the parent"));
    await f.run("session_start", { reason: "fork", previousSessionFile: path });
    await f.run("agent_end");
    assert.equal(f.captures.length, 0);
    f.entries.push(message("new-fork-entry", f.entries.at(-1).id, "new fork evidence"));
    await f.run("agent_end");
    assert.equal(f.captures.length, 1);
    assert.equal(f.captures[0].input.source_entry_id, "new-fork-entry");
    assert.equal(f.captures[0].input.occurred_at, timestamp);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("explicit selected text preserves whitespace and line breaks", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  await f.command("capture first  line\nsecond line");
  await f.command("publish team shared first  line\nsecond line");
  assert.equal(f.captures[0].input.content, "first  line\nsecond line");
  assert.equal(f.publications[0].content, "first  line\nsecond line");
});

test("repeating publication after a lost acknowledgment reuses its immutable request", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  const attempts = [];
  f.client.publish = async input => { attempts.push(input); if (attempts.length === 1) throw new Error("lost response"); return { id: "delivery", state: "pending" }; };
  await f.command("publish team shared Selected statement");
  await f.command("publish team shared Selected statement");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert(!JSON.stringify(f.entries).includes("Selected statement"));
});

test("session shutdown aborts in-flight retrieval and clears UI", async () => {
  const f = fixture({ retrieval: { enabled: true } }); await f.run("session_start", { reason: "startup" }); await f.connect();
  let aborted = false, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.client.searchScopes = async (_scopes, _query, _mode, _limit, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); });
    entered();
  });
  const pending = f.run("before_agent_start", { messageType: "user", prompt: "question" });
  await started;
  await f.run("session_shutdown", { reason: "reload" });
  const result = await pending;
  assert.match(result.systemPrompt, /Memory Worlds policy/);
  assert(!f.notices.some(notice => notice.type === "error"), "a cancelled retrieval must not report into the closed session");
  assert.equal(aborted, true);
  assert.equal(f.widgets.get("memory-worlds"), undefined);
});

test("state restoration unions exposure outside the active branch and source IDs preserve entry parentage", () => {
  const fallback = { ...initialState(parseConfig({}, {}), null), captureEnabled: true, captureAuthority: "a", exposedAuthorities: ["a"] };
  const all = [{ type: "custom", id: "x", customType: EXPOSURE_TYPE, data: { exposedAuthorities: ["a", "b"], exposedScopes: [] } }];
  const restored = restoreState([], all, fallback);
  assert.equal(restored.captureEnabled, false);
  assert.deepEqual(restored.exposedAuthorities, ["a", "b"]);
  assert.equal(expose(restored, []), false);
  const entry = entryEpisode("session", message("child", "parent", "text"));
  assert.equal(entry.parent_entry_id, "parent");
  assert.deepEqual(entry, entryEpisode("session", message("child", "parent", "text")));
});

test("retrieval bounds evidence and strips terminal control sequences", () => {
  const result = { results: [{ authority_id: "a", world_id: "w", scope_id: rootScope, record_type: "source", id: "e", snippet: `\x1b[2J${"x".repeat(5000)}` }], failures: [], complete: false };
  const context = memoryContext(result, 512);
  assert(context.length <= 512);
  assert(!context.includes("\x1b"));
  assert.match(context, /local\/a\/w\/00000000-0000-4000-8000-000000000001 source e/);
});


test("private invocation capture can live inside a team world without enabling shared transcript capture", async () => {
  const f = fixture({ writeScope: { world_id: "shared", scope_id: privateScope }, automaticCapture: true });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  f.entries.push(message("private-work", f.entries.at(-1).id, "private child note"));
  await f.run("agent_end");
  assert.equal(f.captures.length, 1);
  assert.equal(f.captures[0].worldId, "shared"); assert.equal(f.captures[0].scopeId, privateScope);
  f.client.scope = async selected => ({ ...selected, id: selected.scope_id, kind: "world-shared" });
  await f.command(`target shared ${rootScope}`);
  assert(f.notices.some(notice => /requires agent-persistent or invocation-private/.test(notice.text)));
});

test("same-authority sibling-private retrieval stops automatic capture through branch changes and reload", async () => {
  const f = fixture({ writeScope: { world_id: "private", scope_id: privateScope }, automaticCapture: true, retrieval: { enabled: true } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const clean = [...f.entries];
  f.client.searchScopes = async () => ({ results: [sourceHit({ scope_id: siblingScope, snippet: "sibling scratch" })], failures: [], complete: true });
  await f.run("before_agent_start", { messageType: "user", prompt: "scratch", systemPrompt: "Original" });
  assert.match(f.widgets.get("memory-worlds"), /capture off.*private scope exposure/);
  f.setBranch(clean); await f.run("session_tree"); await f.run("session_compact"); await f.command("capture on");
  assert(f.notices.some(notice => /clean session/.test(notice.text)));
  f.entries.push(message("after-sibling", f.entries.at(-1).id, "mixed context"));
  await f.run("agent_end"); assert.equal(f.captures.length, 0);
});

test("reading the same world's shared scope keeps a narrower private capture target enabled", async () => {
  const f = fixture({ writeScope: { world_id: "private", scope_id: privateScope }, automaticCapture: true, retrieval: { enabled: true } });
  await f.run("session_start", { reason: "startup" });
  f.client.searchScopes = async () => ({ results: [sourceHit({ scope_id: rootScope, snippet: "world shared finding" })], failures: [], complete: true });
  const result = await f.run("before_agent_start", { messageType: "user", prompt: "finding", systemPrompt: "Original" });
  assert.match(result.systemPrompt, /Original/); assert.match(result.systemPrompt, /scope boundaries/);
  f.entries.push(message("private-summary", f.entries.at(-1).id, "narrow private followup"));
  await f.run("agent_end"); assert.equal(f.captures.length, 1);
  assert.equal(f.captures[0].scopeId, privateScope);
});

test("lifecycle capture flushes before compaction and shutdown with immutable receipt retries", async () => {
  const f = fixture({ automaticCapture: true }); await f.run("session_start", { reason: "startup" }); await f.connect();
  f.entries.push(message("precompact", f.entries.at(-1).id, "flush before summary"));
  await f.run("session_before_compact"); await f.run("session_compact");
  f.entries.push(message("shutdown-note", f.entries.at(-1).id, "flush at shutdown"));
  await f.run("session_shutdown", { reason: "quit" });
  assert.deepEqual(f.captures.map(capture => capture.input.source_entry_id), ["precompact", "shutdown-note"]);
});

test("scoped selected publication retries exactly and does not enable automatic capture", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  await f.command(`share shared ${rootScope} Selected release note`);
  await f.command(`share shared ${rootScope} Selected release note`);
  assert.equal(f.publications.length, 2); assert.deepEqual(f.publications[0], f.publications[1]);
  assert.equal(f.publications[0].input.content, "Selected release note");
  assert(!JSON.stringify(f.entries).includes("Selected release note"));
  assert.match(f.widgets.get("memory-worlds"), /capture off/);
});

test("native graph tool records private projected memory and exposes no publication tool", async () => {
  const selected = { world_id: "private", scope_id: privateScope };
  const f = fixture({ writeScope: selected, graphAliases: { project: selected } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  f.entries.push({ type: "message", id: "call", parentId: f.entries.at(-1).id, timestamp, message: { role: "assistant", content: [{ type: "toolCall", id: "graph-call", name: "graph", arguments: {} }] } });
  const result = await f.tools.get("graph").execute("graph-call", { action: "add", content: "selected durable claim", source: "message" }, undefined, undefined, f.ctx);
  assert.equal(f.captures[0].scopeId, privateScope); assert.equal(f.captures[0].input.project, true);
  assert.equal(f.captures[0].input.metadata.graphiti_source, "message");
  assert.match(result.content[0].text, /scoped-receipt/); assert.equal(f.tools.has("memory_publish"), false);
});


test("forks create a new context invocation while retaining stable agent UUID and monotonic exposure", async () => {
  const f = fixture({ writeScope: { world_id: "private", scope_id: privateScope } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const first = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  await f.run("session_start", { reason: "fork" }); await f.connect();
  const fork = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(first.agentUuid, fork.agentUuid);
  assert.notEqual(first.boundContext.id, fork.boundContext.id);
  assert.notEqual(first.boundContext.invocation_id, fork.boundContext.invocation_id);
});

test("scoped source hits from another private world stop same-authority automatic capture", async () => {
  const f = fixture({ automaticCapture: true, retrieval: { enabled: true } });
  await f.run("session_start", { reason: "startup" });
  f.client.searchScopes = async () => ({ results: [sourceHit({ world_id: "other-private", scope_id: siblingScope, snippet: "other context" })], failures: [], complete: true });
  await f.run("before_agent_start", { messageType: "user", prompt: "other context" });
  assert.match(f.widgets.get("memory-worlds"), /capture off.*private scope exposure/);
});

test("scoped read selection changes bind a new immutable context", async () => {
  const f = fixture({ writeScope: { world_id: "private", scope_id: privateScope } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const first = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data.boundContext;
  await f.command(`read private ${siblingScope}`);
  const changed = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data.boundContext;
  assert.notEqual(first.id, changed.id);
  assert(changed.read_scopes.some(scope => scope.scope_id === siblingScope));
});

test("configured filesystem spool makes shutdown local and survives reopening without credential disclosure", async () => {
  const folder = await mkdtemp(join(tmpdir(), "mw-extension-spool-"));
  try {
    const selected = { world_id: "private", scope_id: privateScope };
    const options = { writeScope: selected, automaticCapture: true, spoolDirectory: join(folder, "queue") };
    const f = fixture(options); await f.run("session_start", { reason: "startup" }); await f.connect();
    f.entries.push(message("offline-entry", f.entries.at(-1).id, "private offline note"));
    f.client.identity = async () => assert.fail("shutdown must not contact the daemon");
    f.client.captureScope = async () => assert.fail("shutdown must only enqueue");
    await f.run("session_shutdown", { reason: "quit" });
    const { MemorySpool } = await import("@josephjohncox/memory-worlds-pi/spool");
    assert.equal((await new MemorySpool(options.spoolDirectory).status()).pending, 1);
    const reopened = fixture(options); reopened.entries.push(...structuredClone(f.entries));
    const captures = [];
    reopened.client.captureScope = async (scope, input) => { captures.push(input); return { episode: { ...input, ...scope, id: "durable" }, replayed: false }; };
    await reopened.run("session_start", { reason: "startup" });
    await reopened.command("spool drain");
    assert.equal(captures.length, 1); assert.equal(captures[0].content, "private offline note");
    assert.equal((await new MemorySpool(options.spoolDirectory).status()).pending, 0);
  } finally { await rm(folder, { recursive: true, force: true }); }
});


test("graph command retries retain their original context after read selection rebinds", async () => {
  const selected = { world_id: "private", scope_id: privateScope };
  const f = fixture({ writeScope: selected, graphAliases: { project: selected } });
  await f.run("session_start", { reason: "startup" });
  await f.commands.get("graph").handler("add Stable selected claim", f.ctx);
  const first = structuredClone(f.captures[0].input);
  await f.command(`read private ${siblingScope}`);
  await f.commands.get("graph").handler("add Stable selected claim", f.ctx);
  assert.equal(f.captures.length, 2); assert.deepEqual(f.captures[1].input, first);
});


test("graph on an unbound generated profile refuses locally with alias guidance and changes nothing", async () => {
  const f = fixture();
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const footer = f.widgets.get("memory-worlds"), saved = JSON.stringify(f.entries), mark = f.calls.length, notices = f.notices.length;
  assert.match(footer, /^memory: online/);
  await f.commands.get("graph").handler("search bearing", f.ctx);
  await f.commands.get("graph").handler("episodes", f.ctx);
  await f.commands.get("graph").handler("both", f.ctx);
  await f.commands.get("graph").handler("project", f.ctx);
  await f.commands.get("graph").handler("add synthetic note must not be recorded", f.ctx);
  await f.commands.get("graph").handler("ingest /nonexistent/no-read-without-scope.md", f.ctx);
  await f.commands.get("graph").handler("global", f.ctx);
  const fresh = f.notices.slice(notices);
  assert.equal(fresh.length, 7);
  assert(fresh.every(notice => notice.type === "warning"), JSON.stringify(fresh));
  for (const notice of fresh.slice(0, -1)) assert.match(notice.text, /\/memory alias project WORLD SCOPE/);
  assert.match(fresh.at(-1).text, /\/memory alias global WORLD SCOPE/);
  assert.equal(f.widgets.get("memory-worlds"), footer, "a missing binding is not a connection failure");
  assert.equal(JSON.stringify(f.entries), saved, "no intent, selection or exposure state is recorded");
  const dispatched = f.calls.slice(mark);
  for (const name of ["searchScopes", "searchMounts", "episodes", "captureScope", "publishScope"]) assert(!dispatched.includes(name), `unexpected ${name} dispatch`);
});

test("a both graph request fails closed when only one alias is bound and never falls back", async () => {
  const selected = { world_id: "private", scope_id: privateScope };
  const f = fixture({ graphAliases: { project: selected } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const footer = f.widgets.get("memory-worlds"), saved = JSON.stringify(f.entries), mark = f.calls.length;
  await assert.rejects(f.tools.get("graph").execute("g", { action: "search", query: "bearing", scope: "both" }, undefined, undefined, f.ctx), /\/memory alias global WORLD SCOPE/);
  await f.commands.get("graph").handler("search bearing", f.ctx);
  assert.equal(f.notices.at(-1).type, "warning");
  assert.match(f.notices.at(-1).text, /\/memory alias global WORLD SCOPE/);
  assert.equal(f.widgets.get("memory-worlds"), footer);
  assert.equal(JSON.stringify(f.entries), saved);
  const dispatched = f.calls.slice(mark);
  for (const name of ["searchScopes", "episodes", "captureScope"]) assert(!dispatched.includes(name), `unexpected ${name} dispatch`);
});

test("a proven run-shared audience can feed automatic invocation-private capture", async () => {
  const selected = { world_id: "private", scope_id: privateScope };
  const f = fixture({ writeScope: selected, automaticCapture: true, retrieval: { enabled: true } });
  const flowChecks = [];
  f.client.canFlow = async (reads, target) => { flowChecks.push({ reads, target }); return true; };
  await f.run("session_start", { reason: "startup" });
  f.client.searchScopes = async () => ({ results: [sourceHit({ scope_id: siblingScope, snippet: "run-shared brief" })], failures: [], complete: true });
  await f.run("before_agent_start", { messageType: "user", prompt: "brief" });
  f.entries.push(message("private-working-note", f.entries.at(-1).id, "private analysis after reading shared brief"));
  await f.run("agent_end");
  assert.equal(f.captures.length, 1); assert.equal(f.captures[0].scopeId, privateScope);
  assert(flowChecks.some(check => check.reads.some(scope => scope.scope_id === siblingScope) && check.target.scope_id === privateScope));
  f.client.canFlow = async () => false;
  f.entries.push(message("after-acl-change", f.entries.at(-1).id, "do not capture into a now wider audience"));
  await f.run("agent_end"); assert.equal(f.captures.length, 1);
  assert.match(f.widgets.get("memory-worlds"), /capture off/);
});


test("credential rotation disables inherited capture and explicit re-enable starts at the new leaf", async () => {
  const options = { writeScope: { world_id: "private", scope_id: privateScope }, automaticCapture: true };
  const original = fixture(options); await original.run("session_start", { reason: "startup" }); await original.connect();
  original.entries.push(message("old-unacknowledged", original.entries.at(-1).id, "old credential note"));
  const reopened = fixture(options); reopened.entries.push(...structuredClone(original.entries));
  reopened.client.identity = async () => ({ authority_id: "a", credential_id: "rotated" });
  reopened.client.bindContext = async input => ({ ...input, id: randomUUID(), invocation_id: randomUUID(), credential_id: "rotated" });
  await reopened.run("session_start", { reason: "startup" });
  await reopened.run("agent_end"); assert.equal(reopened.captures.length, 0);
  assert.match(reopened.widgets.get("memory-worlds"), /capture off/);
  assert(reopened.notices.some(notice => /credential or authority changed/.test(notice.text)));
  await reopened.command("capture on");
  reopened.entries.push(message("new-credential-entry", reopened.entries.at(-1).id, "new future note"));
  await reopened.run("agent_end");
  assert.deepEqual(reopened.captures.map(capture => capture.input.source_entry_id), ["new-credential-entry"]);
});


test("optional correction review proposes bounded private memories without automatic writes", async () => {
  let reviews = 0;
  const f = fixture({ reviewCorrections: true }, { review: async selected => { reviews++; return [{ content: "Prefer explicit retry bounds", sourceEntryIds: [selected[0].entryId], reason: "correction", confidence: 0.8 }]; } });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  f.entries.push(message("correction-source", f.entries.at(-1).id, "Actually, use explicit retry bounds."));
  await f.run("before_agent_start", { messageType: "user", prompt: "Actually, use explicit retry bounds.", systemPrompt: "Base policy" });
  await f.run("before_agent_start", { messageType: "user", prompt: "Actually, use explicit retry bounds.", systemPrompt: "Base policy" });
  assert.equal(reviews, 1); assert.equal(f.captures.length, 0); assert.equal(f.publications.length, 0);
  assert(f.entries.some(entry => entry.customType === "memory-worlds:curation-proposals:v1"));
  assert(f.notices.some(notice => /nothing saved/.test(notice.text)));
});

test("an offline source keeps its original flow guard when later safe reads broaden session exposure", async () => {
  const folder = await mkdtemp(join(tmpdir(), "mw-flow-intent-"));
  try {
    const f = fixture({ writeScope: { world_id: "private", scope_id: privateScope }, automaticCapture: true, retrieval: { enabled: true }, spoolDirectory: join(folder, "queue") });
    f.client.canFlow = async () => true;
    await f.run("session_start", { reason: "startup" }); await f.connect();
    f.entries.push(message("before-later-read", f.entries.at(-1).id, "first private note"));
    f.client.captureScope = async () => { throw new Error("lost acknowledgment"); };
    await f.run("agent_end");
    f.client.searchScopes = async () => ({ results: [sourceHit({ scope_id: siblingScope, snippet: "safe run brief" })], failures: [], complete: true });
    await f.run("before_agent_start", { messageType: "user", prompt: "brief" });
    f.entries.push(message("after-later-read", f.entries.at(-1).id, "second private note"));
    const delivered = [];
    f.client.captureScope = async (target, input) => { delivered.push(input); return { episode: { ...input, ...target, id: randomUUID() }, replayed: true }; };
    await f.run("agent_end");
    assert.equal(delivered.length, 2);
    const { MemorySpool } = await import("@josephjohncox/memory-worlds-pi/spool");
    assert.equal((await new MemorySpool(join(folder, "queue")).status()).pending, 0);
  } finally { await rm(folder, { recursive: true, force: true }); }
});


test("a delegated Pi session binds the server's fixed agent UUID instead of inventing an identity", async () => {
  const fixedAgent = "00000000-0000-4000-8000-000000000099";
  const f = fixture({ writeScope: { world_id: "private", scope_id: privateScope } });
  f.client.identity = async () => ({ authority_id: "a", credential_id: "fixture", restricted: true, agent_uuid: fixedAgent, invocation_id: siblingScope });
  f.client.bindContext = async input => { assert.equal(input.agent_id, fixedAgent); return { ...input, id: randomUUID(), credential_id: "fixture", invocation_id: siblingScope }; };
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const state = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(state.agentUuid, fixedAgent); assert.equal(state.boundContext.invocation_id, siblingScope);
});


test("malformed current session scope bindings fail closed", () => {
  const fallback = initialState(parseConfig({}, {}), null);
  const malformed = { ...fallback, captureEnabled: true, readScopes: [{ world_id: "private", scope_id: "invalid" }] };
  const entry = { type: "custom", customType: STATE_TYPE, data: malformed };
  assert.throws(() => restoreState([entry], [entry], fallback), /Invalid scope/);
});

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const settle = () => new Promise(resolve => setImmediate(resolve));
const identityResult = { authority_id: "a", credential_id: "fixture" };

test("session start and ordinary turns never use the service with every opt-in off, even for alias and named-agent configuration", async () => {
  const alias = { world_id: "@personal", scope_id: "@notes" };
  const f = fixture({ agent: "@architect", readScopes: [alias], writeScope: alias, graphAliases: { project: alias } });
  await f.run("session_start", { reason: "startup" });
  assert(!JSON.stringify(f.entries).includes("@personal"), "startup must not append unresolved aliases as selections");
  assert.equal(f.widgets.get("memory-worlds"), "memory: not connected • capture off • sharing private");
  const policy = await f.run("before_agent_start", { messageType: "user", prompt: "Actually, remember this ordinary prompt", systemPrompt: "Base" });
  assert.match(policy.systemPrompt, /Memory Worlds policy/);
  f.entries.push(message("turn", null, "ordinary answer", "assistant"));
  await f.run("agent_end"); await f.run("session_before_compact"); await f.run("session_compact");
  await f.run("session_tree"); await f.run("session_shutdown", { reason: "quit" });
  assert.deepEqual(f.calls, []);
  assert(!JSON.stringify(f.entries).includes("@personal"));
  assert(!f.notices.some(notice => notice.type === "error"));
  assert.equal(f.captures.length, 0); assert.equal(f.publications.length, 0);
});

test("an ordinary turn after the first connection still makes no service request unless automation is enabled", async () => {
  const f = fixture();
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const before = f.calls.length;
  await f.run("before_agent_start", { messageType: "user", prompt: "ordinary", systemPrompt: "Base" });
  await f.run("agent_end"); await f.run("session_before_compact"); await f.run("session_compact");
  assert.equal(f.calls.length, before);
});

test("concurrent first uses share one initialization attempt and later uses do not repeat it", async () => {
  const f = fixture(), gate = deferred(); let identities = 0;
  f.client.identity = async () => { identities++; await gate.promise; return identityResult; };
  await f.run("session_start", { reason: "startup" });
  const status = f.tools.get("memory_status"), search = f.tools.get("memory_search");
  const pending = [status.execute("one", {}, undefined, undefined, f.ctx), search.execute("two", { query: "bearing" }, undefined, undefined, f.ctx), f.command("worlds")];
  await settle();
  assert.equal(identities, 1);
  assert.match(f.widgets.get("memory-worlds"), /^memory: connecting/);
  gate.resolve();
  await Promise.all(pending);
  await status.execute("three", {}, undefined, undefined, f.ctx);
  assert.equal(identities, 1);
  assert.match(f.widgets.get("memory-worlds"), /^memory: online/);
  assert.equal(f.entries.filter(entry => entry.customType === STATE_TYPE && entry.data.boundContext).length, 1);
});

test("a transient first failure keeps saved selections and the next explicit use recovers in the same session", async () => {
  const f = fixture({ automaticCapture: true });
  const healthy = f.client.identity; let down = true, attempts = 0;
  f.client.identity = async (...args) => { attempts++; if (down) throw new Error("connection refused"); return healthy(...args); };
  await f.run("session_start", { reason: "startup" });
  const before = structuredClone(f.entries);
  await f.command("status");
  assert.match(f.widgets.get("memory-worlds"), /^memory: offline • capture on \(unverified\)/);
  assert.equal(f.notices.at(-1).type, "error");
  assert.deepEqual(f.entries, before, "a failed attempt must not write or erase selections");
  await f.run("agent_end");
  assert.equal(f.captures.length, 0);
  down = false;
  await f.command("status");
  assert.match(f.widgets.get("memory-worlds"), /^memory: online • capture on •/);
  const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(saved.captureEnabled, true);
  assert.deepEqual(saved.writeScope, { world_id: "private", scope_id: privateScope });
  assert.equal(attempts, 3, "each explicit use retried once; the successful attempt was not repeated");
});

test("a sole caller abort cancels the unshared attempt and never receives a result, and a later use retries", async () => {
  const f = fixture(), gate = deferred(), seen = [];
  f.client.identity = async signal => { seen.push(signal); await gate.promise; return identityResult; };
  await f.run("session_start", { reason: "startup" });
  const abort = new AbortController();
  const lone = f.tools.get("memory_search").execute("lone", { query: "bearing" }, abort.signal, undefined, f.ctx);
  const rejected = assert.rejects(lone, error => error.name === "AbortError");
  await settle(); abort.abort(); await rejected;
  assert.equal(seen[0].aborted, true);
  assert.match(f.widgets.get("memory-worlds"), /^memory: not connected/);
  gate.resolve(); await settle();
  assert(!f.entries.some(entry => entry.customType === STATE_TYPE && entry.data.boundContext), "a cancelled attempt must not commit its binding");
  assert.equal(f.calls.includes("searchScopes"), false);
  await f.connect();
  assert.equal(seen.length, 2);
  assert.match(f.widgets.get("memory-worlds"), /^memory: online/);
});

test("one caller aborting leaves the shared attempt running for the other caller", async () => {
  const f = fixture(), gate = deferred(), seen = [];
  f.client.identity = async signal => { seen.push(signal); await gate.promise; return identityResult; };
  await f.run("session_start", { reason: "startup" });
  const abort = new AbortController(), search = f.tools.get("memory_search");
  const first = search.execute("first", { query: "bearing" }, abort.signal, undefined, f.ctx);
  const second = search.execute("second", { query: "bearing" }, undefined, undefined, f.ctx);
  const rejected = assert.rejects(first, error => error.name === "AbortError");
  await settle(); abort.abort(); await rejected;
  assert.equal(seen.length, 1); assert.equal(seen[0].aborted, false);
  gate.resolve();
  assert.match((await second).content[0].text, /bearing/);
  assert.equal(seen.length, 1);
});

test("initialization cannot commit, expose or paint after shutdown, a new session or tree navigation", async () => {
  for (const kind of ["shutdown", "new", "tree"]) {
    const f = fixture(), gate = deferred();
    f.client.identity = async () => { await gate.promise; return identityResult; };
    await f.run("session_start", { reason: "startup" });
    const stale = assert.rejects(f.tools.get("memory_status").execute("stale", {}, undefined, undefined, f.ctx));
    await settle();
    if (kind === "shutdown") await f.run("session_shutdown", { reason: "quit" });
    else if (kind === "new") await f.run("session_start", { reason: "new" });
    else await f.run("session_tree");
    await stale; // The obsolete caller must return even if its transport ignores abort.
    const noticesBefore = f.notices.length, widget = f.widgets.get("memory-worlds"), entriesBefore = structuredClone(f.entries);
    gate.resolve(); await settle();
    assert.deepEqual(f.entries, entriesBefore, kind);
    assert(!f.calls.includes("bindContext"), kind);
    assert.equal(f.notices.length, noticesBefore, kind);
    assert.equal(f.widgets.get("memory-worlds"), widget, kind);
    assert.doesNotMatch(String(f.widgets.get("memory-worlds")), /online/, kind);
  }
});

test("tree navigation drops verification, restores local state without the service and verifies again on next use", async () => {
  const f = fixture({ automaticCapture: true });
  await f.run("session_start", { reason: "startup" }); await f.connect();
  const identities = () => f.calls.filter(name => name === "identity").length;
  assert.equal(identities(), 1);
  const used = f.calls.length;
  await f.run("session_tree");
  assert.equal(f.calls.length, used);
  assert.match(f.widgets.get("memory-worlds"), /^memory: not connected • capture on \(unverified\)/);
  await f.connect();
  assert.equal(identities(), 2);
  assert.match(f.widgets.get("memory-worlds"), /^memory: online/);
});

test("local off and private controls, help and unknown words need no daemon", async () => {
  const f = fixture({ automaticCapture: true, sharing: { classifier: { provider: "fixture", model: "small" } } });
  f.client.identity = async () => { throw new Error("blackholed"); };
  await f.run("session_start", { reason: "startup" });
  for (const text of ["capture off", "sharing private", "sharing status", "target off", "bogus", "help"]) await f.command(text);
  assert.deepEqual(f.calls, []);
  assert(!f.notices.some(notice => notice.type === "error"));
  const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(saved.captureEnabled, false); assert.equal(saved.writeScope, undefined);
});

test("the interactive Capture editor saves exact text, including literal on and off, without changing automatic capture", async () => {
  for (const [overrides, widget] of [[{}, /capture off/], [{ automaticCapture: true }, /capture on/]]) {
    const f = fixture(overrides); await f.run("session_start", { reason: "startup" });
    f.ctx.hasUI = true;
    let note = "";
    f.ctx.ui.select = async () => "capture";
    f.ctx.ui.editor = async () => note;
    const texts = ["on", "off", " on\n", "off  \nsecond line"];
    for (const text of texts) { note = text; await f.command(""); }
    assert.deepEqual(f.captures.map(item => item.input.content), texts);
    assert.deepEqual(f.captures.map(item => [item.worldId, item.scopeId]), texts.map(() => ["private", privateScope]));
    assert.match(f.widgets.get("memory-worlds"), widget);
    assert(!f.notices.some(notice => notice.type === "error"));
  }
});

test("typed capture on and off remain explicit switches and save no note", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  await f.command("capture on");
  assert.match(f.widgets.get("memory-worlds"), /capture on/);
  await f.command("capture off");
  assert.match(f.widgets.get("memory-worlds"), /capture off/);
  assert.deepEqual(f.captures, []);
  assert(!f.notices.some(notice => notice.type === "error"));
});

test("cancelling or blanking the Capture editor neither connects nor changes state", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  f.ctx.hasUI = true;
  f.ctx.ui.select = async () => "capture";
  const entries = f.entries.length, notices = f.notices.length;
  for (const answer of [undefined, "", "  \n\t"]) { f.ctx.ui.editor = async () => answer; await f.command(""); }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.captures, []);
  assert.equal(f.entries.length, entries);
  assert.equal(f.notices.length, notices);
  assert.match(f.widgets.get("memory-worlds"), /^memory: not connected • capture off/);
});

test("short and full help are task-first, offline and show meaning only when opted in", async () => {
  const absent = fixture();
  // No session start: neither configuration nor state exists yet.
  for (const text of ["", "help", "bogus", "help everything"]) {
    await absent.command(text);
    const help = absent.notices.at(-1).text;
    assert.equal(absent.notices.at(-1).type, "info", text);
    for (const phrase of ["capture TEXT", "search WORDS", "get N", "supersede OLD_ID REPLACEMENT_ID", "help all", "/graph"]) assert(help.includes(phrase), `${text}: ${phrase}`);
    assert.doesNotMatch(help, /meaning|import DIRECTORY|capture on\|off/, text);
    assert(help.split("\n").length < 10, "short help stays short");
  }
  await absent.command("help all");
  const full = absent.notices.at(-1).text;
  for (const phrase of ["capture TEXT", "capture on|off", "search [--history] QUERY", "get NUMBER_OR_ID", "supersede OLD_ID REPLACEMENT_ID", "meaning QUERY (needs semanticSearch)", "suggestions", "remember ID", "discover [WORLD]", "sharing private|review", "publish MOUNT WORLD TEXT", "import DIRECTORY", "spool status|drain", "/graph"]) assert(full.includes(phrase), phrase);
  assert.deepEqual(absent.calls, []);
  assert.equal(absent.entries.length, 0);

  const opted = fixture({ semanticSearch: true }); await opted.run("session_start", { reason: "startup" });
  opted.client.identity = async () => { throw new Error("blackholed"); };
  for (const text of ["", "help", "bogus"]) { await opted.command(text); assert.match(opted.notices.at(-1).text, /meaning QUERY/, text); }
  await opted.command("help all");
  assert.match(opted.notices.at(-1).text, /import DIRECTORY/);
  assert.deepEqual(opted.calls, [], "help never uses the service");
  assert(!opted.notices.some(notice => notice.type === "error"));
});

test("a never-connected shutdown does no service or spool work; reopening preserves the capture window with or without aliases", async () => {
  const folder = await mkdtemp(join(tmpdir(), "mw-never-connected-"));
  try {
    const alias = { world_id: "@personal", scope_id: "@notes" };
    for (const [index, references] of [{}, { readScopes: [alias], writeScope: alias }].entries()) {
      const options = { ...references, automaticCapture: true, spoolDirectory: join(folder, String(index)) };
      const first = usabilityClient(fixture(options));
      first.entries.push(message("before", null, "earlier history"));
      first.client.identity = async () => { throw new Error("blackholed"); };
      await first.run("session_start", { reason: "startup" });
      first.entries.push(message("unsent", first.entries.at(-1).id, "private note that stays in the Pi session"));
      await first.run("agent_end");
      const before = first.calls.length;
      await first.run("session_shutdown", { reason: "quit" });
      assert.equal(first.calls.length, before);
      const { MemorySpool } = await import("@josephjohncox/memory-worlds-pi/spool");
      assert.equal((await new MemorySpool(options.spoolDirectory).status()).pending, 0);
      const reopened = usabilityClient(fixture(options));
      reopened.entries.push(...structuredClone(first.entries));
      await reopened.run("session_start", { reason: "resume" });
      assert.deepEqual(reopened.calls, []);
      await reopened.run("agent_end");
      assert.deepEqual(reopened.captures.map(capture => capture.input.source_entry_id), ["unsent"]);
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("local capture and target off do not discard pending alias reads or graph bindings, even across resume", async () => {
  const alias = { world_id: "@personal", scope_id: "@notes" };
  const options = { readScopes: [alias], writeScope: alias, graphAliases: { project: alias }, automaticCapture: true };
  const selected = { world_id: "private", scope_id: privateScope };
  for (const command of ["capture off", "target off"]) {
    const first = usabilityClient(fixture(options));
    await first.run("session_start", { reason: "startup" });
    await first.command(command);
    assert.deepEqual(first.calls, []);
    const f = usabilityClient(fixture(options));
    f.entries.push(...structuredClone(first.entries));
    await f.run("session_start", { reason: "resume" });
    await f.connect();
    const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
    assert.equal(saved.captureEnabled, false);
    assert.deepEqual(saved.writeScope, command === "capture off" ? selected : undefined);
    assert.deepEqual(saved.readScopes, [selected]);
    assert.deepEqual(saved.graphAliases.project, selected);
    assert.equal(saved.pendingAliases, undefined);
  }
});

test("changing an unresolved profile cannot redirect its offline backlog", async () => {
  const alias = { world_id: "@personal", scope_id: "@notes" };
  const options = { readScopes: [alias], writeScope: alias, automaticCapture: true };
  const first = fixture(options);
  await first.run("session_start", { reason: "startup" });
  first.entries.push(message("private-before-change", first.entries.at(-1).id, "unbound private note"));
  const f = usabilityClient(fixture({ ...options, writeScope: { ...alias, scope_id: "@other" } }));
  f.entries.push(...structuredClone(first.entries));
  await f.run("session_start", { reason: "resume" });
  assert.deepEqual(f.calls, []);
  await f.connect(); await f.run("agent_end");
  const saved = f.entries.at(-1).data;
  assert.equal(saved.captureEnabled, false);
  assert.equal(saved.writeScope, undefined);
  assert.equal(f.captures.length, 0);
  assert(f.notices.some(item => item.type === "warning" && /profile changed/.test(item.text)));
});

test("an unavailable live flow check does not commit pending aliases or turn capture off", async () => {
  const alias = { world_id: "@personal", scope_id: "@notes" };
  const f = usabilityClient(fixture({ readScopes: [alias], writeScope: alias, automaticCapture: true }));
  await f.run("session_start", { reason: "startup" });
  const saved = structuredClone(f.entries);
  f.client.canFlow = async () => { throw new Error("connection interrupted"); };
  await assert.rejects(f.connect(), /connection interrupted/);
  assert.deepEqual(f.entries, saved);
  assert.match(f.widgets.get("memory-worlds"), /offline • capture on \(unverified\)/);
  f.client.canFlow = async () => false;
  await f.connect();
  assert.equal(f.entries.at(-1).data.captureEnabled, false, "an actual denial disables capture");
  assert.equal(f.entries.at(-1).data.writeScope.scope_id, privateScope);
  assert.equal(f.captures.length, 0);
});

test("a config alias enables its automation at first connection and keeps the session's original capture window", async () => {
  const alias = { world_id: "@personal", scope_id: "@notes" };
  const f = usabilityClient(fixture({ readScopes: [alias], writeScope: alias, automaticCapture: true }));
  f.entries.push(message("before-start", null, "history before the session window"));
  await f.run("session_start", { reason: "startup" });
  assert.match(f.widgets.get("memory-worlds"), /capture on \(unverified\)/);
  assert.equal(f.entries.at(-1).data.captureAfterId, "before-start");
  assert.equal(f.entries.at(-1).data.writeScope, undefined);
  f.entries.push(message("after-start", f.entries.at(-1).id, "first turn"));
  await f.run("agent_end");
  const saved = f.entries.filter(entry => entry.customType === STATE_TYPE).at(-1).data;
  assert.equal(saved.captureEnabled, true); assert.equal(saved.captureAfterId, "before-start");
  assert.deepEqual(f.captures.map(capture => capture.input.source_entry_id), ["after-start"]);
});

const selected = { world_id: "private", scope_id: privateScope };
const original = `START ${"x".repeat(1000)} TAIL`;
const episode = (overrides = {}) => ({ ...world, ...selected, id: episodeId, content: original, occurred_at: timestamp, source_id: "fixture-note", sequence: 1, digest: "d", ...overrides });
const exposures = f => f.entries.filter(entry => entry.customType === EXPOSURE_TYPE);
const commandWith = (f, text, signal) => f.commands.get("memory").handler(text, { ...f.ctx, signal });

test("/memory search is a keyword source search with copyable IDs, scope provenance, bounded snippets and no graph or model", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  let sent;
  f.client.searchScopes = async (scopes, query, mode, limit, _signal, entities) => { sent = { scopes, query, mode, limit, entities }; return { results: [sourceHit({ snippet: "\x1b[31m\u2026worn bearing\nneeds service" })], failures: [], complete: true }; };
  f.client.searchMounts = async () => ({ results: [sourceHit({ mount_id: "team", id: "f".repeat(32), world_id: "shared", world_name: "Team", scope_name: "Shared", snippet: "remote bearing" })], failures: [], complete: true });
  await f.command("search bearing service");
  assert.deepEqual(sent, { scopes: [selected], query: "bearing service", mode: "source", limit: 5, entities: false });
  const text = f.notices.at(-1).text;
  assert.match(text, new RegExp(`1\\. ${episodeId} \u00b7 ${timestamp.replaceAll(".", "\\.")} \u00b7 Private/Notes`));
  assert.match(text, new RegExp(`scope private/${privateScope}`));
  assert.match(text, /worn bearing needs service/);
  assert.match(text, /REMOTE mount team; not openable locally/);
  assert(!text.includes("\x1b"));
  assert.deepEqual(exposures(f).at(-1).data.exposedScopes, [`a/private/${privateScope}`, `a/shared/${privateScope}`].sort());
  // First explicit use performs the existing lazy session bind, but a source
  // search never invokes graph extraction, curation or episode hydration.
  for (const forbidden of ["curate", "episodes", "getSource"]) assert(!f.calls.includes(forbidden), forbidden);
  f.client.searchMounts = async () => ({ results: Array.from({ length: 5 }, (_, index) => sourceHit({ mount_id: "team", id: String(index).repeat(32), world_id: "shared", snippet: `remote ${index}` })), failures: [], complete: true });
  await f.command("search bearing service");
  assert.match(f.notices.at(-1).text, new RegExp(`1\\. ${episodeId}`), "a full mount result cannot crowd out local matches");
  f.client.searchScopes = async () => ({ results: [], failures: [], complete: true }); f.client.searchMounts = async () => ({ results: [], failures: [], complete: true });
  await f.command("search nothing");
  assert.match(f.notices.at(-1).text, /No matching source in the selected scopes/);
  f.client.searchMounts = async () => ({ results: [], failures: [{ mount_id: "team", error: "unavailable" }], complete: false });
  await f.command("search nothing");
  assert.equal(f.notices.at(-1).type, "warning"); assert.match(f.notices.at(-1).text, /partial/);
  const none = fixture({ readScopes: [] }); await none.run("session_start", { reason: "startup" });
  await none.command("search nothing");
  assert.match(none.notices.at(-1).text, /No local read scope or remote mount is selected/);
});

test("/memory get opens one original in explicitly selected scopes, bounded and exposed before the text is released", async () => {
  const f = fixture({ retrieval: { maxChars: 256 } }); await f.run("session_start", { reason: "startup" });
  let request;
  f.client.getSource = async (id, scopes) => { request = { id, scopes }; return episode(); };
  const before = exposures(f).length; let atNotify;
  const notify = f.ctx.ui.notify;
  f.ctx.ui.notify = (text, type) => { if (/^Source /.test(text)) atNotify = exposures(f).length; notify(text, type); };
  await f.command(`get ${episodeId}`);
  f.ctx.ui.notify = notify;
  assert.deepEqual(request, { id: episodeId, scopes: [selected] });
  assert.equal(atNotify, before + 1, "exposure is appended before the human receives text");
  assert.deepEqual(exposures(f).at(-1).data.exposedScopes, [`a/private/${privateScope}`]);
  const text = f.notices.at(-1).text;
  assert.match(text, new RegExp(`^Source ${episodeId} \u00b7 `)); assert.match(text, /START x+/);
  assert(!text.includes("TAIL"));
  assert.match(text, /\[truncated: showing the first 256 of 1011 characters\]$/);
  f.client.getSource = async () => episode({ content: "short exact original" });
  await f.command(`get ${episodeId}`);
  assert.match(f.notices.at(-1).text, /\nshort exact original$/);
  for (const bad of ["", "123", episodeId.toUpperCase(), `${episodeId} ${privateScope}`, `${privateScope}`]) {
    const used = f.calls.filter(name => name === "getSource").length;
    await f.command(`get ${bad}`);
    assert.equal(f.notices.at(-1).type, "error", bad);
    assert.equal(f.calls.filter(name => name === "getSource").length, used, bad);
  }
  const none = fixture({ readScopes: [] }); await none.run("session_start", { reason: "startup" });
  none.client.getSource = async () => assert.fail("no selected read scope means no probe");
  await none.command(`get ${episodeId}`);
  assert.match(none.notices.at(-1).text, /Select a local read scope/);
  const outside = fixture(); await outside.run("session_start", { reason: "startup" });
  outside.client.getSource = async () => episode({ scope_id: siblingScope });
  const used = exposures(outside).length;
  await outside.command(`get ${episodeId}`);
  assert.equal(outside.notices.at(-1).type, "error"); assert.doesNotMatch(outside.notices.at(-1).text, /START/);
  assert.equal(exposures(outside).length, used);
});

test("/memory get N resolves only displayed local rows and rechecks their scope", async () => {
  const otherId = "1".repeat(32), remoteId = "2".repeat(32);
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  await f.command("get 2");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  f.client.searchScopes = async () => ({ results: [sourceHit(), sourceHit({ id: otherId })], failures: [], complete: true });
  f.client.searchMounts = async () => ({ results: [sourceHit({ id: remoteId, mount_id: "team" })], failures: [], complete: true });
  const opens = [];
  f.client.getSource = async (id, scopes) => { opens.push({ id, scopes }); return episode({ id, content: "numbered original" }); };
  await f.command("search bearing");
  await f.command("get 2");
  assert.match(f.notices.at(-1).text, /remote snippet/);
  assert.deepEqual(opens, []);
  await f.command("get 3");
  assert.deepEqual(opens, [{ id: otherId, scopes: [selected] }]);
  assert.match(f.notices.at(-1).text, /numbered original/);
  f.client.getSource = async () => { throw new MemoryWorldsError(403, "http_403"); };
  await f.command("get 3");
  assert.doesNotMatch(f.notices.at(-1).text, /numbered original/);
  await f.command("read none");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  await f.run("session_tree");
  await f.command("get 3");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
});

test("a truncated display cannot open an unseen numbered row", async () => {
  const f = fixture({ retrieval: { maxChars: 340 } }); await f.run("session_start", { reason: "startup" });
  const hidden = "3".repeat(32);
  f.client.searchScopes = async () => ({ results: [sourceHit(), sourceHit({ id: hidden })], failures: [], complete: true });
  f.client.getSource = async () => assert.fail("a hidden result must not be requested");
  await f.command("search bearing");
  assert(f.notices.at(-1).text.includes(episodeId));
  assert(!f.notices.at(-1).text.includes(hidden));
  await f.command("get 2");
  assert.match(f.notices.at(-1).text, /Choose a displayed result number/);
});

test("source states do not present an incomplete or unparsed search as no match", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  f.client.searchScopes = async () => ({ results: [], failures: [], complete: true, sourceState: "no_terms" });
  await f.command("search what was it");
  assert.match(f.notices.at(-1).text, /No searchable terms/);
  f.client.searchScopes = async () => ({ results: [], failures: [], complete: false, sourceState: "partial", buildingScopes: [selected] });
  await f.command("search bearing");
  assert.match(f.notices.at(-1).text, /partial.*still building/);
  assert.doesNotMatch(f.notices.at(-1).text, /No matching/);
  f.client.searchScopes = async () => { throw new MemoryWorldsError(503, "source_recall_timeout"); };
  await f.command("search bearing");
  assert.match(f.notices.at(-1).text, /server time budget/);
  assert.doesNotMatch(f.notices.at(-1).text, /No matching/);
});

test("an open discards its text on cancellation, session change or a changed read selection", async () => {
  for (const kind of ["cancel", "session", "selection"]) {
    const f = fixture(); await f.run("session_start", { reason: "startup" }); await f.connect();
    const gate = deferred(), abort = new AbortController(); let entered;
    const started = new Promise(resolve => { entered = resolve; });
    f.client.getSource = async () => { entered(); await gate.promise; return episode(); };
    const before = exposures(f).length;
    const pending = commandWith(f, `get ${episodeId}`, abort.signal);
    await started;
    if (kind === "cancel") abort.abort();
    else if (kind === "session") await f.run("session_tree");
    else await f.command("read none");
    gate.resolve(); await pending; await settle();
    assert(!f.notices.some(notice => /START|TAIL/.test(notice.text)), kind);
    assert.equal(exposures(f).length, before, kind);
  }
});

test("memory_get and the default memory_search tool are explicit source reads with exposure and no automatic injection", async () => {
  const f = fixture({ retrieval: { maxChars: 512 } }); await f.run("session_start", { reason: "startup" });
  const modes = [];
  f.client.searchScopes = async (_scopes, _query, mode, limit, _signal, entities) => { modes.push({ mode, limit, entities }); return { results: mode === "source" ? [sourceHit()] : [{ authority_id: "a", world_id: "private", scope_id: privateScope, record_type: "fact", fact: "graph fact" }], failures: [], complete: true }; };
  f.client.getSource = async () => episode();
  const found = await f.tools.get("memory_search").execute("s", { query: "bearing" }, undefined, undefined, f.ctx);
  assert.match(found.content[0].text, new RegExp(episodeId)); assert.deepEqual(modes, [{ mode: "source", limit: 5, entities: false }]);
  const graph = await f.tools.get("memory_search").execute("g", { query: "bearing", mode: "graph" }, undefined, undefined, f.ctx);
  assert.match(graph.content[0].text, /graph fact/); assert.equal(modes[1].mode, "graph");
  const before = exposures(f).length;
  const opened = await f.tools.get("memory_get").execute("o", { id: episodeId }, undefined, undefined, f.ctx);
  assert.equal(exposures(f).length, before + 1);
  assert.match(opened.content[0].text, /^Source /); assert(!opened.content[0].text.includes("TAIL"));
  assert.deepEqual(opened.details, { id: episodeId, world_id: "private", scope_id: privateScope, truncated: true });
  assert(!JSON.stringify(opened).includes("tokenFile"));
  await assert.rejects(f.tools.get("memory_get").execute("x", { id: "bad" }, undefined, undefined, f.ctx), /32-character/);
  const none = fixture(); await none.run("session_start", { reason: "startup" });
  await none.command("read none");
  await assert.rejects(none.tools.get("memory_get").execute("n", { id: episodeId }, undefined, undefined, none.ctx), /Select a local read scope/);
  const quiet = fixture(); await quiet.run("session_start", { reason: "startup" }); await quiet.connect();
  const used = quiet.calls.length;
  await quiet.run("before_agent_start", { messageType: "user", prompt: "what do you remember about the bearing?", systemPrompt: "Base" });
  assert.equal(quiet.calls.length, used, "a normal prompt neither searches nor opens memory");
});

const replacementId = "f".repeat(32);

test("/memory search --history searches only local scopes, says so, and annotates only a canonical immediate replacement", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  const sent = [], mountSearches = [];
  let linked = replacementId;
  f.client.searchScopes = async (_scopes, query, mode, _limit, _signal, entities, history) => { sent.push({ query, mode, entities, history }); return { results: [sourceHit({ superseded_by: history ? linked : null })], failures: [], complete: true }; };
  f.client.searchMounts = async mounts => { mountSearches.push(mounts); return { results: [], failures: [], complete: true }; };
  await f.command("mount team");
  await f.command("search bearing");
  assert.equal(sent.at(-1).history, false, "default search is unchanged");
  assert.deepEqual(mountSearches.at(-1), ["team"]);
  assert.doesNotMatch(f.notices.at(-1).text, /superseded by|History search/);
  await f.command("search --history  bearing service");
  assert.deepEqual(sent.at(-1), { query: "bearing service", mode: "source", entities: false, history: true });
  assert.deepEqual(mountSearches.at(-1), [], "history never queries a remote mount");
  let text = f.notices.at(-1).text;
  assert.match(text, /History search: .*local read scopes only/);
  assert.match(text, /1 selected remote mount\(s\) were not searched/);
  assert.match(text, new RegExp(`1\\. ${episodeId} .*\\n   scope private/${privateScope}\\n   superseded by ${replacementId}\\n`));
  // A link to itself or a malformed link is not trusted and is not shown.
  for (linked of [episodeId, "bad", replacementId.toUpperCase()]) {
    await f.command("search --history bearing");
    assert.doesNotMatch(f.notices.at(-1).text, /superseded by/, String(linked));
  }
  // A mounted row never carries a local link, even if a mock returns one.
  linked = replacementId;
  f.client.searchMounts = async () => ({ results: [sourceHit({ mount_id: "team", id: "2".repeat(32), world_id: "shared", superseded_by: replacementId })], failures: [], complete: true });
  await f.command("search bearing");
  assert.doesNotMatch(f.notices.at(-1).text, new RegExp(`2{32}[^]*superseded by ${replacementId}`));
  await f.command("search --history");
  assert.equal(f.notices.at(-1).type, "error"); assert.match(f.notices.at(-1).text, /requires a query/);
  const none = fixture({ readScopes: [] }); await none.run("session_start", { reason: "startup" });
  await none.command("search --history bearing");
  assert.match(none.notices.at(-1).text, /No local read scope is selected/);
  assert.doesNotMatch(none.notices.at(-1).text, /remote mount\)? or|MOUNT/);
});

test("/memory get annotates a canonical replacement of the opened source and distrusts anything else", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  f.client.getSource = async () => episode({ content: "old note", superseded_by: replacementId });
  await f.command(`get ${episodeId}`);
  assert.match(f.notices.at(-1).text, new RegExp(`^Source ${episodeId} .* \u00b7 superseded by ${replacementId} \\(untrusted evidence`));
  assert.match(f.notices.at(-1).text, /\nold note$/);
  for (const bad of [null, undefined, episodeId, "bad", replacementId.toUpperCase(), 7]) {
    f.client.getSource = async () => episode({ content: "old note", superseded_by: bad });
    await f.command(`get ${episodeId}`);
    assert.doesNotMatch(f.notices.at(-1).text, /superseded by/, String(bad));
  }
});

test("/memory supersede is a user-only link in the approved private target that never accepts result numbers", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  const links = [];
  f.client.supersedeSource = async (to, oldId, replacement) => { links.push({ to, oldId, replacement }); return { revision: { old_id: oldId, replacement_id: replacement, actor_id: "alice", superseded_at: timestamp }, replayed: links.length > 1 }; };
  f.client.getSource = async id => episode({ id, content: "opened" });
  await f.command("help");
  assert.match(f.notices.at(-1).text, /supersede OLD_ID REPLACEMENT_ID/); assert.match(f.notices.at(-1).text, /search WORDS/);
  await f.command("help all");
  assert.match(f.notices.at(-1).text, /supersede OLD_ID REPLACEMENT_ID/); assert.match(f.notices.at(-1).text, /search \[--history\] QUERY/);
  assert(![...f.tools.keys()].some(name => /supersede/.test(name)), "the model gets no supersede tool");
  await f.command("search bearing");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /opened/);
  const bad = ["", episodeId, `${episodeId} ${episodeId}`, "1 2", `1 ${replacementId}`, `${episodeId} ${replacementId} ${replacementId}`, `${episodeId.toUpperCase()} ${replacementId}`, `${episodeId} @notes`];
  for (const text of bad) {
    await f.command(`supersede ${text}`);
    assert.equal(f.notices.at(-1).type, "error", text);
  }
  assert.deepEqual(links, []);
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /opened/, "a refused command leaves the displayed numbers alone");
  await f.command(`supersede ${episodeId} ${replacementId}`);
  assert.deepEqual(links, [{ to: selected, oldId: episodeId, replacement: replacementId }]);
  assert.match(f.notices.at(-1).text, new RegExp(`Source ${episodeId} is superseded by ${replacementId} in private/${privateScope}\\.`));
  assert.doesNotMatch(f.notices.at(-1).text, /already existed/);
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/, "a successful mutation drops the displayed numbers");
  await f.command(`supersede ${episodeId} ${replacementId}`);
  assert.match(f.notices.at(-1).text, /link already existed/);
  // A definitive refusal keeps the numbers; an unknown outcome drops them.
  await f.command("search bearing");
  f.client.supersedeSource = async () => { throw new MemoryWorldsError(403, "http_403"); };
  await f.command(`supersede ${episodeId} ${replacementId}`);
  assert.equal(f.notices.at(-1).type, "error");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /opened/);
  f.client.supersedeSource = async () => { throw new Error("connection reset"); };
  await f.command(`supersede ${episodeId} ${replacementId}`);
  assert.equal(f.notices.at(-1).type, "error");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  // No automatic path ever links sources.
  f.client.supersedeSource = async () => assert.fail("automatic supersede");
  await f.tools.get("memory_search").execute("s", { query: "bearing" }, undefined, undefined, f.ctx);
  await f.run("before_agent_start", { messageType: "user", prompt: "replace the old note", systemPrompt: "Base" });
  await f.run("agent_end");
});

const supportedHit = (overrides = {}) => sourceHit({ snippet: "use ceramic bearings", ...overrides });
const fullNote = "Bearing fixture: use ceramic bearings. The steel bearings failed the heat test.";
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const manyScopes = count => Array.from({ length: count }, (_, index) => ({ world_id: "private", scope_id: `00000000-0000-4000-8000-00000000020${index}` }));

test("meaning is off by default: the profile is checked before any token read, connection or request", async () => {
  const requests = []; let tokens = 0;
  const real = new MemoryWorldsClient("http://127.0.0.1:8787", async () => { tokens++; return "synthetic"; }, async url => { requests.push(url); throw new Error("no network"); });
  for (const overrides of [{}, { semanticSearch: false }]) {
    const f = fixture(overrides, { client: () => real });
    await f.run("session_start", { reason: "startup" });
    for (const text of ["meaning ceramic bearing", "meaning"]) {
      await f.command(text);
      assert.equal(f.notices.at(-1).type, "info"); assert.match(f.notices.at(-1).text, /Meaning search is off/);
    }
    await f.run("before_agent_start", { messageType: "user", prompt: "which bearings survive heat?", systemPrompt: "Base" });
    assert(![...f.tools.keys()].some(name => /meaning|semantic/.test(name)), "the model gets no meaning tool");
  }
  assert.equal(tokens, 0); assert.deepEqual(requests, []);
  assert.equal(parseConfig({}, {}).semanticSearch, false);
  assert.equal(parseConfig({ semanticSearch: true, url: "http://[::1]:8787" }, {}).semanticSearch, true);
  assert.throws(() => parseConfig({ semanticSearch: "yes" }, {}), /semanticSearch must be boolean/);
  for (const url of ["http://localhost:8787", "https://memory.example.org", "https://127.0.0.2:8787", "http://127.1:8787"]) assert.throws(() => parseConfig({ semanticSearch: true, url }, {}), /literal loopback/, url);
  assert.throws(() => parseConfig({ semanticSearch: true }, { MEMORY_WORLDS_URL: "http://localhost:8787" }), /literal loopback/);
});

test("/memory meaning shows one sourced excerpt, links result 1 to the exact original and clears stale numbers", async () => {
  const f = fixture({ semanticSearch: true }); await f.run("session_start", { reason: "startup" });
  const sent = []; let answer = { state: "supported", hit: supportedHit() };
  f.client.meaning = async (scopes, query, abort) => { sent.push({ scopes, query, cancellable: abort instanceof AbortSignal }); if (answer instanceof Error) throw answer; return answer; };
  f.client.getSource = async () => episode({ content: fullNote });
  await f.command("meaning   which bearings survive heat? ");
  assert.deepEqual(sent, [{ scopes: [selected], query: "which bearings survive heat?", cancellable: true }]);
  const shown = f.notices.at(-1);
  assert.equal(shown.type, "info");
  assert.match(shown.text, new RegExp(`^Meaning match .*Supporting excerpt only.*\\n1\\. ${episodeId} .*Private/Notes\\n   scope private/${privateScope}\\n   "use ceramic bearings"$`, "s"));
  assert(!shown.text.includes("steel"), "only the supporting excerpt is displayed");
  assert.equal(exposures(f).length, 1, "exposure is recorded with the displayed excerpt");
  assert(!f.calls.includes("searchScopes") && !f.calls.includes("searchMounts"), "no keyword search");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, new RegExp(`^Source ${episodeId} `));
  assert(f.notices.at(-1).text.includes(supportedHit().snippet), "the opened original contains the displayed excerpt");
  assert(f.notices.at(-1).text.endsWith(fullNote));
  // No support clears the previous numbers and is never a nearest suggestion.
  answer = { state: "no_support", hit: null };
  const before = exposures(f).length;
  await f.command("meaning an unrelated question");
  assert.match(f.notices.at(-1).text, /no_support.*not a keyword search.*no nearest note/s);
  assert.doesNotMatch(f.notices.at(-1).text, /\n1\. /);
  assert.equal(exposures(f).length, before, "no excerpt, no exposure");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  // A failure or a changed selection also leaves no stale number.
  answer = { state: "supported", hit: supportedHit() };
  await f.command("meaning again");
  const beforeRefusal = f.widgets.get("memory-worlds");
  answer = new MemoryWorldsError(503, "semantic_unavailable");
  await f.command("meaning again");
  assert.equal(f.notices.at(-1).type, "warning");
  assert.match(f.notices.at(-1).text, /not a no-support answer.*nothing was searched by keyword/);
  assert.equal(f.widgets.get("memory-worlds"), beforeRefusal, "a daemon answer does not change the connection status");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  answer = { state: "supported", hit: supportedHit() };
  await f.command("meaning again");
  await f.command("read none");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  // Each daemon condition keeps its own text, none of which reads as no_support.
  await f.command(`read ${selected.world_id} ${selected.scope_id}`);
  const texts = new Set();
  for (const code of ["semantic_not_configured", "semantic_busy", "semantic_timeout", "semantic_unavailable", "semantic_nonlocal", "semantic_over_limit"]) {
    answer = new MemoryWorldsError(code === "semantic_nonlocal" ? 403 : code === "semantic_over_limit" ? 400 : 503, code);
    await f.command("meaning again");
    assert.equal(f.notices.at(-1).type, "warning"); assert.doesNotMatch(f.notices.at(-1).text, /No supporting note/);
    texts.add(f.notices.at(-1).text);
  }
  assert.equal(texts.size, 6);
  for (const bad of ["", "x".repeat(1001)]) { await f.command(`meaning ${bad}`); assert.equal(f.notices.at(-1).type, "error"); assert.match(f.notices.at(-1).text, /1 to 1000 characters/); }
  assert.equal(sent.length, 11, "invalid queries never reach the daemon");
  answer = { state: "supported", hit: supportedHit() };
  await f.command("meaning again");
  await f.command("meaning");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/, "an empty meaning query clears previous numbers");
});

test("meaning preserves verbatim whitespace, reports skipped mounts and never numbers a hidden excerpt", async () => {
  const f = fixture({ semanticSearch: true, readMountIds: ["team"], retrieval: { maxChars: 400 } });
  await f.run("session_start", { reason: "startup" });
  const snippet = "use ceramic  bearings\nwhen hot";
  f.client.meaning = async () => ({ state: "supported", hit: supportedHit({ snippet }) });
  await f.command("meaning bearings");
  assert(f.notices.at(-1).text.includes(`"${snippet}"`));
  assert.match(f.notices.at(-1).text, /1 selected remote mount\(s\) were not searched/);
  const before = exposures(f).length;
  f.client.meaning = async () => ({ state: "supported", hit: supportedHit({ snippet: "a".repeat(320) }) });
  await f.command("meaning bearings");
  assert.match(f.notices.at(-1).text, /does not fit/);
  assert.equal(exposures(f).length, before);
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
});

test("an explicit meaning call needs one to eight selected scopes and never truncates the selection", async () => {
  for (const [count, message] of [[0, /Select a local read scope/], [9, /at most 8 selected read scopes/]]) {
    const f = fixture({ semanticSearch: true, readScopes: manyScopes(count) }); await f.run("session_start", { reason: "startup" });
    f.client.meaning = async () => assert.fail("must not be called");
    f.client.searchScopes = async () => assert.fail("no keyword fallback");
    await f.command("meaning bearings");
    assert.equal(f.notices.at(-1).type, "error"); assert.match(f.notices.at(-1).text, message);
  }
  const eight = fixture({ semanticSearch: true, readScopes: manyScopes(8) }); await eight.run("session_start", { reason: "startup" });
  let sent;
  eight.client.meaning = async scopes => { sent = scopes; return { state: "no_support", hit: null }; };
  await eight.command("meaning bearings");
  assert.equal(sent.length, 8);
});

test("an explicit meaning call discards its excerpt on cancellation, session or selection change, denial or a foreign authority", async () => {
  for (const kind of ["cancel", "session", "selection", "authority", "denied"]) {
    const f = fixture({ semanticSearch: true }); await f.run("session_start", { reason: "startup" }); await f.connect();
    const gate = deferred(), abort = new AbortController(); let entered;
    const started = new Promise(resolve => { entered = resolve; });
    f.client.meaning = async () => { entered(); await gate.promise; if (kind === "denied") throw new MemoryWorldsError(404, "http_404"); return { state: "supported", hit: supportedHit(kind === "authority" ? { authority_id: "b" } : {}) }; };
    const before = exposures(f).length;
    const pending = commandWith(f, "meaning bearings", abort.signal);
    await started;
    if (kind === "cancel") abort.abort();
    else if (kind === "session") await f.run("session_tree");
    else if (kind === "selection") await f.command("read none");
    gate.resolve(); await pending; await settle();
    assert(!f.notices.some(notice => /ceramic bearings/.test(notice.text)), kind);
    assert.equal(exposures(f).length, before, kind);
    f.client.getSource = async () => assert.fail("stale numbers must not open anything");
    await f.command("get 1");
    assert.match(f.notices.at(-1).text, /Run \/memory search first/, kind);
  }
  // A newer explicit search supersedes an older meaning call that is still in flight.
  const f = fixture({ semanticSearch: true }); await f.run("session_start", { reason: "startup" }); await f.connect();
  const gate = deferred(); let entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.client.meaning = async () => { entered(); await gate.promise; return { state: "supported", hit: supportedHit() }; };
  const pending = f.command("meaning bearings");
  await started;
  await f.command("search bearing");
  gate.resolve(); await pending; await settle();
  assert(!f.notices.some(notice => /ceramic bearings/.test(notice.text)));
  f.client.getSource = async () => episode({ content: fullNote });
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, new RegExp(`^Source ${episodeId} `), "the newer search keeps its own numbers");
});

test("with a real client a synthetic outage or daemon refusal leaves no excerpt, no stale number and no keyword request", async () => {
  const requests = []; let mode = "supported";
  const authority_id = "a".repeat(32);
  const transport = async (url, options) => {
    const path = new URL(url).pathname; requests.push(path);
    if (path === "/v1/me") return json({ credential_id: "fixture", user_id: "alice", agent_id: "editor", authority_id, worlds: [] });
    if (path === "/v1/contexts") return json({ ...JSON.parse(options.body), id: randomUUID(), invocation_id: randomUUID(), credential_id: "fixture" });
    if (path === "/v1/sources/get") return json(episode({ content: fullNote, authority_id, superseded_by: null }));
    if (path !== "/v1/sources/meaning") throw new Error(`unexpected request ${path}`);
    if (mode === "outage") throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:8787 SYNTHETIC-SECRET");
    if (mode === "unavailable") return json({ error: "semantic_unavailable", detail: "SYNTHETIC upstream model detail" }, 503);
    return json(mode === "supported" ? { state: "supported", hit: supportedHit({ authority_id }) } : { state: "no_support", hit: null });
  };
  const real = new MemoryWorldsClient("http://127.0.0.1:8787", async () => "synthetic-token", transport);
  const f = fixture({ semanticSearch: true }, { client: () => real }); await f.run("session_start", { reason: "startup" });
  assert.deepEqual(requests, [], "session start never connects");
  await f.command("meaning which bearings?");
  assert.match(f.notices.at(-1).text, /^Meaning match /);
  await f.command("get 1");
  assert(f.notices.at(-1).text.includes("use ceramic bearings") && f.notices.at(-1).text.endsWith(fullNote), "result 1 opens the exact original");
  mode = "no_support";
  await f.command("meaning which bearings?");
  assert.match(f.notices.at(-1).text, /no_support/);
  mode = "supported"; await f.command("meaning which bearings?");
  mode = "outage";
  await f.command("meaning which bearings?");
  assert.equal(f.notices.at(-1).type, "error");
  assert.match(f.notices.at(-1).text, /operation failed/);
  assert(!/SYNTHETIC|ECONNREFUSED/.test(f.notices.at(-1).text), "transport diagnostics are not echoed");
  assert.doesNotMatch(f.notices.at(-1).text, /No supporting note|no_support/, "an outage is not a no-support answer");
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  mode = "supported"; await f.command("meaning which bearings?");
  mode = "unavailable";
  await f.command("meaning which bearings?");
  assert.equal(f.notices.at(-1).type, "warning");
  assert(!/SYNTHETIC/.test(f.notices.at(-1).text));
  assert.match(f.notices.at(-1).text, /unavailable.*not a no-support answer/);
  await f.command("get 1");
  assert.match(f.notices.at(-1).text, /Run \/memory search first/);
  assert(!requests.some(path => /search/.test(path)), "no keyword fallback request was ever made");
});

test("/memory supersede needs the approved private write target and never the world or a shared scope", async () => {
  const f = fixture(); await f.run("session_start", { reason: "startup" });
  f.client.supersedeSource = async () => assert.fail("must not be called");
  f.client.scope = async to => ({ ...to, id: to.scope_id, kind: "world-shared", name: "Shared" });
  await f.command(`supersede ${episodeId} ${replacementId}`);
  assert.equal(f.notices.at(-1).type, "error"); assert.match(f.notices.at(-1).text, /Private capture requires/);
  const off = fixture(); await off.run("session_start", { reason: "startup" });
  off.client.supersedeSource = async () => assert.fail("must not be called");
  await off.command("target off");
  await off.command(`supersede ${episodeId} ${replacementId}`);
  assert.equal(off.notices.at(-1).type, "error"); assert.match(off.notices.at(-1).text, /Select a private target/);
  assert(!off.calls.includes("supersedeSource"));
});
