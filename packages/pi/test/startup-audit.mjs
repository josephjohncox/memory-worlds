// Measure fresh Pi processes against synthetic HTTP only; no user settings, sessions or real models.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const options = { runs: 3, latencyMs: 100, extension: packageRoot, piCli: join(packageRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), output: undefined };
for (let index = 2; index < process.argv.length; index++) {
  const flag = process.argv[index];
  if (flag === "--help") {
    console.log("Measure isolated Pi startup with synthetic memory HTTP, without real model requests.\n\nUsage: mise run pi:startup:audit -- [--runs 3] [--latency-ms 100] [--output REPORT.json]\n       [--extension PACKAGE_DIRECTORY] [--pi-cli PI_CLI_JS]\n\nReports RPC readiness and request counts, then proves with request counts (not timing) that a refused or unanswered\ndaemon cannot delay startup or an ordinary prompt and that the same Pi recovers on explicit use.\nOptional paths select packages, never user configuration or sessions.");
    process.exit(0);
  }
  const value = process.argv[++index];
  if (!value || !["--runs", "--latency-ms", "--extension", "--pi-cli", "--output"].includes(flag)) throw new Error("Unknown or incomplete audit option; use --help");
  if (flag === "--runs") options.runs = Number(value);
  else if (flag === "--latency-ms") options.latencyMs = Number(value);
  else if (flag === "--extension") options.extension = resolve(value);
  else if (flag === "--pi-cli") options.piCli = resolve(value);
  else options.output = resolve(value);
}
if (!Number.isInteger(options.runs) || options.runs < 1 || options.runs > 20 || !Number.isInteger(options.latencyMs) || options.latencyMs < 0 || options.latencyMs > 2000) throw new Error("Audit requires runs 1..20 and latency-ms 0..2000");

const privateScope = "00000000-0000-4000-8000-000000000002";
const sharedScope = "00000000-0000-4000-8000-000000000001";
const agentId = "00000000-0000-4000-8000-000000000004";
const contextId = "00000000-0000-4000-8000-000000000003";
const selected = { world_id: "private", scope_id: privateScope };
const timestamp = "2026-10-20T00:00:00Z";
const token = "synthetic-startup-audit-token";
const recallEvidence = "audit recall evidence";
const world = { scope_id: sharedScope, id: "private", name: "Private", alias: "personal", authority_id: "c".repeat(32), kind: "personal", owner_id: "alice", created_at: timestamp, projection_state: "disabled" };
const namedAgent = { id: agentId, kind: "agent", name: "Audit specialist", alias: "architect", owner_id: "alice", created_at: timestamp };
const scope = { ...selected, id: privateScope, alias: "notes", kind: "agent-persistent", name: "Notes", created_at: timestamp };
// Every scenario now expects zero requests at readiness; scoped configurations are kept to prove that.
const scenarios = [
  { name: "pi-only", enabled: false },
  { name: "scoped", enabled: true },
  { name: "named-agent", enabled: true, named: true },
  { name: "repeated-aliases", enabled: true, named: true, aliases: true },
  { name: "capture-on", enabled: true, named: true, capture: true },
];

/** Synthetic daemon answers. Anything else is an unexpected request. */
function answer(path, body) {
  if (path === "/v1/me") return { credential_id: "fixture", user_id: "alice", agent_id: "pi", authority_id: world.authority_id, worlds: [world] };
  if (path === "/v1/worlds") return [world];
  if (path === "/v1/router/deliveries" || path === "/v1/mounts") return [];
  if (path === "/v1/identities/agent/resolve?reference=%40architect") return namedAgent;
  if (path === "/v1/worlds/private/scopes") return [scope];
  if (path === `/v1/worlds/private/scopes/${privateScope}`) return scope;
  if (path === "/v1/contexts") return { ...JSON.parse(body), id: contextId, credential_id: "fixture", invocation_id: contextId, created_at: timestamp };
  if (path === "/v1/scopes/flow") return { allowed: true };
  if (path === "/v1/search") return { mode: "source", state: "matched", building_scopes: [], worlds: [world], results: [{ record_type: "source", id: "0123456789abcdef0123456789abcdef", source_id: "audit-source", world_id: "private", authority_id: world.authority_id, scope_id: privateScope, occurred_at: timestamp, world_name: "Private", scope_name: "Notes", snippet: recallEvidence, superseded_by: null }] };
  throw new Error("Unexpected fixture endpoint");
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  try { await exit; } finally { clearTimeout(timer); }
}

