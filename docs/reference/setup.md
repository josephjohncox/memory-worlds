# Setup reference

[Documentation](../README.md) · [Setup guide](../setup.md)

The same Python controller drives the wizard and scripted configuration. It
manages one local SQLite authority, a local FalkorDB container, private
credentials and optional corporate routes. Corporate infrastructure is operated
separately.

## Configuration

Save the TOML outside the checkout in a private directory. The default is
`$XDG_CONFIG_HOME/memory-worlds/setup.toml`, or `~/.config/memory-worlds/setup.toml`
when `XDG_CONFIG_HOME` is unset, empty or not an absolute path. Every `setup`
operation reads it when `--config` is absent; `--config FILE` replaces it. No
historical, named or project-local file is ever tried instead, and there is no
other environment override. This local example uses placeholder models and
endpoints; configure providers you operate and the actual embedding dimension
they return.

```toml
instance = "local"
mode = "local"
owner = "alice"
data_dir = "~/.local/share/memory-worlds/local"
state_dir = "~/.local/state/memory-worlds/local"
port = 8787
graph_port = 16379
embedding_dimensions = 1536
pi_profiles = true
mcp_profiles = false

[extraction]
provider = "openai-compatible"
model = "your-extraction-model"
base_url = "http://127.0.0.1:9000/v1"

[embedding]
provider = "openai-compatible"
model = "your-embedding-model"
base_url = "http://127.0.0.1:9001/v1"
batch_size = 1

[curation]
mode = "rules"
```

For authenticated providers, add `api_key_file` to the relevant section.
`provider = "openai"` requires that reference; `openai-compatible` requires an
explicit `base_url` and allows an unauthenticated endpoint. Secret values are
not inline configuration fields. Relative paths resolve beside the TOML, `~`
expands to your home directory, and no shell evaluates configuration.

`[embedding].batch_size` limits inputs per embedding request. It defaults to `1`
and accepts integers from 1 to 2,048. Keep `1` for single-input endpoints; raise it
only when the endpoint accepts batches. The adapter splits bulk work into
sequential requests, restores response order and checks the configured minimum
vector dimensions. This transport setting can change without rebuilding graph
generations. It is not valid in `[extraction]`.

When `data_dir` or `state_dir` is omitted, setup uses
`$XDG_DATA_HOME/memory-worlds/INSTANCE` and `$XDG_STATE_HOME/memory-worlds/INSTANCE`,
falling back to `~/.local/share` and `~/.local/state` under the same rule. The
wizard offers the same values. Explicit paths, such as the example above, are used
exactly as written.

`data_dir` and `state_dir` must be separate dedicated directories. API and graph
ports must differ and bind `127.0.0.1`. Setup refuses a remote Docker context.
It does not install system packages, trust source automatically, change your
shell or register a background service unless you request service installation.

### Suggestion review

The wizard and setup examples select `rules` for the generated personal Pi profile.
The local work and direct corporate profiles do not enable suggestions. Omit
`[curation]` to leave suggestion review off. Only an explicit user action saves
a suggestion to the current private write scope.

```toml
[curation]
mode = "rules"
```

