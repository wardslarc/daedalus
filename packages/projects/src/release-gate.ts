/**
 * Release gate and automatic security checks (T6.3, SPEC#Release gate, SPEC#Gate findings, ADR 0020).
 * Handles the Verify stage, gate runs, secret scanning, dependency audits, saved security tests,
 * ship checklist, findings lifecycle, and fix tasks.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { DaedalusDb } from "@daedalus/db";
import {
  changeRequests,
  gateFindings,
  gateRuns,
  inbox,
  projects,
  releases,
  sectestFindings,
  sectestRuns,
  securityTests,
  shapingState,
  shipChecklistTicks,
  tasks,
  uatAppConfig,
  type GateCheckResult,
  type GateCheckStatus,
  type GateRunChecks,
} from "@daedalus/db";
export type { GateCheckResult, GateCheckStatus, GateRunChecks };
import { execGit } from "@daedalus/git";
import { shipChecklist, type ProjectLike } from "@daedalus/core/profiles";
import { redact, scrubEnv } from "@daedalus/providers";
import { runCheck } from "./check-exec.js";
import {
  buildReviewDiffArgs,
  buildReviewLogArgs,
  REVIEW_GIT_ENV,
  scanPatchAddedLinesForDetailedSecrets,
} from "./review.js";
import { getUatState, type UatGateData } from "./uat.js";
import { getVisualState, type VisualGateData } from "./visual.js";
import { getChangeRequestGateLine } from "./change-requests.js";
import { stopTrackedInstances } from "./sectest/instance.js";
import {
  replayProofAgainstFreshInstance,
  type ReplayProofOptions,
  type ReplayProofResult,
} from "./sectest/proof.js";
import { syncSectestFindingsToGate } from "./sectest/runs.js";

export class ReleaseGateError extends Error {
  override name = "ReleaseGateError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type ReleaseGateStatus =
  | "not-ready"
  | "needs-run"
  | "running"
  | "blocked"
  | "needs-decision"
  | "checklist"
  | "pass";

export type ReleaseGateFinding = typeof gateFindings.$inferSelect & {
  sectestStatus?: "reproduced" | "confirmed" | "plausible";
  sectestSeverity?: "critical" | "high" | "medium" | "low";
};

export type ReleaseGateData = {
  version: string | null;
  branch: string | null;
  headSha?: string | null;
  verifyStartedAt: string | null;
  stage: "build" | "verify";
  status: ReleaseGateStatus;
  blockedReason?: string;
  latestRun: typeof gateRuns.$inferSelect | null;
  checks: GateRunChecks | null;
  findings: Array<ReleaseGateFinding>;
  checklist: Array<{ id: string; label: string; ticked: boolean }>;
  milestoneTasksSummary?: { done: number; total: number; milestoneCode: string | null };
  uat: UatGateData;
  visual: VisualGateData;
  changeRequests: GateCheckResult;
  release: typeof releases.$inferSelect | null;
  savedSecurityTests?: Array<{
    id: number;
    name: string;
    kind: "command" | "proof";
    path: string;
    createdAt: string;
  }>;
};

export type AuditRunner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export type ReleaseGateDeps = {
  db: DaedalusDb;
  dataDir: string;
  execGit?: typeof execGit;
  auditRunner?: AuditRunner;
  testRunner?: typeof runCheck;
  replayProof?: (opts: ReplayProofOptions) => Promise<ReplayProofResult>;
  syncSectestFindings?: (db: DaedalusDb, runId: number) => void;
  onWorktreeCreated?: (path: string) => void;
};

// Process tracking for active gate runs so shutdown can stop them immediately
type ActiveRunRecord = {
  projectId: number;
  worktreeDir: string | null;
  auditDir?: string | null;
  repoPath: string;
  pids: Set<number>;
  aborted: boolean;
  killAll: () => void;
};

const activeRuns = new Map<number, ActiveRunRecord>();

/**
 * Filter and sanitize environment variables for dependency audits (ADR 0020).
 * Strips secrets via scrubEnv, and additionally removes all npm_config_*, NPM_CONFIG_*, and COREPACK_* vars.
 * Sets npm_config_globalconfig if emptyConfigPath is provided.
 */
export function buildAuditEnv(
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  emptyConfigPath?: string,
): Record<string, string | undefined> {
  const clean = scrubEnv(baseEnv);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(clean)) {
    if (/^npm_config_/i.test(k) || /^corepack_/i.test(k)) {
      continue;
    }
    out[k] = v;
  }
  if (emptyConfigPath) {
    out.npm_config_globalconfig = emptyConfigPath;
  }
  return out;
}

/**
 * Strict line parser for extracting top-level `packages:` list from pnpm-workspace.yaml.
 * Returns string[] if unambiguously parsed, or null if missing, duplicate, or malformed/ambiguous.
 */
export function parsePnpmWorkspacePackages(content: string): string[] | null {
  const lines = content.split(/\r?\n/);
  let inPackages = false;
  let packagesCount = 0;
  const packagesList: string[] = [];

  for (const rawLine of lines) {
    if (rawLine === undefined) {
      return null;
    }
    const trimmed = rawLine.trim();

    // Ignore empty lines, YAML doc markers, and comment lines
    if (!trimmed || trimmed === "---" || trimmed === "..." || trimmed.startsWith("#")) {
      continue;
    }

    // Check if line is top-level (no leading whitespace)
    const isTopLevel = !/^\s/.test(rawLine);

    if (isTopLevel) {
      if (inPackages) {
        inPackages = false;
      }

      const topLevelMatch = trimmed.match(/^([a-zA-Z0-9_-]+):(.*)$/);
      if (!topLevelMatch) {
        return null;
      }

      const key = topLevelMatch[1];
      const rawRemainder = topLevelMatch[2];
      if (key === undefined || rawRemainder === undefined) {
        return null;
      }
      const remainder = rawRemainder.trim();

      if (key === "packages") {
        packagesCount++;
        if (packagesCount > 1) {
          return null;
        }

        if (remainder === "" || remainder.startsWith("#")) {
          inPackages = true;
        } else if (remainder === "[]") {
          inPackages = false;
        } else if (remainder.startsWith("[") && remainder.endsWith("]")) {
          try {
            const parsed: unknown = JSON.parse(remainder);
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                if (typeof item !== "string") {
                  return null;
                }
                const trimmedItem = item.trim();
                if (!trimmedItem) {
                  return null;
                }
                packagesList.push(trimmedItem);
              }
              inPackages = false;
              continue;
            }
          } catch {
            return null;
          }
          return null;
        } else {
          return null;
        }
      }
    } else {
      if (inPackages) {
        const itemMatch = rawLine.match(/^\s+-\s+(?:"([^"]*)"|'([^']*)'|([^#]+?))\s*(?:#.*)?$/);
        if (itemMatch) {
          const rawItem = itemMatch[1] ?? itemMatch[2] ?? itemMatch[3];
          if (rawItem === undefined) {
            return null;
          }
          const val = rawItem.trim();
          if (!val) {
            return null;
          }
          packagesList.push(val);
        } else {
          return null;
        }
      }
    }
  }

  if (packagesCount !== 1 || packagesList.length === 0) {
    return null;
  }

  return packagesList;
}

/**
 * Default spawn-based runner for dependency audit commands (argv array, no shell).
 */
export async function defaultAuditRunner(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number },
  onPid?: (pid: number) => void,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env as NodeJS.ProcessEnv,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      });
      return;
    }

    const pid = child.pid;
    if (pid && onPid) {
      onPid(pid);
    }

    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    if (opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (pid) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }, opts.timeoutMs);
    }

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

/**
 * Check if the active milestone satisfies verify conditions and set activeMilestoneVerifyStartedAt if not set.
 * Conditions:
 * 1. Active milestone is frozen.
 * 2. Has at least one frozen task.
 * 3. Every frozen task of it is 'done'.
 * 4. activeMilestoneVerifyStartedAt is null -> set it (server time).
 * Never clears it.
 */