/** Minimal line-delimited RPC client for one Pi child. */
function rpc(child) {
  let output = "", errors = "", sequence = 0;
  const events = [], waiters = new Map();
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { errors += chunk; });
  child.stdout.on("data", chunk => {
    output += chunk;
    if (output.length + errors.length > 4 * 1024 * 1024) { child.kill("SIGKILL"); return; }
    for (let newline = output.indexOf("\n"); newline !== -1; newline = output.indexOf("\n")) {
      const line = output.slice(0, newline); output = output.slice(newline + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line); events.push(event);
      if (event.type === "response" && event.id) waiters.get(event.id)?.(event);
    }
  });
  const send = (input, timeoutMs = 30000) => new Promise((resolveResponse, reject) => {
    const id = `audit-${++sequence}`;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`Pi RPC timeout: ${errors}`)); }, timeoutMs);
    waiters.set(id, event => { clearTimeout(timer); waiters.delete(id); resolveResponse(event); });
    child.stdin.write(`${JSON.stringify({ id, ...input })}\n`);
  });
  return { events, send, errors: () => errors };
}

async function trial(scenario) {
  const directory = await mkdtemp(join(tmpdir(), "memory-worlds-startup-audit-"));
  const requests = [], unexpected = [];
  let child, started;
  const daemon = createServer(async (request, response) => {
    const call = { path: request.url, start_ms: Math.round(performance.now() - started) };
    requests.push(call);
    try {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      let body = "";
      for await (const chunk of request) body += chunk;
      await new Promise(resolve => setTimeout(resolve, options.latencyMs));
      const value = answer(request.url, body);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(value));
      call.end_ms = Math.round(performance.now() - started);
    } catch {
      unexpected.push(request.url);
      response.writeHead(500, { "Content-Type": "application/json" }).end("{}");
    }
  });
  try {
    daemon.listen(0, "127.0.0.1");
    await once(daemon, "listening");
    const url = `http://127.0.0.1:${daemon.address().port}`;
    const tokenPath = join(directory, "agent.token"), configPath = join(directory, "memory-worlds.json");
    const configured = scenario.aliases ? { world_id: "@personal", scope_id: "@notes" } : selected;
    await writeFile(tokenPath, token, { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ url, tokenFile: tokenPath, readScopes: [configured], writeScope: configured, ...(scenario.named ? { agent: "@architect" } : {}), automaticCapture: scenario.capture === true }));
    await mkdir(join(directory, "agent"), { mode: 0o700 });
    started = performance.now();
    child = spawn(process.execPath, [options.piCli, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", ...(scenario.enabled ? ["--extension", options.extension] : [])], {
      cwd: directory,
      // Build an allowlist: ambient model credentials, tracing and Pi settings never enter the child.
      env: { PATH: process.env.PATH, HOME: directory, LANG: "C.UTF-8", ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}), PI_CODING_AGENT_DIR: join(directory, "agent"), MEMORY_WORLDS_CONFIG: configPath, MEMORY_WORLDS_TOKEN_FILE: tokenPath, MEMORY_WORLDS_URL: url },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = rpc(child);
    const exited = new Promise((_resolve, reject) => { child.on("exit", () => reject(new Error("Pi exited before RPC readiness"))); child.on("error", () => reject(new Error("Cannot launch the configured Pi CLI"))); });
    exited.catch(() => undefined);
    const reply = await Promise.race([client.send({ type: "get_commands" }, Math.max(20000, options.latencyMs * 30 + 5000)), exited]);
    const readyMs = Math.round(performance.now() - started);
    assert.equal(reply.success, true, "Pi get_commands failed");
    if (scenario.enabled) assert(reply.data.commands.some(command => command.name === "memory"), "Memory command failed to register");
    assert(!client.events.some(event => event.type === "extension_error" || event.type === "extension_ui_request" && event.method === "notify" && event.notifyType === "error"), "Extension startup failed");
    assert(!client.errors().includes("Failed to load extension"), "Pi failed to load the selected extension");
    assert.deepEqual(unexpected, [], "Unexpected fixture requests");
    // The invariant under audit: startup never contacts the daemon, whatever the configuration.
    assert.equal(requests.length, 0, "Pi startup must make no Memory Worlds HTTP request");
    return { ready_ms: readyMs, request_count: requests.length, requests: structuredClone(requests) };
  } finally {
    await stop(child);
    daemon.closeAllConnections();
    await new Promise(resolve => daemon.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * A refused port or a listener that accepts but never answers. Assertions are request counts and observable
 * Pi events, never durations: no daemon request at readiness or during an ordinary stub-model prompt, then explicit
 * source recall succeeds in the same Pi process after the daemon recovers.
 */
async function failureTrial(kind) {
  const directory = await mkdtemp(join(tmpdir(), "memory-worlds-failure-audit-"));
  const requests = [], unexpected = [], sockets = new Set();
  let child, daemon, hang = kind === "blackhole";
  const handler = async (request, response) => {
    requests.push(request.url);
    if (hang) return;
    try {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      let body = "";
      for await (const chunk of request) body += chunk;
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(answer(request.url, body)));
    } catch {
      unexpected.push(request.url);
      response.writeHead(500, { "Content-Type": "application/json" }).end("{}");
    }
  };
  const listen = async port => {
    daemon = createServer(handler);
    daemon.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    daemon.listen(port, "127.0.0.1");
    await once(daemon, "listening");
    return daemon.address().port;
  };
  try {
    // Reserve a port; the refused scenario closes it again so nothing listens until recovery.
    const port = await listen(0);
    if (kind === "refused") { await new Promise(resolve => daemon.close(resolve)); daemon = undefined; }
    const url = `http://127.0.0.1:${port}`;
    const tokenPath = join(directory, "agent.token"), configPath = join(directory, "memory-worlds.json"), providerPath = join(directory, "stub-provider.mjs");
    const aliases = { world_id: "@personal", scope_id: "@notes" };
    await writeFile(tokenPath, token, { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ url, tokenFile: tokenPath, readScopes: [aliases], writeScope: aliases, agent: "@architect", curationSuggestions: true }));
    await mkdir(join(directory, "agent"), { mode: 0o700 });
    await writeFile(join(directory, "agent/auth.json"), JSON.stringify({ "audit-stub": { type: "api_key", key: "audit-credential" } }), { mode: 0o600 });
    // A local stub provider through Pi's public provider API; no model endpoint is contacted.
    await writeFile(providerPath, `import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
export default function(pi) {
  const fixture = fauxProvider({ provider: "audit-stub", models: [{ id: "audit-model", name: "Synthetic audit model", input: ["text"] }] });
  fixture.setResponses(Array.from({ length: 20 }, () => () => fauxAssistantMessage("Synthetic stub reply.")));
  pi.registerProvider({ ...fixture.provider, auth: { apiKey: {
    name: "Isolated synthetic credential",
    check: async ({ credential }) => credential?.key === "audit-credential" ? { type: "api_key", source: "isolated-fixture" } : undefined,
    resolve: async ({ credential }) => ({ auth: { apiKey: credential.key }, source: "isolated-fixture" }),
  } } });
}
`, { mode: 0o600 });
    child = spawn(process.execPath, [options.piCli, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--provider", "audit-stub", "--model", "audit-model", "--extension", providerPath, "--extension", options.extension], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory, LANG: "C.UTF-8", ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}), PI_CODING_AGENT_DIR: join(directory, "agent"), MEMORY_WORLDS_CONFIG: configPath, MEMORY_WORLDS_TOKEN_FILE: tokenPath, MEMORY_WORLDS_URL: url },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = rpc(child);
    const notices = () => client.events.filter(event => event.type === "extension_ui_request" && event.method === "notify");
    const statuses = () => client.events.filter(event => event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "memory-worlds").map(event => event.statusText ?? "");
    const settled = () => client.events.filter(event => event.type === "agent_settled").length;
    const until = async (probe, description) => {
      for (let attempt = 0; attempt < 1500; attempt++) { if (probe()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
      throw new Error(`Timed out waiting for ${description}`);
    };
    const ready = await client.send({ type: "get_commands" });
    assert.equal(ready.success, true, "Pi get_commands failed");
    assert(ready.data.commands.some(command => command.name === "memory"), "Memory command failed to register");
    assert.equal(requests.length, 0, `${kind}: startup made a daemon request`);
    assert(statuses().some(text => text.includes("memory: not connected")), `${kind}: startup must report an unconnected daemon`);
    assert(!statuses().some(text => text.includes("memory: online")), `${kind}: startup must not claim a connection`);
    assert(!notices().some(event => event.notifyType === "error") && !client.events.some(event => event.type === "extension_error"), `${kind}: startup failed`);

    // An ordinary prompt through the stub model, with personal suggestions on.
    const before = settled();
    const prompted = await client.send({ type: "prompt", message: "Ordinary synthetic question about the weather." });
    assert.equal(prompted.success, true, prompted.error);
    assert.notEqual(prompted.data?.disposition, "handled", "The probe must run a model turn");
    await until(() => settled() > before, "the ordinary stub-model turn to settle");
    assert(JSON.stringify(client.events).includes("Synthetic stub reply."), `${kind}: the stub model did not answer`);
    assert.equal(requests.length, 0, `${kind}: an ordinary turn made a daemon request with suggestions enabled`);
    assert(statuses().every(text => !text.includes("memory: connecting")), `${kind}: an ordinary turn attempted to connect`);
    assert(!notices().some(event => event.notifyType === "error"), `${kind}: an ordinary turn reported a memory error`);

    // First explicit use fails while the daemon is down; the same Pi stays usable.
    const failed = await client.send({ type: "prompt", message: "/memory search audit recall" }, 60000);
    assert.equal(failed.success, true, failed.error);
    assert(notices().some(event => event.notifyType === "error"), `${kind}: explicit use must report the unavailable daemon`);
    assert(statuses().at(-1)?.includes("memory: offline"), `${kind}: an unverified daemon must not be reported online`);
    const failedAttemptRequests = requests.length;
    if (kind === "blackhole") assert(failedAttemptRequests >= 1, "blackhole: the explicit attempt must reach the listener");
    assert(!notices().some(event => event.message?.includes(recallEvidence)), `${kind}: no evidence can be returned while unavailable`);

    // Recovery without /reload: same process, one more explicit command.
    if (kind === "refused") await listen(port); else hang = false;
    const recalled = await client.send({ type: "prompt", message: "/memory search audit recall" }, 60000);
    assert.equal(recalled.success, true, recalled.error);
    assert(notices().some(event => event.message?.includes(recallEvidence)), `${kind}: explicit source recall did not recover in the same Pi`);
    assert(statuses().at(-1)?.includes("memory: online"), `${kind}: recovery must report a verified connection`);
    assert(requests.includes("/v1/search"), `${kind}: recall must use the scoped search endpoint`);
    assert.deepEqual(unexpected, [], `${kind}: unexpected fixture requests`);
    assert(!client.events.some(event => event.type === "extension_error"), `${kind}: extension error`);
    assert(!JSON.stringify(client.events).includes(token), `${kind}: the credential must not reach Pi events`);
    return { kind, initial_requests: 0, ordinary_turn_requests: 0, failed_attempt_requests: failedAttemptRequests, recovered_same_process: true, total_requests: requests.length };
  } finally {
    await stop(child);
    for (const socket of sockets) socket.destroy();
    if (daemon?.listening) await new Promise(resolve => daemon.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

async function packageVersion(path, expected) {
  for (let current = dirname(path); dirname(current) !== current; current = dirname(current)) {
    try { const info = JSON.parse(await readFile(join(current, "package.json"), "utf8")); if (info.name === expected) return info.version; } catch { /* Continue to the owning package manifest. */ }
  }
  return "unknown";
}
function median(values) { const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2; }
const report = {
  generated_at: new Date().toISOString(),
  node_version: process.versions.node, platform: `${process.platform}-${process.arch}`,
  pi_version: await packageVersion(options.piCli, "@earendil-works/pi-coding-agent"),
  extension_version: JSON.parse(await readFile(join(options.extension, "package.json"), "utf8")).version,
  extension_entry_sha256: createHash("sha256").update(await readFile(join(options.extension, "dist/extension.js"))).digest("hex"),
  methodology: "Fresh process to first successful get_commands RPC response, after awaited session_start. Temporary HOME, agent directory and fixture token. No real model calls or user sessions; ordinary prompts use a local stub provider. HTTP response delay is synthetic; OS filesystem caches are not cleared. Pass or fail depends on request counts and observable Pi events only, never on durations. Timings are informational and describe this build only; earlier published numbers are historical measurements of the previous eager-startup design.",
  latency_ms: options.latencyMs, runs_per_scenario: options.runs, scenarios: [], failure_modes: [],
};
for (const scenario of scenarios) {
  const trials = [];
  for (let run = 0; run < options.runs; run++) trials.push(await trial(scenario));
  const result = { scenario: scenario.name, median_ready_ms: median(trials.map(trial => trial.ready_ms)), median_request_count: median(trials.map(trial => trial.request_count)), trials };
  report.scenarios.push(result);
  console.log(`${scenario.name.padEnd(17)} ${String(result.median_ready_ms).padStart(5)} ms  ${result.median_request_count} HTTP requests`);
}
for (const kind of ["refused", "blackhole"]) {
  const result = await failureTrial(kind);
  report.failure_modes.push(result);
  console.log(`${kind.padEnd(17)} startup 0 requests, ordinary turn 0 requests, ${result.failed_attempt_requests} on the failed explicit attempt, recovered in the same Pi`);
}
if (options.output) {
  await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  console.log("Wrote startup audit report.");
}
