# Set up local and hybrid memory

[Documentation](README.md)

Guided setup gives you a local memory service, private agent credentials and
client profiles. Choose **local** for personal memory, or **hybrid** to also read
selected shared worlds on an existing corporate service. Both use a host Python
daemon and a managed FalkorDB container.

## Start with the wizard

Install Docker with Compose support and mise 2026.10.17 or newer, then start your
local Docker engine. From a reviewed source checkout:

```sh
mise trust
mise install --locked
mise run setup
```

Mise installs the pinned Python and dependency tools; you do not need a host
Python installation. The setup task installs locked Python dependencies before
opening the wizard. If the toolchain is already installed, run `mise run setup`
directly. The optional `python3 scripts/bootstrap.py` launcher invokes these same
mise tools when a host Python is available. An installed package also provides
`memory-worlds setup` without a checkout or mise.

Have these settings ready:

- An installation name, local owner and private data/state directories.
- Extraction and embedding models, endpoints, embedding dimensions and any API
  key files. OpenAI requires a key; compatible endpoints can be unauthenticated.
- For hybrid mode, the corporate API URL and either a user token file or the
  public OAuth issuer/client configuration supplied by your operator.

Embedding requests default to one input each, including bulk graph work. For a
batch-capable endpoint, set `[embedding].batch_size` in the TOML; see
[provider settings](reference/setup.md#configuration).

The wizard shows the paths, model destinations, credential audiences and planned
files before saving. Secret entry is hidden. Hybrid discovery uses your ordinary
corporate identity, and no corporate worlds are mounted until you select them.
Accept the final apply prompt to provision the local service. The wizard does
not start the daemon.

If interrupted, rerun with the same `--config` path. Setup resumes its recorded
intent and refuses unrelated or changed state. See [recovery details](reference/setup.md#wizard-recovery)
if you need to understand what was committed.

## Run and stop

The default configuration path is shown below. Substitute the path chosen in the
wizard if you used another one.

```sh
config="$HOME/.config/memory-worlds/default/setup.toml"
mise run setup -- doctor --config "$config"
mise run setup -- run --config "$config"
```

Run starts the owned graph, waits for health and serves the API in the foreground.
The API and graph bind loopback. Press **Ctrl-C** to stop the API; the graph and
its volume remain. Once the API has stopped:

```sh
mise run setup -- down --config "$config"
```

Down removes this installation's graph containers and network while retaining
source data and graph volumes. It requires the recorded ownership and graph
definition to match; missing model keys or damaged client profiles do not prevent
shutdown.

## Run as a background service

After applying the configuration, stop any foreground API, then install a
per-user service and start it now:

```sh
mise run setup -- service install --config "$config" --start
mise run setup -- service status --config "$config"
```

Linux uses systemd's user manager; macOS uses a launchd LaunchAgent. The service
starts at user login. Installation needs no sudo and does not create a system
service. Omit `--start` to register it for a later login without starting it now.
For a new installation, `mise run setup -- init --service` offers the usual
wizard and apply step, then installs the service after a successful apply.

The service runs the configured Python environment directly, without invoking
mise or installing dependencies at login. Keep the checkout, virtual environment
and TOML at their installed paths. Docker must remain available to your user,
and its local engine must be running. On macOS, arrange for Docker Desktop or
your chosen engine to start at login as well.

Manage the process through setup:

```sh
mise run setup -- service restart --config "$config"
mise run setup -- service stop --config "$config"
mise run setup -- service start --config "$config"
```

Stop retains startup registration for the next user login. Stop the service
before applying changed configuration. To remove startup
registration and stop the process:

```sh
mise run setup -- service uninstall --config "$config"
```

Stopping or uninstalling retains source data, graph volumes and credentials.
The graph remains running; use `setup down` after stopping the service to stop
its containers. See the [service reference](reference/setup.md#background-service)
for logs, environment handling and installation paths.

## Choose an agent profile

The generated Pi profiles live in `state_dir`. Select the personal profile for
personal chats. Hybrid mode also generates separate work-research and direct
corporate profiles. Automatic retrieval, capture and sharing start disabled.
The [hybrid guide](hybrid.md#pi-profiles-and-mixed-sessions) explains when to use
each profile; the [setup reference](reference/setup.md#generated-files-and-client-profiles)
shows how to launch one.

For Codex, Claude Code and OpenCode, use [client export and native integrations](clients.md).
Exports reuse the applied setup's credentials and leave global agent settings
unchanged. Each harness connects to this same running service.

## Start Pi from this checkout

Complete guided setup first (`mise run setup`, then `mise run setup -- run` or
`mise run setup -- service install --start`, as described above) so the personal
profile exists and the daemon is running. Then, from this checkout:

```sh
profile="$HOME/.local/state/memory-worlds/local/pi-personal.json"   # your state_dir
mise run setup:pi -- --profile "$profile"
mise run setup:pi -- --profile "$profile" -- --model PROVIDER/MODEL
```

The second command shows forwarding: everything after the second `--` goes to Pi
as separate arguments, unchanged and without a shell. `--profile` is required and
must be an absolute path. There is no default profile.

The task is the only step beyond setup. It:

1. Runs `pi:build`: a locked, script-free `npm ci` and a build of the extension.
2. Reads the profile (an existing JSON file of at most 64 KiB), validates it with
   the extension's own configuration parser, and exits with status 2 without
   starting Pi if it is missing, malformed or invalid. It never opens the token
   file named inside it, and it contacts no service.
3. Removes every inherited `MEMORY_WORLDS_*` variable before validation and from
   Pi's environment, then sets `MEMORY_WORLDS_CONFIG` to the selected profile. A
   stale `MEMORY_WORLDS_URL` or `MEMORY_WORLDS_TOKEN_FILE` cannot redirect it, and
   daemon-only settings loaded from `.env` do not reach Pi.
4. Runs the Pi version pinned in `packages/pi` with `--no-extensions --extension
   packages/pi`, in the directory mise reports as its original working directory
   (where you invoked it), and returns Pi's exit status. Any signal that ends Pi
   is reported as 128 plus its number.

It does not install the extension or change Pi settings. A Memory Worlds package
registered in your global Pi installation therefore stays as it was, and it cannot
load a second time during this run because discovered extensions are turned off
for this invocation only. That also turns off your other discovered extensions
in this run; start your ordinary `pi` for them. Pi's own state directory, sessions
and model-provider configuration are used unchanged, but the Pi runtime is the
checked-in pinned version, which can differ from a globally installed `pi`.

The task creates no credentials and enables nothing. The personal profile's
`"semanticSearch": true` comes only from `[semantic]` in your `setup.toml` at
apply time; this task never adds it, and other options you pass go to Pi, not to
the profile.

## Scripted local setup

Copy the [local TOML example](../deploy/setup/local.toml) to a private location
outside the checkout. Set your owner, paths, model names, endpoints and embedding
dimensions, then review and apply it:

```sh
config="$HOME/.config/memory-worlds/local/setup.toml"
mise run setup -- validate --config "$config"
mise run setup -- plan --config "$config"
mise run setup -- apply --config "$config"
mise run setup -- run --config "$config"
```

Validate and plan leave authority data unchanged. Apply requires a stopped API;
it creates or recovers the installation's identities, credentials and profiles
without starting a daemon or calling a model. Repeated apply reuses recorded
identities and secrets. See the [configuration reference](reference/setup.md#configuration)
for path rules, adoption and supported changes.

## Review personal memory suggestions

The wizard defaults to private suggestions for the personal Pi profile. Choose
**no** at the suggestion prompt to leave them off. The rules run locally without
a model. They do not save notes, publish them, or add them to prompts.

1. Start Pi with the generated personal profile.
2. Send `Across my projects, use UTC for timestamps in logs.` as a normal message.
3. When the footer shows a suggestion, run `/memory suggestions`.
4. To save one, run `/memory remember ID`.

For an existing setup, add `[curation]` with `mode = "rules"` to enable suggestions,
or remove the section to disable them. Review with `setup plan`. Stop the daemon,
apply the configuration, then start it again and reopen Pi. Setup retains the
source journal and credentials. See the [setup reference](reference/setup.md#suggestion-review)
and [Pi rules](reference/pi.md#review-only-curation-suggestions).

## Optional local meaning for short notes

Leave this off unless you want one explicit read against a small set of current
notes on the local SQLite daemon. It does not run at startup, index in the
background, or replace keyword search. Add `[semantic]` with both a local
embedding model and a local verifier model. That section is the opt-in: stop the
API, run `setup apply`, and the generated personal Pi profile gets
`"semanticSearch": true`. Work and direct corporate profiles do not. Removing
`[semantic]` and applying again turns off both the daemon settings and that
profile flag. Do not edit the generated JSON by hand. Set `OLLAMA_NO_CLOUD=1`
on the Ollama server and restart Ollama before private notes are sent. The
daemon sends raw note text to that local origin. An over-limit selection is
refused entirely; use keyword search for a broad collection. Restart the Memory
Worlds daemon after apply. See
[local short-note meaning](reference/setup.md#local-short-note-meaning).

## Add corporate shared memory

Choose hybrid mode before first apply, or start from the
[hybrid TOML example](../deploy/setup/hybrid.toml). Use authenticated
[discovery](discovery.md) to choose canonical shared-world IDs, then:

```sh
mise run setup -- connect --config "$config"
mise run setup -- plan --config "$config"
mise run setup -- apply --config "$config"
```

Connect pins the corporate authority and user. The local work credential gets
reader access to the selected mounts; the personal credential gets none.
Corporate private-work memory uses a separate direct corporate connection.
Changing an existing local installation to hybrid requires a new installation;
reusing an existing authority requires explicit adoption.

Ordinary OAuth authentication can establish a corporate session and reconcile
private-work identity and signed group membership. Setup does not publish
content or administer corporate memberships. See [local and corporate memory](hybrid.md).

## Generated files and diagnostics

Keep operator credentials out of routine agents. Keep SQLite and active graph
storage outside synchronized folders; transport [completed backups](recovery.md)
instead. `setup doctor` checks local state, authority, credential bindings,
graph health and API readiness without calling a model or sending a bearer over
HTTP. Healthy API/graph checks do not establish model availability.

For file ownership rules, detailed diagnostic fields and interruption behavior,
see the [setup reference](reference/setup.md). For the optional Docker acceptance
check, see [setup validation](reference/setup.md#acceptance-check).