export function refreshVerifyStage(db: DaedalusDb, projectId: number): string | null {
  return db.transaction((tx) => {
    const shaping = tx
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectId))
      .get();

    if (!shaping || !shaping.activeMilestoneFrozen) {
      return null;
    }

    if (shaping.activeMilestoneVerifyStartedAt) {
      return shaping.activeMilestoneVerifyStartedAt;
    }

    const activeVer = shaping.activeMilestoneVersion?.toLowerCase();
    const activeCode = shaping.activeMilestoneCode?.toLowerCase();

    const allTasks = tx
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .all();

    const frozenMilestoneTasks = allTasks.filter((t) => {
      if (!t.frozenAt) return false;
      const taskMilestone = t.milestoneCode?.toLowerCase();
      return Boolean(
        taskMilestone &&
          ((activeVer && taskMilestone === activeVer) ||
            (activeCode && taskMilestone === activeCode)),
      );
    });

    if (frozenMilestoneTasks.length === 0) {
      return null;
    }

    const allDone = frozenMilestoneTasks.every((t) => t.status === "done");
    if (!allDone) {
      return null;
    }

    // Do not start Verify while the active release has an accepted-current CR with no tasks yet;
    // otherwise addChangeRequestTask would refuse and the CR could never reach 'applied'.
    if (shaping.activeMilestoneVersion) {
      const acceptedCurrentCrs = tx
        .select({ id: changeRequests.id })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.projectId, projectId),
            eq(changeRequests.releaseVersion, shaping.activeMilestoneVersion),
            eq(changeRequests.status, "accepted-current"),
          ),
        )
        .all();

      if (acceptedCurrentCrs.length > 0) {
        const taskCrIds = new Set(
          frozenMilestoneTasks
            .map((t) => t.changeRequestId)
            .filter((id): id is number => id !== null),
        );
        if (acceptedCurrentCrs.some((cr) => !taskCrIds.has(cr.id))) {
          return null;
        }
      }
    }

    const now = new Date().toISOString();
    const updated = tx
      .update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: now })
      .where(
        and(
          eq(shapingState.projectId, projectId),
          isNull(shapingState.activeMilestoneVerifyStartedAt),
        ),
      )
      .run();

    if (updated.changes > 0) {
      tx.insert(inbox)
        .values({
          projectId,
          kind: "approval",
          link: `/projects/${projectId}/release`,
        })
        .run();
      return now;
    }

    const current = tx
      .select({ verifyStartedAt: shapingState.activeMilestoneVerifyStartedAt })
      .from(shapingState)
      .where(eq(shapingState.projectId, projectId))
      .get();
    return current?.verifyStartedAt ?? now;
  });
}

/**
 * Parse dependency audit JSON output into normalized findings.
 * Supports both npm v7+ (vulnerabilities object) and pnpm / npm v6 (advisories object/array).
 */
export type RawAuditFinding = {
  package: string;
  advisoryId: string;
  severity: "critical" | "high" | "moderate" | "low";
  title: string;
  detail: string;
  location: string;
  blocking: boolean;
};

export type ParseAuditResult =
  | { ok: true; findings: RawAuditFinding[]; total: number }
  | { ok: false; reason: string };

export function parseAuditJson(rawJson: unknown): ParseAuditResult {
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    return { ok: false, reason: "Audit output is not a JSON object" };
  }
  const root = rawJson as Record<string, unknown>;

  if ("error" in root && root.error !== undefined) {
    return { ok: false, reason: "Audit output contains error key" };
  }

  const hasVulns =
    typeof root.vulnerabilities === "object" &&
    root.vulnerabilities !== null &&
    !Array.isArray(root.vulnerabilities);
  const hasAdvisories =
    typeof root.advisories === "object" &&
    root.advisories !== null;

  if (!hasVulns && !hasAdvisories) {
    return { ok: false, reason: "Audit output missing vulnerabilities or advisories" };
  }

  if (typeof root.metadata !== "object" || root.metadata === null || Array.isArray(root.metadata)) {
    return { ok: false, reason: "Audit output missing or invalid metadata object" };
  }
  const meta = root.metadata as Record<string, unknown>;
  if (
    typeof meta.vulnerabilities !== "object" ||
    meta.vulnerabilities === null ||
    Array.isArray(meta.vulnerabilities)
  ) {
    return { ok: false, reason: "Audit output missing or invalid metadata.vulnerabilities object" };
  }

  const metaVulns = meta.vulnerabilities as Record<string, unknown>;
  const severityKeys = ["info", "low", "moderate", "high", "critical"] as const;
  for (const key of severityKeys) {
    const count = metaVulns[key];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      return {
        ok: false,
        reason: `metadata.vulnerabilities.${key} must be a non-negative integer`,
      };
    }
  }

  const total =
    (metaVulns.low as number) +
    (metaVulns.moderate as number) +
    (metaVulns.high as number) +
    (metaVulns.critical as number);

  const findings: RawAuditFinding[] = [];

  const mapSeverity = (s?: unknown): "critical" | "high" | "moderate" | "low" | null => {
    const str = typeof s === "string" ? s.toLowerCase() : "";
    if (str === "critical") return "critical";
    if (str === "high") return "high";
    if (str === "moderate" || str === "medium") return "moderate";
    if (str === "low") return "low";
    if (str === "info") return null;
    return "low";
  };

  const hasVulnsEntries =
    hasVulns && Object.keys(root.vulnerabilities as Record<string, unknown>).length > 0;
  const hasAdvisoriesEntries =
    hasAdvisories &&
    (Array.isArray(root.advisories)
      ? (root.advisories as unknown[]).length > 0
      : Object.keys(root.advisories as Record<string, unknown>).length > 0);

  // Shape 1: npm v7+ { vulnerabilities: { [pkgName]: { name, severity, via, nodes, ... } } }
  if (hasVulnsEntries || (hasVulns && !hasAdvisoriesEntries)) {
    const vulns = root.vulnerabilities as Record<string, unknown>;
    for (const [pkgName, vulnObj] of Object.entries(vulns)) {
      if (typeof vulnObj !== "object" || vulnObj === null) continue;
      const v = vulnObj as Record<string, unknown>;
      const via = Array.isArray(v.via) ? v.via : [];
      const location = Array.isArray(v.nodes) && v.nodes.length > 0 ? String(v.nodes[0]) : pkgName;

      let foundViaObj = false;
      for (const item of via) {
        if (typeof item === "object" && item !== null) {
          foundViaObj = true;
          const advisoryObj = item as Record<string, unknown>;
          const sev = mapSeverity(advisoryObj.severity ?? v.severity);
          if (sev === null) continue;
          const advisoryId = String(
            advisoryObj.source ?? advisoryObj.id ?? advisoryObj.url ?? pkgName,
          );
          const title = String(advisoryObj.title ?? `Vulnerability in ${pkgName}`);
          const url = advisoryObj.url ? String(advisoryObj.url) : "";
          const detail = url ? `${title}\n${url}` : title;
          findings.push({
            package: pkgName,
            advisoryId,
            severity: sev,
            title,
            detail: redact(detail),
            location,
            blocking: sev === "critical" || sev === "high",
          });
        }
      }

      if (!foundViaObj) {
        const sev = mapSeverity(v.severity);
        if (sev === null) continue;
        const title = `Vulnerability in ${pkgName}`;
        findings.push({
          package: pkgName,
          advisoryId: pkgName,
          severity: sev,
          title,
          detail: redact(title),
          location,
          blocking: sev === "critical" || sev === "high",
        });
      }
    }
  } else if (hasAdvisories) {
    // Shape 2: pnpm / npm v6 { advisories: { [id]: { id, module_name, title, severity, url, findings } } }
    const advList = Array.isArray(root.advisories)
      ? root.advisories
      : Object.values(root.advisories as Record<string, unknown>);

    for (const adv of advList) {
      if (typeof adv !== "object" || adv === null) continue;
      const a = adv as Record<string, unknown>;
      const sev = mapSeverity(a.severity);
      if (sev === null) continue;
      const pkgName = String(a.module_name ?? a.name ?? "unknown");
      const advisoryId = String(a.id ?? Math.random().toString(36).slice(2));
      const title = String(a.title ?? `Vulnerability in ${pkgName}`);
      const url = a.url ? String(a.url) : "";
      const detail = url ? `${title}\n${url}` : title;
      let location = pkgName;
      if (Array.isArray(a.findings) && a.findings.length > 0) {
        const f0 = a.findings[0] as Record<string, unknown>;
        if (Array.isArray(f0?.paths) && f0.paths.length > 0) {
          location = String(f0.paths[0]);
        }
      }
      findings.push({
        package: pkgName,
        advisoryId,
        severity: sev,
        title,
        detail: redact(detail),
        location,
        blocking: sev === "critical" || sev === "high",
      });
    }
  }

  return { ok: true, findings, total };
}

