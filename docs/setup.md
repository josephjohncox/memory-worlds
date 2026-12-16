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

- An installation name, local owner and private data/state directories. The
  wizard offers `$XDG_DATA_HOME/memory-worlds/INSTANCE` and
  `$XDG_STATE_HOME/memory-worlds/INSTANCE`, or `~/.local/share/...` and
  `~/.local/state/...` when the variable is unset, empty or not an absolute path.
  Paths you enter or already have in a TOML are used unchanged.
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

The wizard saves the setup file at the one per-user default,
`$XDG_CONFIG_HOME/memory-worlds/setup.toml`, or
`~/.config/memory-worlds/setup.toml` when `XDG_CONFIG_HOME` is unset, empty or not
absolute. Every `setup` operation, including `doctor` and `migrate`, uses that
file when you give no `--config`. `--config FILE` (before or after the
operation) selects another file instead. There is no fallback to any other
location, and `doctor`, `migrate` and the other operations never create the
default; if it is missing they tell you to run `mise run setup` or pass
`--config FILE`.

If interrupted, rerun the same command. Use the same `--config` path if you gave
one. Setup resumes its recorded intent and refuses unrelated or changed state.
See [wizard recovery](reference/setup.md#wizard-recovery) for details.

## Run and stop

With the default setup, no flag is needed:

```sh
mise run setup -- doctor
mise run setup -- run
```

If you saved the setup elsewhere, use `--config FILE` for each setup command:

```sh
config="/private/path/setup.toml"
mise run setup -- doctor --config "$config"
```

Run starts the owned graph, waits for health and serves the API in the foreground.
The API and graph bind loopback. Press **Ctrl-C** to stop the API; the graph and
its volume remain. Once the API has stopped:

```sh
mise run setup -- down
```

Down removes this installation's graph containers and network while retaining
source data and graph volumes. It requires the recorded ownership and graph
definition to match; missing model keys or damaged client profiles do not prevent
shutdown.

## Run as a background service

After applying the configuration, stop any foreground API, then install a
per-user service and start it now:

```sh
mise run setup -- service install --start
mise run setup -- service status
```

Linux uses systemd's user manager; macOS uses a launchd LaunchAgent. The service
records the absolute path of the setup file in effect when it is installed; later
changes to the default or `XDG_CONFIG_HOME` do not rebind an installed service.
The service starts at user login. Installation needs no sudo and does not create a system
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
mise run setup -- service restart
mise run setup -- service stop
mise run setup -- service start
```

Stop retains startup registration for the next user login. Stop the service
before applying changed configuration. To remove startup
registration and stop the process:

```sh
mise run setup -- service uninstall
```

Stopping or uninstalling retains source data, graph volumes and credentials.
The graph remains running; use `setup down` after stopping the service to stop
its containers. See the [service reference](reference/setup.md#background-service)
for logs, environment handling and installation paths.

### Make an existing installation the default

If the default path is unused, you can move an existing setup file there
without moving its journals or profiles. First keep a private backup of the
TOML. Copy it to the default path without overwriting anything. Use
`setup plan --config OLD_FILE` and `setup plan --config NEW_FILE` to check that
`config_digest` is identical. If it differs, check relative paths in the TOML
before continuing. Do not run the wizard or `apply` to make a second installation.

For a user service, stop and uninstall it with `--config OLD_FILE`. Register it
again with `--config NEW_FILE`, then run `mise run setup:doctor` and check for
`api: health_ready`. A service uses the path it was registered with and will not
follow a moved file. Keep the backup until you verify the new path, then retire
the old file so future edits have only one home. A foreground daemon needs only
a stop and restart with the new path.

## Update a local installation

Use this procedure to update an existing local SQLite daemon. The only supported
source schema change is adding `source_revisions`. The daemon does not migrate
existing source journals at startup. Verify a signed release and use a fresh
checkout. Keep the previous checkout and its environment for rollback. The steps
below omit `--config` for the current default path. If your service uses any
other path, including a previous release's default path, pass the same
`--config FILE` to each setup command in both checkouts. Do not move the file to
upgrade the runtime.

1. In the new checkout, install the pinned toolchain and locked dependencies:

   ```sh
   mise install --locked
   mise run python:deps
   ```

2. Stop the old installation from the old checkout. If a background service is
   registered, stop it and unregister it there; the new release registers its own
   definition from the new environment instead of editing the old checkout:

   ```sh
   mise run setup -- service stop
   mise run setup -- service uninstall
   ```

   Stop a foreground `setup run` with Ctrl-C. The owned graph can keep running.
3. Apply only if the new release needs configuration changes you have reviewed:
   `mise run setup -- apply`. Migration refuses a setup whose saved configuration
   differs from the applied one.
4. From the new checkout, check and then migrate the stopped local journals:

   ```sh
   mise run setup:doctor
   mise run setup:migrate
   ```

   Doctor's `schema` field reports `migration_needed` when the step applies.
   Migration holds the setup, stopped-daemon and authority maintenance locks, then
   writes one private backup of the control, outbox and every scope's source
   journal under `state_dir/backups/` (or an existing owned 0700 directory given
   with `--backup-dir`). It adds only the missing `source_revisions` table and
   verifies every journal and each episode digest. Repeating it on a current
   installation changes nothing and writes no backup. The output names the backup
   by id and reports no paths or note content.
5. Reinstall and start the service from the new checkout, then verify:

   ```sh
   mise run setup -- service install --start
   mise run setup:doctor
   ```

   Doctor should report `schema: ready`. Use your normal agent profile to search
   for a note you know.

The backup contains plaintext notes from every local scope, including private
scopes, and the control database contains credential hashes. Keep it outside
synchronized folders. It does not include token files, setup files, or graph
volumes, and it is not a full graph backup. Keep a private copy of the previous
TOML if you change it during the update.

To roll back the runtime, stop and uninstall the new service from its checkout.
If you changed the configuration, review and apply the previous settings while
the daemon is stopped. From the previous checkout, register and start its retained
runtime with `setup service install --start`. Leave the additive table and current journals
in place. A journal restore is a separate recovery action: it can discard writes
made after the backup. An interrupted migration retains its backup. A repeat
run repairs only the journals that still lack the table. See the
[setup reference](reference/setup.md#source-journal-maintenance).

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
mise run setup:pi
mise run setup:pi -- -- --model PROVIDER/MODEL
mise run setup:pi -- --config /private/path/setup.toml -- --model PROVIDER/MODEL
mise run setup:pi -- --profile /absolute/path/pi-personal.json
```

With no option the task uses the generated `pi-personal.json` of the applied
default setup. `--config FILE` selects a named applied setup the same way; a
relative path is relative to where you invoked mise. `--profile FILE` is the
deliberate manual alternative, must be an absolute path and cannot be combined
with `--config`. Everything after the second `--` goes to Pi as separate
arguments, unchanged and without a shell.

The task is the only step beyond setup. It:

1. Runs `pi:build` (a locked, script-free `npm ci` and a build of the extension)
   and `python:deps`.
2. Without `--profile`, asks the checkout's pinned Python (`.venv/bin/python`) to
   run `setup pi-profile`. That offline command loads the setup, requires
   `pi_profiles` to be enabled and the applied state to be complete and match the
   current configuration, checks the generated profile against the hash setup
   recorded for it, and prints only its path. It reads no token, calls no service,
   and never selects another profile (work, corporate or otherwise) or setup. A
   missing default, a disabled, missing or changed profile, or an unapplied,
   incomplete or changed setup stops the launch with an explanation.
3. Reads the profile (an existing JSON file of at most 64 KiB), validates it with
   the extension's own configuration parser, and exits with status 2 without
   starting Pi if it is missing, malformed or invalid. It never opens the token
   file named inside it, and it contacts no service.
4. Removes every inherited `MEMORY_WORLDS_*` variable before resolving and
   validating and from Pi's environment, then sets `MEMORY_WORLDS_CONFIG` to the selected profile. A
   stale `MEMORY_WORLDS_URL` or `MEMORY_WORLDS_TOKEN_FILE` cannot redirect it, and
   daemon-only settings loaded from `.env` do not reach Pi.
5. Runs the Pi version pinned in `packages/pi` with `--no-extensions --extension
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
outside the checkout, such as the default
`~/.config/memory-worlds/setup.toml` (omit `--config` to use that file). Set your
owner, paths, model names, endpoints and embedding dimensions, then review and
apply it:

```sh
config="$HOME/.config/memory-worlds/setup.toml"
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
source schema, graph health and API readiness without calling a model or sending
a bearer over HTTP. Healthy API/graph checks do not establish model availability.

For file ownership rules, detailed diagnostic fields and interruption behavior,
see the [setup reference](reference/setup.md). For the optional Docker acceptance
check, see [setup validation](reference/setup.md#acceptance-check).
