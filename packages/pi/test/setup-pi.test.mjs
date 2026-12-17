// Launcher behavior with synthetic profiles only: no service, credential file, provider or user Pi state is touched.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { childEnvironment, exitStatus, launch, parseArguments, usage } from "../scripts/setup-pi.mjs";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = join(root, "scripts/setup-pi.mjs");
const selected = { world_id: "private", scope_id: "00000000-0000-4000-8000-000000000002" };
const validProfile = { url: "http://127.0.0.1:8787", tokenFile: "/nonexistent/synthetic-launcher.token", readScopes: [selected], writeScope: selected };
const fakePi = `import { writeFileSync } from "node:fs";
const keep = key => key.startsWith("MEMORY_WORLDS_") || key === "PI_CODING_AGENT_DIR" || key === "SYNTHETIC_PROVIDER_KEY";
writeFileSync(process.env.FAKE_PI_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => keep(key))) }));
if (process.env.FAKE_PI_MODE === "exit7") process.exit(7);
if (process.env.FAKE_PI_MODE === "signal") process.kill(process.pid, "SIGTERM");
`;
// Stands in for the checkout's Python resolver; the real resolver is covered by the Python test suite.
const fakePythonSource = nodePath => `#!${nodePath}
const { writeFileSync } = require("node:fs");
const keep = key => key.startsWith("MEMORY_WORLDS_") || ["HOME", "XDG_CONFIG_HOME", "SYNTHETIC_PROVIDER_KEY"].includes(key);
writeFileSync(process.env.FAKE_PY_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => keep(key))) }));
if (process.env.FAKE_PY_MODE === "fail") { console.error("no default setup configuration; run \`mise run setup\` or pass --config FILE"); process.exit(1); }
const reply = process.env.FAKE_PY_REPLY ?? JSON.stringify({ profile: process.env.FAKE_PY_PROFILE });
process.stdout.write(reply);
`;

let dir, profilePath, fakePath, fakePython, outPath, pythonOut;
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "memory-worlds-setup-pi-")));
  profilePath = join(dir, "pi-personal.json");
  fakePath = join(dir, "fake-pi.mjs");
  fakePython = join(dir, "fake-python");
  outPath = join(dir, "fake-pi-out.json");
  pythonOut = join(dir, "fake-python-out.json");
  await writeFile(profilePath, JSON.stringify(validProfile));
  await writeFile(fakePath, fakePi);
  await writeFile(fakePython, fakePythonSource(process.execPath), { mode: 0o755 });
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

const base = () => ({ PATH: process.env.PATH ?? "", FAKE_PI_OUT: outPath });
const captured = async () => JSON.parse(await readFile(outPath, "utf8"));
const fresh = () => Promise.all([rm(outPath, { force: true }), rm(pythonOut, { force: true })]);
const resolverEnv = (extra = {}) => ({ ...base(), FAKE_PY_OUT: pythonOut, FAKE_PY_PROFILE: profilePath, ...extra });
const resolverOptions = (extra = {}) => ({ piCli: fakePath, python: fakePython, cwd: dir, ...extra });
const resolverCall = async () => JSON.parse(await readFile(pythonOut, "utf8"));
async function rejectsBeforeLaunch(argv, pattern, env = base()) {
  await fresh();
  await assert.rejects(launch(argv, env, { piCli: fakePath }), pattern);
  await assert.rejects(readFile(outPath), { code: "ENOENT" }, "Pi must not start after a launcher error");
}

describe("arguments", () => {
  test("split launcher options from Pi arguments at the first separator", () => {
    assert.deepEqual(parseArguments(["--profile", "/p.json", "--", "--model", "x", "--", "-p", "hi"]), { profile: "/p.json", config: undefined, piArgs: ["--model", "x", "--", "-p", "hi"] });
    assert.deepEqual(parseArguments(["--profile", "/p.json"]), { profile: "/p.json", config: undefined, piArgs: [] });
    assert.deepEqual(parseArguments(["--config", "named.toml", "--"]), { profile: undefined, config: "named.toml", piArgs: [] });
    assert.deepEqual(parseArguments([]), { profile: undefined, config: undefined, piArgs: [] });
    assert.deepEqual(parseArguments(["--", "--model", "x"]), { profile: undefined, config: undefined, piArgs: ["--model", "x"] });
  });
  test("reject stray, repeated, valueless and mutually exclusive launcher selections", () => {
    assert.throws(() => parseArguments(["--profile"]), /requires an absolute path/);
    assert.throws(() => parseArguments(["--config"]), /requires a setup file path/);
    assert.throws(() => parseArguments(["--profile", "/a.json", "--profile", "/b.json"]), /only once/);
    assert.throws(() => parseArguments(["--config", "a", "--config", "b"]), /only once/);
    assert.throws(() => parseArguments(["--profile", "/a.json", "--model", "x"]), /after --/);
    assert.throws(() => parseArguments(["--profile", "/a.json", "--config", "b.toml"]), /mutually exclusive/);
    assert.throws(() => parseArguments(["--config", "b.toml", "--profile", "/a.json"]), /mutually exclusive/);
    assert.deepEqual(parseArguments(["--help"]), { help: true });
  });
  test("document the explicit profile, per-invocation extension selection and unchanged Pi settings", () => {
    assert.match(usage, /--profile \/absolute\/path\/pi-personal\.json/);
    assert.match(usage, /--no-extensions/);
    assert.match(usage, /Pi settings and provider configuration are not changed/);
  });
});

