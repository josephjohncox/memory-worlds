import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryWorldsClient, MemoryWorldsError, readTokenFile, serviceURL } from "@josephjohncox/memory-worlds-pi/client";
import { parseConfig } from "../dist/config.js";

const selection = { world_id: "private", scope_id: "00000000-0000-4000-8000-000000000002" };
const world = { scope_id: "00000000-0000-4000-8000-000000000001", id: "private", name: "Private", authority_id: "a", kind: "personal", owner_id: "alice" };
const reply = value => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

test("credentials stay in the authorization header and redirects are refused", async () => {
  let request;
  const client = new MemoryWorldsClient("http://127.0.0.1:8787", async () => "secret", async (url, options) => {
    request = { url, options }; return reply([world]);
  });
  assert.equal((await client.worlds())[0].id, "private");
  assert.equal(request.options.headers.Authorization, "Bearer secret");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.url, "http://127.0.0.1:8787/v1/worlds");
  assert.equal(request.options.body, undefined);
  assert.throws(() => serviceURL("http://example.com"), /HTTPS/);
  assert.throws(() => serviceURL("https://alice:secret@example.com"), /credentials/);
  assert.throws(() => serviceURL("https://example.com?token=secret"), /credentials/);
});

test("token files require private permissions and token rotation is read each time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mw-token-"));
  try {
    const path = join(dir, "token");
    await writeFile(path, "first\n", { mode: 0o600 });
    assert.equal(await readTokenFile(path), "first");
    await writeFile(path, "second\n");
    assert.equal(await readTokenFile(path), "second");
    if (process.platform !== "win32") {
      await chmod(path, 0o644);
      await assert.rejects(readTokenFile(path), /private/);
    }
  } finally { await rm(dir, { recursive: true }); }
});

test("token files accept the API maximum ASCII bearer with bounded LF or CRLF endings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mw-token-boundary-"));
  try {
    const path = join(dir, "token"), token = "synthetic-" + "a".repeat(16_384 - "synthetic-".length);
    for (const ending of ["", "\n", "\r\n"]) {
      await writeFile(path, token + ending, { mode: 0o600 });
      assert.equal(await readTokenFile(path), token);
    }
  } finally { await rm(dir, { recursive: true }); }
});

test("token files reject overlong, non-ASCII, empty or embedded-whitespace bearers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mw-token-invalid-"));
  try {
    const path = join(dir, "token");
    for (const text of ["a".repeat(16_385), "a".repeat(16_385) + "\n", "", "\r\n", "synthetic token", "synthetic\ttoken", "synthetic\ntoken", "synthetic\rtoken", "synthetic-é", "synthetic-\u007f"]) {
      await writeFile(path, text, { mode: 0o600 });
      await assert.rejects(readTokenFile(path), /ASCII bearer token/);
    }
    await writeFile(path, "a".repeat(16_385) + "\r\n");
    await assert.rejects(readTokenFile(path), /private regular file/);
    await assert.rejects(readTokenFile(dir), /private regular file/);
  } finally { await rm(dir, { recursive: true }); }
});

test("discovery forwards a private token larger than 8 KiB unchanged only in authenticated headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mw-token-discovery-"));
  try {
    const path = join(dir, "token"), token = "synthetic-" + "b".repeat(12_000), requests = [];
    await writeFile(path, token + "\n", { mode: 0o600 });
    const client = new MemoryWorldsClient("http://127.0.0.1:8787", () => readTokenFile(path), async (url, options) => {
      requests.push({ url, options });
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.equal(options.method, "GET"); assert.equal(options.body, undefined);
      return reply(url.endsWith("/v1/worlds") ? [world] : []);
    });
    const result = await client.discover();
    assert.deepEqual(result, { worlds: [world], scopes: { private: [] }, mounts: [] });
    assert.equal(requests.length, 3);
    assert(!JSON.stringify(result).includes(token));
    assert(!JSON.stringify(result).includes("Bearer "));
    assert(requests.every(request => !request.url.includes(token)));
  } finally { await rm(dir, { recursive: true }); }
});

