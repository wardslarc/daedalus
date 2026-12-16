/**
 * Security test runtime orchestration (T6.9a, ADR 0028).
 * Manages the lifecycle of a security test run: validation, throwaway instance,
 * scope-locked proxy, control server registration, stop, shutdown, and
 * startup recovery.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type {
  DaedalusDb,
  SectestBudgets,
  SectestProofMatcher,
  SectestProofRequest,
} from "@daedalus/db";
import {
  gateFindings,
  projects,
  sectestExchanges,
  sectestFindings,
  sectestRuns,
  shapingState,
  uatAppConfig,
} from "@daedalus/db";
import { execGit } from "@daedalus/git";
import { redact, type AgentSession } from "@daedalus/providers";
import {
  removeInstanceWorktree,
  startInstance,
  stopTrackedInstances,
  type InstancePortPicker,
  type InstancePortProbe,
  type InstanceProcessRunner,
  type InstanceUrlProbe,
  type SectestInstanceHandle,
} from "./instance.js";
import {
  replayProofAgainstFreshInstance,
  type ReplayProofResult,
} from "./proof.js";
import {
  SECTEST_MAX_BUDGET_BYTES,
  SECTEST_MAX_BUDGET_REQUESTS,
  SECTEST_MAX_BUDGET_SECONDS,
  startScopedProxy,
  type ProxyExchangeRecord,
  type ScopedProxyHandle,
} from "./proxy.js";
import {
  getToolsEntryScriptPath,
  startSectestControlServer,
  type SectestControlServerHandle,
} from "./tools-server.js";

export const DEFAULT_SECTEST_BUDGETS: SectestBudgets = {
  maxRequests: 200,
  maxSeconds: 1800,
  maxBytes: 20 * 1024 * 1024,
};

export const MAX_SECTEST_BUDGETS: SectestBudgets = {
  maxRequests: SECTEST_MAX_BUDGET_REQUESTS,
  maxSeconds: SECTEST_MAX_BUDGET_SECONDS,
  maxBytes: SECTEST_MAX_BUDGET_BYTES,
};

export class SectestError extends Error {
  override name = "SectestError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type SectestDeps = {
  db: DaedalusDb;
  dataDir: string;
  execGit?: typeof execGit;
  portPicker?: InstancePortPicker;
  portProbe?: InstancePortProbe;
  urlProbe?: InstanceUrlProbe;
  processRunner?: InstanceProcessRunner;
  startupTimeoutMs?: number;
  killGraceMs?: number;
  requestTimeoutMs?: number;
  controlServer?: SectestControlServerHandle;
  replayProof?: (
    requests: readonly SectestProofRequest[],
    matcher: SectestProofMatcher,
  ) => Promise<ReplayProofResult>;
};

export type ActiveSectestRun = {
  runId: number;
  projectId: number;
  status: "starting" | "running";
  repoPath: string;
  runDir: string;
  worktreeDir: string;
  instance: SectestInstanceHandle | null;
  proxy: ScopedProxyHandle | null;
  controlServer: SectestControlServerHandle | null;
  activeSession: AgentSession | null;
  budgetTimer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  finishing?: Promise<void>;
};

const activeSectestRuns = new Map<number, ActiveSectestRun>();
let sharedControlServer: SectestControlServerHandle | null = null;
let sharedControlServerPromise: Promise<SectestControlServerHandle> | null = null;

async function getSharedControlServer(): Promise<SectestControlServerHandle> {
  if (sharedControlServer) return sharedControlServer;
  if (!sharedControlServerPromise) {
    sharedControlServerPromise = startSectestControlServer().then((srv) => {
      sharedControlServer = srv;
      sharedControlServerPromise = null;
      return srv;
    });
  }
  return sharedControlServerPromise;
}

export function getActiveSectestRun(projectId: number): ActiveSectestRun | undefined {
  return activeSectestRuns.get(projectId);
}

function validateBudgets(input?: Partial<SectestBudgets>): SectestBudgets {
  const merged: SectestBudgets = {
    maxRequests: input?.maxRequests ?? DEFAULT_SECTEST_BUDGETS.maxRequests,
    maxSeconds: input?.maxSeconds ?? DEFAULT_SECTEST_BUDGETS.maxSeconds,
    maxBytes: input?.maxBytes ?? DEFAULT_SECTEST_BUDGETS.maxBytes,
  };
  if (
    !Number.isInteger(merged.maxRequests) ||
    merged.maxRequests <= 0 ||
    !Number.isFinite(merged.maxSeconds) ||
    merged.maxSeconds <= 0 ||
    !Number.isInteger(merged.maxBytes) ||
    merged.maxBytes <= 0
  ) {
    throw new SectestError("Invalid security test budgets: all values must be positive.", 400);
  }
  if (
    merged.maxRequests > MAX_SECTEST_BUDGETS.maxRequests ||
    merged.maxSeconds > MAX_SECTEST_BUDGETS.maxSeconds ||
    merged.maxBytes > MAX_SECTEST_BUDGETS.maxBytes
  ) {
    throw new SectestError(
      `Invalid security test budgets: limits cannot exceed maxRequests=${MAX_SECTEST_BUDGETS.maxRequests}, maxSeconds=${MAX_SECTEST_BUDGETS.maxSeconds}, maxBytes=${MAX_SECTEST_BUDGETS.maxBytes}.`,
      400,
    );
  }
  return merged;
}

export type StartedSecurityTestRuntime = {
  run: typeof sectestRuns.$inferSelect;
  token: string;
  controlPort: number;
  controlServer: SectestControlServerHandle;
  worktreeDir: string;
  toolsEntryPath: string;
};

async function teardownActiveRun(active: ActiveSectestRun): Promise<void> {
  if (active.budgetTimer) {
    clearTimeout(active.budgetTimer);
    active.budgetTimer = null;
  }
  if (active.activeSession) {
    const sess = active.activeSession;
    active.activeSession = null;
    try {
      await sess.stop();
    } catch {
      // ignore
    }
  }
  if (active.controlServer) {
    try {
      active.controlServer.unregisterRun(active.runId);
    } catch {
      // ignore
    }
  }
  await stopTrackedInstances(
    (inst) =>
      inst.ownerKey === `sectest:${active.runId}` ||
      (inst.projectId === active.projectId &&
        (inst.runId === active.runId ||
          String(inst.runId).startsWith(`${active.runId}-proof-`))),
  );
  if (active.proxy) {
    try {
      await active.proxy.stop();
    } catch {
      // ignore
    }
    active.proxy = null;
  }
  if (active.instance) {
    try {
      await active.instance.stop();
    } catch {
      // ignore
    }
    active.instance = null;
  }
}

const MANUAL_RETEST_NOTE =
  "Proof needs a login, can't be replayed automatically, and needs the owner's retest and written reason.";

function mapSectestSeverityToGate(
  severity: "critical" | "high" | "medium" | "low",
): "critical" | "high" | "moderate" | "low" {
  return severity === "medium" ? "moderate" : severity;
}

/**
 * Sync findings from a security test run into `gate_findings` (`check = "security-tests"`).
 * Runs in one transaction and is idempotent: repeated syncs preserve state, outcome,
 * reason, fixTaskId, needsManualRetest, and the manual-retest note in detail.
 */
