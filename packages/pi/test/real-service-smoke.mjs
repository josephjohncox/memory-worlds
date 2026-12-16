// Actual Pi process -> actual Python HTTP API -> durable SQLite source storage.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryWorldsClient } from "@josephjohncox/memory-worlds-pi/client";
import { withSubagent } from "@josephjohncox/memory-worlds-pi/orchestrator";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const python = resolve(process.env.MEMORY_WORLDS_SMOKE_PYTHON ?? join(root, "../../.venv/bin/python"));
const piCli = resolve(process.env.MEMORY_WORLDS_SMOKE_PI_CLI ?? join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
const dir = await mkdtemp(join(tmpdir(), "memory-worlds-pi-service-"));
const tokenPath = join(dir, "agent.token");
const serviceCode = `
import asyncio, json, os, socket, sys
from pathlib import Path
import uvicorn
from memory_worlds.api import create_app
from memory_worlds.curation import CurationService, CurationSettings, classify_rules
from memory_worlds.models import CreateToken, Role, CreateScope, ScopeKind, UpdateAlias
from uuid import uuid4
from memory_worlds.mounts import MountConfig
from memory_worlds.semantic import SemanticSearch, SemanticSettings
from memory_worlds.store import MemoryStore
folder = Path(sys.argv[1])
store = MemoryStore(folder / "data")
world, operator_token = store.bootstrap("fixture")
operator = store.authenticate(operator_token)
world = store.set_world_alias(operator, world.id, UpdateAlias(alias="personal"))
token = store.issue_token(operator, CreateToken(user_id="fixture", agent_id="pi", grants={world.id: Role.WRITER}))
shared_scope = next(scope for scope in store.list_scopes(operator, world.id) if scope.kind == ScopeKind.WORLD_SHARED)
run_scope = store.create_scope(store.authenticate(token), world.id, CreateScope(kind=ScopeKind.RUN_SHARED, name="Pi run"))
agent_scope = store.create_scope(store.authenticate(token), world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Pi specialist", alias="notes", agent_id=uuid4()))
fd = os.open(folder / "agent.token", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as stream:
    stream.write(token)
async def paused_curation(candidates, agent_alias, project_alias):
    (folder / "curation-started").touch()
    while not (folder / "curation-release").exists():
        await asyncio.sleep(0.01)
    proposals = classify_rules(candidates, agent_alias=agent_alias, project_alias=project_alias)
    return json.dumps({"proposals": [item.model_dump() for item in proposals]}).encode()
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
sock.listen(128)
local_model_server = f"http://127.0.0.1:{sock.getsockname()[1]}"
semantic = SemanticSearch(SemanticSettings(embedding_model="fixture-embed", verifier_model="fixture-verify", origin=local_model_server))
app = create_app(folder / "data", mount_config=MountConfig(), curation=CurationService(CurationSettings(mode="rules"), provider=paused_curation), semantic=semantic)

# Synthetic Ollama wire contract. No model or personal service is contacted.
@app.get("/api/tags")
def tags():
    (folder / "meaning-started").touch()
    return {"models": [{"name": "fixture-embed"}, {"name": "fixture-verify"}]}

@app.post("/api/embed")
def embed(body: dict):
    assert body["model"] == "fixture-embed" and body["truncate"] is False
    assert len(body["input"]) <= 8
    return {"embeddings": [[1, 0] for _ in body["input"]]}

@app.post("/api/chat")
def verify(body: dict):
    assert body["model"] == "fixture-verify" and body["stream"] is False
    evidence = json.loads(body["messages"][-1]["content"])
    assert len(evidence["notes"]) <= 3
    result = {"source_id": "none", "quote": ""}
    if evidence["query"] == "Which evidence concerns a rotating shaft?":
        for note in evidence["notes"]:
            if note["text"] == "real-service-bearing-evidence":
                result = {"source_id": note["source_id"], "quote": "bearing-evidence"}
    return {"message": {"content": json.dumps(result)}}

print(json.dumps({"port": sock.getsockname()[1], "world": world.model_dump(mode="json"), "scope": agent_scope.model_dump(mode="json"), "shared_scope_id": str(shared_scope.id), "run_scope_id": str(run_scope.id)}), flush=True)
uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False)).run(sockets=[sock])
`;
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MEMORY_WORLDS_")));
let service, pi;
try {
  service = spawn(python, ["-c", serviceCode, dir], { cwd: resolve(root, "../.."), env: fixtureEnv, stdio: ["ignore", "pipe", "pipe"] });
  let serviceOutput = "", serviceError = "";
  service.stderr.setEncoding("utf8");
  service.stderr.on("data", chunk => { serviceError += chunk; });
  const metadata = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Python service startup timeout: ${serviceError}`)), 15000);
    service.once("error", error => { clearTimeout(timeout); reject(error); });
    service.once("exit", code => { clearTimeout(timeout); reject(new Error(`Python service exited ${code}: ${serviceError}`)); });
    service.stdout.setEncoding("utf8");
    service.stdout.on("data", chunk => {
      serviceOutput += chunk;
      const newline = serviceOutput.indexOf("\n");
      if (newline !== -1) { clearTimeout(timeout); resolve(JSON.parse(serviceOutput.slice(0, newline))); }
    });
  });
  const url = `http://127.0.0.1:${metadata.port}`;
  const token = (await readFile(tokenPath, "utf8")).trim();
  const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(`${url}/readyz`)).ok) break; } catch {}
    if (attempt > 100) throw new Error(`Python API did not become ready: ${serviceError}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await fetch(`${url}/v1/me`)).status, 401);
  const identity = await (await fetch(`${url}/v1/me`, { headers: authHeaders })).json();
  assert.equal(identity.agent_id, "pi");
  assert.equal(identity.admin, false);
  assert.equal(identity.authority_id, metadata.world.authority_id);
  const configPath = join(dir, "memory-worlds.json");
  const selected = { world_id: metadata.world.id, scope_id: metadata.scope.id };
  const client = new MemoryWorldsClient(url, async () => token);
  const discovered = await client.discover();
  assert.deepEqual(discovered.worlds.map(world => world.id), [metadata.world.id]);
  assert.deepEqual(discovered.scopes[metadata.world.id].map(scope => scope.id).sort(), [metadata.shared_scope_id, metadata.run_scope_id, metadata.scope.id].sort());
  assert.deepEqual(discovered.mounts, []);
  assert(!JSON.stringify(discovered).includes(token));
  assert.deepEqual(await client.discover({ world: "@personal" }), discovered);
  const namedAgent = await client.createIdentity("agent", { name: "Synthetic Pi specialist", alias: "specialist" });
  const aliased = { world_id: "@personal", scope_id: "@notes" };
  await writeFile(configPath, JSON.stringify({ url, tokenFile: tokenPath, agent: "@specialist", cliPath: join(dirname(python), "memory-worlds"), writeScope: aliased, readScopes: [aliased], projectCaptured: false, curationSuggestions: true, semanticSearch: true, graphAliases: { project: aliased, global: { world_id: metadata.world.id, scope_id: metadata.shared_scope_id } }, spoolDirectory: join(dir, "private-spool") }));
  await mkdir(join(dir, "agent"));
  const providerPath = join(dir, "stub-provider.mjs");
  await writeFile(join(dir, "agent/auth.json"), JSON.stringify({ "service-stub": { type: "api_key", key: "service-fixture" } }), { mode: 0o600 });
  await writeFile(providerPath, `import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
export default function(pi) {
  const fixture = fauxProvider({ provider: "service-stub", models: [{ id: "service-model", name: "Synthetic service model", input: ["text"] }] });
  fixture.setResponses([
    () => fauxAssistantMessage("Synthetic curation turn settled."),
    () => fauxAssistantMessage("Synthetic fresh-session turn settled."),
  ]);
  pi.registerProvider({ ...fixture.provider, auth: { apiKey: {
    name: "Synthetic credential",
    check: async () => ({ type: "api_key", source: "fixture" }),
    resolve: async () => ({ auth: { apiKey: "service-fixture" }, source: "fixture" }),
  } } });
}
`, { mode: 0o600 });
  pi = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--provider", "service-stub", "--model", "service-model", "--extension", providerPath, "--extension", root], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, LANG: "C.UTF-8", ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}), PI_CODING_AGENT_DIR: join(dir, "agent"), MEMORY_WORLDS_CONFIG: configPath }, stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", errors = "", sequence = 0;
  const messages = [], waiters = new Map();
  pi.stderr.setEncoding("utf8"); pi.stderr.on("data", chunk => { errors += chunk; });
  pi.stdout.setEncoding("utf8");
  pi.stdout.on("data", chunk => {
    output += chunk;
    let newline = output.indexOf("\n");
    while (newline !== -1) {
      const line = output.slice(0, newline); output = output.slice(newline + 1);
      if (line.trim()) {
        const message = JSON.parse(line); messages.push(message);
        if (message.type === "response" && message.id) waiters.get(message.id)?.(message);
      }
      newline = output.indexOf("\n");
    }
  });
  const command = input => new Promise((resolve, reject) => {
    const id = `service-${++sequence}`;
    const timeout = setTimeout(() => reject(new Error(`Pi RPC timeout: ${errors}`)), 15000);
    waiters.set(id, message => { clearTimeout(timeout); waiters.delete(id); resolve(message); });
    pi.stdin.write(`${JSON.stringify({ id, ...input })}\n`);
  });
  const commands = await command({ type: "get_commands" });
  assert(commands.data.commands.some(command => command.name === "memory"));
  assert(commands.data.commands.some(command => command.name === "graph"));
  assert.equal((await command({ type: "prompt", message: "/memory status" })).success, true);
  const beforeDiscovery = (await command({ type: "get_entries" })).data.entries;
  for (const text of ["/memory discover", "/memory discover @personal"]) assert.equal((await command({ type: "prompt", message: text })).success, true);
  const discoveryNotices = messages.filter(message => message.type === "extension_ui_request" && message.method === "notify" && message.message?.includes('"mounts": []') && message.message.includes('"scopes": {'));
  assert.equal(discoveryNotices.length, 2);
  for (const notice of discoveryNotices) assert.deepEqual(JSON.parse(notice.message), discovered);
  assert.deepEqual((await command({ type: "get_entries" })).data.entries, beforeDiscovery, "Discovery must leave the native session's memory bindings and capture policy unchanged");
  const note = "Across my projects, keep synthetic-curation-review-note in UTC.";
  const noteQuery = "synthetic-curation-review-note";
  const until = async (condition, description) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await condition(); if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${description}`);
  };
  assert.equal((await command({ type: "prompt", message: note })).success, true);
  await until(() => messages.some(message => message.type === "agent_settled"), "Pi to settle before the classifier is released");
  await until(() => access(join(dir, "curation-started")).then(() => true, () => false), "the background classifier to start");
  assert.equal((await command({ type: "get_commands" })).success, true, "Pi serves RPC while the classifier is stuck");
  assert((await client.searchScopes([selected], noteQuery, "source", 5)).results.length === 0, "settling the turn never writes memory");
  await writeFile(join(dir, "curation-release"), "");
  const suggestionId = await until(async () => {
    assert.equal((await command({ type: "prompt", message: "/memory suggestions" })).success, true);
    const lastNotice = messages.filter(message => message.type === "extension_ui_request" && message.method === "notify").at(-1);
    const line = lastNotice?.message?.split("\n").find(line => line.endsWith(`[personal-global] ${note}`));
    return line?.split(" ")[0];
  }, "a live, explicitly listed curation suggestion");
  assert.equal((await client.searchScopes([selected], noteQuery, "source", 5)).results.length, 0);
  assert.equal((await command({ type: "prompt", message: `/memory remember ${suggestionId}` })).success, true);
  const curated = (await client.episodes(selected, 5)).filter(episode => episode.source_id.startsWith("pi:curation:"));
  assert.equal(curated.length, 1);
  assert.equal(curated[0].content, note);
  assert.equal(curated[0].agent_uuid, namedAgent.id);
  assert.equal(curated[0].projection_state, "disabled");
  assert.equal(curated[0].metadata.curation_label, "personal-global");
  const bearingNote = "real-service-bearing-evidence";
  for (const text of ["/memory status", `/memory capture ${bearingNote}`, "/memory search bearing"]) {
    assert.equal((await command({ type: "prompt", message: text })).success, true);
  }
  const searchResponse = await fetch(`${url}/v1/search`, { method: "POST", headers: authHeaders, body: JSON.stringify({ scopes: [selected], query: "bearing", mode: "source", limit: 5 }) });
  assert.equal(searchResponse.status, 200);
  const search = await searchResponse.json();
  assert.equal(search.mode, "source");
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].snippet, "real-service-bearing-evidence");
  assert.equal(search.results[0].record_type, "source");
  assert.equal(search.results[0].scope_id, selected.scope_id);
  assert.equal("content" in search.results[0], false);
  assert.equal("metadata" in search.results[0], false);
  await assert.rejects(access(join(dir, "meaning-started")), { code: "ENOENT" }, "startup, ordinary turns and keyword commands never call meaning models");
  const lastNotice = () => messages.filter(message => message.type === "extension_ui_request" && message.method === "notify").at(-1)?.message;
  assert.equal((await command({ type: "prompt", message: "/memory meaning Which evidence concerns a rotating shaft?" })).success, true);
  assert(lastNotice().includes(search.results[0].id) && lastNotice().endsWith('"bearing-evidence"'));
  assert(!lastNotice().includes(bearingNote), "only the exact supporting span was shown");
  assert.equal((await command({ type: "prompt", message: "/memory get 1" })).success, true);
  assert(lastNotice().startsWith(`Source ${search.results[0].id}`) && lastNotice().endsWith(bearingNote));
  assert.equal((await command({ type: "prompt", message: "/memory meaning How do I tune a piano?" })).success, true);
  assert.match(lastNotice(), /no_support/);
  assert.equal((await command({ type: "prompt", message: "/memory get 1" })).success, true);
  assert.match(lastNotice(), /Run \/memory search first/);
  for (const text of ["/graph add selected-graphiti-evidence", "/graph episodes"]) {
    assert.equal((await command({ type: "prompt", message: text })).success, true);
  }
  const graphSource = (await client.searchScopes([selected], "graphiti", "source", 5)).results;
  assert.equal(graphSource.length, 1); assert.equal(graphSource[0].scope_id, selected.scope_id);
  const globalScope = { world_id: metadata.world.id, scope_id: metadata.shared_scope_id };
  assert.match(globalScope.scope_id, /^[0-9a-f-]{36}$/);
  const sharedIsolation = await client.searchScopes([globalScope], "bearing", "source", 5);
  assert.equal(sharedIsolation.results.length, 0, "World-shared memory must not expose private notes");
  assert.equal((await command({ type: "prompt", message: `/memory share ${metadata.world.id} ${globalScope.scope_id} selected-world-shared-finding` })).success, true);
  const sharedSources = await client.searchScopes([globalScope], "selected-world-shared-finding", "source", 5);
  assert.equal(sharedSources.results.length, 1); assert.equal(sharedSources.results[0].scope_id, globalScope.scope_id);
  const sharedEpisodes = await client.episodes(globalScope, 5);
  assert.equal(sharedEpisodes.length, 1); assert.equal(sharedEpisodes[0].content, "selected-world-shared-finding");
  for (const text of ["/graph global", "/graph episodes", "/graph project"]) assert.equal((await command({ type: "prompt", message: text })).success, true);
  const runScope = { world_id: metadata.world.id, scope_id: metadata.run_scope_id };
  await client.publishScope(runScope, { source_id: "fixture-run-brief", occurred_at: new Date().toISOString(), content: "shared-run-brief-for-private-working-notes", project: false });
  assert.equal(await client.canFlow([runScope], selected), true);
  for (const text of [`/memory read ${metadata.world.id} ${runScope.scope_id}`, "/memory capture on", "/memory search shared-run-brief-for-private-working-notes", "/memory status"]) assert.equal((await command({ type: "prompt", message: text })).success, true);
  const lastStatus = messages.filter(message => message.type === "extension_ui_request" && message.method === "notify" && message.message?.startsWith("{\n") && message.message.includes('"automaticCapture"')).at(-1);
  assert.equal(JSON.parse(lastStatus.message).automaticCapture, true, "Live run-shared readers must flow into the narrower private capture target");
  assert.equal((await command({ type: "prompt", message: "/memory capture private-note-after-shared-run-read" })).success, true);
  const privateRunNote = await client.searchScopes([selected], "private", "source", 5);
  assert(privateRunNote.results.some(hit => hit.scope_id === selected.scope_id && hit.snippet === "private-note-after-shared-run-read"));
  let childClient, childContext;
  const child = await withSubagent(client, { task: "Review the explicitly selected specialist note", privateWorldId: metadata.world.id, grants: [{ ...selected, operations: ["read"] }], evidence: search.results.map(hit => ({ ...hit, authority_id: metadata.world.authority_id, record_type: "source" })) }, async runtime => {
    childClient = runtime.client; childContext = runtime.context;
    const visible = await runtime.client.discover();
    assert.deepEqual(visible.worlds.map(world => world.id), [metadata.world.id]);
    assert.deepEqual(visible.scopes[metadata.world.id].map(scope => scope.id).sort(), [metadata.scope.id, runtime.privateScope.id].sort());
    assert.deepEqual(visible.mounts, []);
    assert(!JSON.stringify(visible).includes(token));
    await runtime.client.captureScope({ world_id: runtime.privateScope.world_id, scope_id: runtime.privateScope.id }, { source_id: "child-private-scratch", content: "unreturned private scratch", occurred_at: new Date().toISOString(), context_id: runtime.context.id });
    return "selected child finding";
  });
  assert.equal(child.result, "selected child finding"); assert.match(childContext.invocation_id, /^[0-9a-f-]{36}$/);
  await assert.rejects(client.episodes({ world_id: child.privateScope.world_id, scope_id: child.privateScope.id }), error => error.status === 403);
  assert(!(await client.discover()).scopes[metadata.world.id].some(scope => scope.id === child.privateScope.id), "Parent discovery must not reveal the child's private scope");
  await assert.rejects(childClient.identity(), /runtime has ended/);
  assert(!JSON.stringify(child).includes("unreturned private scratch"));
  const archive = join(dir, "synthetic extracted chats");
  await mkdir(archive);
  const repeated = "Synthetic durable alignment-pin procedure. ".repeat(6000);
  const rendered = `# Synthetic Pi import\n\n**Created:** 2026-10-20 12:00  \n**Last updated:** 2026-10-20 12:01\n\n---\n\n🧑 **You** _2026-10-20 12:00_\n\nInspect fixture.\n\n---\n\n🤖 **ChatGPT** _2026-10-20 12:01_\n\n${repeated}\n\n---\n`;
  await writeFile(join(archive, "long.md"), rendered);
  const beforeImport = (await client.episodes(selected, 100)).length;
  for (const suffix of [" --preview", "", ""]) assert.equal((await command({ type: "prompt", message: `/memory import ${JSON.stringify(archive)} --source-timezone Etc/UTC${suffix}` })).success, true);
  const imported = (await client.episodes(selected, 100)).filter(episode => episode.source_id.startsWith("richlow-md:"));
  assert.equal(imported.length, 2);
  imported.sort((left, right) => left.metadata.document_chunk.index - right.metadata.document_chunk.index);
  assert.equal(imported.map(episode => episode.content).join(""), rendered);
  assert(imported.every(episode => episode.project === true));
  assert.equal((await client.episodes(selected, 100)).length, beforeImport + 2);
  const importNotices = messages.filter(message => message.type === "extension_ui_request" && message.method === "notify" && message.message?.includes('"report"'));
  assert(importNotices.some(message => message.message.includes('"replayed": 2')));
  assert(!importNotices.some(message => message.message.includes(rendered.slice(-1000))), "Planner source text must not be rendered to Pi");
  // Search-first local recall: snippets from search, the original only through /memory get.
  const head = "zephyrquartzhead", tail = "zephyrquartztail", shortNote = "zephyrquartzshort exactnote";
  const longNote = `${head} ${"alpha beta gamma delta. ".repeat(500)}${tail}`;
  const run = async text => {
    const from = messages.length;
    assert.equal((await command({ type: "prompt", message: text })).success, true);
    return messages.slice(from).filter(message => message.type === "extension_ui_request" && message.method === "notify").map(message => message.message).join("\n");
  };
  await run(`/memory capture ${longNote}`); await run(`/memory capture ${shortNote}`);
  const longHits = (await client.searchScopes([selected], head, "source", 5)).results;
  assert.equal(longHits.length, 1);
  const longId = longHits[0].id;
  assert.match(longId, /^[0-9a-f]{32}$/);
  assert([...longHits[0].snippet].length <= 320 && !longHits[0].snippet.includes(tail), "search returns a short snippet, never the full note");
  const shortId = (await client.searchScopes([selected], "zephyrquartzshort", "source", 5)).results[0].id;
  const found = await run(`/memory search ${head}`);
  assert(found.includes(longId) && found.includes(head) && found.includes(`${metadata.world.id}/${selected.scope_id}`), "search shows the copyable ID, snippet and scope");
  assert(!found.includes(tail), "search must not render the full note");
  const opened = await run(`/memory get ${longId}`);
  assert.equal(await run("/memory get 1"), opened, "the displayed result number opens the same original as its stable ID");
  assert(opened.includes(longNote.slice(0, 8000)) && !opened.includes(tail), "get returns the original up to the configured UI length");
  assert(opened.includes(`[truncated: showing the first 8000 of ${[...longNote].length} characters]`), "get marks truncation");
  assert((await run(`/memory get ${shortId}`)).endsWith(`\n${shortNote}`), "a short original opens exactly");
  assert.equal((await client.searchScopes([globalScope], head, "source", 5)).results.length, 0, "an unselected scope finds nothing");
  for (const scopes of [[globalScope], [globalScope, runScope]]) await assert.rejects(client.getSource(longId, scopes), error => error.status === 404, "an unselected scope cannot open the note");
  assert.equal((await client.getSource(longId, [selected])).content, longNote);
  // Explicit source supersede against the real service: an authoritative private link, never content, graph or sharing.
  await run("/memory capture quillfeatherold supersedeprobe first version"); await run("/memory capture quillfeathernew supersedeprobe second version");
  const probes = (await client.searchScopes([selected], "supersedeprobe", "source", 5)).results;
  const oldId = probes.find(hit => hit.snippet.includes("quillfeatherold"))?.id, newId = probes.find(hit => hit.snippet.includes("quillfeathernew"))?.id;
  assert(oldId && newId && oldId !== newId, "both synthetic notes are searchable before the link");
  assert(probes.every(hit => hit.superseded_by === null), "ordinary search reports no link");
  await run("/memory search supersedeprobe");
  assert.match(await run(`/memory supersede ${oldId} ${newId}`), new RegExp(`${oldId} is superseded by ${newId}`));
  assert.match(await run("/memory get 1"), /Run \/memory search first/, "a link drops the displayed result numbers");
  assert.deepEqual((await client.searchScopes([selected], "supersedeprobe", "source", 5)).results.map(hit => hit.id), [newId], "ordinary search hides the superseded note");
  const history = (await client.searchScopes([selected], "supersedeprobe", "source", 5, undefined, false, true)).results;
  assert.equal(history.find(hit => hit.id === oldId)?.superseded_by, newId);
  assert.equal(history.find(hit => hit.id === newId)?.superseded_by, null);
  assert(!(await run("/memory search supersedeprobe")).includes(oldId), "the default command omits the superseded note");
  const pastSearch = await run("/memory search --history supersedeprobe");
  assert(pastSearch.includes(oldId) && pastSearch.includes(`superseded by ${newId}`) && pastSearch.includes("History search"), "history reports the immediate replacement");
  assert((await run(`/memory get ${oldId}`)).includes(`superseded by ${newId}`), "opening the old note shows its replacement");
  assert.equal((await client.getSource(oldId, [selected])).superseded_by, newId);
  assert.equal((await client.getSource(newId, [selected])).superseded_by, null);
  assert.equal((await client.supersedeSource(selected, oldId, newId)).replayed, true, "an exact replay is idempotent");
  await assert.rejects(client.supersedeSource(selected, newId, oldId), error => error.status === 409, "a cycle is refused");
  await assert.rejects(client.supersedeSource({ world_id: globalScope.world_id, scope_id: globalScope.scope_id }, oldId, newId), error => [403, 404].includes(error.status), "a shared scope cannot hold a source link");
  assert.match(await run(`/memory supersede ${newId} ${newId}`), /distinct 32-character/);
  const previousInvocation = curated[0].invocation_id;
  assert.equal((await command({ type: "new_session" })).success, true);
  assert.equal((await command({ type: "prompt", message: "/memory status" })).success, true);
  const newStatus = messages.filter(message => message.type === "extension_ui_request" && message.method === "notify" && message.message?.includes('"agentContext"')).at(-1);
  const newContext = JSON.parse(newStatus.message).agentContext;
  assert.equal(newContext.agent_id, namedAgent.id);
  assert.notEqual(newContext.invocation_id, previousInvocation);
  assert.match(await run("/memory get 1"), /Run \/memory search first/, "result numbers do not survive a new chat");
  const freshStart = messages.length;
  assert.equal((await command({ type: "prompt", message: "/memory suggestions" })).success, true);
  assert(messages.slice(freshStart).some(message => message.method === "notify" && message.message?.includes("No held suggestions")), "Unapproved suggestions must not carry into a fresh chat");
  assert.equal((await command({ type: "prompt", message: "Ordinary question in a fresh chat." })).success, true);
  await until(() => messages.slice(freshStart).some(message => message.type === "agent_settled"), "the fresh chat to settle");
  const entries = await command({ type: "get_entries" });
  assert.equal(entries.success, true);
  assert(!JSON.stringify(entries).includes(token));
  assert(!JSON.stringify(entries).includes(note), "Approved notes must not enter a fresh prompt automatically");
  assert(!JSON.stringify(entries).includes(head) && !JSON.stringify(entries).includes(tail), "Recall never injects memory into a fresh prompt");
  const recallStart = messages.length;
  assert.equal((await command({ type: "prompt", message: `/memory search ${noteQuery}` })).success, true);
  assert(messages.slice(recallStart).some(message => message.method === "notify" && message.message?.includes(note)), "Explicit source recall in a new chat must find the approved note");
  assert(messages.some(message => message.type === "extension_ui_request" && message.method === "notify" && message.message?.includes("real-service-bearing-evidence")), "Pi must render the source evidence returned by the actual API");
  assert((await run(`/memory search ${head}`)).includes(longId), "search finds the note after a session change");
  const reopened = await run(`/memory get ${longId}`);
  assert(reopened.includes(longNote.slice(0, 8000)) && !reopened.includes(tail), "get opens the note after a session change");
  assert(!messages.some(message => message.type === "extension_error"), JSON.stringify(messages));
  assert(!errors.includes("Failed to load extension"), errors);
  pi.kill("SIGTERM"); await once(pi, "exit"); pi = undefined;
  service.kill("SIGTERM"); await once(service, "exit"); service = undefined;
  console.log("Real-service Pi smoke passed: actual Pi -> authenticated scoped Python API, ordinary-user discovery and delegated visibility, unchanged discovery state, live aliases, stable named agent across independent chats, private long-directory preview/import/replay, exact chunks, bound UUID attribution, private graph capture, held-classifier curation, explicit private approval, fresh-chat source recall without auto-injection, delegated child isolation and credential exclusion.");
} finally {
  pi?.kill("SIGKILL"); service?.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
}