describe("environment", () => {
  test("drop every inherited Memory Worlds variable and pin the profile", () => {
    const result = childEnvironment({ MEMORY_WORLDS_URL: "http://evil.test", MEMORY_WORLDS_TOKEN_FILE: "/evil", MEMORY_WORLDS_CONFIG: "/other.json", MEMORY_WORLDS_FALKORDB_PASSWORD: "daemon-only", PATH: "/bin", OPENAI_API_KEY: "kept" }, "/profile.json");
    assert.deepEqual(result, { PATH: "/bin", OPENAI_API_KEY: "kept", MEMORY_WORLDS_CONFIG: "/profile.json" });
  });
});

describe("launch", () => {
  test("pass Pi arguments verbatim after the extension flags, with no shell", async () => {
    await fresh();
    const hostile = ["--model", "a b; touch shell-injected", "$(touch shell-injected)", "--", "-p", "'quoted' \"text\" *"];
    const status = await launch(["--profile", profilePath, "--", ...hostile], base(), { piCli: fakePath, cwd: dir });
    assert.equal(status, 0);
    const seen = await captured();
    assert.deepEqual(seen.argv, ["--no-extensions", "--extension", root, ...hostile]);
    assert.equal(seen.cwd, dir);
    assert(!(await readdir(dir)).includes("shell-injected"), "Arguments must never be interpreted by a shell");
  });
  test("run Pi in the directory where mise was invoked", async () => {
    await fresh();
    const project = join(dir, "project");
    await mkdir(project, { recursive: true });
    assert.equal(await launch(["--profile", profilePath], { ...base(), MISE_ORIGINAL_CWD: project }, { piCli: fakePath }), 0);
    assert.equal((await captured()).cwd, project);
  });
  test("remove overrides before validation and for the child while preserving Pi configuration", async () => {
    await fresh();
    const environment = { ...base(), MEMORY_WORLDS_URL: "http://127.0.0.1:1", MEMORY_WORLDS_TOKEN_FILE: "/evil/token", MEMORY_WORLDS_CONFIG: join(dir, "other.json"), MEMORY_WORLDS_FALKORDB_PASSWORD: "daemon-only", PI_CODING_AGENT_DIR: join(dir, "agent"), SYNTHETIC_PROVIDER_KEY: "kept" };
    assert.equal(await launch(["--profile", profilePath], environment, { piCli: fakePath, cwd: dir }), 0);
    assert.deepEqual((await captured()).env, { MEMORY_WORLDS_CONFIG: profilePath, PI_CODING_AGENT_DIR: join(dir, "agent"), SYNTHETIC_PROVIDER_KEY: "kept" });
  });
  test("an inherited URL override cannot make an unsafe profile validate", async () => {
    const unsafe = join(dir, "unsafe.json");
    // Meaning search requires a literal loopback profile URL; a loopback override must not rescue this one.
    await writeFile(unsafe, JSON.stringify({ ...validProfile, url: "https://memory.example.test", semanticSearch: true }));
    await rejectsBeforeLaunch(["--profile", unsafe], /literal loopback/, { ...base(), MEMORY_WORLDS_URL: "http://127.0.0.1:8787" });
  });
  test("return the child's exit code", async () => {
    await fresh();
    assert.equal(await launch(["--profile", profilePath], { ...base(), FAKE_PI_MODE: "exit7" }, { piCli: fakePath, cwd: dir }), 7);
  });
  test("report a signal death with the shell convention", async () => {
    await fresh();
    assert.equal(await launch(["--profile", profilePath], { ...base(), FAKE_PI_MODE: "signal" }, { piCli: fakePath, cwd: dir }), 143);
    assert.equal(exitStatus(null, "SIGINT"), 130);
    assert.equal(exitStatus(3, null), 3);
  });
  test("fail when Pi cannot start", async () => {
    await assert.rejects(launch(["--profile", profilePath], base(), { piCli: fakePath, cwd: join(dir, "missing-directory") }), /Cannot start Pi/);
  });
  test("fail when the pinned runtime is missing", async () => {
    await assert.rejects(launch(["--profile", profilePath], base(), { piCli: join(dir, "absent-cli.js") }), /pinned Pi runtime is missing/);
  });
});