/**
 * Get release gate data for a project (SPEC#Release gate, ADR 0020).
 */
export async function getReleaseGate(
  db: DaedalusDb,
  project: ProjectLike & { id: number; localPath: string; defaultBranch?: string },
  options?: { execGit?: typeof execGit; dataDir?: string },
): Promise<ReleaseGateData> {
  const verifyStartedAt = refreshVerifyStage(db, project.id);
  const shaping = db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, project.id))
    .get();

  const releaseVersion = shaping?.activeMilestoneVersion ?? null;
  const releaseBranch = shaping?.activeMilestoneBranch ?? null;
  const stage = verifyStartedAt ? "verify" : "build";

  // Task summary for banner count
  const allTasks = db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, project.id))
    .all();

  const activeVer = releaseVersion?.toLowerCase();
  const activeCode = shaping?.activeMilestoneCode?.toLowerCase();
  const milestoneTasks = allTasks.filter((t) => {
    const tm = t.milestoneCode?.toLowerCase();
    return Boolean(
      t.frozenAt &&
        tm &&
        ((activeVer && tm === activeVer) || (activeCode && tm === activeCode)),
    );
  });
  const doneCount = milestoneTasks.filter((t) => t.status === "done").length;
  const milestoneTasksSummary = {
    done: doneCount,
    total: milestoneTasks.length,
    milestoneCode: shaping?.activeMilestoneCode ?? null,
  };

  // Ship checklist items
  const profileItems = shipChecklist(project.profile);
  const ticks = releaseVersion
    ? db
        .select()
        .from(shipChecklistTicks)
        .where(
          and(
            eq(shipChecklistTicks.projectId, project.id),
            eq(shipChecklistTicks.releaseVersion, releaseVersion),
          ),
        )
        .all()
    : [];
  const tickedIds = new Set(ticks.map((t) => t.itemId));
  const checklist = profileItems.map((item) => ({
    id: item.id,
    label: item.label,
    ticked: tickedIds.has(item.id),
  }));

  // Findings
  const rawFindings = releaseVersion
    ? db
        .select()
        .from(gateFindings)
        .where(
          and(
            eq(gateFindings.projectId, project.id),
            eq(gateFindings.releaseVersion, releaseVersion),
          ),
        )
        .orderBy(desc(gateFindings.id))
        .all()
    : [];

  const sectestIds = rawFindings
    .map((f) => f.sectestFindingId)
    .filter((id): id is number => id !== null);
  const sectestById = new Map<number, typeof sectestFindings.$inferSelect>();
  if (sectestIds.length > 0) {
    const sfRows = db
      .select()
      .from(sectestFindings)
      .where(inArray(sectestFindings.id, sectestIds))
      .all();
    for (const sf of sfRows) {
      sectestById.set(sf.id, sf);
    }
  }
  const findings: ReleaseGateFinding[] = rawFindings.map((f) => {
    const sf = f.sectestFindingId !== null ? sectestById.get(f.sectestFindingId) : undefined;
    if (!sf) return f;
    return {
      ...f,
      sectestStatus: sf.status,
      sectestSeverity: sf.severity,
    };
  });

  // Gate runs
  const runsList = releaseVersion
    ? db
        .select()
        .from(gateRuns)
        .where(
          and(
            eq(gateRuns.projectId, project.id),
            eq(gateRuns.releaseVersion, releaseVersion),
          ),
        )
        .orderBy(desc(gateRuns.id))
        .all()
    : [];

  const latestRun = runsList[0] ?? null;

  // Resolve current release branch head SHA
  let currentHeadSha: string | null = null;
  if (releaseBranch && existsSync(project.localPath)) {
    try {
      const gitCmd = options?.execGit ?? execGit;
      const res = await gitCmd(
        ["rev-parse", "--verify", "--end-of-options", `${releaseBranch}^{commit}`],
        {
          cwd: project.localPath,
        },
      );
      currentHeadSha = res.stdout.trim() || null;
    } catch {
      currentHeadSha = null;
    }
  }

  // Resolve current default branch head SHA
  const defaultBranch = project.defaultBranch || "main";
  let currentDefaultSha: string | null = null;
  if (existsSync(project.localPath)) {
    try {
      const gitCmd = options?.execGit ?? execGit;
      const res = await gitCmd(
        ["rev-parse", "--verify", "--end-of-options", `${defaultBranch}^{commit}`],
        {
          cwd: project.localPath,
        },
      );
      currentDefaultSha = res.stdout.trim() || null;
    } catch {
      currentDefaultSha = null;
    }
  }

  const dataDir =
    options?.dataDir ?? process.env.DAE_DATA_DIR ?? join(process.cwd(), ".daedalus-data");
  const uat = await getUatState(
    { db, dataDir, execGit: options?.execGit },
    project.id,
  );
  const visual = await getVisualState(
    { db, dataDir, execGit: options?.execGit },
    project.id,
  );
  const changeRequestsLine = getChangeRequestGateLine(db, project.id);

  // Determine gate status
  let status: ReleaseGateStatus;
  let blockedReason: string | undefined;

  if (uat.blockedReason) {
    status = "blocked";
    blockedReason = uat.blockedReason;
  } else if (!verifyStartedAt) {
    status = "not-ready";
  } else if (!releaseBranch || !currentHeadSha) {
    status = "blocked";
    blockedReason = `Could not resolve head for release branch ${releaseBranch ?? "(none)"}: head unknown.`;
  } else if (!currentDefaultSha) {
    status = "blocked";
    blockedReason = `Could not resolve head for default branch ${defaultBranch}: head unknown.`;
  } else if (latestRun?.status === "running" || visual.latestRun?.status === "running") {
    status = "running";
  } else if (
    !latestRun ||
    latestRun.status !== "done" ||
    latestRun.headSha !== currentHeadSha ||
    latestRun.defaultSha === null ||
    currentDefaultSha === null ||
    latestRun.defaultSha !== currentDefaultSha
  ) {
    status = "needs-run";
  } else {
    // A finished run for the current head exists
    const checks = latestRun.checks as GateRunChecks | null;
    const anyCheckError =
      checks?.secrets?.status === "error" ||
      checks?.dependencies?.status === "error" ||
      checks?.securityTests?.status === "error" ||
      checks?.checklist?.status === "error";

    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const isNonBlockingUndecided = (f: ReleaseGateFinding): boolean => {
      if (f.blocking) return false;
      if (!f.outcome || f.outcome.trim() === "") return true;
      if (f.outcome === "fix-task") {
        const linkedTask = f.fixTaskId !== null ? taskById.get(f.fixTaskId) : undefined;
        return isFixTaskFinishedOrMissing(f.fixTaskId, linkedTask);
      }
      return false;
    };

    const openFindings = findings.filter((f) => f.state === "open");
    const anyUndecidedBlocking = openFindings.some(
      (f) => f.blocking && (!f.outcome || f.outcome.trim() === ""),
    );
    const anyUndecidedNonBlocking = openFindings.some(isNonBlockingUndecided);
    const anyOpenBlocking = openFindings.some((f) => f.blocking);
    const unfinishedTasks = milestoneTasks.filter((t) => t.status !== "done");
    const openConfirmedNeedingFix = openFindings.filter((f) => {
      if (isNonBlockingUndecided(f)) return false;
      const linked = f.sectestFindingId !== null ? sectestById.get(f.sectestFindingId) : undefined;
      if (isConfirmedHighOrCriticalFinding(f, linked)) {
        return true;
      }
      if (
        f.needsManualRetest &&
        linked &&
        linked.status === "confirmed" &&
        (linked.severity === "critical" || linked.severity === "high")
      ) {
        const isValidManualDecision =
          (f.outcome === "accept" || f.outcome === "defer") &&
          Boolean(f.reason && f.reason.trim().length > 0);
        return !isValidManualDecision;
      }
      return false;
    });
    const anyUnticked = checklist.some((item) => !item.ticked);
    const uatPass = uat.gateLine.status === "pass";
    const visualPass = visual.gateLine.status === "pass";
    const changeRequestsPass = changeRequestsLine.status === "pass";

    if (anyCheckError || anyUndecidedBlocking) {
      status = "blocked";
    } else if (unfinishedTasks.length > 0 || openConfirmedNeedingFix.length > 0) {
      status = "blocked";
      const reasons: string[] = [];
      if (unfinishedTasks.length > 0) {
        reasons.push(
          `Unfinished tasks in this release: ${unfinishedTasks.map((t) => t.code).join(", ")}`,
        );
      }
      if (openConfirmedNeedingFix.length > 0) {
        reasons.push(
          "A confirmed high or critical security finding needs its fix before release.",
        );
      }
      blockedReason = reasons.join("; ");
    } else if (anyUndecidedNonBlocking) {
      status = "needs-decision";
    } else if (anyOpenBlocking) {
      status = "blocked";
    } else if (!uatPass || !visualPass || !changeRequestsPass) {
      status = "blocked";
      if (!visualPass && uatPass && visual.gateLine.detail) {
        blockedReason = visual.gateLine.detail;
      }
    } else if (anyUnticked) {
      status = "checklist";
    } else {
      status = "pass";
    }
  }

  if (status === "blocked" && changeRequestsLine.status !== "pass" && changeRequestsLine.detail) {
    blockedReason = blockedReason
      ? `${blockedReason}; ${changeRequestsLine.detail}`
      : changeRequestsLine.detail;
  }

  const combinedChecks: GateRunChecks | null = latestRun?.checks
    ? {
        ...(latestRun.checks as GateRunChecks),
        uat: uat.gateLine,
        visual: visual.gateLine,
        changeRequests: changeRequestsLine,
      }
    : null;

  const releaseRow = releaseVersion
    ? (db
        .select()
        .from(releases)
        .where(
          and(
            eq(releases.projectId, project.id),
            eq(releases.version, releaseVersion),
          ),
        )
        .get() ?? null)
    : (db
        .select()
        .from(releases)
        .where(eq(releases.projectId, project.id))
        .orderBy(desc(releases.id))
        .get() ?? null);

  const savedSecurityTests = db
    .select({
      id: securityTests.id,
      name: securityTests.name,
      kind: securityTests.kind,
      path: securityTests.path,
      createdAt: securityTests.createdAt,
    })
    .from(securityTests)
    .where(eq(securityTests.projectId, project.id))
    .orderBy(desc(securityTests.id))
    .all();

  return {
    version: releaseVersion,
    branch: releaseBranch,
    headSha: currentHeadSha,
    verifyStartedAt,
    stage,
    status,
    ...(blockedReason ? { blockedReason } : {}),
    latestRun,
    checks: combinedChecks,
    findings,
    checklist,
    milestoneTasksSummary,
    uat,
    visual,
    changeRequests: changeRequestsLine,
    release: releaseRow,
    savedSecurityTests,
  };
}