export function syncSectestFindingsToGate(db: DaedalusDb, runId: number): void {
  db.transaction((tx) => {
    const findings = tx
      .select()
      .from(sectestFindings)
      .where(eq(sectestFindings.runId, runId))
      .all();

    for (const f of findings) {
      const fingerprint = `sectest:${f.id}`;
      const firstReq = f.proof.requests[0];
      const location = firstReq ? `${firstReq.method} ${firstReq.path}` : f.area;
      const statusLabel = f.retestedByProvider
        ? `${f.status} (retested by ${f.retestedByProvider})`
        : f.status;
      const detailLines = [
        `Status: ${statusLabel} · Area: ${f.area} · Found by: ${f.foundByProvider}`,
        f.detail,
      ];
      if (f.retestNotes) {
        detailLines.push(`Retest notes: ${f.retestNotes}`);
      }
      const baseDetail = redact(detailLines.join("\n"));
      const severity = mapSectestSeverityToGate(f.severity);

      const existing = tx
        .select()
        .from(gateFindings)
        .where(
          and(
            eq(gateFindings.projectId, f.projectId),
            eq(gateFindings.releaseVersion, f.releaseVersion),
            eq(gateFindings.fingerprint, fingerprint),
          ),
        )
        .get();

      if (existing) {
        const nextDetail =
          existing.needsManualRetest && !baseDetail.includes(MANUAL_RETEST_NOTE)
            ? `${baseDetail}\n\n${MANUAL_RETEST_NOTE}`
            : baseDetail;
        tx.update(gateFindings)
          .set({
            severity,
            title: f.title,
            detail: nextDetail,
            location,
            sectestFindingId: f.id,
          })
          .where(eq(gateFindings.id, existing.id))
          .run();
      } else {
        tx.insert(gateFindings)
          .values({
            projectId: f.projectId,
            releaseVersion: f.releaseVersion,
            check: "security-tests",
            fingerprint,
            severity,
            title: f.title,
            detail: baseDetail,
            location,
            blocking: false,
            state: "open",
            sectestFindingId: f.id,
          })
          .run();
      }
    }
  });
}