test("federation retains explicit scope provenance and reports partial failure", async () => {
  const seen = [];
  const client = new MemoryWorldsClient("http://localhost:8787", async () => "secret", async (_url, options) => {
    seen.push(JSON.parse(options.body));
    return reply({ results: [{ mount_id: "team", authority_id: "b", world_id: "shared", scope_id: selection.scope_id, record_type: "fact", fact: "shared fact" }], failures: [{ mount_id: "offline", error: "unavailable" }], complete: false });
  });
  const result = await client.searchMounts(["team", "offline"], "bearing", "graph", 5);
  assert.equal(result.complete, false);
  assert.deepEqual(result.results.map(hit => hit.authority_id), ["b"]);
  assert.deepEqual(result.results.map(hit => hit.scope_id), [selection.scope_id]);
  assert.equal(result.failures[0].mount_id, "offline");
  assert.deepEqual(seen[0].mount_ids, ["team", "offline"]);
});

test("an upstream failure never echoes source or credential content", async () => {
  const client = new MemoryWorldsClient("http://localhost:8787", async () => "secret", async () => new Response("secret private transcript", { status: 403 }));
  await assert.rejects(client.worlds(), error => error instanceof MemoryWorldsError && !error.message.includes("secret"));
  const result = await client.searchMounts(["team"], "words", "graph", 5);
  assert.equal(result.complete, false);
  assert.deepEqual(result.results, []);
  assert.equal(result.failures[0].mount_id, "router");
});

test("abort and response bounds apply to authenticated HTTP calls", async () => {
  let fetched = false;
  const client = new MemoryWorldsClient("http://localhost", async () => "secret", async () => { fetched = true; return reply([world]); });
  await assert.rejects(client.worlds(AbortSignal.abort()));
  assert.equal(fetched, false);
  const huge = new MemoryWorldsClient("http://localhost", async () => "secret", async () => new Response("x".repeat(2_097_153)));
  await assert.rejects(huge.worlds(), /2 MiB/);
});

test("search rejects unexpected remote mounts", async () => {
  const client = new MemoryWorldsClient("http://localhost", async () => "secret", async () => reply({ results: [{ mount_id: "other", authority_id: "b", world_id: "s" }], failures: [], complete: true }));
  const result = await client.searchMounts(["selected"], "word", "source", 5);
  assert.equal(result.complete, false);
  assert.equal(result.results.length, 0);
});

test("source evidence cannot be mislabeled as graph retrieval", async () => {
  const client = new MemoryWorldsClient("http://localhost", async () => "secret", async () => reply({ mode: "source", state: "matched", building_scopes: [], worlds: [world], results: [{ ...selection, content: "lexical evidence" }] }));
  await assert.rejects(client.searchScopes([selection], "word", "graph", 5), /mode mismatch/);
});

test("local results outside the explicit selected world and scope are rejected", async () => {
  const client = new MemoryWorldsClient("http://localhost", async () => "secret", async () => reply({ mode: "source", state: "matched", building_scopes: [], worlds: [world, { ...world, id: "other" }], results: [{ ...selection, world_id: "other", content: "out-of-scope" }] }));
  await assert.rejects(client.searchScopes([selection], "word", "source", 5), /unselected scope/);
});

const authority = "a".repeat(32), episodeId = "0123456789abcdef0123456789abcdef";
const sourceWorld = { ...world, authority_id: authority };
const sourceRow = { record_type: "source", id: episodeId, source_id: "note-1", world_id: "private", authority_id: authority, scope_id: selection.scope_id, occurred_at: "2026-05-01T10:00:00Z", world_name: "Private", scope_name: "Notes", snippet: "\u2026lexical evidence\u2026", superseded_by: null };
const sourceReply = row => reply({ mode: "source", state: "matched", building_scopes: [], worlds: [sourceWorld], results: [row] });