/**
 * Start a gate run in the background (SPEC#Release gate, ADR 0020).
 * Answers immediately with { runId }.
 */
export async function startGateRun(
  deps: ReleaseGateDeps,
  projectId: number,
): Promise<{ runId: number; promise: Promise<void> }> {
  const verifyStartedAt = refreshVerifyStage(deps.db, projectId);
  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  if (!verifyStartedAt || !shaping?.activeMilestoneFrozen) {
    throw new ReleaseGateError("Verify stage has not started for this project.", 409);
  }

  const project = deps.db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();

  if (!project) {
    throw new ReleaseGateError(`Project ${projectId} not found.`, 404);
  }

  const releaseVersion = shaping.activeMilestoneVersion;
  const releaseBranch = shaping.activeMilestoneBranch;
  if (!releaseVersion || !releaseBranch) {
    throw new ReleaseGateError("Active milestone release branch not found.", 400);
  }

  // 1. Resolve release branch head SHA and default branch SHA
  const gitCmd = deps.execGit ?? execGit;
  let headSha: string;
  try {
    const headRes = await gitCmd(
      ["rev-parse", "--verify", "--end-of-options", `${releaseBranch}^{commit}`],
      {
        cwd: project.localPath,
      },
    );
    headSha = headRes.stdout.trim();
    if (!headSha) {
      throw new Error("Empty head SHA");
    }
  } catch (err) {
    throw new ReleaseGateError(
      `Could not resolve head for release branch ${releaseBranch}: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  const defaultBranch = project.defaultBranch || "main";
  let defaultSha: string;
  try {
    const defaultRes = await gitCmd(
      ["rev-parse", "--verify", "--end-of-options", `${defaultBranch}^{commit}`],
      {
        cwd: project.localPath,
      },
    );
    defaultSha = defaultRes.stdout.trim();
    if (!defaultSha) {
      throw new Error("Empty default branch SHA");
    }
  } catch (err) {
    throw new ReleaseGateError(
      `Could not resolve head for default branch ${defaultBranch}: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  // 2. Check running status + insert gate_runs row with nothing awaited between them
  const running = deps.db
    .select()
    .from(gateRuns)
    .where(and(eq(gateRuns.projectId, projectId), eq(gateRuns.status, "running")))
    .get();

  if (running) {
    throw new ReleaseGateError("A gate run is already in progress.", 409);
  }

  const [runRow] = deps.db
    .insert(gateRuns)
    .values({
      projectId,
      releaseVersion,
      headSha,
      defaultSha,
      status: "running",
      startedAt: new Date().toISOString(),
    })
    .returning()
    .all();

  const runId = runRow!.id;

  // Track run for shutdown and cancellation
  const pids = new Set<number>();
  const activeRecord: ActiveRunRecord = {
    projectId,
    worktreeDir: null,
    auditDir: null,
    repoPath: project.localPath,
    pids,
    aborted: false,
    killAll: () => {
      activeRecord.aborted = true;
      for (const p of pids) {
        try {
          process.kill(-p, "SIGKILL");
        } catch {
          // ignore
        }
      }
      pids.clear();
    },
  };
  activeRuns.set(runId, activeRecord);

  // Background work
  const runPromise = executeGateRun(deps, project, shaping, runId, headSha, defaultSha, activeRecord);

  return { runId, promise: runPromise };
}

function checkRegularWorktreeFile(
  filePath: string,
  worktreeDir: string,
  fileName: string,
): { ok: boolean; exists: boolean; error?: string } {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, exists: true, error: `${fileName} must be a regular file` };
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, exists: false };
    }
    return { ok: false, exists: true, error: `${fileName} must be a regular file` };
  }

  try {
    const realFile = realpathSync(filePath);
    const realWorktree = realpathSync(worktreeDir);
    const rel = relative(realWorktree, realFile);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, exists: true, error: `${fileName} must be a regular file` };
    }
  } catch {
    return { ok: false, exists: true, error: `${fileName} must be a regular file` };
  }

  return { ok: true, exists: true };
}

type InternalFinding = {
  check: "secrets" | "dependencies" | "security-tests";
  fingerprint: string;
  severity: "critical" | "high" | "moderate" | "low";
  title: string;
  detail: string;
  location: string;
  blocking: boolean;
};