describe("setup-selected profile", () => {
  test("flagless launch resolves the default setup with fixed argv, scrubbed environment and the invocation directory", async () => {
    await fresh();
    const project = join(dir, "project");
    await mkdir(project, { recursive: true });
    const environment = resolverEnv({ MEMORY_WORLDS_URL: "http://evil.test", MEMORY_WORLDS_CONFIG: join(dir, "other.json"), MEMORY_WORLDS_TOKEN_FILE: "/evil", HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg"), MISE_ORIGINAL_CWD: project });
    const hostile = ["--model", "$(touch shell-injected)"];
    assert.equal(await launch(["--", ...hostile], environment, { piCli: fakePath, python: fakePython }), 0);
    const resolver = await resolverCall();
    assert.deepEqual(resolver.argv, ["-I", "-m", "memory_worlds.cli", "setup", "pi-profile"]);
    assert.equal(resolver.cwd, project);
    assert.deepEqual(resolver.env, { HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg") });
    const seen = await captured();
    assert.equal(seen.cwd, project);
    assert.deepEqual(seen.argv, ["--no-extensions", "--extension", root, ...hostile]);
    assert.deepEqual(seen.env, { MEMORY_WORLDS_CONFIG: profilePath });
    assert(!(await readdir(dir)).includes("shell-injected"));
  });
  test("a named setup is passed as one literal argument and still preserves the working directory", async () => {
    await fresh();
    const named = "relative dir/$(touch injected) setup.toml";
    assert.equal(await launch(["--config", named], resolverEnv(), resolverOptions()), 0);
    const resolver = await resolverCall();
    assert.deepEqual(resolver.argv, ["-I", "-m", "memory_worlds.cli", "setup", "pi-profile", `--config=${named}`]);
    assert.equal(resolver.cwd, dir);
    assert.equal((await captured()).env.MEMORY_WORLDS_CONFIG, profilePath);
    assert(!(await readdir(dir)).includes("injected"));
  });
  test("a manual profile never invokes the setup resolver", async () => {
    await fresh();
    assert.equal(await launch(["--profile", profilePath], resolverEnv(), resolverOptions()), 0);
    await assert.rejects(readFile(pythonOut), { code: "ENOENT" });
  });
  test("help and argument errors never invoke the resolver or Pi", async () => {
    await fresh();
    assert.equal(await launch(["--help"], resolverEnv(), resolverOptions()), 0);
    await assert.rejects(launch(["--config", "a.toml", "--profile", profilePath], resolverEnv(), resolverOptions()), /mutually exclusive/);
    await assert.rejects(readFile(pythonOut), { code: "ENOENT" });
    await assert.rejects(readFile(outPath), { code: "ENOENT" });
  });
  test("a resolver refusal stops before Pi, reports its message and selects nothing else", async () => {
    await fresh();
    await assert.rejects(launch([], resolverEnv({ FAKE_PY_MODE: "fail" }), resolverOptions()), /run `mise run setup` or pass --config FILE/);
    await assert.rejects(readFile(outPath), { code: "ENOENT" });
  });
  test("reject resolver output that is not exactly one absolute profile path", async () => {
    for (const reply of ["not json", "[]", "null", JSON.stringify({ profile: "relative.json" }), JSON.stringify({ profile: profilePath, extra: 1 }), JSON.stringify({ path: profilePath }), JSON.stringify({ profile: 7 })]) {
      await fresh();
      await assert.rejects(launch([], resolverEnv({ FAKE_PY_REPLY: reply }), resolverOptions()), /invalid profile selection/, reply);
      await assert.rejects(readFile(outPath), { code: "ENOENT" });
    }
  });
  test("still validate a resolved profile with the extension parser", async () => {
    const invalid = join(dir, "resolved-invalid.json");
    await writeFile(invalid, JSON.stringify({ ...validProfile, token: "plaintext" }));
    await fresh();
    await assert.rejects(launch([], resolverEnv({ FAKE_PY_PROFILE: invalid }), resolverOptions()), /Invalid Memory Worlds profile/);
    await assert.rejects(readFile(outPath), { code: "ENOENT" });
  });
  test("require the pinned checkout Python", async () => {
    await fresh();
    await assert.rejects(launch([], resolverEnv(), resolverOptions({ python: join(dir, "absent-python") })), /pinned Python environment is missing/);
    await assert.rejects(readFile(outPath), { code: "ENOENT" });
  });
});

describe("profile selection", () => {
  test("reject a relative profile path", async () => {
    await rejectsBeforeLaunch(["--profile", "pi-personal.json"], /absolute path/);
  });
  test("reject a missing profile without falling back to defaults", async () => {
    await rejectsBeforeLaunch(["--profile", join(dir, "missing.json")], /Profile does not exist: .*missing\.json/);
  });
  test("reject a directory", async () => {
    await rejectsBeforeLaunch(["--profile", dir], /not a regular file/);
  });
  test("reject malformed JSON without echoing its content", async () => {
    const malformed = join(dir, "malformed.json");
    await writeFile(malformed, '{"url": "synthetic-secret-fragment", ');
    await fresh();
    await assert.rejects(launch(["--profile", malformed], base(), { piCli: fakePath }), error => {
      assert.match(error.message, /not valid JSON/);
      assert(!error.message.includes("synthetic-secret-fragment"));
      return true;
    });
    await assert.rejects(readFile(outPath), { code: "ENOENT" });
  });
  test("reject an oversized profile before parsing", async () => {
    const large = join(dir, "large.json");
    await writeFile(large, `{"url":"http://127.0.0.1:8787","pad":"${"x".repeat(70000)}"}`);
    await rejectsBeforeLaunch(["--profile", large], /exceeds 64 KiB/);
  });
  test("apply the extension's configuration validation", async () => {
    const invalid = join(dir, "invalid.json");
    await writeFile(invalid, JSON.stringify({ ...validProfile, token: "plaintext" }));
    await rejectsBeforeLaunch(["--profile", invalid], /Invalid Memory Worlds profile .*Unknown Memory Worlds config key/);
    await writeFile(invalid, JSON.stringify([validProfile]));
    await rejectsBeforeLaunch(["--profile", invalid], /Invalid Memory Worlds profile/);
  });
});

describe("pinned Pi runtime", () => {
  const environment = () => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MEMORY_WORLDS_")));
    return { ...inherited, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), PI_OFFLINE: "1" };
  };
  test("print its version through the command-line launcher, offline", async () => {
    const result = await run(process.execPath, [launcher, "--profile", profilePath, "--", "--version"], { cwd: dir, env: environment() });
    assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
  });
  test("exit with status 2 and a clear message for a missing profile", async () => {
    await assert.rejects(run(process.execPath, [launcher, "--profile", join(dir, "missing.json")], { cwd: dir, env: environment() }), error => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /setup:pi: Profile does not exist/);
      return true;
    });
  });
  test("load the local Memory Worlds extension exactly once", async () => {
    await mkdir(join(dir, "agent"), { recursive: true });
    const child = spawn(process.execPath, [launcher, "--profile", profilePath, "--", "--mode", "rpc", "--no-session", "--no-skills", "--no-context-files", "--no-prompt-templates"], { cwd: dir, env: environment(), stdio: ["pipe", "pipe", "pipe"] });
    let output = "", stderr = "";
    const messages = [];
    const waiters = new Map();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => {});
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.on("data", chunk => {
      output += chunk;
      let newline = output.indexOf("\n");
      while (newline !== -1) {
        const line = output.slice(0, newline); output = output.slice(newline + 1);
        if (line.trim()) {
          const message = JSON.parse(line); messages.push(message);
          if (message.id && message.type === "response") waiters.get(message.id)?.(message);
        }
        newline = output.indexOf("\n");
      }
    });
    try {
      const response = await new Promise((resolveResponse, reject) => {
        const timer = setTimeout(() => reject(new Error(`Pi RPC timeout: ${stderr}`)), 20000);
        waiters.set("commands", message => { clearTimeout(timer); resolveResponse(message); });
        child.stdin.write(`${JSON.stringify({ id: "commands", type: "get_commands" })}\n`);
      });
      assert.equal(response.success, true, JSON.stringify(response));
      assert.equal(response.data.commands.filter(command => command.name === "memory").length, 1);
      assert(!messages.some(message => message.type === "extension_error"), JSON.stringify(messages));
      assert(!stderr.includes("Failed to load extension"), stderr);
    } finally {
      const exited = child.exitCode === null && child.signalCode === null ? once(child, "exit") : undefined;
      child.kill("SIGTERM");
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    }
  });
});

describe("mise task", () => {
  test("setup:pi builds first and receives arguments unparsed", async () => {
    const tasks = await readFile(join(root, "..", "..", "tasks/pi.toml"), "utf8");
    const section = tasks.split(/^\[/m).find(block => block.startsWith('"setup:pi"]'));
    assert(section, "tasks/pi.toml must define setup:pi");
    assert.match(section, /^depends = \["pi:build", "python:deps"\]$/m);
    assert.match(section, /^raw_args = true$/m);
    assert.match(section, /^run = "node packages\/pi\/scripts\/setup-pi\.mjs"$/m);
  });
});
