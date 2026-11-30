// Per-checkout local environment: ports derived from the checkout path and an
// ignored ownership file keep concurrent worktrees out of each other's way.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

export type Checkout = ReturnType<typeof checkoutOf>;

/** What `dev` started, so status, stop and retire act only on that process. */
export type Owner = Pick<Checkout, "appPort" | "e2ePort" | "root"> & {
  commit: string;
  pid: number;
  startedAt: string;
};

/** A resource's state, such as `running`, plus details such as a URL. */
export interface ResourceStatus {
  [detail: string]: string | number;
  state: string;
}

/**
 * A local dependency of the app: `dev` sets resources up in order, `retire`
 * tears them down in reverse. Register a database, cookies or fixtures here.
 */
export interface Resource {
  name: string;
  setup: (checkout: Checkout, options?: { detach?: boolean }) => Promise<void>;
  status: (checkout: Checkout) => ResourceStatus;
  /** Returns one line per action taken, for the retirement report. */
  teardown: (checkout: Checkout) => Promise<string[]>;
}

/** Stable per checkout path: app on 20000-24999, browser tests 5000 higher. */
export function checkoutOf(dir = path.join(import.meta.dirname, "..")) {
  const root = fs.realpathSync(dir);
  const hash = createHash("sha256").update(root).digest();
  const appPort = 20_000 + (hash.readUInt32BE(0) % 5000);
  const ownerFile = path.join(root, ".local", "owner.json");

  return { appPort, e2ePort: appPort + 5000, ownerFile, root };
}

/**
 * The environment without Git's repository-local variables, such as the
 * `GIT_DIR` that hooks export, which would override `-C`. Global settings
 * such as `GIT_CONFIG_GLOBAL` stay.
 */
const localGitVars = new Set(
  execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf-8" })
    .split("\n")
    .filter(Boolean)
);

export const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !localGitVars.has(key))
);

function git(root: string, ...args: string[]) {
  const options = { encoding: "utf-8", env: gitEnv } as const;

  return execFileSync("git", ["-C", root, ...args], options).trim();
}

/** Uncommitted and untracked work, whatever the user's Git configuration. */
const workIn = (root: string) =>
  git(root, "status", "--porcelain", "--untracked-files=all");

/** Trimmed output of `read`, or "" when it throws. */
function readOrEmpty(read: () => string) {
  try {
    return read().trim();
  } catch {
    return "";
  }
}

export function parseLinuxStartTime(stat: string) {
  // Fields after the parenthesized command name start at field 3.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

  return fields[0] === "Z" ? undefined : fields[22 - 3];
}

/**
 * The process start time, which tells a reused process id apart. Linux reports
 * clock ticks since boot; `ps` there derives `lstart` from the wall clock,
 * which drifts when the clock is adjusted (as WSL does).
 */
export function processStart(pid: number) {
  const stat = readOrEmpty(() => fs.readFileSync(`/proc/${pid}/stat`, "utf-8"));

  if (stat) {
    return parseLinuxStartTime(stat);
  }

  const env = { ...process.env, LC_ALL: "C" };
  const options = { encoding: "utf-8", env, stdio: "pipe" } as const;
  const args = ["-o", "lstart=", "-p", String(pid)];

  return readOrEmpty(() => execFileSync("ps", args, options)) || undefined;
}

const ownerSchema: z.ZodType<Owner> = z.object({
  appPort: z.number(),
  commit: z.string(),
  e2ePort: z.number(),
  pid: z.number().int().positive(),
  root: z.string(),
  startedAt: z.string(),
});

/**
 * Parses the ownership file. A missing or malformed one, or one copied from
 * another checkout, owns nothing.
 */
export function readOwner(checkout: Checkout) {
  let value: unknown;

  try {
    value = JSON.parse(fs.readFileSync(checkout.ownerFile, "utf-8"));
  } catch {
    // No ownership file yet, or one that cannot be read.
  }

  const owner = ownerSchema.safeParse(value);

  return owner.success && owner.data.root === checkout.root
    ? owner.data
    : undefined;
}

/** `stale` means the recorded process id now belongs to another process. */
export function serverState(owner?: Owner) {
  const started = owner && processStart(owner.pid);

  if (started === undefined) {
    return "stopped";
  }

  return started === owner?.startedAt ? "running" : "stale";
}

/** A live server from another worktree of this repository on the same port. */
function claimant(checkout: Checkout) {
  const list = git(checkout.root, "worktree", "list", "--porcelain");

  return [...list.matchAll(/^worktree (?<root>.+)$/gmu)]
    .flatMap((match) => {
      const root = match.groups?.root ?? "";

      return fs.existsSync(root) ? [readOwner(checkoutOf(root))] : [];
    })
    .find(
      (owner) =>
        owner?.root !== checkout.root &&
        owner?.appPort === checkout.appPort &&
        serverState(owner) === "running"
    );
}

