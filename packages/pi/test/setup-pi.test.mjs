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

let dir, profilePath, fakePath, outPath;
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "memory-worlds-setup-pi-")));
  profilePath = join(dir, "pi-personal.json");
  fakePath = join(dir, "fake-pi.mjs");
  outPath = join(dir, "fake-pi-out.json");
  await writeFile(profilePath, JSON.stringify(validProfile));
  await writeFile(fakePath, fakePi);
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

const base = () => ({ PATH: process.env.PATH ?? "", FAKE_PI_OUT: outPath });
const captured = async () => JSON.parse(await readFile(outPath, "utf8"));
const fresh = () => rm(outPath, { force: true });
async function rejectsBeforeLaunch(argv, pattern, env = base()) {
  await fresh();
  await assert.rejects(launch(argv, env, { piCli: fakePath }), pattern);
  await assert.rejects(readFile(outPath), { code: "ENOENT" }, "Pi must not start after a launcher error");
}

describe("arguments", () => {
  test("split launcher options from Pi arguments at the first separator", () => {
    assert.deepEqual(parseArguments(["--profile", "/p.json", "--", "--model", "x", "--", "-p", "hi"]), { profile: "/p.json", piArgs: ["--model", "x", "--", "-p", "hi"] });
    assert.deepEqual(parseArguments(["--profile", "/p.json"]), { profile: "/p.json", piArgs: [] });
    assert.deepEqual(parseArguments(["--profile", "/p.json", "--"]), { profile: "/p.json", piArgs: [] });
  });
  test("require one explicit profile and reject stray launcher arguments", () => {
    assert.throws(() => parseArguments([]), /--profile is required/);
    assert.throws(() => parseArguments(["--", "--model", "x"]), /--profile is required/);
    assert.throws(() => parseArguments(["--profile"]), /requires an absolute path/);
    assert.throws(() => parseArguments(["--profile", "/a.json", "--profile", "/b.json"]), /only once/);
    assert.throws(() => parseArguments(["--profile", "/a.json", "--model", "x"]), /after --/);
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

describe("profile selection", () => {
  test("have no implicit profile", async () => {
    await rejectsBeforeLaunch([], /--profile is required/);
  });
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
    assert.match(section, /^depends = \["pi:build"\]$/m);
    assert.match(section, /^raw_args = true$/m);
    assert.match(section, /^run = "node packages\/pi\/scripts\/setup-pi\.mjs"$/m);
  });
});