function finishRunOnBudgetExhausted(
  db: DaedalusDb,
  projectId: number,
  runId: number,
  reason: "maxRequests" | "maxSeconds" | "maxBytes",
): void {
  const current = activeSectestRuns.get(projectId);
  if (!current || current.runId !== runId || current.finishing) return;
  activeSectestRuns.delete(projectId);
  if (current.budgetTimer) {
    clearTimeout(current.budgetTimer);
    current.budgetTimer = null;
  }
  db.update(sectestRuns)
    .set({
      status: "done",
      ...(reason === "maxSeconds" ? { error: "time budget used" } : {}),
      endedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(sectestRuns.id, runId),
        inArray(sectestRuns.status, ["starting", "running"]),
      ),
    )
    .run();
  current.finishing = (async () => {
    await teardownActiveRun(current);
  })();
}

export async function startSecurityTestRuntime(
  deps: SectestDeps,
  projectId: number,
  budgetsInput?: Partial<SectestBudgets>,
): Promise<StartedSecurityTestRuntime> {
  const budgets = validateBudgets(budgetsInput);

  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new SectestError(`Project ${projectId} not found.`, 404);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  if (
    !shaping?.activeMilestoneFrozen ||
    !shaping.activeMilestoneVersion ||
    !shaping.activeMilestoneBranch
  ) {
    throw new SectestError("An active frozen release is required to start a security test.", 409);
  }

  const releaseVersion = shaping.activeMilestoneVersion;
  const releaseBranch = shaping.activeMilestoneBranch;

  const appConfig = deps.db
    .select()
    .from(uatAppConfig)
    .where(eq(uatAppConfig.projectId, projectId))
    .get();

  if (!appConfig) {
    throw new SectestError(
      "UAT app config not set. Configure the app start command before running a security test.",
      409,
    );
  }

  const existingRunning = deps.db
    .select()
    .from(sectestRuns)
    .where(
      and(
        eq(sectestRuns.projectId, projectId),
        inArray(sectestRuns.status, ["starting", "running"]),
      ),
    )
    .get();

  if (existingRunning || activeSectestRuns.has(projectId)) {
    throw new SectestError("A security test run is already active for this project.", 409);
  }

  const placeholder: ActiveSectestRun = {
    runId: 0,
    projectId,
    status: "starting",
    repoPath: project.localPath,
    runDir: "",
    worktreeDir: "",
    instance: null,
    proxy: null,
    controlServer: null,
    activeSession: null,
    budgetTimer: null,
    cancelled: false,
  };
  activeSectestRuns.set(projectId, placeholder);

  let insertedRun: typeof sectestRuns.$inferSelect;
  try {
    insertedRun = deps.db
      .insert(sectestRuns)
      .values({
        projectId,
        releaseVersion,
        headSha: "starting",
        status: "starting",
        budgets,
        startedAt: new Date().toISOString(),
      })
      .returning()
      .get();
  } catch (err: unknown) {
    activeSectestRuns.delete(projectId);
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("UNIQUE constraint failed") ||
      (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      throw new SectestError("A security test run is already active for this project.", 409);
    }
    throw err;
  }

  const runId = insertedRun.id;
  placeholder.runId = runId;
  placeholder.runDir = join(deps.dataDir, "sectest", String(projectId), String(runId));
  placeholder.worktreeDir = join(placeholder.runDir, "worktree");

  const gitCmd = deps.execGit ?? execGit;

  try {
    const headRes = await gitCmd(
      ["rev-parse", "--verify", "--end-of-options", `${releaseBranch}^{commit}`],
      { cwd: project.localPath },
    );
    const headSha = headRes.stdout.trim();
    if (!headSha) {
      throw new SectestError(`Empty head SHA for release branch ${releaseBranch}`, 400);
    }

    if (placeholder.cancelled) {
      throw new SectestError("Security test run stopped during startup", 400);
    }

    deps.db
      .update(sectestRuns)
      .set({ headSha })
      .where(eq(sectestRuns.id, runId))
      .run();

    const instance = await startInstance({
      dataDir: deps.dataDir,
      projectId,
      runId,
      ownerKey: `sectest:${runId}`,
      repoPath: project.localPath,
      headSha,
      startCommand: appConfig.startCommand,
      startupTimeoutMs: deps.startupTimeoutMs,
      killGraceMs: deps.killGraceMs,
      execGit: gitCmd,
      portPicker: deps.portPicker,
      portProbe: deps.portProbe,
      urlProbe: deps.urlProbe,
      processRunner: deps.processRunner,
      shouldAbort: () => placeholder.cancelled,
    });
    placeholder.instance = instance;

    if (placeholder.cancelled) {
      throw new SectestError("Security test run stopped during startup", 400);
    }

    deps.db
      .update(sectestRuns)
      .set({ instancePort: instance.port })
      .where(eq(sectestRuns.id, runId))
      .run();

    const proxy = await startScopedProxy({
      targetPort: instance.port,
      budgets,
      requestTimeoutMs: deps.requestTimeoutMs,
      onExchange: (exchange: ProxyExchangeRecord) => {
        deps.db
          .insert(sectestExchanges)
          .values({
            runId,
            seq: exchange.seq,
            method: exchange.method,
            path: exchange.path,
            requestHeaders: exchange.requestHeaders,
            requestBody: exchange.requestBody,
            status: exchange.status,
            responseHeaders: exchange.responseHeaders,
            responseBody: exchange.responseBody,
            refusedReason: exchange.refusedReason,
            createdAt: new Date().toISOString(),
          })
          .run();

        deps.db
          .update(sectestRuns)
          .set({
            requestsCount: sql`${sectestRuns.requestsCount} + 1`,
            bytesCount: sql`${sectestRuns.bytesCount} + ${exchange.bytesCounted}`,
          })
          .where(eq(sectestRuns.id, runId))
          .run();
      },
      onBudgetExhausted: (reason) => {
        finishRunOnBudgetExhausted(deps.db, projectId, runId, reason);
      },
    });
    placeholder.proxy = proxy;

    if (placeholder.cancelled || placeholder.finishing) {
      throw new SectestError("Security test run stopped during startup", 400);
    }

    const controlServer = deps.controlServer ?? (await getSharedControlServer());
    placeholder.controlServer = controlServer;
    const token = randomBytes(32).toString("hex");
    controlServer.registerRun({
      runId,
      projectId,
      releaseVersion,
      token,
      proxyPort: proxy.port,
      worktreeDir: instance.worktreeDir,
      db: deps.db,
      currentProvider: "claude",
      replayProof:
        deps.replayProof ??
        ((requests, matcher) =>
          replayProofAgainstFreshInstance({
            dataDir: deps.dataDir,
            projectId,
            runId,
            ownerKey: `sectest:${runId}`,
            repoPath: project.localPath,
            headSha,
            startCommand: appConfig.startCommand,
            requests,
            matcher,
            startupTimeoutMs: deps.startupTimeoutMs,
            killGraceMs: deps.killGraceMs,
            requestTimeoutMs: deps.requestTimeoutMs,
            execGit: gitCmd,
            portPicker: deps.portPicker,
            portProbe: deps.portProbe,
            urlProbe: deps.urlProbe,
            processRunner: deps.processRunner,
            shouldAbort: () => placeholder.cancelled || Boolean(placeholder.finishing),
          })),
    });

    const updated = deps.db
      .update(sectestRuns)
      .set({
        proxyPort: proxy.port,
        status: "running",
      })
      .where(and(eq(sectestRuns.id, runId), eq(sectestRuns.status, "starting")))
      .returning()
      .get();

    if (!updated) {
      throw new SectestError("Security test run stopped during startup", 400);
    }

    placeholder.status = "running";
    const maxSecondsMs = Math.max(1, Math.ceil(budgets.maxSeconds * 1000));
    placeholder.budgetTimer = setTimeout(() => {
      placeholder.budgetTimer = null;
      finishRunOnBudgetExhausted(deps.db, projectId, runId, "maxSeconds");
    }, maxSecondsMs);
    placeholder.budgetTimer.unref?.();

    return {
      run: updated,
      token,
      controlPort: controlServer.port,
      controlServer,
      worktreeDir: instance.worktreeDir,
      toolsEntryPath: getToolsEntryScriptPath(),
    };
  } catch (err) {
    if (placeholder.finishing) {
      await placeholder.finishing;
    } else {
      await teardownActiveRun(placeholder);
    }
    activeSectestRuns.delete(projectId);

    if (placeholder.cancelled) {
      deps.db
        .update(sectestRuns)
        .set({
          status: "stopped",
          endedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(sectestRuns.id, runId),
            inArray(sectestRuns.status, ["starting", "running"]),
          ),
        )
        .run();
      if (err instanceof SectestError) throw err;
      throw new SectestError("Security test run stopped during startup", 400);
    }

    const errMsg = err instanceof Error ? err.message : String(err);
    deps.db
      .update(sectestRuns)
      .set({
        status: "error",
        error: redact(errMsg).slice(0, 2000),
        endedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(sectestRuns.id, runId),
          inArray(sectestRuns.status, ["starting", "running"]),
        ),
      )
      .run();

    if (err instanceof SectestError) throw err;
    throw new SectestError(errMsg, (err as { status?: number }).status ?? 400);
  }
}

