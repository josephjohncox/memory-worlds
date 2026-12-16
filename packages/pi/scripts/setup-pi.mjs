// Start the pinned Pi runtime with this checkout's Memory Worlds extension and one explicitly selected profile.
// Nothing here installs, registers or edits Pi settings; extension selection applies to this invocation only.
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaults = {
  extension: packageRoot,
  piCli: join(packageRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
  config: join(packageRoot, "dist/config.js"),
};
const maximumProfileBytes = 65536;

export const usage = `Start Pi with this checkout's Memory Worlds extension and one selected profile.

Usage: mise run setup:pi -- --profile /absolute/path/pi-personal.json [-- PI_ARGS...]

The profile is required, must be an existing JSON file of at most 64 KiB, and must pass the extension's
configuration validation. Run \`mise run setup\` first to create and apply the generated profiles. Arguments after
the second \`--\` are passed to Pi unchanged, without a shell. Pi starts in the directory where mise was invoked.

For this invocation only, Pi runs with --no-extensions and the local extension passed by --extension, so a globally
registered Memory Worlds package cannot load twice. Pi settings and provider configuration are not changed.
MEMORY_WORLDS_* variables inherited from the environment are removed and MEMORY_WORLDS_CONFIG selects the profile.`;

/** Split launcher options from Pi arguments at the first "--"; Pi arguments are forwarded verbatim. */
export function parseArguments(argv) {
  const separator = argv.indexOf("--");
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const piArgs = separator === -1 ? [] : argv.slice(separator + 1);
  let profile;
  for (let index = 0; index < own.length; index++) {
    const flag = own[index];
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag !== "--profile") throw new Error("Unknown launcher argument; pass Pi arguments after --. Use --help for usage");
    if (profile !== undefined) throw new Error("--profile can be given only once");
    profile = own[++index];
    if (profile === undefined) throw new Error("--profile requires an absolute path");
  }
  if (profile === undefined) throw new Error("--profile is required: select the generated profile explicitly (see --help)");
  return { profile, piArgs };
}

/** Inherited environment without any Memory Worlds variable, plus the profile pin. */
export function childEnvironment(env, profile) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.startsWith("MEMORY_WORLDS_")) result[key] = value;
  }
  result.MEMORY_WORLDS_CONFIG = profile;
  return result;
}

/** Read the selected profile without fallbacks and validate it with the extension's own parser. */
export async function validateProfile(path, env, parseConfig) {
  if (typeof path !== "string" || !path || path.includes("\0") || !isAbsolute(path)) throw new Error("--profile requires an absolute path");
  const profile = resolve(path);
  let file;
  try { file = await open(profile, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)); }
  catch (error) { throw new Error(error?.code === "ENOENT" ? `Profile does not exist: ${profile}` : `Cannot read profile: ${profile}`); }
  const data = Buffer.alloc(maximumProfileBytes + 1);
  let offset = 0;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`Profile is not a regular file: ${profile}`);
    if (info.size > maximumProfileBytes) throw new Error(`Profile exceeds 64 KiB: ${profile}`);
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
  } finally { await file.close(); }
  if (offset > maximumProfileBytes) throw new Error(`Profile exceeds 64 KiB: ${profile}`);
  let value;
  // The parser's message can quote file content, so report only the path.
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, offset))); }
  catch { throw new Error(`Profile is not valid JSON: ${profile}`); }
  try { parseConfig(value, env); }
  catch (error) { throw new Error(`Invalid Memory Worlds profile ${profile}: ${error instanceof Error ? error.message : "rejected"}`); }
  return profile;
}

/** Shell-style status: the child's exit code, or 128 plus the signal number. */
export function exitStatus(code, signal) {
  if (typeof code === "number") return code;
  return 128 + (signal ? osConstants.signals[signal] ?? 1 : 1);
}

function invocationDirectory(env) {
  const original = env.MISE_ORIGINAL_CWD;
  return typeof original === "string" && isAbsolute(original) ? original : process.cwd();
}

/**
 * Validate the profile, then run Pi. Resolves to the process exit status; rejects with a launcher error.
 * `options` replaces the pinned paths in tests only; the command line cannot change them.
 */
export async function launch(argv, env = process.env, options = {}) {
  const { extension, piCli, config } = { ...defaults, ...options };
  const parsed = parseArguments(argv);
  if (parsed.help) { console.log(usage); return 0; }
  let parseConfig;
  try { ({ parseConfig } = await import(pathToFileURL(config).href)); }
  catch { throw new Error("The Pi package is not built; run `mise run pi:build` (the setup:pi task does this first)"); }
  const profile = resolve(parsed.profile);
  const environment = childEnvironment(env, profile);
  await validateProfile(parsed.profile, environment, parseConfig);
  try { if (!(await stat(piCli)).isFile()) throw new Error("not a file"); }
  catch { throw new Error("The pinned Pi runtime is missing; run `mise run pi:deps`"); }
  const args = [piCli, "--no-extensions", "--extension", extension, ...parsed.piArgs];
  const child = spawn(process.execPath, args, { cwd: options.cwd ?? invocationDirectory(env), env: environment, stdio: options.stdio ?? "inherit", shell: false });
  return await new Promise((resolveStatus, reject) => {
    // Ctrl-C reaches Pi through the terminal's foreground group; only termination requests need forwarding.
    const forwarders = new Map(["SIGTERM", "SIGHUP"].map(signal => [signal, () => { child.kill(signal); }]));
    const ignoreInterrupt = () => {};
    const cleanup = () => {
      for (const [signal, handler] of forwarders) process.off(signal, handler);
      process.off("SIGINT", ignoreInterrupt);
    };
    for (const [signal, handler] of forwarders) process.on(signal, handler);
    process.on("SIGINT", ignoreInterrupt);
    child.once("error", error => { cleanup(); reject(new Error(`Cannot start Pi: ${error.message}`)); });
    child.once("exit", (code, signal) => { cleanup(); resolveStatus(exitStatus(code, signal)); });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await launch(process.argv.slice(2)); }
  catch (error) {
    console.error(`setup:pi: ${error instanceof Error ? error.message : "launch failed"}`);
    process.exitCode = 2;
  }
}
