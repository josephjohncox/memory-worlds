# Memory Worlds for Pi

Give Pi agents durable private memory and access to selected team knowledge.
The native extension provides tools, slash commands, session capture, evidence
rendering and scoped subagents through the Memory Worlds HTTP service. It uses
a typed client directly; MCP and a Pi fork are unnecessary.

Graphiti extracts and searches each scope's graph. Durable source records remain
available separately. Automatic capture, pre-turn retrieval and chat sharing
start disabled.

Requires Node **22.19.0 or later**, Pi **1.3.0** and a running Memory Worlds
service. Licensed under Apache-2.0.

## Install

Once a registry has a published version, install it with
`pi install npm:@josephjohncox/memory-worlds-pi`. For GitHub Packages, first map
`@josephjohncox` to `https://npm.pkg.github.com` in your npm configuration and
authenticate with package read access. For npmjs.org, use the default npm registry
and leave that scope mapping unset. Do not combine a registry install and the
same local extension. [Release downloads and registry publication](https://github.com/josephjohncox/memory-worlds/blob/main/docs/releases.md)
are separate from starting a daemon.

To install from the repository root instead:

```sh
mise install --locked
mise run pi:build
mise exec -- node packages/pi/node_modules/@earendil-works/pi-coding-agent/dist/cli.js \
  install "$(pwd)/packages/pi"
```

For one invocation, load the built extension with
`pi --extension ./packages/pi/dist/extension.js`. Run `mise run pi:pack` to build
an installable archive. Start the service with the
[guided setup](https://github.com/josephjohncox/memory-worlds/blob/main/docs/setup.md)
if you do not already have one.

## Configure

If guided setup generated a personal profile, select it when launching Pi.
For the default local instance named `personal` (setup's state directory is
`$XDG_STATE_HOME/memory-worlds/personal`, or `~/.local/state/memory-worlds/personal`):

```sh
env -u MEMORY_WORLDS_URL -u MEMORY_WORLDS_TOKEN_FILE \
  MEMORY_WORLDS_CONFIG="$HOME/.local/state/memory-worlds/personal/pi-personal.json" pi
```

For another instance, use its configured state directory and profile path.
From a source checkout, `mise run setup:pi` builds this package and starts the
pinned Pi with the applied default setup's `pi-personal.json` for that invocation
only, without changing your Pi installation. `mise run setup:pi -- --config FILE`
selects another applied setup, and `--profile /absolute/path/pi-personal.json` is
the mutually exclusive manual alternative. Ordinary installed Pi startup, which
reads `MEMORY_WORLDS_CONFIG` or `~/.pi/agent/memory-worlds.json`, is unchanged. See
[Start Pi from this checkout](https://github.com/josephjohncox/memory-worlds/blob/main/docs/setup.md#start-pi-from-this-checkout).
The generated profile already selects its private notes scope. Hybrid setup also
generates separate local work-research and direct corporate profiles; see
[local and corporate memory](https://github.com/josephjohncox/memory-worlds/blob/main/docs/hybrid.md).

For manual configuration, save the following as
`~/.pi/agent/memory-worlds.json`, replacing the token-file path with your agent
credential. Store that credential in a private file with mode `0600`.

```json
{
  "url": "http://127.0.0.1:8787",
  "tokenFile": "~/.config/memory-worlds/pi.token"
}
```

This connection selects no memory and enables no capture. Use an ordinary user
or agent token; discovery does not require administrator privileges. Loopback
HTTP supports a local daemon or SSH tunnel; other hosts require HTTPS.

## First use

With a guided profile, which already selects its private notes scope, save a note,
search for it and open the first result:

```text
/memory capture Bearing fixture: use ceramic bearings. The steel bearings failed the heat test.
/memory search bearing fixture
/memory get 1
```

`/memory help` lists these commands; `/memory help all` lists every command. In the
`/memory` selector, Capture opens an editor and saves exactly what you type, even
the words `on` or `off`. Typing `/memory capture on` or `/memory capture off` is
instead the explicit switch for future user/assistant capture, which the service
checks against the audience before it starts.

### Manual profile selection

With a manual profile, first inspect what your credential can access and
[create a private scope](https://github.com/josephjohncox/memory-worlds/blob/main/docs/chat-import.md#create-a-private-archive-scope)
if discovery shows only a world-shared scope; a writer role on that world is sufficient.
Then select reads and the existing private write destination, and check the result:

```text
/memory discover
/memory read WORLD_ID READ_SCOPE_UUID
/memory target PERSONAL_WORLD_ID PRIVATE_SCOPE_UUID
/memory status
```

Use IDs returned by discovery. An existing `@alias` can replace a world or scope
ID. The private target must be an `agent-persistent` or `invocation-private`
scope that your credential can write. Reading a scope never selects a write
destination. Then run the three commands above.

Pi starts and chats normally without the memory service: session start makes no
request and the status bar reads `memory: not connected`. The first explicit
command or model tool call that needs the service connects once for that session,
and a failed attempt is simply retried on your next explicit use, with no
`/reload`. Automatic capture, retrieval and sharing stay off unless you enable them.

Guided setup enables local suggestion rules in the personal Pi profile by default.
Try `Across my projects, use UTC for timestamps.` The footer shows a count, not
note contents. `/memory suggestions` lists excerpts after a live access check.
`/memory remember ID` saves one excerpt to your private target. See the
[Pi reference](https://github.com/josephjohncox/memory-worlds/blob/main/docs/reference/pi.md#review-only-curation-suggestions).

Save short notes about decisions, failed attempts and local procedures. Include a
project name or a verifiable reference so the next session can find the note.
Start with `/memory search QUERY` for stored text. It is a keyword search (no graph,
curation or model) that returns up to five ranked snippets, each with its episode
ID, timestamp and scope. `/memory get ID` opens that local original from your
currently selected read scopes, up to `retrieval.maxChars` (default 8000) with a
truncation marker; it takes no scope arguments and shows nothing if you are not
authorized. When a newer note replaces an older one, `/memory supersede OLD_ID
REPLACEMENT_ID` links the two in your private target (stable IDs only); ordinary
search then omits the old note, `/memory search --history QUERY` shows it with
`superseded by ID` (local scopes only), and nothing is edited, published or
linked automatically. The `memory_search` and `memory_get` model tools search and open on request;
nothing is searched or injected at startup or on ordinary prompts. Use
`/graph search QUERY` to follow relationships in Graphiti. Remote mount snippets are
labeled remote and are not opened locally.

Optional and off by default: `/memory meaning QUERY` is a manual check of up to
eight selected local scopes of short notes for one supporting excerpt, or `no_support`.
It needs `"semanticSearch": true` in the Pi profile, a literal `127.0.0.1` or `[::1]`
service URL, and the daemon's own `[semantic]` local models, which you install
yourself. Guided setup writes that flag only into the generated personal profile
when `setup.toml` contains `[semantic]`; work and corporate profiles never get
it, a manual profile sets the field explicitly, and daemon environment variables
enable only the daemon. Removing `[semantic]` and applying setup turns both off.
Do not hand-edit generated JSON. With the profile off, Pi makes no request. It is
not keyword search and never falls back to it. The daemon sends raw note text to
the local model. Set `OLLAMA_NO_CLOUD=1` on the Ollama server first. At most 64
notes and 32,000 characters are considered; an over-limit selection is refused
entirely, so use keyword search for a broad collection. `/memory get 1` opens the
original.
See the [Pi reference](https://github.com/josephjohncox/memory-worlds/blob/main/docs/reference/pi.md#optional-local-meaning-check).

`/memory` opens the interactive selector. The bottom status bar shows connectivity,
capture policy, exposure warnings and sharing mode. Use `/memory status` for
scopes, the write target and pending deliveries. Evidence messages retain
authority, scope and source references.

## Go deeper

- [Startup audit](https://github.com/josephjohncox/memory-worlds/blob/main/docs/reference/pi-startup.md):
  measure isolated Pi startup and memory-service latency with synthetic fixtures.
- [Pi reference](https://github.com/josephjohncox/memory-worlds/blob/main/docs/reference/pi.md):
  configuration, `/memory` and `/graph` commands, offline spool and native SDK.
- [Agent and subagent scopes](https://github.com/josephjohncox/memory-worlds/blob/main/docs/scopes.md):
  world-shared, run-shared, agent-persistent and invocation-private audiences.
- [Chat sharing](https://github.com/josephjohncox/memory-worlds/blob/main/docs/chat-sharing.md):
  user-enabled review or automatic publication of selected excerpts.
- [Chat import](https://github.com/josephjohncox/memory-worlds/blob/main/docs/chat-import.md):
  preview and import extracted ChatGPT, Claude or document directories.
- [Pi Graphiti features](https://github.com/josephjohncox/memory-worlds/blob/main/docs/pi-graphiti-features.md):
  graph actions, curation, coverage and limitations.

Rich Pi integrations can import `@josephjohncox/memory-worlds-pi/client`, `/orchestrator`,
`/imports`, `/graph`, `/curation`, `/sharing` and `/spool`. The orchestrator issues
delegated child credentials and starts fresh Pi sessions with an explicit brief
and selected evidence. Parents and siblings receive no automatic access to a
child's invocation-private notes. See the
[SDK example](https://github.com/josephjohncox/memory-worlds/blob/main/docs/reference/pi.md#native-subagents-and-review).
