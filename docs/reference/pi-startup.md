# Pi startup audit

[Pi reference](pi.md) · [Pi quickstart](../../packages/pi/README.md)

Memory Worlds reports connection, capture and sharing state in Pi's bottom status
bar. Use `/memory status` for selections, contexts, graph aliases and delivery
counts. The extension does not reserve a widget above the chat input.

## Startup contract

Pi startup and ordinary chat do not depend on Memory Worlds. Session start,
resume, fork, new session and tree navigation restore only local state: the
configuration file, the session's saved memory entries, inherited exposure and any
saved sharing rule. They make no HTTP request, token probe or background daemon
task for any configuration, including aliases, a named agent, a spool or
`automaticCapture`. The extension resolves configuration aliases at first use.
It stores only canonical IDs as selections. Until verification, the status bar
shows `memory: not connected`, `connecting`, or `offline`, not `online`.

The first explicit `/memory` or `/graph` command that needs the service, or the
first model tool call, verifies the credential, binds the context and resolves
configured aliases once for the current session. Concurrent first uses share one
attempt. A failed attempt is forgotten and the next explicit use tries again in the
same Pi session, without `/reload`; saved selections, capture policy and sharing
rules survive a transient failure. A caller that cancels gets no result. If all
callers cancel, the extension cancels the attempt. Session changes cancel pending
initialization. Tree navigation also drops verification, so the next use verifies
again. A fork starts its capture window at the fork point, not at first connection.

With retrieval, automatic capture, chat sharing, curation suggestions, and
correction review off, ordinary turns make no Memory Worlds requests. Curation
suggestions schedule work after a turn settles and do not wait for the service or
model. Other opt-in automation can wait for the service when it runs. An
unconnected session does no capture work at shutdown. An opted-in session can
resume its capture window from disk after the daemon returns.

Local controls that only turn things off or inspect local policy work without a
daemon: `/memory capture off`, `/memory target off`, `/memory sharing private`,
`status`, `pending` and `dismiss`, `/memory spool status` and `/memory help`.

## Run an isolated measurement

From the repository root:

```sh
mise install --locked
mise run pi:startup:audit -- --runs 3 --latency-ms 100 --output /tmp/pi-startup.json
```

The task builds the current extension, starts fresh Pi RPC processes, and serves
synthetic responses from a temporary loopback HTTP server. Each process gets a
temporary home, agent directory, configuration and fixture credential. The audit
does not load your Pi profile, resume conversations, call a real model or contact
your memory service. The report contains timing data and synthetic identifiers.
Ordinary prompts in the failure-mode check use a local stub provider registered
through Pi's public provider API.
Choose a new report filename for each run; existing files are not overwritten.

The five scenarios are Pi alone, explicit read/write scopes, a named agent,
repeated read/write aliases, and automatic capture. `--latency-ms` adds the same
response delay to every fixture HTTP request; use `0` to measure local overhead.
`--runs` accepts 1–20, and `--latency-ms` accepts 0–2,000.

Every scenario asserts zero daemon HTTP requests at RPC readiness. Two more checks
run after the scenarios, against a refused port and against a listener that
accepts requests and never answers. Each asserts, by request count and observed Pi
events rather than elapsed time: zero daemon requests at readiness; one ordinary
stub-model prompt that settles with zero requests; the first explicit
`/memory search` command reports the daemon as unavailable (and, for the
unanswered listener, does reach it); then, after the daemon recovers, the same
command returns the synthetic evidence in the same Pi process, with no reload. The
fixture daemon answers `/v1/search` with the current bounded source-hit shape
(episode ID, timestamp, scope names and a snippet of at most 320 characters).
The failed explicit attempt waits for a client request timeout when the listener
does not answer. No performance threshold determines pass or fail. CI runs these
checks through `mise run pi:smoke`.

The JSON report records tool versions, the extension entry point's SHA-256,
individual samples, medians, request counts and endpoint timelines. Readiness is
the first successful `get_commands` RPC response after Pi has awaited extension
startup. Shutdown requests are excluded. Every measurement starts a new process;
operating system filesystem caches remain warm. There is no absolute timing
threshold.

To compare another built package or installed Pi CLI without loading its user
configuration:

```sh
mise run pi:startup:audit -- --extension /path/to/memory-worlds-pi \
  --pi-cli /path/to/pi-coding-agent/dist/bundle/cli.js \
  --runs 3 --latency-ms 100 --output /tmp/pi-startup-comparison.json
```

## Historical measurements

These numbers describe the earlier design, which verified the service before
reporting readiness. They are kept for comparison only and do not describe the
current lazy startup, which makes no startup request. They were not re-measured
for this change. Compare a current run of the audit with them only for Pi-alone
overhead; the request counts below no longer apply.

An earlier real Pi 1.3 RPC audit of that design measured about 137 ms for Pi
alone and about 400 ms for scoped startup at 100 ms of synthetic latency, and a
blackholed `/v1/me` delayed readiness by about 5.2 seconds. Those are the figures
the lazy design is meant to remove, and are historical.

The October 21, 2026 audit used Node 26.12.0, Pi 1.3.0 and Linux x64. With
100 ms synthetic delay per HTTP response, three fresh processes per scenario
produced these medians:

| Scenario | Before | After | Startup HTTP requests, before → after |
| --- | ---: | ---: | ---: |
| Pi alone | 134 ms | 159 ms | 0 → 0 |
| Explicit scopes | 617 ms | 406 ms | 4 → 2 |
| Named agent | 715 ms | 399 ms | 5 → 3 |
| Repeated read/write aliases | 1,325 ms | 719 ms | 11 → 6 |
| Automatic capture | 1,028 ms | 717 ms | 8 → 6 |

The main cost was a sequence of HTTP requests. Startup fetched world discovery
and delivery counts for the detailed status display, after already verifying the
credential and binding the context. A named agent added another serial request.
Using the same aliases for read and write repeated their resolution.

That design resolved identical configured aliases once, resolved independent
selections concurrently, looked up the credential and named agent concurrently,
and reused the startup identity for spool binding. Those same steps now run at
first connection instead of session start. Detailed world discovery and delivery
counts are fetched by the explicit `/memory status` command. Initialization has
no detached background task.

Fresh-process JavaScript import measurements found a median 88 ms for the full
extension, 4 ms for the HTTP client and 7 ms for sharing-session code over five
samples. Graphiti extraction and model clients are not imported during extension
startup. Import measurements overlap and must not be added together.

An isolated startup/load check also passed with the locally installed Pi 1.4.0
and Memory Worlds 0.3.0. This checks package loading, startup hooks and RPC
readiness; it does not qualify all tools, model calls or lifecycle behavior on
Pi 1.4.0. The dependency pin remains Pi 1.3.0.

## Interpret slow startup

Memory Worlds contributes no HTTP round trip to startup. If Pi starts slowly,
look at the runtime, host or other packages. A slow first `/memory` command is
the first connection: compare `--latency-ms 0` with a delayed run to see how
many round trips it needs. A slow Pi-only result points to the runtime or host. Compare the
isolated audit with your normal profile to identify the cost of other packages.
The audit does not attribute delays in unrelated extensions.

For a real service, measure authenticated metadata requests separately. Do not
benchmark extraction or model inference as startup work: they are separate
operations. Canonical UUIDs avoid alias discovery requests, while aliases trade
those requests for readable configuration. Both use live authorization.
