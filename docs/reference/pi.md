# Native Pi reference

[Documentation](../README.md) · [Pi quickstart](../../packages/pi/README.md)

This reference covers the native extension and its typed SDK. For installation
and first use, see the [Pi quickstart](../../packages/pi/README.md). Commands in
shell examples run from the repository root.

On this page: [configuration](#configure), [identities](#worlds-scopes-and-uuids),
[commands](#commands-and-tools), [imports](#import-extracted-directories),
[graph actions](#graph-actions), [capture and spool](#capture-and-offline-durability),
[subagent SDK](#native-subagents-and-review), [verification](#verify).

## Configure

For a personal daemon alongside a corporate service, see the
[local and corporate memory guide](../hybrid.md).

Create `~/.pi/agent/memory-worlds.json` with explicit world/scope UUIDs or `@alias` references:

```json
{
  "url": "http://127.0.0.1:8787",
  "tokenFile": "~/.config/memory-worlds/pi.token",
  "readScopes": [
    {"world_id": "TEAM_WORLD_ID", "scope_id": "00000000-0000-4000-8000-000000000001"}
  ],
  "readMountIds": [],
  "writeScope": {
    "world_id": "TEAM_WORLD_ID",
    "scope_id": "00000000-0000-4000-8000-000000000002"
  },
  "automaticCapture": false,
  "projectCaptured": true,
  "spoolDirectory": "~/.config/memory-worlds/pi-spool",
  "graphAliases": {
    "project": {"world_id": "TEAM_WORLD_ID", "scope_id": "00000000-0000-4000-8000-000000000002"},
    "global": {"world_id": "PERSONAL_WORLD_ID", "scope_id": "00000000-0000-4000-8000-000000000003"}
  },
  "retrieval": {"enabled": false, "mode": "graph", "limit": 5, "maxChars": 8000}
}
```

Replace each example with an authorized identifier. References such as
`{"world_id":"@personal","scope_id":"@notes"}` resolve against live visible
service objects on first use. The session stores canonical IDs after resolution.
Renaming an alias cannot retarget a resolved selection in an existing chat.
Missing or ambiguous aliases fail explicitly. `project` and `global` remain explicit graph bindings; the
extension never derives authority from a directory or repository name.

Store the agent credential in a private regular file (`chmod 600`). Tokens are read
from that file for each ordinary operation. Multi-request delegation and spool
leases snapshot their credential so rotation cannot redirect private content.
Credentials never enter model results or session entries. Plaintext token fields
are rejected in configuration.

Environment overrides are `MEMORY_WORLDS_URL`, `MEMORY_WORLDS_TOKEN_FILE`, and
`MEMORY_WORLDS_CONFIG`. Loopback HTTP supports SSH forwarding; other hosts require
HTTPS. URL credentials, queries, fragments and redirects are rejected. The extension
does not load project-local configuration.


### Configuration fields

Unknown keys are rejected. Paths below may use `~/`; token and spool paths must
resolve to absolute paths. This is user configuration, never project-local.

| Field | Default / purpose |
| --- | --- |
| `url` | `http://127.0.0.1:8787`; service origin |
| `tokenFile` | `~/.config/memory-worlds/pi.token`; credential file |
| `readScopes` | `[]`; up to 50 explicit world/scope selections |
| `readMountIds` | `[]`; up to 20 authorized router mounts |
| `writeScope` | Unset; private target for selected and automatic capture |
| `agent` | Unset; registered stable agent UUID or `@alias` to reuse across chats |
| `automaticCapture` | `false`; requires a private write target and valid audience flow |
| `projectCaptured` | `true`; queue Graphiti extraction for captured sources |
| `graphAliases` | `{}`; explicit `project` and `global` scope bindings |
| `retrieval` | Disabled; graph mode, limit 5, maximum 8,000 rendered characters |
| `spoolDirectory` | Unset; enables private local capture queue when configured |
| `correctionHints` | `true`; show likely correction/preference hints |
| `reviewCorrections` | `false`; requires a host-supplied review callback |
| `sharing` | Unset; classifier policy, enabled per chat by the user |
| `curationSuggestions` | `false` in manual profiles. Setup enables it in the personal profile in `rules` mode. Requires a loopback `url` and a private `writeScope` |
| `semanticSearch` | `false`. Allows the manual `/memory meaning QUERY` command. Requires a literal `127.0.0.1` or `[::1]` `url` (not `localhost`), and the daemon needs its own `[semantic]` models |
| `cliPath` | `memory-worlds`; trusted local Python CLI for directory import |

Retrieval permits `source` or `graph`, a limit of 1–20 and `maxChars` of
256–32,000. Sharing configuration is described in the
[sharing reference](chat-sharing.md).

## Worlds, scopes and UUIDs

Each world contains independently authorized scopes:

| Scope | Purpose |
| --- | --- |
| `world-shared` | Published knowledge for authorized world participants |
| `run-shared` | Coordination and shared findings for one task or run |
| `agent-persistent` | Durable notes associated with a stable agent identity |
| `invocation-private` | Working notes belonging to one agent invocation |

Runs, scopes, stable agent identities and invocations have separate UUIDs. A Pi fork
creates a fresh context while retaining the stable agent identity. An ordinary
credential receives a fresh invocation UUID; a restricted child retains the
invocation UUID fixed by its delegation.

Name a stable agent and select it through the live identity registry:

```text
/memory identity agent create architect Design architect
/memory agent @architect
/memory identities agent
/memory identity agent name @architect Primary architect
/memory identity run create investigation Bearing investigation
/memory run @investigation
/memory identity invocation current first-pass Initial inspection
```

To reuse that agent across independent chats, add `"agent":"@architect"` to the
configuration. Each chat still binds a fresh invocation. A UUID can replace the
alias and must also identify a registered visible agent. Without this setting,
new chats receive independent agent UUIDs; forks retain their agent identity.
`/memory agent` and `/memory run` select attribution within the current chat and
disable capture and sharing before rebinding its context. They preserve reads and
the private write destination. `run off` clears run attribution. A delegated child
retains its credential's fixed agent/invocation identities.

Registry entries have an owner, UUID, display name and optional per-kind alias.
They label agents, runs and invocations; they do not grant scope access. Use
`/memory identity KIND alias REF ALIAS|none` to change an alias. `current` names an
already bound UUID, while `create` creates a named identity. The typed client
provides `identities`, `resolveIdentity`, `createIdentity`, and `updateIdentity`.

Read scopes and the private capture target are independent. Capture requires an
`agent-persistent` or `invocation-private` target. World membership never implicitly
grants access to another invocation's private notes. Shared writes use explicit
selected publications or a user-enabled per-chat sharing rule.

Before automatic capture, the daemon verifies that every current reader of the
write target can read every source scope exposed in the session. Run-shared context
can therefore feed narrower invocation-private working notes. A failed, unknown or
foreign-authority relationship disables automatic capture. Exposure survives forks,
branches, compaction and reload; changing selections cannot erase it.

## Commands and tools

`/memory` opens a selector in interactive Pi. A compact bottom status bar shows
connectivity, capture policy, exposure warnings and sharing mode. Use
`/memory status` for read scopes, the write target, classifier and pending
deliveries. Expand evidence messages to inspect authority/world/scope/source
attribution.

Startup and ordinary chat do not depend on the service. Session start restores only
local state and makes no HTTP request; the status bar shows `memory: not connected`
until the first explicit command or model tool call that needs the service verifies
it once for that session (concurrent first uses share the attempt, and a failed
attempt is retried on the next explicit use without `/reload`). With retrieval,
automatic capture, chat sharing, and correction review off, ordinary turns make
no memory request. If a user message matches a suggestion rule, Pi checks it in
the background after the turn settles. Other opt-in automation can wait for the
service when it runs. `/memory capture off`,
`target off`, `sharing private|status|pending|dismiss`, `spool status` and `help`
work without a daemon. See the [startup audit](pi-startup.md) for the contract, a
reproducible `mise run pi:startup:audit` command, and historical measurements of
the earlier eager design.

| Command | Behavior |
| --- | --- |
| `/memory status` | Current context, selections, capture policy and deliveries |
| `/memory discover [WORLD]` | List visible worlds, readable scopes and authorized mounts together |
| `/memory worlds` | Discover authorized worlds |
| `/memory scopes WORLD` | Discover authorized scopes in a world |
| `/memory world-alias WORLD NAME\|none` | Set or clear an authorized world alias |
| `/memory scope-alias WORLD SCOPE NAME\|none` | Set or clear an authorized scope alias |
| `/memory identities KIND` | List visible agent, run or invocation names and UUIDs |
| `/memory agent REF`, `/memory run REF` | Select registered attribution without selecting memory scopes |
| `/memory import DIRECTORY --preview` | Validate local extracted files and show a content-free report |
| `/memory import DIRECTORY` | Atomically import into the current private target |
| `/memory read WORLD SCOPE` | Add an explicit read scope; `none` clears local reads |
| `/memory read WORLD` | Resolve and add that world's actual shared scope |
| `/memory mounts` | Discover configured remote mounts |
| `/memory mount A,B` | Select remote mounts; `none` clears them |
| `/memory target WORLD SCOPE` | Select a private capture target; `off` clears it |
| `/memory capture on` | Capture future user/assistant text after authorization |
| `/memory capture off` | Stop automatic capture |
| `/memory capture TEXT` | Save an explicitly selected private note. The `/memory` selector's Capture editor saves its exact nonblank text, including the words `on` or `off`; cancelling or leaving it blank does nothing |
| `/memory help`, `/memory help all` | Short task-first commands (capture, search, get, supersede, and meaning only with `semanticSearch`), or every command grouped by task. Unknown words and bare `/memory` without an interactive UI show the short form; Graphiti actions are under `/graph`. Neither needs configuration or the service |
| `/memory suggestions` | List held curation suggestions after live credential, context and flow checks (`curationSuggestions` only) |
| `/memory remember ID` | Save one held suggestion's exact excerpt to the current private target |
| `/memory search QUERY` | Keyword search: up to five ranked source snippets with copyable episode IDs, timestamp and scope; replaced sources are omitted |
| `/memory search --history QUERY` | The same search over local read scopes only, including replaced sources, each with its immediate `superseded by ID`; remote mounts are not searched and the output says so |
| `/memory meaning QUERY` | Optional manual check of the selected local read scopes for one supporting excerpt (`semanticSearch` only). Shows one sourced excerpt of at most 320 characters, or `no_support`; `/memory get 1` opens its original. Not a keyword search and never a fallback to one |
| `/memory get NUMBER_OR_ID` | Open a local result by its number in the last displayed search or by its stable episode ID; shows `superseded by ID` when the source was replaced |
| `/memory supersede OLD_ID REPLACEMENT_ID` | Link two of your own private sources in the current private target: the old one stops appearing in ordinary search. Stable 32-character IDs only; result numbers are refused |
| `/memory alias project WORLD SCOPE` | Bind the project alias; `global` binds the other alias |
| `/memory share WORLD SCOPE TEXT` | Publish selected text to another local scope |
| `/memory sharing review WORLD SCOPE` | Classify future messages into proposals for user approval |
| `/memory sharing auto WORLD SCOPE` | Enable selected automatic publication under the configured rule |
| `/memory sharing auto mount MOUNT WORLD` | Enable selected remote publication through an authorized mount |
| `/memory sharing pending` | Inspect private proposals and publication state |
| `/memory sharing approve ID` | Publish an individual review proposal |
| `/memory sharing dismiss ID` | Dismiss a private proposal |
| `/memory sharing status`, `/memory sharing retry` | Inspect the active rule or retry pending work |
| `/memory sharing private` | Stop new and unsubmitted automatic sharing |
| `/memory publish MOUNT WORLD TEXT` | Publish selected text through the router outbox |
| `/memory deliveries` | Inspect this caller's remote publication deliveries |
| `/memory spool status` | Inspect the configured local queue |
| `/memory spool drain` | Dispatch sources pinned to the current credential and authority |

### Review-only curation suggestions

Guided setup enables local rules in the personal Pi profile by default. Manual
profiles can enable `"curationSuggestions": true` with a loopback service URL and
a private `writeScope`. Use these examples as normal chat messages:

| Example | Suggestion |
| --- | --- |
| `Across my projects, use UTC for timestamps.` | Personal-global preference |
| `In this repo, check migrations before a release.` | Project procedure if a project is bound |
| `When acting as @reviewer, check links before approval.` | Agent procedure if the named agent matches |
| `Decision: Keep the source journal on SQLite.` | Review if the statement has no explicit scope |

Use `Correction:`, `Repeatable procedure:`, or `I prefer` for other review
candidates. The original statement stays intact, including scope qualifiers.
Use `Remember globally:` or `Remember for project @alias:` to label an explicit
excerpt. A label does not change the note's audience or save it. The `agent_settled` hook only
schedules work and returns at once, so an unreachable service never holds Pi's
settle and no scheduled work keeps Pi alive by itself. It considers only the
newest plain user message from a completed turn, up to 1,000 Unicode characters.
It excludes cancelled turns, slash commands, images, and assistant or tool
messages. Local checks skip ordinary requests, temporary directions, sensitive
text, and opt-outs before connecting. When
one request is in flight, Pi skips later candidates rather than queuing them.

The job connects lazily, pins one credential, and checks the context, authority,
private destination, a registered named agent (a random session UUID does not
qualify), exposed scopes and flow before and after the request. Foreign or unknown
exposure sends nothing. Pi sends `project_scope` only when the bound graph project
is a current read selection and its audience permits flow to the private target.
The service must return an exact, bounded excerpt from the user message.

Pi holds at most five suggestions. The footer shows only the count. Pi does not
show the excerpts, save them, inject them into a prompt, or start another turn. Session, tree, target,
identity or exposure changes cancel or discard them. `/memory capture off` also
clears held suggestions. `/memory suggestions` lists them
only after a live recheck of credential, authority, context, branch and flow.
`/memory remember ID` repeats the check and saves the exact excerpt to the current
private target with `project: false` and the original message time and source
reference. The label and any canonical project scope are recall metadata only.
A retry after a lost acknowledgment repeats the same write. A label or classifier can neither publish, grant,
choose a destination nor save. Only these two user commands exist; the model has no
tool for either.

The model receives `memory_discover`, `memory_search`, `memory_get`, `memory_capture`,
`memory_status`, and `graph`. `memory_search` defaults to the same keyword source
search as `/memory search` (`mode: "graph"` selects Graphiti); `memory_get` opens
one local original by ID only within the user's selected read scopes and fails
without a selection. Both are explicit reads: nothing is injected automatically.
Publication requires a user command or a user-enabled sharing rule. A model tool
cannot enable a rule or choose its destination. An explicit selected note remains
available when automatic capture is off. See [chat sharing modes](../chat-sharing.md)
for classifier configuration, category/topic exclusions, review, and retry behavior.

World and scope arguments accept canonical IDs or explicit `@aliases`, including
read/target selections, graph bindings, selected publication and local sharing
destinations. Remote mount worlds retain their remote IDs. The typed client offers
`resolveWorld`, `resolveScope`, `resolveSelection`, `setWorldAlias`, and
`setScopeAlias`; alias lookup never grants permission.

Discovery works with an ordinary user credential, including an OIDC access token;
an administrator token is unnecessary. `/memory discover` returns
`{worlds, scopes, mounts}`, where `scopes` maps each visible world ID to its readable
scopes. `/memory discover @personal` selects one live visible world by alias.
Discovery returns metadata and identifiers without source contents or credentials.
It does not select read scopes or mounts, enable capture, or change a write target.

The same operation is available to harnesses through the typed client:

```ts
const available = await client.discover();
const personal = await client.discover({world: "@personal"});
const worldsAndMounts = await client.discover({includeScopes: false});
```

The `memory_discover` model tool accepts optional `world` and `include_scopes`
arguments; scope discovery defaults to true. It lists only scopes the current
credential can read. A write or publish grant alone does not expose private scope
metadata. Mounts are authorized local router references; discovery does not query
the remote system or enumerate its private scopes. A live authorization failure
rejects the operation. Token-file, transport and parser diagnostics are redacted
before they can enter a model tool result. Results exceeding 2 MiB fail explicitly; select a world or
omit scopes to reduce the result.

## Import extracted directories

Install the matching Memory Worlds Python CLI on the machine running Pi. The
configuration's `cliPath` defaults to `memory-worlds`; for a source checkout, set
it to the absolute `CHECKOUT/.venv/bin/memory-worlds` after `mise run python:deps`.
The executable is trusted local configuration and is never selected by a model.

```text
/memory target @personal @history
/memory import "/private/chat exports" --preview --source-timezone America/Los_Angeles
/memory import "/private/chat exports" --source-timezone America/Los_Angeles
/memory import /private/documents --format documents --fallback-timestamp 2026-10-20T12:00:00Z
```

The target must be an `agent-persistent` or `invocation-private` scope in your own
personal or private-work world. Imports leave chat reads, capture mode, and graph
bindings unchanged. No model tool can select a directory or initiate this command.
Graphiti extraction is queued by default; `--source-only` explicitly skips it.
Other options are `--format auto|chatgpt|claude|richlow-md|documents` and
`--all-branches`. The interactive `/memory` menu offers preview and apply choices.

The native bridge runs `plan-directory --emit-records` with fixed argument arrays,
no shell and no credential environment. It bounds private subprocess output,
validates the resulting records, then sends one typed `/imports` request under a
pinned memory credential. Source records stay in private pipes and memory; only
the report and imported/replayed counts reach the user interface. Token rotation
before dispatch stops the operation. Preview performs no import request.

Native JSON retains source identities. Rendered Markdown remains an opaque
snapshot: long files become lossless consecutive chunks rather than invented
turns. Reimporting unchanged files replays; edited rendered bytes create a new
snapshot. Richlow local dates require an explicit timezone, and document mode
requires an aware fallback timestamp. See the [directory import guide](../chat-import.md)
for filesystem limits, format selection and fidelity boundaries.

```ts
import {MemoryWorldsClient, readTokenFile} from "@josephjohncox/memory-worlds-pi/client";
import {planDirectory, importDirectory} from "@josephjohncox/memory-worlds-pi/imports";

const client = new MemoryWorldsClient(url, () => readTokenFile(tokenFile));
const destination = await client.resolveSelection("@personal", "@history");
const options = {cliPath: "/absolute/path/memory-worlds", sourceTimezone: "Etc/UTC"};
const preview = await planDirectory(directory, options);
console.log(preview.report); // The plan's episodes contain private source text.
const receipt = await importDirectory(client, destination, directory, options);
console.log(receipt.report, receipt.imported, receipt.replayed);
```

`client.importEpisodes(destination, episodes)` is the lower-level atomic batch
operation for already parsed records. It fixes the explicit scope, bounds the
request, rejects context bindings/publications, and validates receipt counts.

## Graph actions

The native `graph` tool supports:

- `action: add|search|episodes`.
- `content`, `name`, `source: text|message|json`, `query`, and `limit`.
- `scope: project|global|both`, mapped to explicitly bound service scopes.

Limits are floored and clamped to 1..20. Search defaults to both aliases; add and
episodes default to project. `/graph project`, `/graph global`, or `/graph both`
select an override. An unbound alias fails closed, including for `both`, with no
fallback to another alias. `/graph` shows a warning that names
`/memory alias project WORLD SCOPE` or `/memory alias global WORLD SCOPE`. No graph
request is made, selections stay unchanged, and the footer does not report the
service as offline. Aliases are never bound automatically.

Search returns entities and facts with scope provenance and record IDs. Episodes
returns recent source records. Adds require the alias to match the configured
private capture target and request scope-isolated graph extraction (`project: true`).
JSON sources must parse as JSON. The service needs a configured graph backend and
model providers for extraction and semantic search.

| Command | Behavior |
| --- | --- |
| `/graph status` | Inspect context and graph selections |
| `/graph project`, `/graph global`, `/graph both` | Select alias reads independently of the write target |
| `/graph search QUERY` | Search entities and facts |
| `/graph episodes` | List selected source episodes |
| `/graph add TEXT` | Store a private source and request graph extraction |
| `/graph ingest PATH` | Explicit UTF-8 file ingestion: one episode, at most 200 KB |
| `/graph curate` | Show correction, preference and decision proposals; saves nothing |
| `/graph curate NUMBER` | Save one selected proposal into the private project target |

Feature coverage and intentional differences are documented in [Pi graph features](../pi-graphiti-features.md).

## Capture and offline durability

Capture defaults off. Automatic capture requires an explicit private `writeScope`
and consent through configuration or `/memory capture on`. Once captured, memory
queues Graphiti extraction by default (`projectCaptured: true`). Set
`projectCaptured: false` only for explicit source maintenance or recovery.
`/memory search` ranks up to five source snippets (at most 320 characters each)
from a per-scope keyword index and does not call the graph or a model. Each result
shows the episode ID, timestamp, world/scope names and the scope IDs. Run
`/memory get 2` to open the second displayed result, or use the stable ID in a
new chat. Numbers do not survive a scope change or session switch. Opening a
source checks live authorization, shows the original up to
`retrieval.maxChars` (default 8000) with an explicit truncation marker, and
records the scope exposure before the text reaches you or the model. The open is
discarded if Pi is cancelled, the session changes or the read selection changes
while it is in flight. Remote mount snippets are labeled remote and are not
opened locally. Search reports no searchable terms separately from no matches.
If an index is still building, repeat the search to continue. Results from ready
scopes are shown as partial. The default profile does not search automatically.
`/graph search` retrieves relationship evidence.

### Optional local meaning check

`/memory meaning QUERY` is a user-only, read-only command for small collections of
short notes. It is off unless the Pi profile sets `"semanticSearch": true` **and**
the daemon has its own `[semantic]` embedding and verifier models (see
[local short-note meaning](setup.md#local-short-note-meaning)). Guided setup writes
that flag only in the generated personal profile when `setup.toml` contains
`[semantic]`, for local and hybrid installs. Work and direct corporate profiles
never get it. A manual profile sets `"semanticSearch"` explicitly. Starting the
daemon with semantic environment variables enables only the daemon. Removing
`[semantic]` and applying setup clears both. Do not hand-edit a generated profile;
setup checks its recorded hash. Pi does not install or pull models. With the
profile off, the command makes no request, reads no token and opens no connection.
Pi calls `POST /v1/sources/meaning` only for this command: not at startup, on a
prompt, from a hook, or from a model tool, and the profile `url` must be literal
`127.0.0.1` or `[::1]`. Pi reports any selected remote mounts that it skipped.

Pi sends the query (1 to 1,000 characters) and the selected local read scopes to
the daemon. One to eight explicit scopes are accepted; with more, select fewer
(`/memory read none`, then `/memory read WORLD SCOPE`). The daemon sends the
query and up to 32,000 characters of raw note text to Ollama. It embeds at most
64 current notes, at most 2,400 characters each. An over-limit selection is
refused entirely rather than truncated or partially searched. For a broad
collection, use `/memory search`. A loopback URL does not stop Ollama from
sending data off the machine. Before enabling meaning for private notes, set
`OLLAMA_NO_CLOUD=1` on the Ollama server and restart it.

Pi then shows either:

- one supporting excerpt (at most 320 characters) from one current note, with its
  episode ID, timestamp and scope, as untrusted evidence. Pi records the scope
  exposure before showing it, and `/memory get 1` opens the whole original the
  excerpt came from. Only the exact excerpt is shown, never a paraphrase or a
  summary. If the full excerpt and its reference do not fit `retrieval.maxChars`,
  Pi reports that instead and does not assign a number.
- `no_support`: no selected note supports the query. This is not a nearest
  suggestion and is not a keyword search. Local models can miss real matches, so
  use `/memory search QUERY` if the question matters.

These are different from a daemon refusal or outage. Not configured, busy, timed
out, non-loopback, over a limit and unavailable each show their own fixed message.
These are not `no_support` and Pi does not fall back to keyword search. An outage
is reported as a failed operation. A new `meaning` command, a refusal, an outage or
`no_support` clears the numbers from the previous result. Cancelling Pi, switching
session or branch, or changing the read selection, credential or authority while
the call is in flight discards the excerpt. The meaning request has a 40-second
client timeout and a 35-second daemon budget. Connection and identity checks,
ordinary search, startup, and turns keep their usual timeouts.

This operation does not persist query text, note text, or embeddings. It has no
background indexing. Each call re-embeds the selected notes, so it is slower than keyword
search. Quality depends on the local models you choose and has not been qualified here: treat
the result as a convenience for a person to confirm, not a measured guarantee. A match
is not publication, a grant, or a capture, and it does not change prompts.

### Replacing a stale note

Source notes are never edited. When a newer note replaces an older one, run
`/memory supersede OLD_ID REPLACEMENT_ID` with the stable IDs from `/memory
search`. Pi sends the link to the *current private write target* only (an
`agent-persistent` or `invocation-private` scope), never to a world-shared,
run-shared, remote or other scope. The service requires read and write on that
exact scope and both episodes to be attributable to your user identity, and
refuses a self-link, a cycle, a second replacement for one note, and a
replacement that is itself replaced. The original actor can repeat the command
without another write while both notes remain visible. The command changes only
keyword source recall: it
does not alter note content, queue graph work, change historical Graphiti
relationships or publish anything. It is a user command; the model has no tool
for it, and nothing links sources automatically. A successful link clears the
numbers from the last displayed search, so run `/memory search` again before
using `/memory get N`.

Ordinary `/memory search`, `memory_search` and delegated child searches omit a
replaced note. Use `/memory search --history QUERY` to see replaced notes in
your local read scopes; each row shows `superseded by ID` (the immediate
replacement) and `/memory get ID` shows the same line. If the replacement is
later erased, the older note does not reappear in ordinary search, and an erased
or retracted note itself never appears or opens. Pi shows a link only when it is
a canonical 32-character ID different from the note itself, from a local result
in your own scope; a malformed or remote link is ignored or rejected as an
invalid response. OpenCode never requests history and rejects any hit that
names a replacement.

Only future user/assistant text on the active branch is captured automatically.
Images, thinking blocks and tool output are excluded. Original session/entry IDs,
parentage, timestamps, context, projection choice and flow guard remain immutable
across retries. Successful receipts become session entries. A lost acknowledgment
replays the same source rather than creating another episode.

Read-selection changes bind new immutable contexts for future entries. Credential
or authority changes disable inherited automatic capture; explicitly re-enable it
at the current leaf after reviewing the new binding.

The optional filesystem spool stores immutable envelopes in a private 0700 directory
with 0600 files. Each envelope binds the service URL, authority, credential ID,
world/scope UUIDs, source, context and audience-flow guard. Bearer tokens are omitted.
Atomic file publication precedes dispatch; full source receipt validation precedes
deletion. Audience flow is checked again before upload.

Enqueue checks a 10,000-envelope and 64 MiB capacity. Matching immutable retries
remain permitted when full. Use a local filesystem. A new credential never adopts
another credential's pending sources automatically.

After connection, capture at turn end and before compaction has a five-second
budget. With a spool, shutdown of a connected session only enqueues locally. A
session that never connected does no capture work at shutdown. When you reopen a
persisted session, a healthy turn can capture entries from its saved window. If
the profile changes before its aliases resolve, capture stops rather than sending
those entries to a different destination.

A later healthy turn or `/memory spool drain` sends queued envelopes. Without a
spool, persisted Pi session entries support retry. With `--no-session`, the entries
do not survive process exit.

Pre-turn retrieval is separately opt-in. It requests at most 20 records and renders
at most 32,000 characters. Evidence enters a labeled custom message; the extension
appends a short scope/publication policy to the existing system prompt. Source and
graph retrieval remain distinct. Remote failures are explicit partial results;
unauthorized local scope selections reject the request.

## Native subagents and review

Public SDK entry points are `@josephjohncox/memory-worlds-pi/client`, `/imports`, `/graph`,
`/orchestrator`, `/curation`, `/sharing`, and `/spool`.

```ts
import {MemoryWorldsClient, readTokenFile} from "@josephjohncox/memory-worlds-pi/client";
import {runPiSubagent, createIsolatedPiSession} from "@josephjohncox/memory-worlds-pi/orchestrator";

const client = new MemoryWorldsClient(
  "http://127.0.0.1:8787",
  () => readTokenFile("/absolute/private/path/pi.token"),
);
const result = await runPiSubagent(client, {
  task: "Check the bearing constraints. Return selected findings with references.",
  privateWorldId: teamWorldId,
  parentContextId: parentContext.id,
  runId: runScope.run_id,
  agentId: specialistAgentUuid,
  grants: [{world_id: teamWorldId, scope_id: runScope.id, operations: ["read"]}],
  evidence: selectedEvidence,
}, runtime => createIsolatedPiSession(runtime, {modelRuntime, model}));

console.log(result.context.invocation_id, result.result);
```

The parent must have delegable authority for every grant. Omitted expiry uses the
server default, capped by the parent's lifetime. `allowDelegation` defaults false.
`coordinatorRead: true` explicitly permits parent inspection of child scratch; the
default returns only the selected result.

The runner passes only the task brief and selected evidence from delegated readable
scopes and rejects inherited messages. Its fresh temporary cwd and agent directory
use in-memory sessions/settings and load no ambient context files, extensions,
skills, prompt templates, MCP, shell or filesystem tools. The model runtime is an
explicit operator dependency. Normal children receive `memory_discover`, scoped
memory search (default source snippets), `memory_get` (only when the delegation
has a read selection), and invocation-private capture tools. Discovery uses only the
child's delegated credential: it reveals readable delegated scopes and the child's
own private scope, without inheriting the parent's wider roster or remote mounts.
Their token stays in a closure and is cleared
and revoked on success, failure or cancellation. This SDK boundary is not an
operating-system process sandbox.

`proposeMemories` produces conservative candidates. `reviewMemories` validates a
provider's proposals. `reviewWithPiSubagent` runs an isolated short-lived Pi reviewer
with no tools, validates bounded JSON proposals and requires selected-source
references. It returns proposals without saving them.

Rich extensions can supply `registerMemoryWorlds(pi, {review})` and enable
`reviewCorrections: true` to trigger their callback on likely user corrections, at
most once per three user turns. The callback receives only selected candidates and
an abort signal. Proposals are shown for review; correction hooks never automatically
write or publish memory. `correctionHints` defaults true and is independently configurable.

## Verify

```sh
mise run pi:verify
mise run pi:smoke
mise run pi:pack -- --dry-run
```

Tests cover scope authorization, UUID bindings, audience flow, source/graph modes,
credential rotation, immutable retries, spool retention, branch exposure, selected
publication, isolated Pi sessions and validated review. RPC smokes load the actual
Pi package and exercise a real authenticated Python daemon with SQLite. Set
`MEMORY_WORLDS_SMOKE_PYTHON` to an installed Python interpreter containing Memory
Worlds and uvicorn. The service smoke uses the pinned Pi CLI by default. To test
another local Pi build, set `MEMORY_WORLDS_SMOKE_PI_CLI` to its `dist/bundle/cli.js`.
The smoke verifies that a fresh chat can recall an approved note on request,
without injecting the note into a normal prompt. The service and sharing smokes
use synthetic providers and do not call a real model.