/** Sends a signal to a process that may already have exited. */
function sendSignal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

const appUrl = (checkout: Checkout) => `http://localhost:${checkout.appPort}`;
const devSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Runs `task` while holding the checkout's exclusive start/stop/retire lock. */
async function withLock<T>(checkout: Checkout, task: () => T | Promise<T>) {
  const lock = path.join(path.dirname(checkout.ownerFile), "lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });

  try {
    fs.mkdirSync(lock);
  } catch {
    throw new Error(
      `Another start, stop or retire holds ${lock}; remove it if none does.`
    );
  }

  try {
    return await task();
  } finally {
    fs.rmSync(lock, { force: true, recursive: true });
  }
}

const devLog = (checkout: Checkout) =>
  path.join(path.dirname(checkout.ownerFile), "dev.log");

function spawnVite(checkout: Checkout, detach: boolean) {
  const port = String(checkout.appPort);

  if (!detach) {
    const vite = path.join(checkout.root, "node_modules/vite/bin/vite.js");

    return spawn(
      process.execPath,
      [vite, "dev", "--port", port, "--strictPort"],
      {
        cwd: checkout.root,
        stdio: "inherit",
      }
    );
  }

  const worker = path.join(import.meta.dirname, "local-vite.ts");
  const log = fs.openSync(devLog(checkout), "w");

  try {
    return spawn(process.execPath, [worker, appUrl(checkout)], {
      cwd: checkout.root,
      detached: true,
      stdio: ["ignore", log, log, "ipc"],
    });
  } finally {
    fs.closeSync(log);
  }
}

/** Checks ownership, starts Vite, and records it; callers hold the lock. */
async function startVite(checkout: Checkout, detach: boolean) {
  const own = readOwner(checkout);

  if (own && serverState(own) === "running") {
    throw new Error(`Already serving ${appUrl(checkout)} (pid ${own.pid}).`);
  }

  const other = claimant(checkout);

  if (other) {
    const fix = "Retire it or start Vite with an explicit --port.";
    throw new Error(`Port ${other.appPort} belongs to ${other.root}. ${fix}`);
  }

  const commit = git(checkout.root, "rev-parse", "HEAD");
  const child = spawnVite(checkout, detach);
  await once(child, "spawn");
  const pid = child.pid ?? 0;
  const startedAt = processStart(pid) ?? "";
  const { appPort, e2ePort, root } = checkout;
  const owner: Owner = { appPort, commit, e2ePort, pid, root, startedAt };

  try {
    fs.writeFileSync(checkout.ownerFile, `${JSON.stringify(owner, null, 2)}\n`);
  } catch (error) {
    child.kill();
    throw error;
  }

  return child;
}

async function startDetachedVite(checkout: Checkout) {
  const startup = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), startup.signal]);
  let started = false;

  const interrupt = (name: NodeJS.Signals) => {
    startup.abort(new Error(`Vite startup interrupted by ${name}.`));
  };

  for (const name of devSignals) {
    process.on(name, interrupt);
  }

  try {
    const child = await startVite(checkout, true);
    started = true;

    const onExit = () => {
      startup.abort(new Error("Vite exited during startup."));
    };

    child.once("exit", onExit);
    const messages: unknown[] = await once(child, "message", { signal });

    if (messages[0] !== "ready") {
      throw new Error("Vite sent an unexpected startup message.");
    }

    child.disconnect();
    child.off("exit", onExit);
    child.unref();
  } catch (error) {
    if (!started) {
      throw error;
    }

    const cause: unknown = signal.aborted ? signal.reason : error;
    const reason = cause instanceof Error ? cause.message : String(cause);

    await devServer.teardown(checkout);

    throw new Error(
      `Could not start ${appUrl(checkout)}. ${reason} See ${devLog(checkout)}.`,
      { cause: error }
    );
  } finally {
    for (const name of devSignals) {
      process.off(name, interrupt);
    }
  }
}

