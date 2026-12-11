/**
 * Accept and Ship (T6.8, SPEC#Pipeline, SPEC#Release gate, SPEC#Profiles, ADR 0027).
 *
 * Security-sensitive: the only code in Daedalus that merges into the default branch or pushes
 * to a remote. All preconditions are checked before any write; pushes always go to the
 * recorded `projects.gitRemote` URL (never `origin`), never force-push, refuse if
 * `remote.origin.url` or any `remote.origin.pushurl` changed since import, and redact + cap
 * all remote output.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import type { DaedalusDb } from "@daedalus/db";
import { projects, releases, shapingState } from "@daedalus/db";
import { rulesFor } from "@daedalus/core/profiles";
import {
  addWorktreeForBranch,
  createAnnotatedTag,
  deleteRef,
  execGit,
  fetchRefTo,
  GitError,
  isAncestor,
  localTagExists,
  mergeCommitNoFf,
  PUSH_TIMEOUT_MS,
  pushRefs,
  remoteTagExists,
  remoteUrls,
  removeWorktree,
  statusPorcelain,
  stripUserInfo,
  verifyAnnotatedTag,
  worktreeForBranch,
  type MergeResult,
  type PushRefsOptions,
  type PushRefsResult,
  type RemoteUrlsResult,
} from "@daedalus/git";
import { makeRedactor } from "@daedalus/providers";
import { getReleaseGate, type ReleaseGateStatus } from "./release-gate.js";

const SHA_40_LOWER_RE = /^[0-9a-f]{40}$/;
const MAX_REMOTE_OUTPUT_CHARS = 16 * 1024;
const MAX_ERROR_CHARS = 2048;

export class ShipError extends Error {
  override name = "ShipError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type ShipGitOps = {
  execGit?: typeof execGit;
  remoteUrls?: (dir: string, name?: string) => Promise<RemoteUrlsResult>;
  localTagExists?: (dir: string, tag: string) => Promise<boolean>;
  remoteTagExists?: (dir: string, url: string, tag: string) => Promise<boolean>;
  fetchRefTo?: (dir: string, url: string, remoteRef: string, localRef: string) => Promise<void>;
  deleteRef?: (dir: string, ref: string) => Promise<void>;
  isAncestor?: (dir: string, a: string, b: string) => Promise<boolean>;
  worktreeForBranch?: (repoDir: string, branch: string) => Promise<string | null>;
  statusPorcelain?: (dir: string) => Promise<string[]>;
  addWorktreeForBranch?: (repoDir: string, worktreeDir: string, branch: string) => Promise<void>;
  removeWorktree?: (repoDir: string, worktreeDir: string) => Promise<void>;
  mergeCommitNoFf?: (dir: string, sha: string, message: string) => Promise<MergeResult>;
  createAnnotatedTag?: (dir: string, tag: string, sha: string, message: string) => Promise<void>;
  verifyAnnotatedTag?: (dir: string, tag: string, expectedSha: string) => Promise<void>;
  pushRefs?: (
    dir: string,
    url: string,
    refspecs: string[],
    options?: PushRefsOptions,
  ) => Promise<PushRefsResult>;
};

export type ShipDeps = {
  db: DaedalusDb;
  dataDir: string;
  gitOps?: ShipGitOps;
  execGit?: typeof execGit;
  now?: () => string;
  tmpRoot?: string;
};

export type ReleaseShipPlan = {
  profile: string;
  gitHost: string | null;
  expectedHost: "github" | "gitlab";
  targetUrl: string | null;
  defaultBranch: string;
  releaseBranch: string | null;
  tagName: string | null;
  canShipToRemote: boolean;
  canShipLocalOnly: boolean;
  mode: "push-merge-tag" | "gitlab-mr" | "local-only" | "unavailable";
  summary: string;
};

export type ReleaseShipState = {
  projectId: number;
  profile: string;
  activeVersion: string | null;
  activeBranch: string | null;
  headSha: string | null;
  gateStatus: ReleaseGateStatus;
  blockedReason?: string;
  release: typeof releases.$inferSelect | null;
  headMovedSinceAccept: boolean;
  canAccept: boolean;
  canShip: boolean;
  canRetryPush: boolean;
  plan: ReleaseShipPlan;
  history: Array<typeof releases.$inferSelect>;
};

function sanitizeRemoteOutput(raw: string): string {
  const redactor = makeRedactor(process.env);
  const cleaned = redactor(stripUserInfo(raw).trim());
  if (cleaned.length <= MAX_REMOTE_OUTPUT_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_REMOTE_OUTPUT_CHARS - 20)}\n...[truncated]`;
}

function sanitizeErrorMessage(raw: string): string {
  const redactor = makeRedactor(process.env);
  const cleaned = redactor(stripUserInfo(raw).trim());
  if (cleaned.length <= MAX_ERROR_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_ERROR_CHARS - 15)}...[truncated]`;
}

function extractHostname(remoteUrl: string): string | null {
  if (!remoteUrl) return null;
  try {
    if (remoteUrl.includes("://")) {
      const host = new URL(remoteUrl).hostname.toLowerCase();
      return host || null;
    }
    const match = /^(?:[^@\s]+@)?([^:/\s]+):/.exec(remoteUrl);
    return match?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * Extracts a GitLab merge request URL from remote push output ONLY when it uses `https:`
 * and its hostname strictly equals the recorded remote's hostname (ADR 0027).
 */
