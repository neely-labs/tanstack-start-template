import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { fixtureEnv } from "./git.test-utils.ts";
import type { Checkout } from "./local.ts";

const base = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "local-env-"))
);

const env = fixtureEnv(base);

// The code under test builds its Git environment from `process.env` when it
// loads and drops repository variables itself. Stub the fixture settings
// first, then import it here: a static import would load it before them.
for (const [key, value] of Object.entries(env)) {
  if (key.startsWith("GIT_")) {
    vi.stubEnv(key, value);
  }
}

const {
  checkoutOf,
  devServer,
  parseLinuxStartTime,
  processStart,
  readOwner,
  retire,
  status,
  stop,
} = await import("./local.ts");

const temporary: string[] = [];
const children: ChildProcess[] = [];

/** A committed repository with a second worktree, ignoring local state. */
function repositoryWithWorktree() {
  const dir = fs.mkdtempSync(path.join(base, "repository-"));
  temporary.push(dir);
  const main = path.join(dir, "main");

  const run = (...args: string[]) =>
    execFileSync("git", ["-C", main, ...args], { env, stdio: "ignore" });

  fs.mkdirSync(main);
  run("init", "--quiet");
  fs.writeFileSync(
    path.join(main, ".gitignore"),
    ".local/\n.output/\nnode_modules/\n"
  );
  run("add", ".gitignore");
  run("commit", "-qm", "init");
  run("worktree", "add", "--quiet", path.join(dir, "other"));

  return [checkoutOf(main), checkoutOf(path.join(dir, "other"))] satisfies [
    Checkout,
    Checkout,
  ];
}

/** Starts an unrelated long-lived process and returns its id. */
function startProcess() {
  const child = spawn("sleep", ["30"], { env, stdio: "ignore" });
  children.push(child);

  return child.pid ?? 0;
}

const isAlive = (pid: number) => processStart(pid) !== undefined;

const serverOf = (checkout: Checkout) =>
  status(checkout).resources["dev server"];

const localScript = path.join(import.meta.dirname, "local.ts");

function viteCheckout(checkout: Checkout) {
  const modules = path.join(checkout.root, "node_modules");
  fs.mkdirSync(modules);
  fs.symlinkSync(
    path.join(import.meta.dirname, "../node_modules/vite"),
    path.join(modules, "vite"),
    "dir"
  );
  fs.writeFileSync(
    path.join(checkout.root, "index.html"),
    "<p>Checkout is serving</p>"
  );
  execFileSync("git", ["add", "index.html"], { cwd: checkout.root, env });
  execFileSync("git", ["commit", "-qm", "add app"], {
    cwd: checkout.root,
    env,
  });
}

async function startFromShell(checkout: Checkout) {
  const child = spawn("sh", ["-s"], {
    cwd: checkout.root,
    detached: true,
    env: {
      ...env,
      LOCAL_TEST_NODE: process.execPath,
      LOCAL_TEST_SCRIPT: localScript,
    },
    stdio: "pipe",
  });

  let stdout = "";
  let stderr = "";

  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  child.stdin.end(
    '"$LOCAL_TEST_NODE" "$LOCAL_TEST_SCRIPT" dev --detach --checkout . && kill -KILL 0\n'
  );

  try {
    await once(child, "close", {
      signal: AbortSignal.timeout(4000),
    });

    if (child.signalCode !== "SIGKILL") {
      throw new Error(
        `Launcher failed to start the detached server: ${stderr}`
      );
    }

    return stdout;
  } finally {
    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const closed = once(child, "close");
      process.kill(-child.pid, "SIGTERM");
      await closed;
    }
  }
}

/** Records `pid` as the checkout's server; a wrong start time marks reuse. */
function own(checkout: Checkout, pid: number, startedAt = processStart(pid)) {
  const owner = { ...checkout, commit: "abc", pid, startedAt };
  fs.mkdirSync(path.dirname(checkout.ownerFile), { recursive: true });
  fs.writeFileSync(checkout.ownerFile, JSON.stringify(owner));
}