export async function completeSecurityTestRun(
  deps: Pick<SectestDeps, "db" | "dataDir" | "execGit">,
  projectId: number,
  runId: number,
  outcome: { status: "done" | "error"; error?: string } = { status: "done" },
): Promise<typeof sectestRuns.$inferSelect | undefined> {
  const now = new Date().toISOString();
  const active = activeSectestRuns.get(projectId);

  if (active && active.runId === runId) {
    activeSectestRuns.delete(projectId);
    if (active.budgetTimer) {
      clearTimeout(active.budgetTimer);
      active.budgetTimer = null;
    }
    if (active.finishing) {
      await active.finishing;
    } else {
      await teardownActiveRun(active);
    }
  }

  const existing = deps.db
    .select()
    .from(sectestRuns)
    .where(eq(sectestRuns.id, runId))
    .get();

  if (existing && (existing.status === "starting" || existing.status === "running")) {
    deps.db
      .update(sectestRuns)
      .set({
        status: outcome.status,
        ...(outcome.error ? { error: redact(outcome.error).slice(0, 2000) } : {}),
        endedAt: now,
      })
      .where(eq(sectestRuns.id, runId))
      .run();
  }

  return deps.db
    .select()
    .from(sectestRuns)
    .where(eq(sectestRuns.id, runId))
    .get();
}

