/**
 * Throwaway target instance lifecycle for security tests (T6.9a, ADR 0028).
 * Creates a detached git worktree of the release head under
 * <dataDir>/sectest/<project>/<run>/, picks a free random port on 127.0.0.1,
 * refuses if it already answers, starts the UAT start command with PORT,
 * HOST=127.0.0.1, and scrubbed env in its own process group, waits up to 60 s
 * for an HTTP answer, and cleans up process group + worktree on stop/error.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { execGit } from "@daedalus/git";
import { scrubEnv } from "@daedalus/providers";

export const SECTEST_INSTANCE_STARTUP_TIMEOUT_MS = 60_000;
export const SECTEST_INSTANCE_KILL_GRACE_MS = 1_000;

export class InstanceError extends Error {
  override name = "InstanceError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type InstanceProcessRunner = (
  cmd: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<{ pid: number; kill: (graceMs?: number) => Promise<void> }>;

export type InstancePortPicker = () => Promise<number>;
export type InstancePortProbe = (port: number) => Promise<boolean>;
export type InstanceUrlProbe = (
  url: string,
  timeoutMs: number,
  shouldAbort?: () => boolean,
) => Promise<boolean>;

export type StartInstanceOptions = {
  dataDir: string;
  projectId: number;
  runId: number | string;
  ownerKey?: string;
  repoPath: string;
  headSha: string;
  startCommand: string;
  startupTimeoutMs?: number;
  killGraceMs?: number;
  execGit?: typeof execGit;
  portPicker?: InstancePortPicker;
  portProbe?: InstancePortProbe;
  urlProbe?: InstanceUrlProbe;
  processRunner?: InstanceProcessRunner;
  shouldAbort?: () => boolean;
};

export type SectestInstanceHandle = {
  port: number;
  pid: number;
  runDir: string;
  worktreeDir: string;
  repoPath: string;
  stop: () => Promise<void>;
};

export async function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== "number" || addr.port <= 0) {
        server.close(() => reject(new Error("Failed to allocate a free port on 127.0.0.1")));
        return;
      }
      const port = addr.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export async function defaultInstancePortProbe(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}

export async function defaultInstanceUrlProbe(
  urlStr: string,
  timeoutMs: number,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  const parsed = new URL(urlStr);
  const probeUrl = `http://127.0.0.1:${parsed.port}/`;
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    if (shouldAbort?.()) return false;
    try {
      await fetch(probeUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(1000),
      });
      return true;
    } catch {
      if (shouldAbort?.()) return false;
      const remaining = timeoutMs - (Date.now() - startTime);
      if (remaining <= 0) break;
      await new Promise((res) => setTimeout(res, Math.min(250, remaining)));
    }
  }

  return false;
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function killProcessGroup(
  pid: number,
  graceMs: number = SECTEST_INSTANCE_KILL_GRACE_MS,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Process group may already be gone.
    return;
  }

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return;
    await new Promise((res) => setTimeout(res, 50));
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ignore if already exited
  }
}

export const defaultInstanceProcessRunner: InstanceProcessRunner = async (cmd, opts) => {
  const child = spawn("/bin/sh", ["-c", cmd], {
    cwd: opts.cwd,
    detached: true,
    env: opts.env,
    stdio: "ignore",
  });

  if (!child.pid) {
    throw new InstanceError("Failed to spawn process for startCommand", 500);
  }

  const pid = child.pid;
  child.unref();

  let killed = false;
  return {
    pid,
    kill: async (graceMs = SECTEST_INSTANCE_KILL_GRACE_MS) => {
      if (killed) return;
      killed = true;
      await killProcessGroup(pid, graceMs);
    },
  };
};

export async function removeInstanceWorktree(
  repoPath: string,
  worktreeDir: string,
  runDir: string,
  gitCmd: typeof execGit = execGit,
): Promise<void> {
  if (existsSync(worktreeDir)) {
    try {
      await gitCmd(["worktree", "remove", "--force", worktreeDir], {
        cwd: repoPath,
      });
    } catch {
      // ignore; rmSync below ensures cleanup
    }
  }
  if (existsSync(runDir)) {
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export type TrackedInstanceInfo = {
  projectId: number;
  runId: number | string;
  ownerKey?: string;
};

type TrackedInstanceEntry = TrackedInstanceInfo & {
  stop: () => Promise<void>;
};

const liveInstances = new Map<symbol, TrackedInstanceEntry>();

export async function stopTrackedInstances(
  predicate?: (inst: TrackedInstanceInfo) => boolean,
): Promise<void> {
  const entries = [...liveInstances.values()].filter((inst) =>
    predicate ? predicate(inst) : true,
  );
  await Promise.all(entries.map((inst) => inst.stop().catch(() => undefined)));
}

export async function startInstance(
  opts: StartInstanceOptions,
): Promise<SectestInstanceHandle> {
  const gitCmd = opts.execGit ?? execGit;
  const portPicker = opts.portPicker ?? pickFreePort;
  const portProbe = opts.portProbe ?? defaultInstancePortProbe;
  const urlProbe = opts.urlProbe ?? defaultInstanceUrlProbe;
  const procRunner = opts.processRunner ?? defaultInstanceProcessRunner;
  const startupTimeoutMs = opts.startupTimeoutMs ?? SECTEST_INSTANCE_STARTUP_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs ?? SECTEST_INSTANCE_KILL_GRACE_MS;

  const runDir = join(opts.dataDir, "sectest", String(opts.projectId), String(opts.runId));
  const worktreeDir = join(runDir, "worktree");

  const trackingId = Symbol("sectest-instance");
  let internalAborted = false;
  const isAborted = () => internalAborted || Boolean(opts.shouldAbort?.());

  let worktreeCreated = false;
  let proc: { pid: number; kill: (graceMs?: number) => Promise<void> } | null = null;
  let cleanupPromise: Promise<void> | null = null;
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        if (proc) {
          try {
            await proc.kill(killGraceMs);
          } catch {
            // ignore
          }
          proc = null;
        }
        if (worktreeCreated || existsSync(runDir)) {
          await removeInstanceWorktree(opts.repoPath, worktreeDir, runDir, gitCmd);
          worktreeCreated = false;
        }
      })();
    }
    return cleanupPromise;
  };

  liveInstances.set(trackingId, {
    projectId: opts.projectId,
    runId: opts.runId,
    ...(opts.ownerKey !== undefined ? { ownerKey: opts.ownerKey } : {}),
    stop: async () => {
      internalAborted = true;
      await finished;
      await cleanup();
      liveInstances.delete(trackingId);
    },
  });

  try {
    const port = await portPicker();
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new InstanceError(`Invalid port picked: ${port}`, 500);
    }

    const alreadyAnswering = await portProbe(port);
    if (alreadyAnswering) {
      throw new InstanceError(
        `Port ${port} already answers before launch; refusing to start security test instance.`,
        409,
      );
    }

    if (isAborted()) {
      throw new InstanceError("Security test run stopped during startup", 400);
    }

    mkdirSync(runDir, { recursive: true });
    await gitCmd(["worktree", "add", "--detach", "--", worktreeDir, opts.headSha], {
      cwd: opts.repoPath,
    });
    worktreeCreated = true;

    if (isAborted()) {
      throw new InstanceError("Security test run stopped during startup", 400);
    }

    const cleanEnv: NodeJS.ProcessEnv = {
      ...(scrubEnv(process.env) as NodeJS.ProcessEnv),
      PORT: String(port),
      HOST: "127.0.0.1",
    };

    proc = await procRunner(opts.startCommand, {
      cwd: worktreeDir,
      env: cleanEnv,
    });

    if (isAborted()) {
      throw new InstanceError("Security test run stopped during startup", 400);
    }

    const appUrl = `http://127.0.0.1:${port}/`;
    const answered = await urlProbe(appUrl, startupTimeoutMs, isAborted);
    if (isAborted()) {
      throw new InstanceError("Security test run stopped during startup", 400);
    }
    if (!answered) {
      throw new InstanceError(
        `Security test instance did not answer at ${appUrl} within ${startupTimeoutMs}ms.`,
        504,
      );
    }

    let stopped = false;
    return {
      port,
      pid: proc.pid,
      runDir,
      worktreeDir,
      repoPath: opts.repoPath,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        internalAborted = true;
        await cleanup();
        liveInstances.delete(trackingId);
      },
    };
  } catch (err) {
    await cleanup();
    liveInstances.delete(trackingId);
    if (err instanceof InstanceError) throw err;
    throw new InstanceError(
      err instanceof Error ? err.message : String(err),
      500,
    );
  } finally {
    resolveFinished();
  }
}

export async function stopInstance(handle: SectestInstanceHandle): Promise<void> {
  await handle.stop();
}