test("source search accepts only the bounded current SourceHit", async () => {
  const ok = new MemoryWorldsClient("http://localhost", async () => "secret", async () => sourceReply(sourceRow));
  const found = await ok.searchScopes([selection], "lexical", "source", 5);
  assert.equal(found.results[0].id, episodeId);
  assert.equal(found.results[0].snippet, sourceRow.snippet);
  const rejected = [
    { ...sourceRow, content: "full old episode text" },
    { ...sourceRow, metadata: {} },
    { ...sourceRow, snippet: "x".repeat(321) },
    { ...sourceRow, snippet: "" },
    { ...sourceRow, id: "short" },
    { ...sourceRow, id: episodeId.toUpperCase() },
    { ...sourceRow, authority_id: "b".repeat(32) },
    { ...sourceRow, occurred_at: "2026-05-01T10:00:00" },
    { ...sourceRow, extra: 1 },
    { ...sourceRow, scope_name: undefined },
    { ...world, ...selection, id: episodeId, record_type: "source", content: "old Episode", source_id: "s", sequence: 1, digest: "d" },
  ];
  for (const row of rejected) {
    const client = new MemoryWorldsClient("http://localhost", async () => "secret", async () => sourceReply(row));
    await assert.rejects(client.searchScopes([selection], "lexical", "source", 5), /Source hit|Invalid|Invalid Memory Worlds response/);
  }
});

test("mounted source hits use the same strict SourceHit plus the mount", async () => {
  const mounted = { ...sourceRow, mount_id: "team" };
  const reply1 = row => async () => reply({ results: [row], failures: [], complete: true, state: "matched" });
  const ok = await new MemoryWorldsClient("http://localhost", async () => "secret", reply1(mounted)).searchMounts(["team"], "word", "source", 5);
  assert.equal(ok.complete, true);
  assert.equal(ok.results[0].mount_id, "team");
  for (const row of [sourceRow, { ...mounted, content: "full" }, { ...mounted, snippet: "y".repeat(321) }]) {
    const result = await new MemoryWorldsClient("http://localhost", async () => "secret", reply1(row)).searchMounts(["team"], "word", "source", 5);
    assert.equal(result.complete, false);
    assert.deepEqual(result.results, []);
  }
});

test("getSource sends only explicit scopes and verifies the returned episode", async () => {
  const requests = [];
  const episode = { ...world, ...selection, id: episodeId, content: "the original", occurred_at: "2026-05-01T10:00:00Z", source_id: "note-1", sequence: 1, digest: "d", superseded_by: null };
  const make = body => new MemoryWorldsClient("http://localhost", async () => "secret", async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return reply(body); });
  assert.equal((await make(episode).getSource(episodeId, [selection])).content, "the original");
  assert.equal(requests[0].url, "http://localhost/v1/sources/get");
  assert.deepEqual(requests[0].body, { id: episodeId, scopes: [selection] });
  await assert.rejects(make({ ...episode, id: "f".repeat(32) }).getSource(episodeId, [selection]), /does not match/);
  await assert.rejects(make({ ...episode, scope_id: "00000000-0000-4000-8000-0000000000ff" }).getSource(episodeId, [selection]), /outside the submitted scopes/);
  const before = requests.length;
  await assert.rejects(make(episode).getSource("not-an-id", [selection]), /32-character/);
  await assert.rejects(make(episode).getSource(episodeId, []), /explicit scopes/);
  assert.equal(requests.length, before);
});

const newerId = "f".repeat(32);

test("history search is explicit, source-only and the only reply that may name a replacement", async () => {
  const bodies = [];
  const make = row => new MemoryWorldsClient("http://localhost", async () => "secret", async (_url, options) => { bodies.push(JSON.parse(options.body)); return sourceReply(row); });
  await make(sourceRow).searchScopes([selection], "lexical", "source", 5);
  assert.equal("include_superseded" in bodies[0], false, "ordinary search never asks for history");
  const linked = { ...sourceRow, superseded_by: newerId };
  const found = await make(linked).searchScopes([selection], "lexical", "source", 5, undefined, false, true);
  assert.equal(bodies[1].include_superseded, true);
  assert.equal(found.results[0].superseded_by, newerId);
  // A link in an ordinary reply, or a malformed one in any reply, is an untrusted protocol violation.
  await assert.rejects(make(linked).searchScopes([selection], "lexical", "source", 5), /outside an explicit local history/);
  for (const bad of [episodeId, newerId.toUpperCase(), "short", 7, {}, undefined]) {
    await assert.rejects(make({ ...sourceRow, superseded_by: bad }).searchScopes([selection], "lexical", "source", 5, undefined, false, true), /Source hit|Source link|Invalid/);
  }
  await assert.rejects(new MemoryWorldsClient("http://localhost", async () => "secret", async () => assert.fail("no request")).searchScopes([selection], "lexical", "graph", 5, undefined, false, true), /only for source/);
});