export async function stopSecurityTestRun(
  deps: Pick<SectestDeps, "db" | "dataDir" | "execGit">,
  projectId: number,
): Promise<typeof sectestRuns.$inferSelect> {
  const now = new Date().toISOString();
  const active = activeSectestRuns.get(projectId);

  if (active) {
    active.cancelled = true;
    activeSectestRuns.delete(projectId);
    if (active.budgetTimer) {
      clearTimeout(active.budgetTimer);
      active.budgetTimer = null;
    }
    deps.db
      .update(sectestRuns)
      .set({ status: "stopped", endedAt: now })
      .where(
        and(
          eq(sectestRuns.id, active.runId),
          inArray(sectestRuns.status, ["starting", "running"]),
        ),
      )
      .run();
    if (active.finishing) {
      await active.finishing;
    } else {
      await teardownActiveRun(active);
    }
    return deps.db
      .select()
      .from(sectestRuns)
      .where(eq(sectestRuns.id, active.runId))
      .get()!;
  }

  const dbRunning = deps.db
    .select()
    .from(sectestRuns)
    .where(
      and(
        eq(sectestRuns.projectId, projectId),
        inArray(sectestRuns.status, ["starting", "running"]),
      ),
    )
    .get();

  if (!dbRunning) {
    throw new SectestError("No active security test run found for this project.", 404);
  }

  deps.db
    .update(sectestRuns)
    .set({ status: "stopped", endedAt: now })
    .where(
      and(
        eq(sectestRuns.id, dbRunning.id),
        inArray(sectestRuns.status, ["starting", "running"]),
      ),
    )
    .run();

  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  const runDir = join(deps.dataDir, "sectest", String(projectId), String(dbRunning.id));
  const worktreeDir = join(runDir, "worktree");
  if (project) {
    await removeInstanceWorktree(project.localPath, worktreeDir, runDir, deps.execGit ?? execGit);
  } else if (existsSync(runDir)) {
    rmSync(runDir, { recursive: true, force: true });
  }

  return deps.db
    .select()
    .from(sectestRuns)
    .where(eq(sectestRuns.id, dbRunning.id))
    .get()!;
}