export function extractMergeRequestUrl(
  output: string,
  recordedRemoteUrl: string,
): string | null {
  const expectedHost = extractHostname(recordedRemoteUrl);
  if (!expectedHost || !output) return null;

  const matches = output.match(/https:\/\/[^\s"'<>()]+/g);
  if (!matches) return null;

  const candidates: string[] = [];
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;:)\]]+$/, "");
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password) continue;
      if (parsed.hostname.toLowerCase() !== expectedHost) continue;
      candidates.push(parsed.toString());
    } catch {
      // ignore malformed URL
    }
  }

  if (candidates.length === 0) return null;
  return (
    candidates.find((u) => /\/-\/merge_requests\/\d+/.test(u)) ??
    candidates.find((u) => /\/-\/merge_requests\//.test(u)) ??
    candidates[0] ??
    null
  );
}

function formatGitPushFailure(err: unknown): { output: string | null; error: string } {
  if (err instanceof GitError) {
    const parts = [err.stdout, err.stderr].filter((s) => s && s.trim().length > 0);
    const rawOut = parts.length > 0 ? parts.join("\n") : err.message;
    return {
      output: rawOut ? sanitizeRemoteOutput(rawOut) : null,
      error: sanitizeErrorMessage(err.message || "Push to remote failed."),
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    output: msg ? sanitizeRemoteOutput(msg) : null,
    error: sanitizeErrorMessage(msg || "Push to remote failed."),
  };
}

function closeActiveMilestoneInTx(
  tx: Parameters<Parameters<DaedalusDb["transaction"]>[0]>[0],
  projectId: number,
): void {
  tx.update(shapingState)
    .set({
      activeMilestoneVersion: null,
      activeMilestoneCode: null,
      activeMilestoneBranch: null,
      activeMilestoneStartedAt: null,
      activeMilestoneFrozen: false,
      activeMilestoneVerifyStartedAt: null,
    })
    .where(eq(shapingState.projectId, projectId))
    .run();
}

function buildShipPlan(
  project: typeof projects.$inferSelect,
  version: string | null,
  releaseBranch: string | null,
): ReleaseShipPlan {
  const rules = rulesFor(project.profile);
  const expectedHost = rules.gitHost;
  const targetUrl = project.gitRemote ? stripUserInfo(project.gitRemote.trim()) : null;
  const defaultBranch = project.defaultBranch || "main";
  const tagName = project.profile === "work" ? null : version;
  const canShipLocalOnly = project.profile !== "work" && !targetUrl;
  const canShipToRemote = Boolean(targetUrl) && project.gitHost === expectedHost;

  let mode: ReleaseShipPlan["mode"];
  let summary: string;

  if (project.profile === "work") {
    if (canShipToRemote && targetUrl) {
      mode = "gitlab-mr";
      summary = `Push accepted commit as ${releaseBranch ?? `daedalus/release-${version ?? "<version>"}`} to ${targetUrl} and open a GitLab merge request targeting ${defaultBranch} (no local merge or tag).`;
    } else {
      mode = "unavailable";
      summary = targetUrl
        ? `Work projects require a GitLab remote (recorded host is ${project.gitHost ?? "unknown"}).`
        : "Work projects require a recorded GitLab remote; local-only ship is not allowed.";
    }
  } else if (canShipToRemote && targetUrl) {
    mode = "push-merge-tag";
    summary = `Merge accepted commit (--no-ff) into ${defaultBranch}, create annotated tag ${tagName ?? "<version>"}, and atomically push both to ${targetUrl}.`;
  } else if (!targetUrl) {
    mode = "local-only";
    summary = `No remote recorded. Merge accepted commit (--no-ff) into ${defaultBranch} and create annotated tag ${tagName ?? "<version>"} locally (no push).`;
  } else {
    mode = "unavailable";
    summary = `${rules.label} projects require a GitHub remote (recorded host is ${project.gitHost ?? "unknown"}).`;
  }

  return {
    profile: project.profile,
    gitHost: project.gitHost,
    expectedHost,
    targetUrl,
    defaultBranch,
    releaseBranch,
    tagName,
    canShipToRemote,
    canShipLocalOnly,
    mode,
    summary,
  };
}

/**
 * Inspect release acceptance / ship status and profile ship plan for a project (T6.8).
 */
export async function getReleaseState(
  deps: ShipDeps,
  projectId: number,
): Promise<ReleaseShipState> {
  const project = deps.db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) {
    throw new ShipError(`Project ${projectId} not found.`, 404);
  }

  const gate = await getReleaseGate(deps.db, project, {
    dataDir: deps.dataDir,
    execGit: deps.gitOps?.execGit ?? deps.execGit,
  });

  const history = deps.db
    .select()
    .from(releases)
    .where(eq(releases.projectId, projectId))
    .orderBy(desc(releases.id))
    .all();

  const currentRelease = gate.version
    ? (history.find((r) => r.version === gate.version) ?? null)
    : (history[0] ?? null);

  const headMovedSinceAccept = Boolean(
    currentRelease &&
      currentRelease.status === "accepted" &&
      gate.version === currentRelease.version &&
      (!gate.headSha || gate.headSha !== currentRelease.acceptedHeadSha),
  );

  const canAccept = Boolean(
    gate.version &&
      gate.branch &&
      gate.status === "pass" &&
      gate.headSha &&
      (!currentRelease || (currentRelease.status === "accepted" && headMovedSinceAccept)),
  );

  const canShip = Boolean(
    gate.version &&
      gate.branch &&
      currentRelease &&
      currentRelease.status === "accepted" &&
      !headMovedSinceAccept &&
      gate.status === "pass",
  );

  const canRetryPush = Boolean(currentRelease && currentRelease.status === "push-failed");

  const plan = buildShipPlan(
    project,
    gate.version ?? currentRelease?.version ?? null,
    gate.branch ?? (currentRelease ? `daedalus/release-${currentRelease.version}` : null),
  );

  return {
    projectId,
    profile: project.profile,
    activeVersion: gate.version,
    activeBranch: gate.branch,
    headSha: gate.headSha ?? null,
    gateStatus: gate.status,
    ...(gate.blockedReason ? { blockedReason: gate.blockedReason } : {}),
    release: currentRelease,
    headMovedSinceAccept,
    canAccept,
    canShip,
    canRetryPush,
    plan,
    history,
  };
}