async function executeGateRun(
  deps: ReleaseGateDeps,
  project: typeof projects.$inferSelect,
  shaping: typeof shapingState.$inferSelect,
  runId: number,
  headSha: string,
  defaultSha: string,
  activeRecord: ActiveRunRecord,
): Promise<void> {
  const db = deps.db;
  const gitCmd = deps.execGit ?? execGit;
  const releaseVersion = shaping.activeMilestoneVersion!;
  const repoPath = project.localPath;

  const checks: GateRunChecks = {};
  const reportedFindings: InternalFinding[] = [];
  let unhandledError: string | null = null;
  let worktreeDir: string | null = null;
  let auditDir: string | null = null;

  try {
    // Sync any un-synced sectest findings for the active release into gate_findings
    let sectestSyncError: string | null = null;
    let sectestStillRunning = false;
    try {
      const projectSectestRuns = db
        .select({ id: sectestRuns.id, status: sectestRuns.status })
        .from(sectestRuns)
        .where(
          and(
            eq(sectestRuns.projectId, project.id),
            eq(sectestRuns.releaseVersion, releaseVersion),
          ),
        )
        .all();
      const syncFn = deps.syncSectestFindings ?? syncSectestFindingsToGate;
      for (const sr of projectSectestRuns) {
        if (sr.status === "starting" || sr.status === "running") {
          sectestStillRunning = true;
          continue;
        }
        syncFn(db, sr.id);
      }
    } catch (err) {
      sectestSyncError = redact(err instanceof Error ? err.message : String(err));
    }

    // ----------------------------------------------------
    // CHECK 1: Secrets (no worktree)
    // ----------------------------------------------------
    try {
      const gitEnv: NodeJS.ProcessEnv = { ...process.env, ...REVIEW_GIT_ENV };

      // a) Release diff: <defaultSha>...<headSha>
      const diffArgs = buildReviewDiffArgs(["--unified=0"], `${defaultSha}...${headSha}`);
      const diffRes = await gitCmd(diffArgs, { cwd: repoPath, env: gitEnv, rawStdout: true });
      const diffHits = scanPatchAddedLinesForDetailedSecrets(diffRes.stdout);

      // b) History: git log -p per commit in <defaultSha>..<headSha>
      const logArgs = buildReviewLogArgs([], `${defaultSha}..${headSha}`);
      const logRes = await gitCmd(logArgs, { cwd: repoPath, env: gitEnv, rawStdout: true });
      const historyHits = scanPatchAddedLinesForDetailedSecrets(logRes.stdout);

      const allSecretHits = [...diffHits, ...historyHits];
      const dedupedSecretHits = new Map<string, typeof diffHits[number]>();

      const ruleSpecificity = (ruleId: string): number => {
        if (ruleId === "entropy") return 1;
        if (ruleId === "assignment") return 2;
        return 3; // a named rule beats assignment beats entropy
      };

      for (const hit of allSecretHits) {
        const key = `${hit.file}:${hit.valueSha256}`;
        const existing = dedupedSecretHits.get(key);
        if (!existing) {
          dedupedSecretHits.set(key, hit);
        } else {
          const existingScore = ruleSpecificity(existing.ruleId);
          const newScore = ruleSpecificity(hit.ruleId);
          if (newScore > existingScore) {
            dedupedSecretHits.set(key, hit);
          } else if (newScore === existingScore) {
            if (existing.commit && !hit.commit) {
              dedupedSecretHits.set(key, hit);
            }
          }
        }
      }

      for (const hit of dedupedSecretHits.values()) {
        const fp = `secrets:${hit.file}:${hit.valueSha256}`;
        const commitShort = hit.commit ? hit.commit.slice(0, 8) : "";
        const location = commitShort
          ? `${hit.file}:${hit.line} @ ${commitShort}`
          : `${hit.file}:${hit.line}`;
        const detail = commitShort
          ? `Rule '${hit.ruleId}' matched added content in commit ${commitShort}.`
          : `Rule '${hit.ruleId}' matched added content in ${hit.file}.`;

        reportedFindings.push({
          check: "secrets",
          fingerprint: fp,
          severity: "critical",
          title: `Secret detected in ${hit.file}`,
          detail: redact(detail),
          location,
          blocking: true,
        });
      }

      const secretHits = reportedFindings.filter((f) => f.check === "secrets");
      if (secretHits.length > 0) {
        checks.secrets = {
          status: "fail",
          detail: `${secretHits.length} secret(s) found in diff or history`,
        };
      } else {
        checks.secrets = { status: "pass" };
      }
    } catch (err) {
      checks.secrets = {
        status: "error",
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    }

    // ----------------------------------------------------
    // Create detached worktree under <dataDir>/worktrees/gate-<projectId>-<runId>
    // ----------------------------------------------------
    worktreeDir = join(deps.dataDir, "worktrees", `gate-${project.id}-${runId}`);
    activeRecord.worktreeDir = worktreeDir;

    mkdirSync(dirname(worktreeDir), { recursive: true });
    await gitCmd(["worktree", "add", "--detach", "--", worktreeDir, headSha], {
      cwd: repoPath,
    });
    deps.onWorktreeCreated?.(worktreeDir);

    // ----------------------------------------------------
    // CHECK 2: Dependencies
    // ----------------------------------------------------
    try {
      const pnpmLockPath = join(worktreeDir, "pnpm-lock.yaml");
      const npmLockPath = join(worktreeDir, "package-lock.json");
      const srcPkgJson = join(worktreeDir, "package.json");
      const srcWorkspace = join(worktreeDir, "pnpm-workspace.yaml");

      const pnpmLockCheck = checkRegularWorktreeFile(pnpmLockPath, worktreeDir, "pnpm-lock.yaml");
      const npmLockCheck = checkRegularWorktreeFile(npmLockPath, worktreeDir, "package-lock.json");
      const pkgJsonCheck = checkRegularWorktreeFile(srcPkgJson, worktreeDir, "package.json");
      const workspaceCheck = checkRegularWorktreeFile(srcWorkspace, worktreeDir, "pnpm-workspace.yaml");

      if (!pnpmLockCheck.ok) {
        checks.dependencies = { status: "error", detail: pnpmLockCheck.error };
      } else if (!npmLockCheck.ok) {
        checks.dependencies = { status: "error", detail: npmLockCheck.error };
      } else if (!pkgJsonCheck.ok) {
        checks.dependencies = { status: "error", detail: pkgJsonCheck.error };
      } else if (!workspaceCheck.ok) {
        checks.dependencies = { status: "error", detail: workspaceCheck.error };
      } else if (!pnpmLockCheck.exists && !npmLockCheck.exists) {
        checks.dependencies = {
          status: "not-applicable",
          detail: "No pnpm-lock.yaml or package-lock.json found",
        };
      } else {
        auditDir = join(deps.dataDir, "tmp", `audit-${runId}`);
        activeRecord.auditDir = auditDir;
        mkdirSync(auditDir, { recursive: true });

        // Point both at an empty config: empty file in that folder
        const emptyConfigPath = join(auditDir, "empty.npmrc");
        writeFileSync(emptyConfigPath, "");

        let disallowedAuditConfig = false;

        if (pkgJsonCheck.exists) {
          try {
            const rawContent = readFileSync(srcPkgJson, "utf8");
            const pkgRaw = JSON.parse(rawContent) as Record<string, unknown>;
            if (
              pkgRaw &&
              typeof pkgRaw === "object" &&
              "pnpm" in pkgRaw &&
              pkgRaw.pnpm &&
              typeof pkgRaw.pnpm === "object" &&
              "auditConfig" in (pkgRaw.pnpm as Record<string, unknown>) &&
              (pkgRaw.pnpm as Record<string, unknown>).auditConfig !== null &&
              (pkgRaw.pnpm as Record<string, unknown>).auditConfig !== undefined
            ) {
              disallowedAuditConfig = true;
            }
          } catch {
            checks.dependencies = {
              status: "error",
              detail: "package.json is not valid JSON",
            };
            disallowedAuditConfig = true;
          }
        }

        let parsedWorkspacePackages: string[] | null = null;
        if (!disallowedAuditConfig && workspaceCheck.exists) {
          try {
            const workspaceContent = readFileSync(srcWorkspace, "utf8");
            if (/^\s*(auditConfig|ignoreCves|ignoreGhsas)\s*:/m.test(workspaceContent)) {
              disallowedAuditConfig = true;
            } else {
              parsedWorkspacePackages = parsePnpmWorkspacePackages(workspaceContent);
              if (!parsedWorkspacePackages) {
                checks.dependencies = {
                  status: "error",
                  detail: "pnpm-workspace.yaml packages list could not be read unambiguously",
                };
                disallowedAuditConfig = true;
              }
            }
          } catch {
            checks.dependencies = {
              status: "error",
              detail: "pnpm-workspace.yaml is not readable",
            };
            disallowedAuditConfig = true;
          }
        }

        if (disallowedAuditConfig) {
          if (!checks.dependencies) {
            checks.dependencies = {
              status: "error",
              detail:
                "package.json pnpm.auditConfig is not allowed: the gate decides which advisories are accepted",
            };
          }
        } else {
          const hasPnpmLock = pnpmLockCheck.exists;
          if (hasPnpmLock) {
            copyFileSync(pnpmLockPath, join(auditDir, "pnpm-lock.yaml"));
          } else {
            copyFileSync(npmLockPath, join(auditDir, "package-lock.json"));
          }

          if (pkgJsonCheck.exists) {
            copyFileSync(srcPkgJson, join(auditDir, "package.json"));
          }

          if (workspaceCheck.exists && parsedWorkspacePackages) {
            const newWorkspaceContent =
              "packages:\n" +
              parsedWorkspacePackages.map((p) => `  - ${JSON.stringify(p)}\n`).join("");
            writeFileSync(join(auditDir, "pnpm-workspace.yaml"), newWorkspaceContent, "utf8");
          }

          const cmd = hasPnpmLock ? "pnpm" : "npm";
          const args = hasPnpmLock
            ? [
                "audit",
                "--json",
                "--registry=https://registry.npmjs.org/",
                "--audit-level=low",
                "--ignore-pnpmfile",
                `--userconfig=${emptyConfigPath}`,
              ]
            : [
                "audit",
                "--json",
                "--registry=https://registry.npmjs.org/",
                "--audit-level=low",
                "--include=dev",
                `--userconfig=${emptyConfigPath}`,
              ];
          const auditEnv = buildAuditEnv(process.env, emptyConfigPath);
          const runner = deps.auditRunner ?? defaultAuditRunner;

          const auditRes = await runner(
            cmd,
            args,
            {
              cwd: auditDir,
              env: auditEnv,
              timeoutMs: 5 * 60 * 1000,
            },
            (pid) => activeRecord.pids.add(pid),
          );

          if (activeRecord.aborted) {
            throw new Error("server stopped");
          }

          if (auditRes.timedOut) {
            checks.dependencies = {
              status: "error",
              detail: "Dependency audit timed out after 5 minutes",
            };
          } else if (!auditRes.stdout.trim()) {
            checks.dependencies = {
              status: "error",
              detail: redact(auditRes.stderr || "Audit command produced no output"),
            };
          } else {
            let parsed: unknown;
            try {
              parsed = JSON.parse(auditRes.stdout.trim());
            } catch {
              parsed = null;
            }

            if (parsed === null || typeof parsed !== "object") {
              checks.dependencies = {
                status: "error",
                detail: "Could not parse audit output as JSON",
              };
            } else {
              const parseResult = parseAuditJson(parsed);
              if (!parseResult.ok) {
                checks.dependencies = {
                  status: "error",
                  detail: redact(parseResult.reason),
                };
              } else {
                const { findings, total } = parseResult;
                const exitCode = auditRes.exitCode;

                if (findings.length === 0 && total === 0 && exitCode === 0) {
                  checks.dependencies = { status: "pass" };
                } else if (findings.length === 0 && total > 0) {
                  checks.dependencies = {
                    status: "error",
                    detail: `Audit reported ${total} vulnerability/ies in metadata but 0 findings could be parsed`,
                  };
                } else if (total === 0 && findings.length > 0) {
                  checks.dependencies = {
                    status: "error",
                    detail: `Audit reported 0 total vulnerabilities but ${findings.length} finding(s) were parsed`,
                  };
                } else if (findings.length === 0 && (exitCode === null || exitCode !== 0)) {
                  const errDetail = auditRes.stderr.trim()
                    ? redact(auditRes.stderr.trim())
                    : exitCode === null
                      ? "Audit command terminated without exit code"
                      : `Audit command failed with exit code ${exitCode}`;
                  checks.dependencies = {
                    status: "error",
                    detail: errDetail,
                  };
                } else if (findings.length > 0 && exitCode !== 0 && exitCode !== null) {
                  for (const rf of findings) {
                    const fp = `dependencies:${rf.package}:${rf.advisoryId}`;
                    reportedFindings.push({
                      check: "dependencies",
                      fingerprint: fp,
                      severity: rf.severity,
                      title: rf.title,
                      detail: rf.detail,
                      location: rf.location,
                      blocking: rf.blocking,
                    });
                  }
                  const depHits = reportedFindings.filter((f) => f.check === "dependencies");
                  checks.dependencies = {
                    status: "fail",
                    detail: `${depHits.length} advisory/ies found`,
                  };
                } else {
                  checks.dependencies = {
                    status: "error",
                    detail:
                      exitCode === null
                        ? "Audit command terminated without exit code"
                        : `Audit command exited with code 0 but found ${findings.length} advisory/ies`,
                  };
                }
              }
            }
          }
        }
      }
    } catch (err) {
      checks.dependencies = {
        status: "error",
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      if (auditDir) {
        try {
          rmSync(auditDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    // ----------------------------------------------------
    // CHECK 3: Saved Security Tests
    // ----------------------------------------------------
    if (sectestStillRunning) {
      checks.securityTests = {
        status: "error",
        detail: "A security test is still running; run the gate again when it ends",
      };
    } else if (sectestSyncError) {
      checks.securityTests = {
        status: "error",
        detail: `Failed to sync security test findings: ${sectestSyncError}`,
      };
    } else {
      try {
        const tests = db
        .select()
        .from(securityTests)
        .where(eq(securityTests.projectId, project.id))
        .all();

      if (tests.length === 0) {
        checks.securityTests = { status: "not-applicable" };
      } else {
        let anyTestFailed = false;
        const testRunner = deps.testRunner ?? runCheck;
        const proofReplayer = deps.replayProof ?? replayProofAgainstFreshInstance;

        for (const st of tests) {
          if (activeRecord.aborted) {
            throw new Error("server stopped");
          }
          const shortHead = headSha.slice(0, 8);

          if (st.kind === "proof") {
            const linkedFinding =
              st.sectestFindingId !== null
                ? db
                    .select()
                    .from(sectestFindings)
                    .where(eq(sectestFindings.id, st.sectestFindingId))
                    .get()
                : undefined;

            if (!linkedFinding || !linkedFinding.proofReplayable) {
              anyTestFailed = true;
              reportedFindings.push({
                check: "security-tests",
                fingerprint: `security-tests:${st.id}:failed`,
                severity: "critical",
                title: `Security test failed: ${st.name}`,
                detail: !linkedFinding
                  ? "Linked security test finding is missing; cannot verify proof."
                  : "Saved proof is not replayable automatically (needs login/redacted credentials); cannot verify automatically.",
                location: `${st.path} @ ${shortHead}`,
                blocking: true,
              });
              continue;
            }

            if (!st.proof || !Array.isArray(st.proof.requests) || st.proof.requests.length === 0 || !st.proof.matcher) {
              anyTestFailed = true;
              reportedFindings.push({
                check: "security-tests",
                fingerprint: `security-tests:${st.id}:failed`,
                severity: "critical",
                title: `Security test failed: ${st.name}`,
                detail: "Saved proof is missing or invalid.",
                location: `${st.path} @ ${shortHead}`,
                blocking: true,
              });
              continue;
            }

            const appConfig = db
              .select()
              .from(uatAppConfig)
              .where(eq(uatAppConfig.projectId, project.id))
              .get();

            if (!appConfig) {
              anyTestFailed = true;
              reportedFindings.push({
                check: "security-tests",
                fingerprint: `security-tests:${st.id}:failed`,
                severity: "critical",
                title: `Security test failed: ${st.name}`,
                detail: "UAT app start command is not configured; cannot replay saved security test proof.",
                location: `${st.path} @ ${shortHead}`,
                blocking: true,
              });
              continue;
            }

            try {
              const replayRes = await proofReplayer({
                dataDir: deps.dataDir,
                projectId: project.id,
                runId,
                ownerKey: `gate:${runId}`,
                repoPath,
                headSha,
                startCommand: appConfig.startCommand,
                requests: st.proof.requests,
                matcher: st.proof.matcher,
                execGit: gitCmd,
                shouldAbort: () => activeRecord.aborted,
              });

              if (activeRecord.aborted) {
                throw new Error("server stopped");
              }

              if (replayRes.aborted) {
                throw new Error(replayRes.reason || "Proof replay aborted");
              }

              if (replayRes.errored || replayRes.reproduced) {
                anyTestFailed = true;
                const detail = replayRes.errored
                  ? `Proof replay errored: ${replayRes.reason || "unknown error"}`
                  : `Vulnerability still reproduces (status ${replayRes.lastStatus ?? "unknown"}).`;
                reportedFindings.push({
                  check: "security-tests",
                  fingerprint: `security-tests:${st.id}:failed`,
                  severity: "critical",
                  title: `Security test failed: ${st.name}`,
                  detail: redact(detail),
                  location: `${st.path} @ ${shortHead}`,
                  blocking: true,
                });
              }
            } catch (err) {
              if (activeRecord.aborted) {
                throw new Error("server stopped", { cause: err });
              }
              anyTestFailed = true;
              const errMsg = err instanceof Error ? err.message : String(err);
              reportedFindings.push({
                check: "security-tests",
                fingerprint: `security-tests:${st.id}:failed`,
                severity: "critical",
                title: `Security test failed: ${st.name}`,
                detail: redact(`Proof replay errored: ${errMsg}`),
                location: `${st.path} @ ${shortHead}`,
                blocking: true,
              });
            }
            continue;
          }

          const filePath = join(worktreeDir, st.path);

          if (!existsSync(filePath)) {
            anyTestFailed = true;
            reportedFindings.push({
              check: "security-tests",
              fingerprint: `security-tests:${st.id}:tampered`,
              severity: "critical",
              title: `Security test tampered or missing: ${st.name}`,
              detail: `Test file '${st.path}' does not exist in release worktree.`,
              location: `${st.path} @ ${shortHead}`,
              blocking: true,
            });
            continue;
          }

          const fileContent = readFileSync(filePath);
          const currentHash = createHash("sha256").update(fileContent).digest("hex");
          if (currentHash !== st.sha256) {
            anyTestFailed = true;
            reportedFindings.push({
              check: "security-tests",
              fingerprint: `security-tests:${st.id}:tampered`,
              severity: "critical",
              title: `Security test tampered: ${st.name}`,
              detail: `Hash mismatch for '${st.path}'. Expected ${st.sha256}, got ${currentHash}.`,
              location: `${st.path} @ ${shortHead}`,
              blocking: true,
            });
            continue;
          }

          // Run command with /bin/sh -c
          const runRes = await testRunner(st.command, worktreeDir, {
            timeoutMs: 10 * 60 * 1000,
            onPid: (pid) => activeRecord.pids.add(pid),
          });

          if (activeRecord.aborted) {
            throw new Error("server stopped");
          }

          if (!runRes.ok || runRes.exitCode !== 0) {
            anyTestFailed = true;
            const outputTail = redact(runRes.output).slice(-4000);
            reportedFindings.push({
              check: "security-tests",
              fingerprint: `security-tests:${st.id}:failed`,
              severity: "critical",
              title: `Security test failed: ${st.name}`,
              detail: outputTail || `Command failed with exit code ${runRes.exitCode}`,
              location: `${st.path} @ ${shortHead}`,
              blocking: true,
            });
          }
        }

        if (anyTestFailed) {
          checks.securityTests = { status: "fail", detail: "One or more saved security tests failed or tampered" };
        } else {
          checks.securityTests = { status: "pass" };
        }
      }
    } catch (err) {
      checks.securityTests = {
        status: "error",
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    }
    }

    if (activeRecord.aborted) {
      throw new Error("server stopped");
    }

    // ----------------------------------------------------
    // CHECK 4: Checklist
    // ----------------------------------------------------
    try {
      const profileItems = shipChecklist(project.profile);
      const ticks = db
        .select()
        .from(shipChecklistTicks)
        .where(
          and(
            eq(shipChecklistTicks.projectId, project.id),
            eq(shipChecklistTicks.releaseVersion, releaseVersion),
          ),
        )
        .all();

      const tickedIds = new Set(ticks.map((t) => t.itemId));
      const allTicked =
        profileItems.length > 0 && profileItems.every((item) => tickedIds.has(item.id));

      if (allTicked) {
        checks.checklist = { status: "pass" };
      } else {
        checks.checklist = {
          status: "fail",
          detail: `${tickedIds.size} of ${profileItems.length} checklist items completed`,
        };
      }
    } catch (err) {
      checks.checklist = {
        status: "error",
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    }

    // ----------------------------------------------------
    // UPSERT FINDINGS
    // ----------------------------------------------------
    // Deduplicate reported findings by fingerprint
    const uniqueReportedMap = new Map<string, InternalFinding>();
    for (const f of reportedFindings) {
      if (!uniqueReportedMap.has(f.fingerprint)) {
        uniqueReportedMap.set(f.fingerprint, f);
      }
    }
    const uniqueReported = Array.from(uniqueReportedMap.values());

    for (const f of uniqueReported) {
      const existing = db
        .select()
        .from(gateFindings)
        .where(
          and(
            eq(gateFindings.projectId, project.id),
            eq(gateFindings.releaseVersion, releaseVersion),
            eq(gateFindings.fingerprint, f.fingerprint),
          ),
        )
        .get();

      if (existing) {
        // Keep outcome, reason, fix_task_id; update last_seen_run_id and reopen if resolved
        db.update(gateFindings)
          .set({
            lastSeenRunId: runId,
            state: "open",
            title: f.title,
            detail: f.detail,
            location: f.location,
            severity: f.severity,
            blocking: f.blocking,
          })
          .where(eq(gateFindings.id, existing.id))
          .run();
      } else {
        db.insert(gateFindings)
          .values({
            projectId: project.id,
            releaseVersion,
            check: f.check,
            fingerprint: f.fingerprint,
            severity: f.severity,
            title: f.title,
            detail: f.detail,
            location: f.location,
            blocking: f.blocking,
            state: "open",
            firstSeenRunId: runId,
            lastSeenRunId: runId,
          })
          .run();
      }
    }

    // Resolve findings for checks that finished pass or fail
    const reportedFps = new Set(uniqueReported.map((f) => f.fingerprint));
    const checkNames: Array<"secrets" | "dependencies" | "security-tests"> = [
      "secrets",
      "dependencies",
      "security-tests",
    ];

    for (const cName of checkNames) {
      const cStatus: GateCheckStatus | undefined =
        cName === "secrets"
          ? checks.secrets?.status
          : cName === "dependencies"
            ? checks.dependencies?.status
            : checks.securityTests?.status;

      if (cStatus === "pass" || cStatus === "fail") {
        const openCheckFindings = db
          .select()
          .from(gateFindings)
          .where(
            and(
              eq(gateFindings.projectId, project.id),
              eq(gateFindings.releaseVersion, releaseVersion),
              eq(gateFindings.check, cName),
              eq(gateFindings.state, "open"),
            ),
          )
          .all();

        for (const o of openCheckFindings) {
          if (cName === "security-tests" && o.sectestFindingId !== null) {
            continue;
          }
          if (!reportedFps.has(o.fingerprint)) {
            db.update(gateFindings)
              .set({ state: "resolved" })
              .where(eq(gateFindings.id, o.id))
              .run();
          }
        }
      }
    }
  } catch (err) {
    unhandledError = err instanceof Error ? err.message : String(err);
  } finally {
    // ----------------------------------------------------
    // Cleanup audit dir, worktree and finalize run row
    // ----------------------------------------------------
    if (auditDir && existsSync(auditDir)) {
      try {
        rmSync(auditDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    if (worktreeDir && existsSync(worktreeDir)) {
      try {
        await gitCmd(["worktree", "remove", "--force", worktreeDir], {
          cwd: repoPath,
        });
      } catch {
        // ignore
      }
      try {
        rmSync(worktreeDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    if (activeRecord.aborted && !unhandledError) {
      unhandledError = "server stopped";
    }

    const runStatus = unhandledError ? "error" : "done";
    db.update(gateRuns)
      .set({
        status: runStatus,
        checks,
        error: unhandledError,
        finishedAt: new Date().toISOString(),
      })
      .where(eq(gateRuns.id, runId))
      .run();

    activeRuns.delete(runId);
  }
}

/**
 * Returns true when a finding's linked fix task is missing (`fixTaskId` is null or
 * no matching task row exists) or has already reached `"done"`.
 */
export function isFixTaskFinishedOrMissing(
  fixTaskId: number | null,
  linkedTask: Pick<typeof tasks.$inferSelect, "status"> | null | undefined,
): boolean {
  if (fixTaskId === null || !linkedTask) {
    return true;
  }
  return linkedTask.status === "done";
}

/**
 * Returns true when a gate finding is linked to a confirmed high or critical
 * `sectest_findings` row and does not have `needsManualRetest` set.
 */
export function isConfirmedHighOrCriticalFinding(
  finding: Pick<typeof gateFindings.$inferSelect, "sectestFindingId" | "needsManualRetest">,
  linkedSectest: Pick<typeof sectestFindings.$inferSelect, "status" | "severity"> | null | undefined,
): boolean {
  if (finding.sectestFindingId === null || !linkedSectest) {
    return false;
  }
  return (
    linkedSectest.status === "confirmed" &&
    (linkedSectest.severity === "critical" || linkedSectest.severity === "high") &&
    !finding.needsManualRetest
  );
}

/**
 * DB-backed variant of `isConfirmedHighOrCriticalFinding` for single-finding checks.
 */
export function isGateFindingConfirmedHighOrCritical(
  db: Pick<DaedalusDb, "select">,
  finding: Pick<typeof gateFindings.$inferSelect, "sectestFindingId" | "needsManualRetest">,
): boolean {
  if (finding.sectestFindingId === null) {
    return false;
  }
  const linkedSectest = db
    .select({
      status: sectestFindings.status,
      severity: sectestFindings.severity,
    })
    .from(sectestFindings)
    .where(eq(sectestFindings.id, finding.sectestFindingId))
    .get();
  return isConfirmedHighOrCriticalFinding(finding, linkedSectest);
}

/**
 * Decide an outcome for a gate finding (SPEC#Gate findings, ADR 0020).
 */
export async function decideFinding(
  db: DaedalusDb,
  projectId: number,
  findingId: number,
  input: {
    outcome: string;
    reason?: string;
    checkCommand?: string;
  },
): Promise<{
  finding: typeof gateFindings.$inferSelect;
  task?: typeof tasks.$inferSelect;
}> {
  const finding = db
    .select()
    .from(gateFindings)
    .where(and(eq(gateFindings.id, findingId), eq(gateFindings.projectId, projectId)))
    .get();

  if (!finding) {
    throw new ReleaseGateError(`Finding ${findingId} not found in project ${projectId}.`, 404);
  }

  const shaping = db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  if (finding.releaseVersion !== shaping?.activeMilestoneVersion) {
    throw new ReleaseGateError("Only findings of the active release can be decided.", 409);
  }

  const outcome = input.outcome?.trim().toLowerCase();
  if (outcome !== "fix-task" && outcome !== "accept" && outcome !== "defer") {
    throw new ReleaseGateError("Outcome must be 'fix-task', 'accept', or 'defer'.", 400);
  }

  if (finding.blocking && (outcome === "accept" || outcome === "defer")) {
    throw new ReleaseGateError("Blocking findings accept only fix-task.", 400);
  }

  if ((outcome === "accept" || outcome === "defer") && isGateFindingConfirmedHighOrCritical(db, finding)) {
    throw new ReleaseGateError(
      "Confirmed high or critical security findings accept only fix-task.",
      400,
    );
  }

  const now = new Date().toISOString();

  if (outcome === "accept" || outcome === "defer") {
    const reason = (input.reason ?? "").trim();
    if (reason.length < 10) {
      throw new ReleaseGateError("Reason must be at least 10 characters.", 400);
    }

    db.update(gateFindings)
      .set({
        outcome,
        reason: redact(reason),
        decidedAt: now,
      })
      .where(eq(gateFindings.id, finding.id))
      .run();

    const updated = db
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, finding.id))
      .get()!;

    return { finding: updated };
  }

  // outcome === "fix-task"
  const existingFixTask =
    finding.fixTaskId !== null
      ? db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, finding.fixTaskId)).get()
      : undefined;
  if (!isFixTaskFinishedOrMissing(finding.fixTaskId, existingFixTask)) {
    throw new ReleaseGateError("Finding already has a fix task.", 409);
  }

  const checkCommand = (input.checkCommand ?? "").trim();
  if (checkCommand.length === 0 || checkCommand.length > 500) {
    throw new ReleaseGateError("checkCommand must be non-empty and at most 500 characters.", 400);
  }

  // Allocate next free FIX-<n> code in project
  const existingTasks = db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .all();

  const usedNums = new Set<number>();
  for (const t of existingTasks) {
    const m = /^FIX-(\d+)$/i.exec(t.code);
    if (m) {
      usedNums.add(parseInt(m[1]!, 10));
    }
  }

  let nextN = 1;
  while (usedNums.has(nextN)) {
    nextN++;
  }
  const taskCode = `FIX-${nextN}`;

  const rawTitle = `Fix: ${finding.title}`;
  const taskTitle = rawTitle.length > 120 ? rawTitle.slice(0, 120) : rawTitle;

  const descLines = [
    `Finding: ${finding.title}`,
    `Check: ${finding.check}`,
    `Severity: ${finding.severity}`,
    `Location: ${finding.location || "unknown"}`,
    `Detail: ${finding.detail || ""}`,
  ];
  const taskDescription = redact(descLines.join("\n"));

  const activeMilestone = shaping.activeMilestoneCode ?? shaping.activeMilestoneVersion ?? "M1";

  const [newTask] = db
    .insert(tasks)
    .values({
      projectId,
      code: taskCode,
      title: taskTitle,
      tag: "claude",
      description: taskDescription,
      checkCommand,
      milestoneCode: activeMilestone,
      status: "queued",
      frozenAt: now,
      createdAt: now,
    })
    .returning()
    .all();

  db.update(gateFindings)
    .set({
      outcome: "fix-task",
      fixTaskId: newTask!.id,
      decidedAt: now,
    })
    .where(eq(gateFindings.id, finding.id))
    .run();

  const updatedFinding = db
    .select()
    .from(gateFindings)
    .where(eq(gateFindings.id, finding.id))
    .get()!;

  return { finding: updatedFinding, task: newTask };
}

/**
 * Toggle or set a ship checklist item (SPEC#Profiles, ADR 0020).
 */
export async function setChecklistItem(
  db: DaedalusDb,
  projectId: number,
  itemId: string,
  ticked: boolean,
): Promise<{ itemId: string; ticked: boolean }> {
  const project = db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();

  if (!project) {
    throw new ReleaseGateError(`Project ${projectId} not found.`, 404);
  }

  const allowedItems = shipChecklist(project.profile);
  const item = allowedItems.find((i) => i.id === itemId);
  if (!item) {
    throw new ReleaseGateError(`Unknown checklist item id '${itemId}'.`, 400);
  }

  const shaping = db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  const releaseVersion = shaping?.activeMilestoneVersion;
  if (!releaseVersion) {
    throw new ReleaseGateError("No active release version for this project.", 409);
  }

  if (ticked) {
    const existing = db
      .select()
      .from(shipChecklistTicks)
      .where(
        and(
          eq(shipChecklistTicks.projectId, projectId),
          eq(shipChecklistTicks.releaseVersion, releaseVersion),
          eq(shipChecklistTicks.itemId, itemId),
        ),
      )
      .get();

    if (!existing) {
      db.insert(shipChecklistTicks)
        .values({
          projectId,
          releaseVersion,
          itemId,
          tickedAt: new Date().toISOString(),
        })
        .run();
    }
  } else {
    db.delete(shipChecklistTicks)
      .where(
        and(
          eq(shipChecklistTicks.projectId, projectId),
          eq(shipChecklistTicks.releaseVersion, releaseVersion),
          eq(shipChecklistTicks.itemId, itemId),
        ),
      )
      .run();
  }

  return { itemId, ticked };
}

/**
 * Server startup recovery: mark any 'running' gate runs as error ("server restarted").
 */
export function recoverGateRunsOnStartup(db: DaedalusDb): void {
  const runningRuns = db
    .select()
    .from(gateRuns)
    .where(eq(gateRuns.status, "running"))
    .all();

  const now = new Date().toISOString();
  for (const r of runningRuns) {
    db.update(gateRuns)
      .set({
        status: "error",
        error: "server restarted",
        finishedAt: now,
      })
      .where(eq(gateRuns.id, r.id))
      .run();
  }
}

/**
 * Server shutdown cleanup: stop child processes, remove gate worktrees, mark running as error ("server stopped").
 */
export async function stopAllGateRuns(db: DaedalusDb, dataDir: string): Promise<void> {
  for (const [, rec] of activeRuns) {
    rec.killAll();
  }
  await stopTrackedInstances((inst) => Boolean(inst.ownerKey?.startsWith("gate:")));
  for (const [, rec] of activeRuns) {
    if (rec.auditDir && existsSync(rec.auditDir)) {
      try {
        rmSync(rec.auditDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    if (rec.worktreeDir && existsSync(rec.worktreeDir)) {
      try {
        await execGit(["worktree", "remove", "--force", rec.worktreeDir], {
          cwd: rec.repoPath,
        });
      } catch {
        // ignore
      }
      try {
        rmSync(rec.worktreeDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
  activeRuns.clear();

  const runningRuns = db
    .select()
    .from(gateRuns)
    .where(eq(gateRuns.status, "running"))
    .all();

  const now = new Date().toISOString();
  for (const r of runningRuns) {
    const auditPath = join(dataDir, "tmp", `audit-${r.id}`);
    if (existsSync(auditPath)) {
      try {
        rmSync(auditPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    const worktreePath = join(dataDir, "worktrees", `gate-${r.projectId}-${r.id}`);
    if (existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    db.update(gateRuns)
      .set({
        status: "error",
        error: "server stopped",
        finishedAt: now,
      })
      .where(eq(gateRuns.id, r.id))
      .run();
  }
}