export async function stopAllSecurityTestRuns(
  db: DaedalusDb,
  dataDir: string,
): Promise<void> {
  const now = new Date().toISOString();

  for (const [, active] of activeSectestRuns) {
    active.cancelled = true;
    if (active.budgetTimer) {
      clearTimeout(active.budgetTimer);
      active.budgetTimer = null;
    }
  }

  const openRuns = db
    .select()
    .from(sectestRuns)
    .where(inArray(sectestRuns.status, ["starting", "running"]))
    .all();

  for (const r of openRuns) {
    db.update(sectestRuns)
      .set({
        status: "error",
        error: "server stopped",
        endedAt: now,
      })
      .where(
        and(
          eq(sectestRuns.id, r.id),
          inArray(sectestRuns.status, ["starting", "running"]),
        ),
      )
      .run();
  }

  for (const [, active] of activeSectestRuns) {
    if (active.finishing) {
      await active.finishing;
    } else {
      await teardownActiveRun(active);
    }
  }
  activeSectestRuns.clear();
  await stopTrackedInstances();

  if (sharedControlServer) {
    try {
      await sharedControlServer.stop();
    } catch {
      // ignore
    }
    sharedControlServer = null;
  }

  for (const r of openRuns) {
    const runDir = join(dataDir, "sectest", String(r.projectId), String(r.id));
    if (existsSync(runDir)) {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function recoverSecurityTestRunsOnStartup(
  db: DaedalusDb,
  dataDir: string,
): void {
  const now = new Date().toISOString();
  const openRuns = db
    .select()
    .from(sectestRuns)
    .where(inArray(sectestRuns.status, ["starting", "running"]))
    .all();

  const syncedRunIds = new Set<number>();
  for (const r of openRuns) {
    const runDir = join(dataDir, "sectest", String(r.projectId), String(r.id));
    if (existsSync(runDir)) {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    let nextError = "server restarted";
    try {
      syncSectestFindingsToGate(db, r.id);
      syncedRunIds.add(r.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      nextError = redact(`server restarted; Gate sync failed: ${msg}`).slice(0, 2000);
    }
    db.update(sectestRuns)
      .set({
        status: "error",
        error: nextError,
        endedAt: now,
      })
      .where(eq(sectestRuns.id, r.id))
      .run();
  }

  const activeReleases = db
    .select({
      projectId: shapingState.projectId,
      releaseVersion: shapingState.activeMilestoneVersion,
    })
    .from(shapingState)
    .where(isNotNull(shapingState.activeMilestoneVersion))
    .all();

  for (const rel of activeReleases) {
    if (!rel.releaseVersion) continue;
    const relRuns = db
      .select({ id: sectestRuns.id, error: sectestRuns.error })
      .from(sectestRuns)
      .where(
        and(
          eq(sectestRuns.projectId, rel.projectId),
          eq(sectestRuns.releaseVersion, rel.releaseVersion),
        ),
      )
      .all();
    for (const sr of relRuns) {
      if (syncedRunIds.has(sr.id)) continue;
      syncedRunIds.add(sr.id);
      try {
        syncSectestFindingsToGate(db, sr.id);
      } catch (err) {
        const msg = redact(`Gate sync failed: ${err instanceof Error ? err.message : String(err)}`);
        const combined = sr.error ? `${sr.error}; ${msg}` : msg;
        db.update(sectestRuns)
          .set({ error: combined.slice(0, 2000) })
          .where(eq(sectestRuns.id, sr.id))
          .run();
      }
    }
  }

  const sectestRoot = join(dataDir, "sectest");
  if (!existsSync(sectestRoot)) return;

  let projectEntries;
  try {
    projectEntries = readdirSync(sectestRoot, { withFileTypes: true });
  } catch {
    return;
  }

  for (const projEntry of projectEntries) {
    if (!projEntry.isDirectory()) continue;
    const projectSectestDir = join(sectestRoot, projEntry.name);
    const projectIdNum = Number(projEntry.name);
    const project = Number.isInteger(projectIdNum) && projectIdNum > 0
      ? db.select().from(projects).where(eq(projects.id, projectIdNum)).get()
      : undefined;

    let runEntries;
    try {
      runEntries = readdirSync(projectSectestDir, { withFileTypes: true });
    } catch {
      continue;
    }

    let hadLeftovers = false;
    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory()) continue;
      hadLeftovers = true;
      const runDir = join(projectSectestDir, runEntry.name);
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    if (hadLeftovers && project && existsSync(project.localPath)) {
      void execGit(["worktree", "prune"], { cwd: project.localPath }).catch(() => undefined);
    }
  }
}