/**
 * Accept a release at an exact release branch commit SHA (ADR 0027).
 * Refuses unless `getReleaseGate` is `pass` on that exact SHA right now.
 */
export async function acceptRelease(
  deps: ShipDeps,
  projectId: number,
  input: { headSha: string },
): Promise<typeof releases.$inferSelect> {
  if (typeof input?.headSha !== "string" || !SHA_40_LOWER_RE.test(input.headSha)) {
    throw new ShipError("headSha must be a 40-character lowercase hex commit SHA.", 400);
  }
  const requestedHeadSha = input.headSha;

  const project = deps.db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) {
    throw new ShipError(`Project ${projectId} not found.`, 404);
  }

  const gate = await getReleaseGate(deps.db, project, {
    dataDir: deps.dataDir,
    execGit: deps.gitOps?.execGit ?? deps.execGit,
  });

  if (!gate.version || !gate.branch) {
    throw new ShipError("No active release milestone to accept.", 409);
  }

  if (gate.status !== "pass") {
    throw new ShipError(
      gate.blockedReason || `Release gate is not passing (status: ${gate.status}).`,
      409,
    );
  }

  if (!gate.headSha || gate.headSha !== requestedHeadSha) {
    throw new ShipError(
      "Release branch head moved since you loaded the gate; reload and re-run checks.",
      409,
    );
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();
  const milestoneCode = shaping?.activeMilestoneCode ?? null;
  const nowIso = (deps.now ?? (() => new Date().toISOString()))();
  const version = gate.version;

  return deps.db.transaction((tx) => {
    const existing = tx
      .select()
      .from(releases)
      .where(and(eq(releases.projectId, projectId), eq(releases.version, version)))
      .get();

    if (!existing) {
      const [inserted] = tx
        .insert(releases)
        .values({
          projectId,
          version,
          milestoneCode,
          status: "accepted",
          acceptedAt: nowIso,
          acceptedHeadSha: requestedHeadSha,
        })
        .returning()
        .all();
      return inserted!;
    }

    if (existing.status !== "accepted") {
      throw new ShipError(
        `Release ${version} is already ${existing.status} and cannot be accepted again.`,
        409,
      );
    }

    if (existing.acceptedHeadSha === requestedHeadSha) {
      throw new ShipError(
        `Release ${version} is already accepted on commit ${requestedHeadSha.slice(0, 8)}.`,
        409,
      );
    }

    const [updated] = tx
      .update(releases)
      .set({
        acceptedHeadSha: requestedHeadSha,
        acceptedAt: nowIso,
        milestoneCode,
      })
      .where(eq(releases.id, existing.id))
      .returning()
      .all();
    return updated!;
  });
}

function assertOriginMatchesRecorded(
  remotes: RemoteUrlsResult,
  recordedUrl: string,
): void {
  if (
    remotes.urls.length !== 1 ||
    remotes.urls[0] !== recordedUrl ||
    remotes.pushUrls.some((u) => u !== recordedUrl)
  ) {
    throw new ShipError("The repo's origin was changed since import", 409);
  }
}

async function assertVerifiedAnnotatedTag(
  verifyFn: (dir: string, tag: string, expectedSha: string) => Promise<void>,
  repoPath: string,
  tagName: string,
  mergeSha: string,
): Promise<void> {
  try {
    await verifyFn(repoPath, tagName, mergeSha);
  } catch (err) {
    const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    throw new ShipError(message || `Tag '${tagName}' failed verification.`, 409);
  }
}