test("mounted source hits never carry a replacement link", async () => {
  const reply1 = row => async () => reply({ results: [row], failures: [], complete: true, state: "matched" });
  const linked = { ...sourceRow, mount_id: "team", superseded_by: newerId };
  const result = await new MemoryWorldsClient("http://localhost", async () => "secret", reply1(linked)).searchMounts(["team"], "word", "source", 5);
  assert.equal(result.complete, false);
  assert.deepEqual(result.results, []);
});

const meaningHit = { ...sourceRow, snippet: "use ceramic bearings" };
const meaningClient = (body, status = 200, url = "http://127.0.0.1:8787") => {
  const requests = [];
  const client = new MemoryWorldsClient(url, async () => "secret", async (target, options) => {
    requests.push({ url: target, method: options.method, body: JSON.parse(options.body), authorization: options.headers.Authorization, redirect: options.redirect });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
  return { client, requests };
};

test("meaning posts only the query and explicit canonical scopes and returns the typed verified state", async () => {
  const supported = meaningClient({ state: "supported", hit: meaningHit });
  const found = await supported.client.meaning([selection], "which bearings?");
  assert.deepEqual(found, { state: "supported", hit: { ...meaningHit } });
  assert.deepEqual(supported.requests.map(({ url, method, body, authorization, redirect }) => ({ url, method, body, authorization, redirect })), [{ url: "http://127.0.0.1:8787/v1/sources/meaning", method: "POST", body: { query: "which bearings?", scopes: [selection] }, authorization: "Bearer secret", redirect: "error" }]);
  const none = await meaningClient({ state: "no_support", hit: null }).client.meaning([selection], "which bearings?");
  assert.deepEqual(none, { state: "no_support", hit: null });
  assert.equal((await meaningClient({ state: "no_support", hit: null }, 200, "http://[::1]:8787").client.meaning([selection], "q")).state, "no_support");
});

test("meaning refuses unselected, aliased, duplicate, oversized and non-loopback requests before any request", async () => {
  const probe = meaningClient({ state: "no_support", hit: null });
  const many = Array.from({ length: 9 }, (_, index) => ({ world_id: "private", scope_id: `00000000-0000-4000-8000-00000000010${index}` }));
  for (const [scopes, query, message] of [
    [[], "q", /1 to 8 explicit scopes/], [many, "q", /1 to 8 explicit scopes/], [many.slice(0, 8).concat(many.slice(0, 1)), "q", /1 to 8/],
    [[selection, selection], "q", /distinct/], [[{ world_id: "@private", scope_id: "@notes" }], "q", /Invalid scope selection/],
    [[selection], "", /Meaning query/], [[selection], "  \n", /Meaning query/], [[selection], "x".repeat(1001), /Meaning query/], [[selection], "bad\u0007", /Meaning query/], [[selection], "flip\u202e", /Meaning query/],
  ]) await assert.rejects(probe.client.meaning(scopes, query), message);
  assert.equal((await probe.client.meaning(many.slice(0, 8), "x".repeat(1000))).state, "no_support", "the documented maxima are accepted");
  assert.equal(probe.requests.length, 1);
  for (const url of ["http://localhost:8787", "https://memory.example.org", "https://127.0.0.2:8787", "http://127.1:8787", "http://2130706433:8787"]) {
    const named = meaningClient({ state: "no_support", hit: null }, 200, url);
    await assert.rejects(named.client.meaning([selection], "q"), /literal loopback/);
    assert.deepEqual(named.requests, [], url);
  }
});

test("meaning validates nullable state consistency and a canonical current hit inside the selection", async () => {
  const other = "00000000-0000-4000-8000-0000000000ff";
  for (const [body, message] of [
    [{ state: "supported", hit: null }, /Inconsistent meaning/], [{ state: "no_support", hit: meaningHit }, /Inconsistent meaning/], [{ state: "maybe", hit: null }, /Inconsistent meaning/],
    [{ state: "no_support" }, /Invalid meaning response/], [{ state: "no_support", hit: null, nearest: meaningHit }, /Invalid meaning response/], [[], /Invalid Memory Worlds response/],
    [{ state: "supported", hit: { ...meaningHit, superseded_by: newerId } }, /outside an explicit local history|current source/], [{ state: "supported", hit: { ...meaningHit, superseded_by: undefined } }, /bounded snippet fields/],
    [{ state: "supported", hit: { ...meaningHit, snippet: "" } }, /Invalid source hit/], [{ state: "supported", hit: { ...meaningHit, snippet: "y".repeat(321) } }, /Invalid source hit/],
    ...[" \n", ".", "\u202eText", "abc\x1b"].map(snippet => [{ state: "supported", hit: { ...meaningHit, snippet } }, /readable supporting excerpt/]),
    [{ state: "supported", hit: { ...meaningHit, content: "the whole note" } }, /bounded snippet fields/], [{ state: "supported", hit: { ...meaningHit, mount_id: "team" } }, /bounded snippet fields/],
    [{ state: "supported", hit: { ...meaningHit, id: "short" } }, /32-character/], [{ state: "supported", hit: { ...meaningHit, scope_id: other } }, /unselected scope/],
    [{ state: "supported", hit: { ...meaningHit, world_id: "elsewhere" } }, /unselected scope/], [{ state: "supported", hit: { ...meaningHit, occurred_at: "2026-05-01T10:00:00" } }, /aware timestamp/],
  ]) await assert.rejects(meaningClient(body).client.meaning([selection], "q"), message, JSON.stringify(body).slice(0, 80));
});

test("meaning maps only allowlisted daemon codes to fixed text and never to keyword search", async () => {
  const codes = [["semantic_not_configured", 503], ["semantic_busy", 503], ["semantic_timeout", 503], ["semantic_unavailable", 503], ["semantic_nonlocal", 403], ["semantic_over_limit", 400]];
  const messages = new Set();
  for (const [code, status] of codes) {
    const failed = meaningClient({ error: code, detail: "SYNTHETIC UPSTREAM DETAIL" }, status);
    const error = await failed.client.meaning([selection], "q").then(() => assert.fail(code), caught => caught);
    assert(error instanceof MemoryWorldsError, code);
    assert.equal(error.code, code); assert.equal(error.status, status);
    assert(!error.message.includes("SYNTHETIC") && !/http_/.test(error.message), code);
    messages.add(error.message);
    assert.equal(failed.requests.length, 1, "one request: no retry and no keyword fallback");
  }
  assert.equal(messages.size, codes.length, "each condition has its own text");
  assert([...messages].every(text => !/no_support|No supporting/.test(text)));
  for (const [body, status] of [[{ error: "semantic_nonlocal" }, 503], [{ error: "source_recall_busy" }, 503], [{ error: "not_found" }, 404], [{ error: "validation_error" }, 422], ["not json", 500]]) {
    const error = await meaningClient(body, status).client.meaning([selection], "q").then(() => assert.fail("must fail"), caught => caught);
    assert.equal(error.code, `http_${status}`, JSON.stringify(body));
    assert(!/SYNTHETIC/.test(error.message));
  }
  // Other endpoints never read an error body for these codes.
  const search = new MemoryWorldsClient("http://127.0.0.1:8787", async () => "secret", async () => new Response(JSON.stringify({ error: "semantic_busy" }), { status: 503 }));
  assert.equal((await search.worlds().catch(error => error)).code, "http_503");
});

test("meaning waits for its own bounded time budget and honors cancellation", async () => {
  let seen;
  const slow = new MemoryWorldsClient("http://127.0.0.1:8787", async () => "secret", async (_url, options) => {
    seen = options.signal;
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  }, 5);
  const abort = new AbortController();
  const pending = slow.meaning([selection], "q", abort.signal).then(() => assert.fail("must not resolve"), error => error);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(seen.aborted, false, "the explicit action outlasts the 5 ms ordinary timeout");
  abort.abort();
  assert((await pending) instanceof Error);
  assert.equal(seen.aborted, true);
});

test("getSource requires a null or canonical different replacement link", async () => {
  const episode = { ...world, ...selection, id: episodeId, content: "old", occurred_at: "2026-05-01T10:00:00Z", source_id: "note-1", sequence: 1, digest: "d" };
  const make = body => new MemoryWorldsClient("http://localhost", async () => "secret", async () => reply(body));
  assert.equal((await make({ ...episode, superseded_by: newerId }).getSource(episodeId, [selection])).superseded_by, newerId);
  for (const bad of [episode, { ...episode, superseded_by: episodeId }, { ...episode, superseded_by: "nope" }, { ...episode, superseded_by: newerId.toUpperCase() }]) {
    await assert.rejects(make(bad).getSource(episodeId, [selection]), /replacement link|Source link/);
  }
});

test("supersedeSource posts only the two IDs to the exact scope and returns the typed immutable receipt", async () => {
  const requests = [], revision = { old_id: episodeId, replacement_id: newerId, actor_id: "alice", superseded_at: "2026-05-02T10:00:00Z" };
  const make = body => new MemoryWorldsClient("http://localhost", async () => "secret", async (url, options) => { requests.push({ url, method: options.method, body: JSON.parse(options.body) }); return reply(body); });
  const receipt = await make({ revision, replayed: true }).supersedeSource(selection, episodeId, newerId);
  assert.deepEqual(receipt, { revision, replayed: true });
  assert.equal(requests[0].url, `http://localhost/v1/worlds/private/scopes/${selection.scope_id}/sources/supersede`);
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(requests[0].body, { old_id: episodeId, replacement_id: newerId });
  const before = requests.length;
  for (const [first, second] of [[episodeId, episodeId], ["1", newerId], [episodeId.toUpperCase(), newerId], [episodeId, ""]]) {
    await assert.rejects(make({ revision, replayed: false }).supersedeSource(selection, first, second), /two distinct 32-character/);
  }
  assert.equal(requests.length, before, "invalid IDs are refused before any request");
  for (const bad of [{ revision: { ...revision, replacement_id: episodeId }, replayed: false }, { revision: { ...revision, extra: 1 }, replayed: false }, { revision, replayed: "yes" }, { revision: { ...revision, superseded_at: "2026-05-02T10:00:00" }, replayed: false }, { revision, replayed: false, content: "x" }]) {
    await assert.rejects(make(bad).supersedeSource(selection, episodeId, newerId), /Invalid supersede receipt/);
  }
});

test("configuration defaults to no capture/retrieval and rejects plaintext credentials", () => {
  const config = parseConfig({}, {}, "/users/alice");
  assert.equal(config.automaticCapture, false);
  assert.equal(config.retrieval.enabled, false);
  assert.equal(config.tokenFile, "/users/alice/.config/memory-worlds/pi.token");
  assert.equal(parseConfig({ automaticCapture: true }, {}, "/users/alice").automaticCapture, false);
  assert.equal(parseConfig({ automaticCapture: true, writeScope: selection }, {}, "/users/alice").automaticCapture, true);
  assert.throws(() => parseConfig({ token: "secret" }, {}), /Unknown/);
  assert.throws(() => parseConfig({ retrieval: { limit: 21 } }, {}), /Retrieval/);
  assert.throws(() => parseConfig({ retrieval: { enabled: "yes" } }, {}), /boolean/);
  assert.throws(() => parseConfig({ readMountIds: ["../../escape"] }, {}), /identifiers/);
});

test("a credential session snapshots rotation and erases its token after completion", async () => {
  let token = "first", reads = 0, retained;
  const authorizations = [];
  const client = new MemoryWorldsClient("http://localhost", async () => { reads++; return token; }, async (_url, options) => { authorizations.push(options.headers.Authorization); return reply([world]); });
  await client.withCredentialSession(async pinned => { retained = pinned; await pinned.worlds(); token = "second"; await pinned.worlds(); });
  assert.deepEqual(authorizations, ["Bearer first", "Bearer first"]); assert.equal(reads, 1);
  await assert.rejects(retained.worlds(), /session has ended/);
});


test("world discovery requires an actual scope UUID", async () => {
  const client = new MemoryWorldsClient("http://localhost", async () => "secret", async () => reply([{ ...world, scope_id: "invalid" }]));
  await assert.rejects(client.worlds(), /Invalid scope/);
});