export const devServer: Resource = {
  name: "dev server",
  async setup(checkout, { detach = false } = {}) {
    if (detach) {
      await withLock(checkout, () => startDetachedVite(checkout));

      return;
    }

    const child = await withLock(checkout, () => startVite(checkout, false));

    for (const signal of devSignals) {
      process.on(signal, () => {
        child.kill(signal);
      });
    }

    await once(child, "exit");

    if (readOwner(checkout)?.pid === child.pid) {
      fs.rmSync(checkout.ownerFile, { force: true });
    }

    process.exitCode = child.exitCode ?? 0;
  },
  status(checkout) {
    const owner = readOwner(checkout);
    const state = serverState(owner);

    if (!owner || state === "stopped") {
      return { state };
    }

    const detail: ResourceStatus = { pid: owner.pid, state };

    if (state === "running") {
      detail.url = appUrl(checkout);
    }

    return detail;
  },
  async teardown(checkout) {
    const owner = readOwner(checkout);

    if (!owner) {
      return [];
    }

    const state = serverState(owner);
    const report = [];

    if (state === "running") {
      sendSignal(owner.pid, "SIGTERM");

      for (let i = 0; i < 50 && serverState(owner) === "running"; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- polls for the exit.
        await sleep(100);
      }

      if (serverState(owner) === "running") {
        sendSignal(owner.pid, "SIGKILL");
        await sleep(200);
      }

      if (serverState(owner) === "running") {
        throw new Error(`Could not stop the dev server (pid ${owner.pid}).`);
      }

      report.push(`stopped dev server (pid ${owner.pid})`);
    } else if (state === "stale") {
      report.push(`left pid ${owner.pid} alone: it is now another process`);
    }

    fs.rmSync(checkout.ownerFile, { force: true });

    return [...report, "removed .local/owner.json"];
  },
};

/**
 * Set up in order and torn down in reverse. Register new resources before
 * `devServer`: foreground setup blocks until the server exits.
 */
export const resources: Resource[] = [devServer];

export function status(checkout: Checkout) {
  const states = new Map(
    resources.map((item) => [item.name, item.status(checkout)])
  );

  return {
    appUrl: appUrl(checkout),
    branch: git(checkout.root, "branch", "--show-current") || "(detached)",
    checkout: checkout.root,
    commit: git(checkout.root, "rev-parse", "--short", "HEAD"),
    dirty: workIn(checkout.root) !== "",
    e2ePort: checkout.e2ePort,
    resources: Object.fromEntries(states),
  };
}

/**
 * Stops only the dev server this checkout recorded, even on a dirty tree; build
 * output, other resources and the rest of `.local/` stay.
 */
export function stop(checkout: Checkout) {
  return withLock(checkout, () => devServer.teardown(checkout));
}

/** Refuses on uncommitted or untracked work; otherwise removes local state. */
export async function retire(checkout: Checkout) {
  const work = workIn(checkout.root);

  if (work) {
    const reason = "commit or remove this work first";
    throw new Error(`Refusing to retire ${checkout.root}; ${reason}:\n${work}`);
  }

  const report = await withLock(checkout, async () => {
    const done: string[] = [];

    for (let index = resources.length - 1; index >= 0; index -= 1) {
      // oxlint-disable-next-line no-await-in-loop -- reverse dependency order.
      done.push(...((await resources[index]?.teardown(checkout)) ?? []));
    }

    for (const dir of [".output", ".tanstack"]) {
      if (fs.existsSync(path.join(checkout.root, dir))) {
        fs.rmSync(path.join(checkout.root, dir), { recursive: true });
        done.push(`removed ${dir}/`);
      }
    }

    if (fs.existsSync(devLog(checkout))) {
      fs.rmSync(devLog(checkout));
      done.push("removed .local/dev.log");
    }

    return done;
  });

  try {
    fs.rmdirSync(path.dirname(checkout.ownerFile));
  } catch {
    // Not empty: a later start already wrote its record.
  }

  return report;
}

async function main(command: string | undefined, args: string[]) {
  const at = args.indexOf("--checkout");
  const dir = at === -1 ? import.meta.dirname : args.at(at + 1);

  if (dir === undefined || dir.startsWith("-")) {
    throw new Error("--checkout needs a path.");
  }

  const checkout = checkoutOf(git(dir, "rev-parse", "--show-toplevel"));

  if (command === "dev") {
    const detach = args.includes("--detach");
    const message = `${checkout.root} serves ${appUrl(checkout)}`;

    if (!detach) {
      console.log(message);
    }

    for (const resource of resources) {
      // oxlint-disable-next-line no-await-in-loop -- dependency order.
      await resource.setup(checkout, { detach });
    }

    if (detach) {
      console.log(message);
    }
  } else if (command === "status") {
    const report = status(checkout);

    const lines = Object.entries(report).map(
      ([key, value]) => `${key}: ${JSON.stringify(value)}`
    );

    console.log(
      args.includes("--json") ? JSON.stringify(report) : lines.join("\n")
    );
  } else if (command === "stop") {
    const report = await stop(checkout);
    const lines = report.map((line) => `- ${line}`);
    console.log(
      lines.length > 0
        ? [`Dev server of ${checkout.root}:`, ...lines].join("\n")
        : `${checkout.root} has no recorded dev server.`
    );
  } else if (command === "retire") {
    const report = await retire(checkout);
    const lines = report.map((line) => `- ${line}`);
    console.log([`Retired ${checkout.root}`, ...lines].join("\n"));
  } else {
    throw new Error(
      "Usage: local.ts <dev|status|stop|retire> [--detach] [--json] [--checkout <path>]"
    );
  }
}

if (import.meta.main) {
  try {
    await main(process.argv[2], process.argv.slice(3));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