async function verifyTagOrMarkPushFailed(
  deps: ShipDeps,
  verifyFn: (dir: string, tag: string, expectedSha: string) => Promise<void>,
  repoPath: string,
  releaseId: number,
  tagName: string,
  mergeSha: string,
  targetUrl: string,
): Promise<void> {
  try {
    await assertVerifiedAnnotatedTag(verifyFn, repoPath, tagName, mergeSha);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.db
      .update(releases)
      .set({
        status: "push-failed",
        mergeSha,
        tagName,
        pushTargetUrl: stripUserInfo(targetUrl),
        error: sanitizeErrorMessage(message),
      })
      .where(eq(releases.id, releaseId))
      .run();
    throw err;
  }
}

/**
 * Ship an accepted release (ADR 0027).
 * All preconditions are verified before any git or DB write occurs.
 */
export async function shipRelease(
  deps: ShipDeps,
  projectId: number,
  options?: { localOnly?: boolean },
): Promise<typeof releases.$inferSelect> {
  if (options?.localOnly !== undefined && typeof options.localOnly !== "boolean") {
    throw new ShipError("localOnly must be a boolean.", 400);
  }
  const isLocalOnly = Boolean(options?.localOnly);

  const project = deps.db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) {
    throw new ShipError(`Project ${projectId} not found.`, 404);
  }

  // Fails closed with ProfileRuleError (403) if profile is unknown.
  const rules = rulesFor(project.profile);

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  if (
    !shaping?.activeMilestoneVersion ||
    !shaping.activeMilestoneBranch ||
    !shaping.activeMilestoneFrozen
  ) {
    throw new ShipError("No active release milestone to ship.", 409);
  }

  const version = shaping.activeMilestoneVersion;
  const releaseRow = deps.db
    .select()
    .from(releases)
    .where(and(eq(releases.projectId, projectId), eq(releases.version, version)))
    .get();

  if (!releaseRow) {
    throw new ShipError(`Release ${version} has not been accepted yet.`, 409);
  }
  if (releaseRow.status !== "accepted") {
    throw new ShipError(
      `Release ${version} has status '${releaseRow.status}', expected 'accepted'.`,
      409,
    );
  }
  if (!SHA_40_LOWER_RE.test(releaseRow.acceptedHeadSha)) {
    throw new ShipError("Accepted release head SHA is invalid.", 409);
  }

  const gitExec = deps.gitOps?.execGit ?? deps.execGit ?? execGit;
  const gitRemoteUrls = deps.gitOps?.remoteUrls ?? remoteUrls;
  const gitLocalTagExists = deps.gitOps?.localTagExists ?? localTagExists;
  const gitRemoteTagExists = deps.gitOps?.remoteTagExists ?? remoteTagExists;
  const gitFetchRefTo = deps.gitOps?.fetchRefTo ?? fetchRefTo;
  const gitDeleteRef = deps.gitOps?.deleteRef ?? deleteRef;
  const gitIsAncestor = deps.gitOps?.isAncestor ?? isAncestor;
  const gitWorktreeForBranch = deps.gitOps?.worktreeForBranch ?? worktreeForBranch;
  const gitStatusPorcelain = deps.gitOps?.statusPorcelain ?? statusPorcelain;
  const gitAddWorktreeForBranch = deps.gitOps?.addWorktreeForBranch ?? addWorktreeForBranch;
  const gitRemoveWorktree = deps.gitOps?.removeWorktree ?? removeWorktree;
  const gitMergeCommitNoFf = deps.gitOps?.mergeCommitNoFf ?? mergeCommitNoFf;
  const gitCreateAnnotatedTag = deps.gitOps?.createAnnotatedTag ?? createAnnotatedTag;
  const gitVerifyAnnotatedTag = deps.gitOps?.verifyAnnotatedTag ?? verifyAnnotatedTag;
  const gitPushRefs = deps.gitOps?.pushRefs ?? pushRefs;

  // Check 1: release branch head still equals accepted SHA, and getReleaseGate still passes on it.
  const gate = await getReleaseGate(deps.db, project, {
    dataDir: deps.dataDir,
    execGit: gitExec,
  });

  if (!gate.headSha || gate.headSha !== releaseRow.acceptedHeadSha) {
    throw new ShipError(
      "Release branch head moved after acceptance; accept the new head before shipping.",
      409,
    );
  }
  if (gate.status !== "pass") {
    throw new ShipError(
      gate.blockedReason || `Release gate is no longer passing (status: ${gate.status}).`,
      409,
    );
  }

  // Check 2: remote, origin integrity, host vs profile, and localOnly rules.
  if (project.profile === "work" && isLocalOnly) {
    throw new ShipError(
      "Work projects cannot ship local-only; they must be handed off to GitLab.",
      409,
    );
  }

  const targetUrl = project.gitRemote ? stripUserInfo(project.gitRemote.trim()) : null;
  if (!targetUrl) {
    if (project.profile === "work") {
      throw new ShipError("Work project has no recorded GitLab remote.", 409);
    }
    if (!isLocalOnly) {
      throw new ShipError(
        "Project has no recorded remote. Choose local-only to merge and tag locally.",
        409,
      );
    }
  } else {
    if (isLocalOnly) {
      throw new ShipError("This project has a recorded remote; ship pushes to it.", 409);
    }
    if (project.gitHost !== rules.gitHost) {
      throw new ShipError(
        `${rules.label} projects require git host '${rules.gitHost}', got '${project.gitHost ?? "none"}'.`,
        409,
      );
    }
    const remotes = await gitRemoteUrls(project.localPath, "origin");
    assertOriginMatchesRecorded(remotes, targetUrl);
  }

  const defaultBranch = project.defaultBranch || "main";
  const tagName = version;

  // Check 3: tag <version> must not exist locally or on the remote.
  if (await gitLocalTagExists(project.localPath, tagName)) {
    throw new ShipError(`Tag '${tagName}' already exists locally.`, 409);
  }
  if (!isLocalOnly && targetUrl) {
    if (await gitRemoteTagExists(project.localPath, targetUrl, tagName)) {
      throw new ShipError(`Tag '${tagName}' already exists on the remote.`, 409);
    }
  }

  // Check 4: Personal / Client remote freshness check.
  if (project.profile !== "work" && !isLocalOnly && targetUrl) {
    const tempRef = `refs/daedalus/ship/${tagName}`;
    try {
      await gitFetchRefTo(project.localPath, targetUrl, `refs/heads/${defaultBranch}`, tempRef);
      const contained = await gitIsAncestor(
        project.localPath,
        tempRef,
        `refs/heads/${defaultBranch}`,
      );
      if (!contained) {
        throw new ShipError(
          "The remote default branch has commits you don't have; pull first.",
          409,
        );
      }
    } catch (err) {
      if (err instanceof ShipError) throw err;
      throw new ShipError(
        sanitizeErrorMessage(
          `Could not verify remote default branch '${defaultBranch}': ${err instanceof Error ? err.message : String(err)}`,
        ),
        409,
      );
    } finally {
      await gitDeleteRef(project.localPath, tempRef).catch(() => undefined);
    }
  }

  // Check 5 (Personal / Client): if default branch is checked out, refuse if dirty before writing anything.
  let checkedOutDir: string | null = null;
  if (project.profile !== "work") {
    checkedOutDir = await gitWorktreeForBranch(project.localPath, defaultBranch);
    if (checkedOutDir) {
      const changed = (await gitStatusPorcelain(checkedOutDir)).filter(
        (l) => !l.startsWith("??"),
      );
      if (changed.length > 0) {
        throw new ShipError(
          `${defaultBranch} has uncommitted changes in ${checkedOutDir}. Commit or stash them first.`,
          409,
        );
      }
    }
  }

  // All checks passed. Acquire the single-project `shipping` lock atomically.
  const pushTargetForRow = !isLocalOnly && targetUrl ? stripUserInfo(targetUrl) : null;
  try {
    deps.db.transaction((tx) => {
      const current = tx
        .select()
        .from(releases)
        .where(eq(releases.id, releaseRow.id))
        .get();
      if (!current || current.status !== "accepted") {
        throw new ShipError("Release is no longer in 'accepted' state.", 409);
      }
      if (current.acceptedHeadSha !== releaseRow.acceptedHeadSha) {
        throw new ShipError("Release acceptance changed; reload and try again.", 409);
      }
      tx.update(releases)
        .set({
          status: "shipping",
          pushTargetUrl: pushTargetForRow,
          error: null,
        })
        .where(eq(releases.id, releaseRow.id))
        .run();
    });
  } catch (err: unknown) {
    if (err instanceof ShipError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("UNIQUE constraint failed") ||
      (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      throw new ShipError("A ship operation is already in progress for this project.", 409);
    }
    throw err;
  }

  const nowFn = deps.now ?? (() => new Date().toISOString());

  // Work ship (GitLab merge request): no local merge, no tag.
  if (project.profile === "work") {
    const releaseBranchName = `daedalus/release-${version}`;
    const refspec = `${releaseRow.acceptedHeadSha}:refs/heads/${releaseBranchName}`;
    const pushOptions = [
      "merge_request.create",
      `merge_request.target=${defaultBranch}`,
      `merge_request.title=Release ${version}`,
    ];
    try {
      const pushRes = await gitPushRefs(project.localPath, targetUrl!, [refspec], {
        atomic: false,
        pushOptions,
        timeoutMs: PUSH_TIMEOUT_MS,
      });
      const rawOut = [pushRes.stdout, pushRes.stderr].filter((s) => s.trim().length > 0).join("\n");
      const remoteOutput = rawOut ? sanitizeRemoteOutput(rawOut) : null;
      const mergeRequestUrl = extractMergeRequestUrl(remoteOutput ?? "", targetUrl!);
      const nowIso = nowFn();

      return deps.db.transaction((tx) => {
        const [updated] = tx
          .update(releases)
          .set({
            status: "handed-off",
            mergeSha: null,
            tagName: null,
            pushTargetUrl: stripUserInfo(targetUrl!),
            remoteOutput,
            mergeRequestUrl,
            error: null,
            shippedAt: nowIso,
          })
          .where(eq(releases.id, releaseRow.id))
          .returning()
          .all();
        closeActiveMilestoneInTx(tx, projectId);
        return updated!;
      });
    } catch (err) {
      const { output, error } = formatGitPushFailure(err);
      const [failedRow] = deps.db
        .update(releases)
        .set({
          status: "push-failed",
          pushTargetUrl: stripUserInfo(targetUrl!),
          remoteOutput: output,
          error,
        })
        .where(eq(releases.id, releaseRow.id))
        .returning()
        .all();
      return failedRow!;
    }
  }

  // Personal / Client ship: merge accepted SHA --no-ff, create annotated tag, then push atomically (unless localOnly).
  let tempWorktree: string | null = null;
  let mergeSha: string;
  try {
    let workDir: string;
    if (checkedOutDir) {
      workDir = checkedOutDir;
    } else {
      tempWorktree = join(mkdtempSync(join(deps.tmpRoot ?? tmpdir(), "daedalus-ship-")), "wt");
      await gitAddWorktreeForBranch(project.localPath, tempWorktree, defaultBranch);
      workDir = tempWorktree;
    }

    let mergeResult: MergeResult;
    try {
      mergeResult = await gitMergeCommitNoFf(
        workDir,
        releaseRow.acceptedHeadSha,
        `Release ${version}`,
      );
    } catch (err) {
      const detail = err instanceof GitError ? err.message.split("\n").slice(0, 6).join("\n") : "";
      throw new ShipError(`git refused the merge, nothing was changed.\n${detail}`.trim(), 409);
    }

    if (!mergeResult.ok) {
      throw new ShipError(
        `Release conflicts with ${defaultBranch} in: ${mergeResult.conflicts.join(", ")}. The merge was cancelled.`,
        409,
      );
    }

    mergeSha = mergeResult.sha;
  } catch (err) {
    // Merge did not succeed: restore row back to accepted so the owner can fix and retry.
    deps.db
      .update(releases)
      .set({ status: "accepted", error: null })
      .where(eq(releases.id, releaseRow.id))
      .run();
    throw err;
  } finally {
    if (tempWorktree) {
      await gitRemoveWorktree(project.localPath, tempWorktree).catch(() => undefined);
      rmSync(dirname(tempWorktree), { recursive: true, force: true });
    }
  }

  // Record mergeSha immediately so crash recovery knows the merge landed.
  deps.db
    .update(releases)
    .set({ mergeSha })
    .where(eq(releases.id, releaseRow.id))
    .run();

  try {
    await gitCreateAnnotatedTag(project.localPath, tagName, mergeSha, `Release ${tagName}`);
    deps.db
      .update(releases)
      .set({ tagName })
      .where(eq(releases.id, releaseRow.id))
      .run();
  } catch (err) {
    const { output, error } = formatGitPushFailure(err);
    const [failedRow] = deps.db
      .update(releases)
      .set({
        status: "push-failed",
        mergeSha,
        remoteOutput: output,
        error,
      })
      .where(eq(releases.id, releaseRow.id))
      .returning()
      .all();
    return failedRow!;
  }

  if (isLocalOnly) {
    const nowIso = nowFn();
    return deps.db.transaction((tx) => {
      const [updated] = tx
        .update(releases)
        .set({
          status: "shipped",
          mergeSha,
          tagName,
          pushTargetUrl: null,
          remoteOutput: null,
          error: null,
          shippedAt: nowIso,
        })
        .where(eq(releases.id, releaseRow.id))
        .returning()
        .all();
      closeActiveMilestoneInTx(tx, projectId);
      return updated!;
    });
  }

  await verifyTagOrMarkPushFailed(
    deps,
    gitVerifyAnnotatedTag,
    project.localPath,
    releaseRow.id,
    tagName,
    mergeSha,
    targetUrl!,
  );

  // Push both refs atomically to recorded URL.
  const refspecs = [
    `${mergeSha}:refs/heads/${defaultBranch}`,
    `refs/tags/${tagName}:refs/tags/${tagName}`,
  ];
  try {
    const pushRes = await gitPushRefs(project.localPath, targetUrl!, refspecs, {
      atomic: true,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    const rawOut = [pushRes.stdout, pushRes.stderr].filter((s) => s.trim().length > 0).join("\n");
    const remoteOutput = rawOut ? sanitizeRemoteOutput(rawOut) : null;
    const nowIso = nowFn();

    return deps.db.transaction((tx) => {
      const [updated] = tx
        .update(releases)
        .set({
          status: "shipped",
          mergeSha,
          tagName,
          pushTargetUrl: stripUserInfo(targetUrl!),
          remoteOutput,
          error: null,
          shippedAt: nowIso,
        })
        .where(eq(releases.id, releaseRow.id))
        .returning()
        .all();
      closeActiveMilestoneInTx(tx, projectId);
      return updated!;
    });
  } catch (err) {
    const { output, error } = formatGitPushFailure(err);
    const [failedRow] = deps.db
      .update(releases)
      .set({
        status: "push-failed",
        mergeSha,
        tagName,
        pushTargetUrl: stripUserInfo(targetUrl!),
        remoteOutput: output,
        error,
      })
      .where(eq(releases.id, releaseRow.id))
      .returning()
      .all();
    return failedRow!;
  }
}

/**
 * Retry pushing a `push-failed` release to the recorded remote without re-merging (ADR 0027).
 */
export async function retryPush(
  deps: ShipDeps,
  projectId: number,
): Promise<typeof releases.$inferSelect> {
  const project = deps.db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) {
    throw new ShipError(`Project ${projectId} not found.`, 404);
  }

  const rules = rulesFor(project.profile);

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  const row = shaping?.activeMilestoneVersion
    ? deps.db
        .select()
        .from(releases)
        .where(
          and(
            eq(releases.projectId, projectId),
            eq(releases.version, shaping.activeMilestoneVersion),
          ),
        )
        .get()
    : deps.db
        .select()
        .from(releases)
        .where(eq(releases.projectId, projectId))
        .orderBy(desc(releases.id))
        .get();

  if (!row || row.status !== "push-failed") {
    throw new ShipError("No failed release push to retry.", 409);
  }

  const targetUrl = project.gitRemote ? stripUserInfo(project.gitRemote.trim()) : null;
  if (!targetUrl) {
    throw new ShipError("Project has no recorded remote.", 409);
  }
  if (project.gitHost !== rules.gitHost) {
    throw new ShipError(
      `${rules.label} projects require git host '${rules.gitHost}', got '${project.gitHost ?? "none"}'.`,
      409,
    );
  }

  const gitExec = deps.gitOps?.execGit ?? deps.execGit ?? execGit;
  const gitIsAncestor = deps.gitOps?.isAncestor ?? isAncestor;
  const gitRemoteUrls = deps.gitOps?.remoteUrls ?? remoteUrls;
  const gitLocalTagExists = deps.gitOps?.localTagExists ?? localTagExists;
  const gitCreateAnnotatedTag = deps.gitOps?.createAnnotatedTag ?? createAnnotatedTag;
  const gitVerifyAnnotatedTag = deps.gitOps?.verifyAnnotatedTag ?? verifyAnnotatedTag;
  const gitPushRefs = deps.gitOps?.pushRefs ?? pushRefs;

  if (!SHA_40_LOWER_RE.test(row.acceptedHeadSha)) {
    throw new ShipError("Accepted release head SHA is invalid.", 409);
  }

  const remotes = await gitRemoteUrls(project.localPath, "origin");
  assertOriginMatchesRecorded(remotes, targetUrl);

  const defaultBranch = project.defaultBranch || "main";

  if (project.profile !== "work") {
    if (!row.mergeSha || !SHA_40_LOWER_RE.test(row.mergeSha)) {
      throw new ShipError("Cannot retry push: missing recorded merge SHA.", 409);
    }
    const onDefaultBranch = await gitIsAncestor(
      project.localPath,
      row.mergeSha,
      `refs/heads/${defaultBranch}`,
    );
    if (!onDefaultBranch) {
      throw new ShipError(
        `Cannot retry push: recorded merge commit is no longer on local '${defaultBranch}'.`,
        409,
      );
    }
    const containsAccepted = await gitIsAncestor(
      project.localPath,
      row.acceptedHeadSha,
      row.mergeSha,
    );
    if (!containsAccepted) {
      throw new ShipError(
        "Cannot retry push: recorded merge commit does not contain the accepted release commit.",
        409,
      );
    }
    const tagName = row.tagName || row.version;
    if (!(await gitLocalTagExists(project.localPath, tagName))) {
      await gitCreateAnnotatedTag(project.localPath, tagName, row.mergeSha, `Release ${tagName}`);
      deps.db
        .update(releases)
        .set({ tagName })
        .where(eq(releases.id, row.id))
        .run();
    }
    await assertVerifiedAnnotatedTag(gitVerifyAnnotatedTag, project.localPath, tagName, row.mergeSha);
  } else {
    if (row.mergeSha) {
      throw new ShipError("Unexpected merge SHA on Work release.", 409);
    }
    const gate = await getReleaseGate(deps.db, project, {
      dataDir: deps.dataDir,
      execGit: gitExec,
    });
    if (gate.version !== row.version || !gate.headSha || gate.headSha !== row.acceptedHeadSha) {
      throw new ShipError(
        "Release branch head moved after acceptance; accept the new head before retrying push.",
        409,
      );
    }
    if (gate.status !== "pass") {
      throw new ShipError(
        gate.blockedReason || `Release gate is no longer passing (status: ${gate.status}).`,
        409,
      );
    }
  }

  // Acquire shipping lock atomically.
  try {
    deps.db.transaction((tx) => {
      const current = tx.select().from(releases).where(eq(releases.id, row.id)).get();
      if (!current || current.status !== "push-failed") {
        throw new ShipError("Release is no longer in 'push-failed' state.", 409);
      }
      tx.update(releases)
        .set({
          status: "shipping",
          pushTargetUrl: stripUserInfo(targetUrl),
          error: null,
        })
        .where(eq(releases.id, row.id))
        .run();
    });
  } catch (err: unknown) {
    if (err instanceof ShipError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("UNIQUE constraint failed") ||
      (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      throw new ShipError("A ship operation is already in progress for this project.", 409);
    }
    throw err;
  }

  const nowFn = deps.now ?? (() => new Date().toISOString());

  if (project.profile === "work") {
    const releaseBranchName = `daedalus/release-${row.version}`;
    const refspec = `${row.acceptedHeadSha}:refs/heads/${releaseBranchName}`;
    const pushOptions = [
      "merge_request.create",
      `merge_request.target=${defaultBranch}`,
      `merge_request.title=Release ${row.version}`,
    ];
    try {
      const pushRes = await gitPushRefs(project.localPath, targetUrl, [refspec], {
        atomic: false,
        pushOptions,
        timeoutMs: PUSH_TIMEOUT_MS,
      });
      const rawOut = [pushRes.stdout, pushRes.stderr].filter((s) => s.trim().length > 0).join("\n");
      const remoteOutput = rawOut ? sanitizeRemoteOutput(rawOut) : null;
      const mergeRequestUrl = extractMergeRequestUrl(remoteOutput ?? "", targetUrl);
      const nowIso = nowFn();

      return deps.db.transaction((tx) => {
        const [updated] = tx
          .update(releases)
          .set({
            status: "handed-off",
            pushTargetUrl: stripUserInfo(targetUrl),
            remoteOutput,
            mergeRequestUrl,
            error: null,
            shippedAt: nowIso,
          })
          .where(eq(releases.id, row.id))
          .returning()
          .all();
        closeActiveMilestoneInTx(tx, projectId);
        return updated!;
      });
    } catch (err) {
      const { output, error } = formatGitPushFailure(err);
      const [failedRow] = deps.db
        .update(releases)
        .set({
          status: "push-failed",
          pushTargetUrl: stripUserInfo(targetUrl),
          remoteOutput: output,
          error,
        })
        .where(eq(releases.id, row.id))
        .returning()
        .all();
      return failedRow!;
    }
  }

  const tagName = row.tagName || row.version;
  const mergeSha = row.mergeSha!;
  await verifyTagOrMarkPushFailed(
    deps,
    gitVerifyAnnotatedTag,
    project.localPath,
    row.id,
    tagName,
    mergeSha,
    targetUrl,
  );
  const refspecs = [
    `${mergeSha}:refs/heads/${defaultBranch}`,
    `refs/tags/${tagName}:refs/tags/${tagName}`,
  ];
  try {
    const pushRes = await gitPushRefs(project.localPath, targetUrl, refspecs, {
      atomic: true,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    const rawOut = [pushRes.stdout, pushRes.stderr].filter((s) => s.trim().length > 0).join("\n");
    const remoteOutput = rawOut ? sanitizeRemoteOutput(rawOut) : null;
    const nowIso = nowFn();

    return deps.db.transaction((tx) => {
      const [updated] = tx
        .update(releases)
        .set({
          status: "shipped",
          tagName,
          pushTargetUrl: stripUserInfo(targetUrl),
          remoteOutput,
          error: null,
          shippedAt: nowIso,
        })
        .where(eq(releases.id, row.id))
        .returning()
        .all();
      closeActiveMilestoneInTx(tx, projectId);
      return updated!;
    });
  } catch (err) {
    const { output, error } = formatGitPushFailure(err);
    const [failedRow] = deps.db
      .update(releases)
      .set({
        status: "push-failed",
        tagName,
        pushTargetUrl: stripUserInfo(targetUrl),
        remoteOutput: output,
        error,
      })
      .where(eq(releases.id, row.id))
      .returning()
      .all();
    return failedRow!;
  }
}

/**
 * Startup recovery: any `shipping` row left by a crash becomes `push-failed` with
 * `"server restarted"` if a merge SHA was recorded, or returns to `accepted` otherwise.
 */
export function recoverReleasesOnStartup(db: DaedalusDb): void {
  const shippingRows = db
    .select()
    .from(releases)
    .where(eq(releases.status, "shipping"))
    .all();

  for (const row of shippingRows) {
    if (row.mergeSha) {
      db.update(releases)
        .set({
          status: "push-failed",
          error: "server restarted",
        })
        .where(eq(releases.id, row.id))
        .run();
    } else {
      db.update(releases)
        .set({
          status: "accepted",
          error: null,
        })
        .where(eq(releases.id, row.id))
        .run();
    }
  }
}