describe("local environment", () => {
  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill("SIGKILL");
    }

    for (const dir of temporary.splice(0)) {
      fs.rmSync(dir, { force: true, recursive: true });
    }
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    fs.rmSync(base, { force: true, recursive: true });
  });

  it("derives stable ports from each checkout path", () => {
    const [main, other] = repositoryWithWorktree();
    expect(checkoutOf(main.root)).toStrictEqual(main);

    for (const checkout of [main, other]) {
      expect(checkout.appPort).toBeGreaterThanOrEqual(20_000);
      expect(checkout.appPort).toBeLessThan(25_000);
      expect(checkout.e2ePort).toBe(checkout.appPort + 5000);
    }
  });

  it("serves after the launch shell exits and stops on request", async () => {
    const [main] = repositoryWithWorktree();
    viteCheckout(main);
    const url = status(main).appUrl;

    try {
      await expect(startFromShell(main)).resolves.toContain(url);
      expect(serverOf(main)).toMatchObject({ state: "running", url });
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      await expect(response.text()).resolves.toContain("Checkout is serving");

      const log = fs.readFileSync(
        path.join(main.root, ".local/dev.log"),
        "utf-8"
      );

      expect(stripVTControlCharacters(log)).toContain(url);

      await stop(main);
      await expect(
        fetch(url, { signal: AbortSignal.timeout(2000) })
      ).rejects.toThrow("fetch failed");
    } finally {
      await stop(main);
    }
  });

  it("retires the detached server and its log", async () => {
    const [main] = repositoryWithWorktree();
    viteCheckout(main);
    const url = status(main).appUrl;

    try {
      await startFromShell(main);
      await retire(main);
      expect(serverOf(main)).toStrictEqual({ state: "stopped" });
      expect(fs.existsSync(path.join(main.root, ".local"))).toBeFalsy();
      await expect(
        fetch(url, { signal: AbortSignal.timeout(2000) })
      ).rejects.toThrow("fetch failed");
    } finally {
      await stop(main);
    }
  });

  it("clears ownership and permits retry when detached startup is interrupted", async () => {
    const [main] = repositoryWithWorktree();
    viteCheckout(main);
    const url = status(main).appUrl;
    const local = path.dirname(main.ownerFile);
    const waiting = path.join(local, "probe-waiting");
    const lock = path.join(local, "lock");
    const config = path.join(main.root, "vite.config.mjs");

    fs.writeFileSync(
      config,
      `
      import { writeFileSync } from "node:fs";

      export default { plugins: [{
        name: "hold-readiness-response",
        configureServer(server) {
          server.middlewares.use(() => writeFileSync(".local/probe-waiting", ""));
        }
      }] };
    `
    );

    const child = spawn(
      process.execPath,
      [localScript, "dev", "--detach", "--checkout", main.root],
      { cwd: main.root, env, stdio: ["ignore", "pipe", "ignore"] }
    );

    const closed = once(child, "close");
    let stdout = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    try {
      await vi.waitFor(() => {
        expect(fs.existsSync(waiting)).toBeTruthy();
      });
      const owner = readOwner(main);

      if (!owner) {
        throw new Error("The pending launcher did not record its worker.");
      }

      const interrupted = once(child, "close", {
        signal: AbortSignal.timeout(2000),
      });

      child.kill("SIGINT");
      await interrupted;

      expect({
        exitCode: child.exitCode,
        lock: fs.existsSync(lock),
        owner: readOwner(main),
        stdout,
        workerRunning: processStart(owner.pid) === owner.startedAt,
      }).toStrictEqual({
        exitCode: 1,
        lock: false,
        owner: undefined,
        stdout: "",
        workerRunning: false,
      });

      fs.rmSync(config);
      await expect(startFromShell(main)).resolves.toContain(url);
    } finally {
      child.kill("SIGKILL");
      await closed;
      // Even a launcher that strands its lock must not leak the fixture worker.
      fs.rmSync(lock, { force: true, recursive: true });
      await stop(main);
    }
  });

  it("retires only the owned process and its build output", async () => {
    const [main, other] = repositoryWithWorktree();
    const [mine, theirs] = [startProcess(), startProcess()];
    own(main, mine);
    own(other, theirs);
    fs.mkdirSync(path.join(main.root, ".output"));

    await expect(retire(main)).resolves.toStrictEqual([
      `stopped dev server (pid ${mine})`,
      "removed .local/owner.json",
      "removed .output/",
    ]);
    expect(isAlive(mine)).toBeFalsy();
    expect(fs.existsSync(path.join(main.root, ".local"))).toBeFalsy();
    expect(serverOf(main)).toStrictEqual({ state: "stopped" });
    expect(serverOf(other)).toMatchObject({ pid: theirs, state: "running" });
  });

  it("refuses to retire untracked work and changes nothing", async () => {
    const [main] = repositoryWithWorktree();
    const mine = startProcess();
    own(main, mine);
    fs.mkdirSync(path.join(main.root, ".output"));
    fs.writeFileSync(path.join(main.root, "notes.txt"), "draft");
    // A user setting that hides untracked files must not hide them here.
    const config = ["config", "status.showUntrackedFiles", "no"];
    execFileSync("git", ["-C", main.root, ...config], { env });

    await expect(retire(main)).rejects.toThrow(/Refusing.*notes\.txt/su);
    expect(isAlive(mine)).toBeTruthy();
    expect(readOwner(main)?.pid).toBe(mine);
    expect(fs.existsSync(path.join(main.root, ".output"))).toBeTruthy();
  });

  it("stops only the owned server on a dirty tree and keeps local state", async () => {
    const [main, other] = repositoryWithWorktree();
    const [mine, theirs] = [startProcess(), startProcess()];
    own(main, mine);
    own(other, theirs);
    const kept = [".output/server.mjs", ".local/data.db", "notes.txt"];

    for (const file of kept) {
      fs.mkdirSync(path.dirname(path.join(main.root, file)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(main.root, file), "keep");
    }

    await expect(stop(main)).resolves.toStrictEqual([
      `stopped dev server (pid ${mine})`,
      "removed .local/owner.json",
    ]);
    expect(isAlive(mine)).toBeFalsy();
    expect(serverOf(main)).toStrictEqual({ state: "stopped" });
    expect(serverOf(other)).toMatchObject({ pid: theirs, state: "running" });

    for (const file of kept) {
      expect(fs.readFileSync(path.join(main.root, file), "utf-8")).toBe("keep");
    }
  });

  it("clears a record whose server already exited", async () => {
    const [main] = repositoryWithWorktree();
    const exited = spawn("true", { env, stdio: "ignore" });
    const exitedPid = exited.pid ?? 0;
    const startedAt = processStart(exitedPid);
    await once(exited, "exit");
    own(main, exitedPid, startedAt ?? "gone");
    expect(serverOf(main)).toStrictEqual({ state: "stopped" });

    await expect(stop(main)).resolves.toStrictEqual([
      "removed .local/owner.json",
    ]);
    await expect(stop(main)).resolves.toStrictEqual([]);
  });

  it("treats an unreaped Linux process as exited", () => {
    const stat = `123 (vite) Z ${"0 ".repeat(18)}4242`;

    expect(parseLinuxStartTime(stat)).toBeUndefined();
  });

  it("clears a reused record without signalling its process", async () => {
    const [main] = repositoryWithWorktree();
    const unrelated = startProcess();
    own(main, unrelated, "Thu Jan  1 00:00:00 1970");
    await expect(stop(main)).resolves.toStrictEqual([
      `left pid ${unrelated} alone: it is now another process`,
      "removed .local/owner.json",
    ]);
    expect(isAlive(unrelated)).toBeTruthy();
    expect(serverOf(main)).toStrictEqual({ state: "stopped" });
  });

  it("detects a reused process id and does not kill it", async () => {
    const [main] = repositoryWithWorktree();
    const unrelated = startProcess();
    own(main, unrelated, "Thu Jan  1 00:00:00 1970");
    expect(serverOf(main)).toMatchObject({ pid: unrelated, state: "stale" });

    await expect(retire(main)).resolves.toContain(
      `left pid ${unrelated} alone: it is now another process`
    );
    expect(isAlive(unrelated)).toBeTruthy();
    expect(readOwner(main)).toBeUndefined();
  });

  it("refuses to start twice and keeps the running server's record", async () => {
    const [main] = repositoryWithWorktree();
    const mine = startProcess();
    own(main, mine);

    await expect(devServer.setup(main)).rejects.toThrow(
      `Already serving http://localhost:${main.appPort} (pid ${mine}).`
    );
    expect(readOwner(main)?.pid).toBe(mine);
  });

  it("treats a malformed ownership file as owning nothing", () => {
    const [main] = repositoryWithWorktree();
    const mine = startProcess();
    own(main, mine);
    const record = fs.readFileSync(main.ownerFile, "utf-8");
    expect(readOwner(main)?.pid).toBe(mine);

    for (const malformed of [
      "not json",
      "null",
      "[]",
      record.replace(`"pid":${mine}`, `"pid":"${mine}"`),
    ]) {
      fs.writeFileSync(main.ownerFile, malformed);
      expect(readOwner(main)).toBeUndefined();
    }

    expect(serverOf(main)).toStrictEqual({ state: "stopped" });
  });

  it("ignores a record copied from another checkout", async () => {
    const [main, other] = repositoryWithWorktree();
    const theirs = startProcess();
    own(other, theirs);
    fs.cpSync(path.dirname(other.ownerFile), path.dirname(main.ownerFile), {
      recursive: true,
    });

    expect(serverOf(main)).toStrictEqual({ state: "stopped" });
    await expect(retire(main)).resolves.toStrictEqual([]);
    expect(isAlive(theirs)).toBeTruthy();
  });

  it("refuses to start, stop or retire while another holds the lock", async () => {
    const [main] = repositoryWithWorktree();
    const mine = startProcess();
    own(main, mine);
    fs.mkdirSync(path.join(path.dirname(main.ownerFile), "lock"));

    await expect(devServer.setup(main)).rejects.toThrow(/holds .*lock/u);
    await expect(stop(main)).rejects.toThrow(/holds .*lock/u);
    await expect(retire(main)).rejects.toThrow(/holds .*lock/u);
    expect(isAlive(mine)).toBeTruthy();
    expect(readOwner(main)?.pid).toBe(mine);
  });

  it("refuses a port that another worktree's live server owns", async () => {
    const [main, other] = repositoryWithWorktree();
    own({ ...other, appPort: main.appPort }, startProcess());

    await expect(devServer.setup(main)).rejects.toThrow(
      `Port ${main.appPort} belongs to ${other.root}`
    );
    expect(readOwner(main)).toBeUndefined();
  });
});