`rules` recognizes explicit markers and common cues for lasting preferences,
decisions, corrections, and procedures. See the [Pi examples](pi.md#review-only-curation-suggestions).
`ollama` uses a configured local model instead. It also requires an explicit
Pi profile opt-in and is not an install default:

```toml
[curation]
mode = "ollama"
model = "your-local-model"
origin = "http://127.0.0.1:11434"
```

`origin` must be a numeric loopback HTTP URL. The daemon rejects cloud models
reported by Ollama and does not reuse extraction credentials. Disable Ollama
cloud features (for example, `OLLAMA_NO_CLOUD=1`) if curation must stay on-device.
A loopback URL alone cannot control what Ollama sends elsewhere. Project and agent aliases are not
server settings. A request may include `project_scope` only when that canonical
scope is already one of the context's bound read scopes; the live alias of that
scope is the only project alias. The agent alias comes from the named agent
identity on the context. A model label of `project` or `agent` without that
matching bound context is returned as `review`.

The daemon receives `MEMORY_WORLDS_CURATION_MODE`, plus the model and origin
for Ollama. It does not receive a curation API key.

### Local short-note meaning

Meaning is off unless `[semantic]` is present. That section is the one opt-in.
`setup apply` then writes `"semanticSearch": true` only in the generated local
personal Pi profile (`pi-personal.json`), for both local and hybrid setups.
Work and direct corporate profiles never receive the field. The field is absent
by default. Remove `[semantic]` and apply again to disable both the daemon
settings and the personal profile flag. Do not hand-edit generated JSON: setup
refuses a managed file whose recorded hash changed outside setup.

A manual Pi profile still sets `"semanticSearch"` itself. Environment variables
on a daemon you start directly enable only that daemon; they do not change a Pi
profile. Meaning is not a startup request, a keyword fallback, or a graph
embedding setting. The daemon does not reuse extraction or embedding credentials.

```toml
[semantic]
embedding_model = "your-local-embedding-model"
verifier_model = "your-local-verifier-model"
origin = "http://127.0.0.1:11434"
```

`origin` defaults to `http://127.0.0.1:11434` and must be a numeric loopback HTTP
URL. Both model names are required. The daemon checks Ollama's installed-model
list for cloud entries before sending text. This check is not a network control:
**a loopback URL does not stop Ollama from sending data off the machine.** Set
`OLLAMA_NO_CLOUD=1` in the **Ollama server's** environment and restart Ollama
before enabling meaning for private notes. Do not expose the meaning route
through a reverse proxy: a proxy on the same host can appear to be a local client.

`POST /v1/sources/meaning` is a loopback SQLite read: one to eight explicit
scopes, at most 64 current short notes, 2,400 characters each and 32,000
characters in total. The daemon sends the query and up to 32,000 characters of
raw note text to Ollama for embedding. It sends the query and up to three of
those notes again for verification. An over-limit selection is refused entirely,
not truncated or partially searched. For a broad collection, use keyword search
(`/memory search`) or select fewer scopes. The response is one exact current span
of at most 320 characters, or `no_support`. Memory Worlds does not write, cache,
or log query text, note text, or embeddings for this operation.

The process receives `MEMORY_WORLDS_SEMANTIC_EMBEDDING_MODEL`,
`MEMORY_WORLDS_SEMANTIC_VERIFIER_MODEL`, and `MEMORY_WORLDS_SEMANTIC_ORIGIN`.

### Hybrid mode

For hybrid mode, set `mode = "hybrid"` before first apply and add:

```toml
[corporate]
url = "https://memory.example.org"
issuer = "https://YOUR_OKTA_DOMAIN/oauth2/YOUR_AUTHORIZATION_SERVER_ID"
client_id = "YOUR_NATIVE_APPLICATION_CLIENT_ID"
scopes = ["openid", "memory-worlds"]
world_ids = ["SELECTED_TEAM_WORLD_ID", "SELECTED_COMPANY_WORLD_ID"]
```

Alternatively, provide `token_file` instead of device-login settings. Use
canonical shared-world IDs from [discovery](../discovery.md). No worlds are
selected by default, and an empty selection is valid. Connect pins the corporate
URL, authority and user; private corporate worlds cannot become mounts.
Device login does not request or store refresh tokens. Reviewed starting files
are available for [local](../../deploy/setup/local.toml) and
[hybrid](../../deploy/setup/hybrid.toml) installations.

## Commands and supported changes

All commands accept `--config FILE`, before or after the command name. Without
it they use the default setup file; only `setup` and `setup init` may create it:

| Command | Effect |
| --- | --- |
| `setup` or `setup init` | Collect and review configuration; offer a separate apply step; `init --service` also installs a user service after apply |
| `setup validate` | Check configuration and referenced files without changing state |
| `setup plan` | Show configured resources and planned effects |
| `setup connect` | Authenticate as a corporate user and record selected access |
| `setup apply` | Provision or recover local identities, credentials and profiles while the API is stopped |
| `setup run` | Start the owned graph and serve the API in the foreground |
| `setup doctor` | Inspect ownership, credential bindings, source schema and readiness |
| `setup migrate [--backup-dir DIR]` | With everything stopped, back up local journals and add the missing `source_revisions` table; see [source journal maintenance](#source-journal-maintenance) |
| `setup down` | Remove the owned graph containers/network after the API stops; retain data |
| `setup pi-profile` | Print `{"profile": PATH}` for the applied personal Pi profile; offline, no token or service access; see [launch from a checkout](#generated-files-and-client-profiles) |
| `setup service install [--start]` | Register the applied installation for user-login startup; optionally start now |
| `setup service start`, `stop`, `restart`, `status` | Control or inspect the registered user service |
| `setup service uninstall` | Stop and unregister the user service; retain installation data |

Apply provisions an agent-persistent notes scope, router configuration and an
owned graph definition. It does not call a model. Repeat apply preserves recorded
identities and secrets. Modified managed files, revoked credentials and changed
authority bindings are refused; setup does not issue broader replacement access.

A reviewed configuration can change loopback ports, provider settings, profile
output flags and selected corporate shared worlds. Run connect before applying
changed corporate selections. Instance, owner, mode, authority paths and
corporate identity stay pinned. Changing local mode to hybrid requires a new
installation; adopting an existing authority is a separate explicit action.
Disabling profile generation retains previously generated files: review their
consumers and remove unwanted files explicitly.

Run verifies managed hashes and ownership before starting the graph. Its daemon
environment is built from validated settings and referenced secrets. Ambient
database URLs, OIDC configuration and provider keys cannot select another
backend. Ctrl-C stops the API and leaves the graph running. Down refuses an
active API and does not remove unrelated containers or persistent volumes.
Missing provider keys or damaged client profiles do not block down when graph
ownership and its definition still match.

## Background service

The `setup service` commands use the same TOML and applied installation as
foreground `setup run`. They install a per-user systemd unit on Linux or a
launchd LaunchAgent on macOS. A functioning systemd user manager or a logged-in
macOS user session is required. These are login services, not machine-wide
boot services; setup does not enable Linux lingering or require root access.

Install after `setup apply`. Stop a foreground API before starting the service.
`install` registers startup for future user logins; `install --start` also starts
the process immediately.
`setup init --service` registers the service only after you accept and complete
the wizard's apply step. It does not start it immediately. A declined apply
does not install a service.

The generated definition launches the exact installed Python interpreter with
`-I -m memory_worlds.cli setup run --config` and the absolute TOML path in effect
at installation; a later change to the default does not rebind it. Isolated
Python ignores ambient import-path overrides. It does not
launch a shell, mise or uv. Keep that Python environment and checkout available
at their installed paths. To move or replace the runtime, uninstall the service
before moving the old environment, then install it from the new environment.
Repeated install preserves the recorded interpreter and definition. Stop the
service before `setup apply`; restart it after applying changes.

Service startup uses a bounded environment. Its PATH includes the Docker
executable directory found at installation and standard system directories;
it does not source shell profiles or copy arbitrary shell variables. Provider
credentials still come from the TOML's referenced private files. Ensure the
local Docker engine and context are available outside your terminal session.

`stop` stops the managed process and retains login startup registration on both
platforms; `start` runs it again. `uninstall` stops the process, disables startup
and removes its registered definition. Neither command removes the
TOML, journal, credentials, source data or graph volumes. The owned graph stays
running until a separate `setup down` after the service stops.

Setup saves the service authority, interpreter, definition and content hash in
private `state_dir/service.json`. Management commands verify this receipt and
the owned service definition; they refuse unrelated or externally changed
definitions. If registration is interrupted, rerun `service install` with the
same configuration to finish its recorded intent. If removal is interrupted,
rerun `service uninstall`. Do not delete the receipt to bypass ownership checks.

`service status` reports the service-manager unit or label and its definition's
absolute file path. On Linux, inspect logs with `journalctl --user -u UNIT`,
using that reported unit. On
macOS, stdout and stderr are retained in private `service.stdout.log` and
`service.stderr.log` files under `state_dir`. `setup doctor` still checks the
installation and API; a service-manager status alone does not establish API,
graph or provider readiness.

## Adopt an existing authority

Stop the authority's daemon. Point `data_dir` at the existing SQLite authority
and add a top-level reference:

```toml
adopt_admin_file = "~/.config/memory-worlds/existing-admin.token"
```

The wizard's **adopt** option records the same reference. Apply authenticates a
live local administrator credential before provisioning. A corporate user token
gives no local administrative rights. To use another administrator file for one
operation:

```sh
mise run setup -- apply --config "$config" --adopt-admin-file /private/admin.token
```

The override is validated instead of the saved reference for that application;
it does not rewrite the TOML or its digest. Standalone `setup validate` continues
to check the saved reference.

## Wizard recovery

After you approve the review, the wizard saves a private
`<config filename>.wizard.json` intent beside the requested TOML. It records
settings, identity pins and file hashes, never provider keys or access tokens.
Provider files and the TOML are saved before a corporate connection is published.
The intent is removed after completion.

Resume by rerunning the wizard with the same output path:

```sh
mise run setup -- init --config "$config"
```

If a newly entered provider key had not reached its private file, enter that
same key again when asked. Recovery checks its recorded hash. Changed files and
unrelated pre-existing state are refused. A valid committed corporate connection
can finish recovery offline without the original external token file or another
discovery request. An uncommitted connection can still require fresh login.
Do not delete or reset state to force an unrelated installation through recovery.

## Generated files and client profiles

The configured `state_dir` contains the setup receipt/journal, managed token
files, `compose.graph.yaml`, `mounts.json` and enabled client profiles. Setup does
not overwrite global Pi or MCP client configuration.

| Output | Audience and defaults |
| --- | --- |
| `pi-personal.json` | Separate local personal credential and private persistent write target; no corporate mounts |
| `pi-work.json` | Hybrid local work credential and selected reader mounts; no default write target |
| `pi-corporate.json` | Hybrid ordinary corporate session at the corporate URL; no local scopes or mounts |
| `mcp-personal.json`, `mcp-work.json` | Optional MCP configuration examples for their corresponding local credentials |

All generated Pi profiles disable automatic retrieval, capture and sharing.
When `[semantic]` is present, only `pi-personal.json` also contains
`"semanticSearch": true`. `pi-work.json` and `pi-corporate.json` never do, and
the field is omitted again after you remove the section and apply. Do not edit
those generated files by hand.
For example, when `state_dir = "~/.local/state/memory-worlds/local"`:

```sh
env -u MEMORY_WORLDS_URL -u MEMORY_WORLDS_TOKEN_FILE \
  MEMORY_WORLDS_CONFIG="$HOME/.local/state/memory-worlds/local/pi-personal.json" pi
```

The `env -u` options prevent global URL/token overrides from redirecting the
chosen profile. Use independent chats for the audiences described in the
[hybrid guide](../hybrid.md#pi-profiles-and-mixed-sessions).

From a source checkout, `mise run setup:pi` starts the pinned Pi with the
extension and the applied default setup's `pi-personal.json`; `--config FILE`
selects a named applied setup instead, and `--profile /absolute/FILE` is the
mutually exclusive manual alternative (see the
[setup guide](../setup.md#start-pi-from-this-checkout)). The default and named
forms ask the checkout's `.venv/bin/python` to run `setup pi-profile`, which
refuses when Pi profile generation is disabled, the setup is unapplied,
incomplete or changed since apply, or the profile is missing or no longer matches
the hash setup recorded. It never chooses `pi-work.json`, `pi-corporate.json` or
another setup as a substitute, reads no token file and contacts no service.

Private directories use mode `0700`; managed secret/state files use `0600`.
Keep operator credentials out of routine agents. Managed files, locks and
authority SQLite files must each have one hard link. Setup refuses linked
managed files before reading or replacing them. External provider-key and
administrator-token references may have multiple links. Atomic no-overwrite
publication uses supported Linux/macOS rename primitives.

SQLite and active graph storage belong outside synchronized folders. Export
completed [backups](../recovery.md) for transport rather than syncing live files.

## Doctor diagnostics

Doctor reports independent checks, so a valid receipt does not imply a healthy
authority or a working provider:

| Field | Meaning |
| --- | --- |
| `state` | Setup receipt and managed runtime-file consistency |
| `authority` | Recorded authority and provisioning metadata in durable control storage |
| `schema` | `ready`, `migration_needed` (run `setup migrate`), `unsupported` (differs beyond the one supported addition), or `not_checked` (authority not valid, or inspection exceeded a bound or changed). Independent of `graph` and `api` |
| `credentials` | Managed credential-file consistency |
| `personal_credential` | Personal token's offline binding to expected credential ID, user and agent; revocation and native non-admin shape |
| `daemon` | Ownership-lock status |
| `graph` | Owned graph resources and health |
| `api` | Unauthenticated health/readiness response when a running daemon and local authority have been established |
| `api_identity` | Always `not_verified`; health probes do not prove the HTTP peer's identity |
| `model_processing` | Not checked; doctor does not call a model |

The personal credential check does not prove grants. Authority and credential
checks use the same bounded private snapshot of SQLite and its WAL. Doctor never
initializes a store or creates source-directory sidecars; missing paths stay
absent. The temporary snapshot contains raw control-storage bytes and is removed
after inspection. Inspection permits two attempts within two seconds and at
most 64 MiB across control storage and sidecars. Concurrent changes or storage
beyond the bound produce an unavailable diagnostic.

The `schema` check makes a separate private snapshot of control, outbox and each
scope journal derived from control `scopes`, within five seconds, 256 journals and
the same 64 MiB total. It inspects only the copies, so a running daemon's journals
get no new sidecars. Larger or busy inputs report `not_checked`.

Doctor sends no bearer credentials over HTTP: a daemon can exit and its port
can be reused between inspection and the health request. `api = "health_ready"`
means only that `/healthz` and `/readyz` returned success. Healthy API and graph
checks do not establish extraction or embedding availability. Actual processing
uses the explicitly configured providers, which may be remote.

## Source journal maintenance

`setup migrate` uses the default setup when `--config FILE` is absent, and
refuses with an explanation when that file does not exist; it never creates it.
It handles one additive
change: add the current `source_revisions` table to an existing local SQLite
source journal. It does not run at startup or change note contents, credentials,
secrets, the graph, PostgreSQL, or a remote store. Daemon startup still initializes
control and outbox tables as before. Migration requires both journals to be complete.

It takes the setup lock, the stopped daemon lock, then the authority maintenance
guard, and holds all three through inventory, preflight, backup, DDL and
verification. It refuses a running daemon, a setup whose configuration or
ownership no longer matches, and any state outside the contract:

- journals come only from control `scopes` through the canonical source path; the
  journal and sidecars must be owned regular files with one hard link, in real
  directories, with no rollback journal, and a missing journal is never created;
- control and outbox must be complete, and a source journal may lack only
  `source_revisions`; any other missing table or column, an object named
  `source_revisions` that is not a table, or malformed revisions refuse the whole
  inventory before any database changes;
- bounds are 2,000 scopes, 32 GiB of journals and enough free space at the backup.

When nothing is missing it reports `current` and writes nothing. Otherwise it
writes a unique 0700 directory `schema-<time>-<id>` with 0600 files: one SQLite
backup-API copy of control, outbox and every source journal (including WAL
contents, with bounded busy retry), converted to self-contained rollback-mode
files. Each copy passes `PRAGMA quick_check`, and each source copy matches its
episode digest. `manifest.json`, with file digests, is published last; a failed
backup removes its unpublished files. The destination is `state_dir/backups/` or
an existing owned 0700 `--backup-dir` outside the data directory. Each backup
contains plaintext notes from all local scopes and control records with credential
hashes. It does not copy token files. Do not put the backup in a synchronized folder.

DDL then runs per journal in its own transaction. If it stops partway, the backup
is retained, nothing is restored, and rerunning repairs only journals still
missing the table. Verification requires every journal to be current, episodes
unchanged and migrated journals to pass `quick_check`.

This is a cold local SQLite backup, not a full native graph backup. The logical
authority backup requires the current tables, so it cannot back up a journal that
is missing `source_revisions`. Setup does not delete old backups. Another local
process holding the authority maintenance lock can make migration wait.

## Acceptance check

The optional Docker check uses an isolated owned project and local model
emulators:

```sh
mise run setup:smoke
```

It exercises extraction/recall, interruption, repeat apply, restart and retained
volumes without paid model calls. The test removes only its temporary resources;
normal down continues to retain your installation's persistent volumes.
