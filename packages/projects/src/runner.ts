import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, isNull } from "drizzle-orm";
import {
  inbox,
  projects,
  providers as providersTable,
  reviewAcks,
  reviews,
  runs,
  shapingState,
  tasks,
  type DaedalusDb,
} from "@daedalus/db";
import {
  addWorktree,
  branchExists,
  commitAll,
  currentBranch,
  deleteBranch,
  execGit,
  removeWorktree,
  validateBranchName,
  type ExecGitOptions,
  type ExecGitResult,
} from "@daedalus/git";
import { buildTaskPrompt } from "@daedalus/core/docs";
import { assertProviderAllowed, ProfileRuleError } from "@daedalus/core/profiles";
import { resolveTaskProvider } from "@daedalus/core/usage";
import {
  NotImplementedError,
  transition as defaultTransition,
  type TaskEvent,
  type TaskState,
  type TaskStatus,
  type Transition,
} from "@daedalus/core/task-state";
import {
  redact,
  type AgentSession,
  type PermissionPolicy,
  type ProviderEntry,
  type SessionProject,
} from "@daedalus/providers";
import {
  killAllRunningChecks,
  runCheck as defaultRunCheck,
  type CheckResult,
} from "./check-exec.js";
import { parsePlanMarkdown } from "./pipeline.js";
import { DocsReadError, readRepoDocSafe } from "./docs.js";
import { SHAPING_DOCS } from "./shaping.js";
import { getUsageSnapshot } from "./usage.js";

export class TaskRunnerError extends Error {
  override name = "TaskRunnerError";
  readonly status: number;
  constructor(messageOrStatus: string | number, statusOrMessage: number | string = 400) {
    if (typeof messageOrStatus === "number") {
      super(String(statusOrMessage));
      this.status = messageOrStatus;
    } else {
      super(messageOrStatus);
      this.status = typeof statusOrMessage === "number" ? statusOrMessage : 400;
    }
  }
}

export type TaskRunnerSession = Pick<AgentSession, "startedAt" | "prompt" | "stop"> & {
  id: string;
};

export type TaskRunnerSessions = {
  start: (
    project: SessionProject,
    providerId: string,
    opts?: { permissionPolicy?: PermissionPolicy },
  ) => Promise<TaskRunnerSession>;
  stopAll: () => Promise<void>;
  get?: (id: string) => TaskRunnerSession | undefined;
  list?: () => readonly TaskRunnerSession[];
};

export type TaskRunnerGitOps = {
  validateBranchName: (name: string, dir?: string) => Promise<void>;
  addWorktree: (
    repoDir: string,
    worktreeDir: string,
    options: { branch: string; from: string },
  ) => Promise<void>;
  removeWorktree: (repoDir: string, worktreeDir: string) => Promise<void>;
  deleteBranch: (dir: string, name: string) => Promise<void>;
  commitAll: (
    dir: string,
    message: string,
    options?: { author?: string; noVerify?: boolean },
  ) => Promise<string | null>;
  branchExists?: (dir: string, name: string) => Promise<boolean>;
  currentBranch?: (dir: string) => Promise<string>;
  execGit?: (
    args: string[],
    opts: ExecGitOptions,
  ) => Promise<ExecGitResult>;
};

export type TaskRunnerOptions = {
  db: DaedalusDb;
  dataDir: string;
  sessions: TaskRunnerSessions;
  providers?: readonly ProviderEntry[];
  transition?: (state: TaskState, event: TaskEvent) => Transition;
  git?: TaskRunnerGitOps;
  checkTimeoutMs?: number;
  now?: () => string;
  templatePath?: string;
  runCheck?: typeof defaultRunCheck;
};

export type RunTaskResult = {
  ok: boolean;
  status: TaskStatus;
  runId: number;
  commitSha: string | null;
  checkResult: CheckResult;
};

export type StartOwnerTaskResult = {
  status: TaskStatus;
  branch: string;
  worktreePath: string;
};

export type CheckOwnerTaskResult = {
  ok: boolean;
  status: TaskStatus;
  runId: number;
  commitSha: string | null;
  checkResult: CheckResult;
};

export type RequeueTaskResult = {
  status: TaskStatus;
  reviewNotes: string | null;
};

const SIXTY_FOUR_KIB = 64 * 1024;
const MAX_REVIEW_NOTES_LEN = 4000;
const FAILED_CHECK_HEADER = "Output of the failed check:";
const SAFE_TASK_CODE_RE = /^[A-Za-z][A-Za-z0-9.-]{0,31}$/;

function formatCheckOutputForDb(output: string): string {
  let redacted = redact(output);
  if (Buffer.byteLength(redacted, "utf8") > SIXTY_FOUR_KIB) {
    const buf = Buffer.from(redacted, "utf8");
    redacted = buf.subarray(0, SIXTY_FOUR_KIB).toString("utf8");
  }
  return redacted;
}

function lstatSafe(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function formatFailedCheckReviewNotes(
  earlierNotes: string | null,
  rawCheckOutput: string | null,
): string | null {
  const baseNotes = (earlierNotes ?? "")
    .replace(/(?:^|\n{1,2})Output of the failed check:\n[\s\S]*$/, "")
    .trimEnd();

  if (rawCheckOutput === null) {
    return baseNotes.length > 0 ? baseNotes.slice(0, MAX_REVIEW_NOTES_LEN) : null;
  }

  const redacted = redact(rawCheckOutput).trimEnd();
  const checkBody = redacted.length > 0 ? redacted : "(no output)";
  const section = `${FAILED_CHECK_HEADER}\n${checkBody}`;

  if (!baseNotes) {
    return section.slice(0, MAX_REVIEW_NOTES_LEN);
  }

  const separator = "\n\n";
  const combined = `${baseNotes}${separator}${section}`;
  if (combined.length <= MAX_REVIEW_NOTES_LEN) {
    return combined;
  }

  const overhead = separator.length + FAILED_CHECK_HEADER.length + 1;
  if (baseNotes.length + overhead <= MAX_REVIEW_NOTES_LEN - 200) {
    const remaining = MAX_REVIEW_NOTES_LEN - (baseNotes.length + overhead);
    return `${baseNotes}${separator}${FAILED_CHECK_HEADER}\n${checkBody.slice(0, Math.max(0, remaining))}`;
  }

  const cappedBase = baseNotes.slice(0, 3000).trimEnd();
  const remaining = MAX_REVIEW_NOTES_LEN - (cappedBase.length + overhead);
  return `${cappedBase}${separator}${FAILED_CHECK_HEADER}\n${checkBody.slice(0, Math.max(0, remaining))}`;
}

export const defaultGitOps: TaskRunnerGitOps = {
  validateBranchName,
  addWorktree,
  removeWorktree,
  deleteBranch,
  commitAll,
  branchExists,
  currentBranch,
  execGit,
};

export const DEFAULT_PROMPT_TEMPLATE = `## Project Guide (AGENTS.md)
{{AGENTS}}

# Task {{CODE}}: {{TITLE}}

## Description
{{DESCRIPTION}}

## Check Command
{{CHECK_COMMAND}}

## Linked Spec Sections (docs/SPEC.md)
{{SPEC_SECTIONS}}

{{REVIEW_NOTES}}
Edits to source files inside this folder do not need owner approval.
Running commands and editing docs, agent settings, or \`.env*\` files ask the owner for approval.
Daedalus runs the check command itself after you finish, so end your turn when the work is done.
`;

function resolveDefaultTemplatePath(): string {
  try {
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const webPromptPath = resolve(thisDir, "../../../apps/web/src/runner/task-prompt.md");
    if (existsSync(webPromptPath)) {
      return webPromptPath;
    }
  } catch {
    // ignore
  }
  return "";
}

export class TaskRunner {
  private readonly db: DaedalusDb;
  private readonly dataDir: string;
  private readonly sessions: TaskRunnerSessions;
  private readonly providers: readonly ProviderEntry[];
  private readonly transition: (state: TaskState, event: TaskEvent) => Transition;
  private readonly gitOps: TaskRunnerGitOps;
  private readonly checkTimeoutMs: number;
  private readonly now: () => string;
  private readonly templatePath: string;
  private readonly checkExecutor: typeof defaultRunCheck;

  private readonly activeRuns = new Map<
    string,
    { taskId: number; projectId: number; taskCode: string }
  >();
  private readonly activeOwnerChecks = new Set<string>();
  private readonly activeTransitions = new Set<string>();
  private readonly lastCheckOutputs = new Map<string, string>();

  constructor(opts: TaskRunnerOptions) {
    this.db = opts.db;
    this.dataDir = opts.dataDir;
    this.sessions = opts.sessions;
    this.providers = opts.providers ?? [];
    this.transition = opts.transition ?? defaultTransition;
    this.gitOps = opts.git ?? defaultGitOps;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? 10 * 60 * 1000;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.templatePath = opts.templatePath || resolveDefaultTemplatePath();
    this.checkExecutor = opts.runCheck ?? defaultRunCheck;
  }

  private permissionPolicyForProvider(providerId: string): PermissionPolicy {
    const entry = this.providers.find((p) => p.id === providerId);
    return entry?.enforcesPermissions === true ? "task-edits" : "ask-owner";
  }

  private resolveSafeWorktreePath(projectId: number, taskCode: string): string {
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new TaskRunnerError("Invalid project id", 400);
    }
    if (!SAFE_TASK_CODE_RE.test(taskCode)) {
      throw new TaskRunnerError(`Invalid task code "${taskCode}"`, 400);
    }
    const worktreesRoot = resolve(this.dataDir, "worktrees");
    const projectDir = resolve(worktreesRoot, String(projectId));
    const lowerCode = taskCode.toLowerCase();
    const worktreeDir = resolve(projectDir, lowerCode);

    const relProj = relative(worktreesRoot, projectDir);
    if (!relProj || relProj.startsWith("..") || isAbsolute(relProj) || relProj !== String(projectId)) {
      throw new TaskRunnerError("Unsafe worktree project directory", 400);
    }
    const relTask = relative(projectDir, worktreeDir);
    if (!relTask || relTask.startsWith("..") || isAbsolute(relTask) || relTask !== lowerCode) {
      throw new TaskRunnerError("Unsafe worktree path", 400);
    }

    const rootStat = lstatSafe(worktreesRoot);
    if (rootStat?.isSymbolicLink()) {
      throw new TaskRunnerError("Refusing symlinked worktrees root", 400);
    }
    const projStat = lstatSafe(projectDir);
    if (projStat?.isSymbolicLink()) {
      throw new TaskRunnerError("Refusing symlinked project worktree directory", 400);
    }

    return worktreeDir;
  }

  getWorktreePath(projectId: number, taskCode: string): string {
    return this.resolveSafeWorktreePath(projectId, taskCode);
  }

  private loadProjectAndTask(projectId: number, taskCode: string) {
    const project = this.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!project) {
      throw new TaskRunnerError(`Project with id ${projectId} not found`, 404);
    }

    const task = this.db
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .all()
      .find((t) => t.code.toLowerCase() === taskCode.toLowerCase());

    if (!task) {
      throw new TaskRunnerError(`Task ${taskCode} not found in project ${projectId}`, 404);
    }

    return { project, task };
  }

  private assertFrozenAndActiveMilestone(
    projectId: number,
    task: typeof tasks.$inferSelect,
  ): typeof shapingState.$inferSelect & { activeMilestoneBranch: string } {
    if (!task.frozenAt) {
      throw new TaskRunnerError(`Task ${task.code} is not frozen`, 409);
    }

    const shapingRow = this.db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectId))
      .get();

    if (!shapingRow || !shapingRow.activeMilestoneFrozen || !shapingRow.activeMilestoneBranch) {
      throw new TaskRunnerError("Milestone is not active or not frozen", 409);
    }

    const activeCode = shapingRow.activeMilestoneCode?.toLowerCase();
    const activeVer = shapingRow.activeMilestoneVersion?.toLowerCase();
    const taskMilestone = task.milestoneCode?.toLowerCase();

    const milestoneMatches =
      Boolean(taskMilestone) &&
      Boolean(
        (activeCode && taskMilestone === activeCode) ||
        (activeVer && taskMilestone === activeVer),
      );

    if (!milestoneMatches) {
      throw new TaskRunnerError(
        `Task milestone ${task.milestoneCode ?? "(none)"} does not match active milestone ${shapingRow.activeMilestoneCode ?? shapingRow.activeMilestoneVersion}`,
        409,
      );
    }

    return {
      ...shapingRow,
      activeMilestoneBranch: shapingRow.activeMilestoneBranch,
    };
  }

  listRunning(): Array<{ projectId: number; taskCode: string; taskId: number }> {
    return Array.from(this.activeRuns.values());
  }

  getLastCheckOutput(projectId: number, taskCode: string): string | null {
    const direct = this.lastCheckOutputs.get(`${projectId}:${taskCode}`);
    if (direct !== undefined) return redact(direct);

    const task = this.db
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .all()
      .find((t) => t.code.toLowerCase() === taskCode.toLowerCase());
    if (!task) return null;

    const cachedByExact = this.lastCheckOutputs.get(`${projectId}:${task.code}`);
    if (cachedByExact !== undefined) return redact(cachedByExact);

    if (task.status === "check-failed" || (task.tag === "you" && task.status === "running")) {
      const latestRun = this.db
        .select()
        .from(runs)
        .where(and(eq(runs.taskId, task.id), eq(runs.role, "implement")))
        .orderBy(desc(runs.id))
        .limit(1)
        .get();
      if (
        latestRun &&
        ((latestRun.checkExitCode !== null && latestRun.checkExitCode !== 0) ||
          (latestRun.checkExitCode === null && latestRun.checkOutput !== null))
      ) {
        return latestRun.checkOutput ?? null;
      }
    }
    return null;
  }

  recoverOnStartup(): Array<typeof tasks.$inferSelect> {
    const endTime = this.now();
    const openImplementRuns = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.role, "implement"), isNull(runs.end)))
      .all();

    for (const r of openImplementRuns) {
      this.db
        .update(runs)
        .set({
          end: endTime,
          exitStatus: 1,
        })
        .where(eq(runs.id, r.id))
        .run();
    }

    const leftRunning = this.db
      .select()
      .from(tasks)
      .where(eq(tasks.status, "running"))
      .all()
      .filter((t) => t.tag !== "you");

    const recovered: Array<typeof tasks.$inferSelect> = [];
    for (const t of leftRunning) {
      const trans = this.transition(
        { status: "running", attempts: 2 },
        { type: "check-failed" },
      );
      this.db
        .update(tasks)
        .set({
          status: trans.state.status,
          attempts: trans.state.attempts,
        })
        .where(eq(tasks.id, t.id))
        .run();

      if (trans.inbox === "failed_check") {
        this.db
          .insert(inbox)
          .values({
            projectId: t.projectId,
            kind: "failed_check",
            link: `/projects/${t.projectId}/pipeline#${t.code}`,
          })
          .run();
      }

      const updated = this.db.select().from(tasks).where(eq(tasks.id, t.id)).get();
      if (updated) recovered.push(updated);
    }
    return recovered;
  }

  async stopAll(): Promise<void> {
    await this.sessions.stopAll();
    killAllRunningChecks();
  }

  async runTask(projectId: number, taskCode: string): Promise<RunTaskResult> {
    // 1. Load project and task from DB
    const { project, task } = this.loadProjectAndTask(projectId, taskCode);

    // Refusals (409)
    const shapingRow = this.assertFrozenAndActiveMilestone(projectId, task);

    if (!task.checkCommand || task.checkCommand.trim() === "") {
      throw new TaskRunnerError("Task has no check", 409);
    }

    if (task.tag === "you") {
      throw new TaskRunnerError("Owner task ([you]) cannot be run by an agent", 409);
    }

    if (task.status !== "queued") {
      throw new TaskRunnerError(
        `Task status is "${task.status}", expected "queued" to run`,
        409,
      );
    }

    const runKey = `${projectId}:${task.code}`;
    if (this.activeTransitions.has(runKey)) {
      throw new TaskRunnerError("Task operation already in progress", 409);
    }

    const runningInDb = this.db
      .select({ id: tasks.id, tag: tasks.tag })
      .from(tasks)
      .where(eq(tasks.status, "running"))
      .all()
      .filter((t) => t.tag !== "you");
    const activeTaskIds = new Set(runningInDb.map((t) => t.id));
    for (const active of this.activeRuns.values()) {
      activeTaskIds.add(active.taskId);
    }

    if (activeTaskIds.size >= 2 || this.activeRuns.has(runKey)) {
      throw new TaskRunnerError("2 tasks already running across all projects", 409);
    }

    // Synchronously reserve slot before any await
    this.activeRuns.set(runKey, { taskId: task.id, projectId, taskCode: task.code });

    let runId: number | null = null;
    let worktreeCreated = false;
    let branch = "";
    let worktreeDir = "";
    let session: TaskRunnerSession | null = null;
    let checkRes!: CheckResult;
    let commitSha: string | null = null;
    let finalStatus!: TaskStatus;
    let terminalStatePersisted = false;
    let failedInboxInserted = false;

    try {
      // 2. Provider from frozen tag + usage/quota limits (T8.1)
      if (task.tag !== "claude" && task.tag !== "gemini") {
        throw new TaskRunnerError(`Invalid provider tag "${task.tag}"`, 409);
      }
      const parsedNowMs = Date.parse(this.now());
      const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
      const providerDecision = resolveTaskProvider({
        taskTag: task.tag,
        usage: getUsageSnapshot(this.db),
        nowMs,
      });
      if (!providerDecision.allowed) {
        throw new TaskRunnerError(providerDecision.reason, 409);
      }
      const providerName = providerDecision.provider;

      try {
        assertProviderAllowed(project, providerName);
      } catch (err) {
        if (err instanceof ProfileRuleError) {
          throw new TaskRunnerError(err.message, 403);
        }
        throw err;
      }

      // Check transition(start) first, before creating branch or worktree (pure; persist after worktree exists)
      const startTrans = this.transition(
        { status: task.status as TaskStatus, attempts: task.attempts },
        { type: "start" },
      );

      // 3. Branch daedalus/<code lowercased>
      branch = `daedalus/${task.code.toLowerCase()}`;
      await this.gitOps.validateBranchName(branch, project.localPath);

      worktreeDir = this.resolveSafeWorktreePath(projectId, task.code);

      if (lstatSafe(worktreeDir) !== null) {
        throw new TaskRunnerError(`Worktree directory already exists: ${worktreeDir}`, 409);
      }

      mkdirSync(dirname(worktreeDir), { recursive: true });
      await this.gitOps.addWorktree(project.localPath, worktreeDir, {
        branch,
        from: shapingRow.activeMilestoneBranch,
      });
      worktreeCreated = true;

      this.db.update(tasks).set({ branch }).where(eq(tasks.id, task.id)).run();

      // 4. Persist status + attempts now that worktree exists. Insert runs row
      this.db.delete(reviewAcks).where(eq(reviewAcks.taskId, task.id)).run();
      this.db
        .update(tasks)
        .set({
          status: startTrans.state.status,
          attempts: startTrans.state.attempts,
        })
        .where(eq(tasks.id, task.id))
        .run();

      const provRow = this.db
        .select()
        .from(providersTable)
        .where(eq(providersTable.name, providerName))
        .get();

      if (!provRow) {
        throw new TaskRunnerError(`Provider ${providerName} not found in database`, 502);
      }

      const runStartTime = this.now();
      const [insertedRun] = this.db
        .insert(runs)
        .values({
          taskId: task.id,
          providerId: provRow.id,
          role: "implement",
          start: runStartTime,
        })
        .returning()
        .all();

      runId = insertedRun!.id;

      const readContextDocFromWorktree = (relPath: string): string | null => {
        try {
          const res = readRepoDocSafe(worktreeDir, relPath);
          return res.exists ? res.content : null;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          const status = err instanceof DocsReadError ? err.status : 400;
          throw new TaskRunnerError(`Failed to read ${relPath}: ${detail}`, status);
        }
      };

      // Read AGENTS.md and docs/SPEC.md BEFORE starting the session so symlinks,
      // hardlinks, oversized, or unreadable docs fail the run instead of being treated as missing.
      const agentsMd = readContextDocFromWorktree("AGENTS.md");
      const specMd = readContextDocFromWorktree("docs/SPEC.md");

      // 5. Start session and send task prompt
      session = await this.sessions.start(
        {
          ...project,
          localPath: worktreeDir,
        },
        providerName,
        { permissionPolicy: this.permissionPolicyForProvider(providerName) },
      );

      // Build task prompt using M7 prompt builder with docs read from the task's worktree
      let template = DEFAULT_PROMPT_TEMPLATE;
      if (this.templatePath && existsSync(this.templatePath)) {
        try {
          template = readFileSync(this.templatePath, "utf8");
        } catch {
          // ignore, keep default
        }
      }

      let taskDescription = task.description ?? "";
      if (!taskDescription.trim()) {
        try {
          const planRes = readRepoDocSafe(worktreeDir, SHAPING_DOCS.plan);
          if (planRes.exists && planRes.content) {
            const parsed = parsePlanMarkdown(planRes.content);
            const pt = parsed.tasks.find((t) => t.code === task.code);
            if (pt?.description) {
              taskDescription = pt.description;
            }
          }
        } catch {
          // ignore missing/unreadable PLAN.md fallback when task.description is empty
        }
      }

      const reviewNotesText = task.reviewNotes
        ? `## Review Notes\n${task.reviewNotes}\n\n`
        : null;

      const promptResult = buildTaskPrompt({
        task: {
          code: task.code,
          title: task.title,
          description: taskDescription || null,
          checkCommand: task.checkCommand,
          linkedSpecSections: task.linkedSpecSections ?? [],
        },
        agentsMd,
        specMd,
        reviewNotes: reviewNotesText,
        template,
      });

      await session.prompt(promptResult.prompt);

      // 6. When turn ends, run check
      checkRes = await this.checkExecutor(task.checkCommand, worktreeDir, {
        timeoutMs: this.checkTimeoutMs,
      });

      this.lastCheckOutputs.set(runKey, checkRes.output);

      const checkExitCode1 = checkRes.ok ? 0 : (checkRes.exitCode ?? (checkRes.timedOut ? null : 1));
      const checkOutput1 = formatCheckOutputForDb(checkRes.output);

      this.db
        .update(runs)
        .set({
          checkExitCode: checkExitCode1,
          checkOutput: checkOutput1,
        })
        .where(eq(runs.id, runId))
        .run();

      let currentStatus = startTrans.state.status;
      let currentAttempts = startTrans.state.attempts;

      if (checkRes.ok) {
        commitSha = await this.gitOps.commitAll(
          worktreeDir,
          `${task.code}: ${task.title} (Daedalus task run)`,
          { noVerify: true },
        );
        const passTrans = this.transition(
          { status: currentStatus, attempts: currentAttempts },
          { type: "check-passed" },
        );
        finalStatus = passTrans.state.status;
        this.persistAgentInReview(
          projectId,
          task.id,
          task.code,
          passTrans.state.status,
          passTrans.state.attempts,
        );
        terminalStatePersisted = true;
        await session.stop();
        // Keep worktree for review
      } else {
        const failTrans1 = this.transition(
          { status: currentStatus, attempts: currentAttempts },
          { type: "check-failed" },
        );
        currentStatus = failTrans1.state.status;
        currentAttempts = failTrans1.state.attempts;
        finalStatus = currentStatus;

        this.db
          .update(tasks)
          .set({
            status: currentStatus,
            attempts: currentAttempts,
          })
          .where(eq(tasks.id, task.id))
          .run();

        if (currentStatus === "running") {
          // Exactly ONE follow-up prompt in same session with last 4 KiB redacted check output
          const tailOutput = checkRes.output.slice(-4096);
          const retryPrompt = [
            `Check failed with exit code ${checkRes.exitCode ?? (checkRes.timedOut ? "timeout" : 1)}.`,
            "Check output (last 4 KiB):",
            tailOutput,
            "",
            "Please fix the code so the check passes.",
          ].join("\n");

          await session.prompt(retryPrompt);

          // Check again
          checkRes = await this.checkExecutor(task.checkCommand, worktreeDir, {
            timeoutMs: this.checkTimeoutMs,
          });
          this.lastCheckOutputs.set(runKey, checkRes.output);

          const checkExitCode2 = checkRes.ok ? 0 : (checkRes.exitCode ?? (checkRes.timedOut ? null : 1));
          const checkOutput2 = formatCheckOutputForDb(checkRes.output);

          this.db
            .update(runs)
            .set({
              checkExitCode: checkExitCode2,
              checkOutput: checkOutput2,
            })
            .where(eq(runs.id, runId))
            .run();

          if (checkRes.ok) {
            commitSha = await this.gitOps.commitAll(
              worktreeDir,
              `${task.code}: ${task.title} (Daedalus task run)`,
              { noVerify: true },
            );
            const passTrans = this.transition(
              { status: currentStatus, attempts: currentAttempts },
              { type: "check-passed" },
            );
            finalStatus = passTrans.state.status;
            this.persistAgentInReview(
              projectId,
              task.id,
              task.code,
              passTrans.state.status,
              passTrans.state.attempts,
            );
            terminalStatePersisted = true;
            await session.stop();
            // Keep worktree for review
          } else {
            const failTrans2 = this.transition(
              { status: currentStatus, attempts: currentAttempts },
              { type: "check-failed" },
            );
            finalStatus = failTrans2.state.status;
            this.db
              .update(tasks)
              .set({
                status: failTrans2.state.status,
                attempts: failTrans2.state.attempts,
              })
              .where(eq(tasks.id, task.id))
              .run();
            terminalStatePersisted = true;
            await session.stop();

            if (failTrans2.inbox === "failed_check") {
              this.db
                .insert(inbox)
                .values({
                  projectId,
                  kind: "failed_check",
                  link: `/projects/${projectId}/pipeline#${task.code}`,
                })
                .run();
              failedInboxInserted = true;
            }
          }
        } else {
          // Result was immediately check-failed
          terminalStatePersisted = true;
          await session.stop();
          if (failTrans1.inbox === "failed_check") {
            this.db
              .insert(inbox)
              .values({
                projectId,
                kind: "failed_check",
                link: `/projects/${projectId}/pipeline#${task.code}`,
              })
              .run();
            failedInboxInserted = true;
          }
        }
      }

      // 7. Close runs row
      let logPath: string | null = null;
      if (session) {
        const potentialLog = join(
          this.dataDir,
          "runs",
          session.startedAt.slice(0, 10),
          `${session.id}.jsonl`,
        );
        if (existsSync(potentialLog)) {
          logPath = potentialLog;
        }
      }

      const finalExitCode = checkRes.ok ? 0 : (checkRes.exitCode ?? (checkRes.timedOut ? null : 1));
      const finalOutput = formatCheckOutputForDb(checkRes.output);

      this.db
        .update(runs)
        .set({
          end: this.now(),
          exitStatus: checkRes.ok ? 0 : (checkRes.exitCode ?? 1),
          logPath,
          checkExitCode: finalExitCode,
          checkOutput: finalOutput,
        })
        .where(eq(runs.id, runId))
        .run();

      return {
        ok: checkRes.ok,
        status: finalStatus,
        runId,
        commitSha,
        checkResult: checkRes,
      };
    } catch (err) {
      let errorToThrow = err;
      if (err instanceof NotImplementedError || (err as Error)?.name === "NotImplementedError") {
        errorToThrow = new TaskRunnerError(503, "Needs the task state machine (T5.2)");
      }

      // If anything throws after step 4: move running task to check-failed via state machine, stop session, insert one inbox item, keep worktree
      if (runId !== null) {
        if (session) {
          try {
            await session.stop();
          } catch {
            // ignore
          }
        }

        try {
          this.db
            .update(runs)
            .set({
              end: this.now(),
              exitStatus: 1,
            })
            .where(eq(runs.id, runId))
            .run();
        } catch {
          // ignore
        }

        if (!terminalStatePersisted) {
          let recoverInbox: "failed_check" | string | null = "failed_check";
          try {
            const recoverTrans = this.transition(
              { status: "running", attempts: 2 },
              { type: "check-failed" },
            );
            recoverInbox = recoverTrans.inbox;
            this.db
              .update(tasks)
              .set({
                status: recoverTrans.state.status,
                attempts: recoverTrans.state.attempts,
              })
              .where(eq(tasks.id, task.id))
              .run();
          } catch {
            // ignore
          }

          if (!failedInboxInserted && recoverInbox === "failed_check") {
            try {
              this.db
                .insert(inbox)
                .values({
                  projectId,
                  kind: "failed_check",
                  link: `/projects/${projectId}/pipeline#${task.code}`,
                })
                .run();
              failedInboxInserted = true;
            } catch {
              // ignore
            }
          }
        }
      } else if (worktreeCreated) {
        // If anything fails after the worktree/branch were created and before the run row exists,
        // remove the worktree and delete the branch (ignore cleanup errors, keep the original error)
        try {
          await this.gitOps.removeWorktree(project.localPath, worktreeDir);
        } catch {
          // ignore cleanup errors
        }
        try {
          if (existsSync(worktreeDir)) {
            rmSync(worktreeDir, { recursive: true, force: true });
          }
        } catch {
          // ignore cleanup errors
        }
        try {
          await this.gitOps.deleteBranch(project.localPath, branch);
        } catch {
          // ignore cleanup errors
        }
        try {
          this.db
            .update(tasks)
            .set({ branch: null, status: task.status, attempts: task.attempts })
            .where(eq(tasks.id, task.id))
            .run();
        } catch {
          // ignore cleanup errors
        }
      }

      throw errorToThrow;
    } finally {
      this.activeRuns.delete(runKey);
    }
  }

  async startOwnerTask(projectId: number, taskCode: string): Promise<StartOwnerTaskResult> {
    const { project, task } = this.loadProjectAndTask(projectId, taskCode);
    const shapingRow = this.assertFrozenAndActiveMilestone(projectId, task);

    if (!task.checkCommand || task.checkCommand.trim() === "") {
      throw new TaskRunnerError("Task has no check", 409);
    }

    if (task.tag !== "you") {
      throw new TaskRunnerError(`Task ${task.code} is not an owner task ([you])`, 409);
    }

    if (task.status !== "queued") {
      throw new TaskRunnerError(
        `Task status is "${task.status}", expected "queued" to start`,
        409,
      );
    }

    const runKey = `${projectId}:${task.code}`;
    if (
      this.activeRuns.has(runKey) ||
      this.activeOwnerChecks.has(runKey) ||
      this.activeTransitions.has(runKey)
    ) {
      throw new TaskRunnerError("Task operation already in progress", 409);
    }

    this.activeTransitions.add(runKey);
    let worktreeCreated = false;
    let branch = "";
    let worktreeDir = "";

    try {
      const startTrans = this.transition(
        { status: task.status as TaskStatus, attempts: task.attempts },
        { type: "start" },
      );

      branch = `daedalus/${task.code.toLowerCase()}`;
      await this.gitOps.validateBranchName(branch, project.localPath);

      worktreeDir = this.resolveSafeWorktreePath(projectId, task.code);
      if (lstatSafe(worktreeDir) !== null) {
        throw new TaskRunnerError(`Worktree directory already exists: ${worktreeDir}`, 409);
      }

      mkdirSync(dirname(worktreeDir), { recursive: true });
      await this.gitOps.addWorktree(project.localPath, worktreeDir, {
        branch,
        from: shapingRow.activeMilestoneBranch,
      });
      worktreeCreated = true;

      this.db.transaction((tx) => {
        tx.delete(reviewAcks).where(eq(reviewAcks.taskId, task.id)).run();
        tx.update(tasks)
          .set({
            branch,
            status: startTrans.state.status,
            attempts: startTrans.state.attempts,
          })
          .where(eq(tasks.id, task.id))
          .run();
      });

      return {
        status: startTrans.state.status,
        branch,
        worktreePath: worktreeDir,
      };
    } catch (err) {
      let errorToThrow = err;
      if (err instanceof NotImplementedError || (err as Error)?.name === "NotImplementedError") {
        errorToThrow = new TaskRunnerError(503, "Needs the task state machine (T5.2)");
      }

      if (worktreeCreated) {
        try {
          await this.gitOps.removeWorktree(project.localPath, worktreeDir);
        } catch {
          // ignore cleanup errors
        }
        try {
          if (existsSync(worktreeDir)) {
            rmSync(worktreeDir, { recursive: true, force: true });
          }
        } catch {
          // ignore cleanup errors
        }
        try {
          await this.gitOps.deleteBranch(project.localPath, branch);
        } catch {
          // ignore cleanup errors
        }
        try {
          this.db
            .update(tasks)
            .set({ branch: null, status: task.status, attempts: task.attempts })
            .where(eq(tasks.id, task.id))
            .run();
        } catch {
          // ignore cleanup errors
        }
      }

      throw errorToThrow;
    } finally {
      this.activeTransitions.delete(runKey);
    }
  }

  async checkOwnerTask(projectId: number, taskCode: string): Promise<CheckOwnerTaskResult> {
    const { project, task } = this.loadProjectAndTask(projectId, taskCode);
    const shapingRow = this.assertFrozenAndActiveMilestone(projectId, task);

    if (task.tag !== "you") {
      throw new TaskRunnerError(`Task ${task.code} is not an owner task ([you])`, 409);
    }

    if (task.status !== "running") {
      throw new TaskRunnerError(
        `Task status is "${task.status}", expected "running" to run check`,
        409,
      );
    }

    if (!task.checkCommand || task.checkCommand.trim() === "") {
      throw new TaskRunnerError("Task has no check", 409);
    }

    const runKey = `${projectId}:${task.code}`;
    if (this.activeOwnerChecks.has(runKey) || this.activeTransitions.has(runKey)) {
      throw new TaskRunnerError("Owner check already running for this task", 409);
    }

    const worktreeDir = this.resolveSafeWorktreePath(projectId, task.code);
    const wtStat = lstatSafe(worktreeDir);
    if (!wtStat || wtStat.isSymbolicLink() || !wtStat.isDirectory() || !existsSync(join(worktreeDir, ".git"))) {
      throw new TaskRunnerError(`Worktree does not exist for task ${task.code}`, 409);
    }

    const expectedBranch = `daedalus/${task.code.toLowerCase()}`;
    this.activeOwnerChecks.add(runKey);

    try {
      const getCurrentBranch = this.gitOps.currentBranch ?? currentBranch;
      let headBranch = "";
      try {
        headBranch = await getCurrentBranch(worktreeDir);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new TaskRunnerError(`Cannot read worktree HEAD: ${msg}`, 409);
      }
      if (headBranch !== expectedBranch) {
        throw new TaskRunnerError(
          `Worktree HEAD is on "${headBranch || "detached"}", expected "${expectedBranch}"`,
          409,
        );
      }

      const startTime = this.now();
      const checkRes = await this.checkExecutor(task.checkCommand, worktreeDir, {
        timeoutMs: this.checkTimeoutMs,
      });
      const endTime = this.now();

      const redactedCheckOutput = formatCheckOutputForDb(checkRes.output);
      this.lastCheckOutputs.set(runKey, redactedCheckOutput);

      const checkExitCode = checkRes.ok ? 0 : (checkRes.exitCode ?? (checkRes.timedOut ? null : 1));
      const exitStatus = checkRes.ok ? 0 : (checkExitCode ?? 1);

      const [insertedRun] = this.db
        .insert(runs)
        .values({
          taskId: task.id,
          providerId: null,
          role: "implement",
          start: startTime,
          end: endTime,
          exitStatus,
          checkExitCode,
          checkOutput: redactedCheckOutput,
        })
        .returning()
        .all();

      const runId = insertedRun!.id;

      if (!checkRes.ok) {
        return {
          ok: false,
          status: task.status as TaskStatus,
          runId,
          commitSha: null,
          checkResult: checkRes,
        };
      }

      const commitSha = await this.gitOps.commitAll(
        worktreeDir,
        `${task.code}: ${task.title} (Daedalus owner run)`,
        { noVerify: true },
      );

      const runExecGit = this.gitOps.execGit ?? execGit;
      const revListRes = await runExecGit(
        ["rev-list", "--count", `${shapingRow.activeMilestoneBranch}..${expectedBranch}`],
        { cwd: project.localPath },
      );
      const commitCount = Number.parseInt(revListRes.stdout.trim(), 10);
      if (!Number.isFinite(commitCount) || commitCount <= 0) {
        throw new TaskRunnerError("Nothing to review", 409);
      }

      const passTrans = this.transition(
        { status: task.status as TaskStatus, attempts: task.attempts },
        { type: "check-passed" },
      );

      this.db
        .update(tasks)
        .set({
          status: passTrans.state.status,
          attempts: passTrans.state.attempts,
        })
        .where(eq(tasks.id, task.id))
        .run();

      return {
        ok: true,
        status: passTrans.state.status,
        runId,
        commitSha,
        checkResult: checkRes,
      };
    } catch (err) {
      if (err instanceof NotImplementedError || (err as Error)?.name === "NotImplementedError") {
        throw new TaskRunnerError(503, "Needs the task state machine (T5.2)");
      }
      throw err;
    } finally {
      this.activeOwnerChecks.delete(runKey);
    }
  }

  async requeueTask(projectId: number, taskCode: string): Promise<RequeueTaskResult> {
    const { project, task } = this.loadProjectAndTask(projectId, taskCode);
    const worktreeDir = this.resolveSafeWorktreePath(projectId, task.code);
    this.assertFrozenAndActiveMilestone(projectId, task);

    const runKey = `${projectId}:${task.code}`;
    if (this.activeRuns.has(runKey)) {
      throw new TaskRunnerError("Task has an active run in progress", 409);
    }
    if (this.activeOwnerChecks.has(runKey)) {
      throw new TaskRunnerError("Owner check is in progress", 409);
    }
    if (this.activeTransitions.has(runKey)) {
      throw new TaskRunnerError("Task operation already in progress", 409);
    }

    const activeReview = this.db
      .select({ id: reviews.id })
      .from(reviews)
      .where(and(eq(reviews.taskId, task.id), eq(reviews.status, "running")))
      .get();
    if (activeReview) {
      throw new TaskRunnerError("Task has a review in progress", 409);
    }

    const isAbandonOwner = task.tag === "you" && task.status === "running";
    if (task.status !== "check-failed" && !isAbandonOwner) {
      throw new TaskRunnerError(
        `Task status is "${task.status}", expected "check-failed" to requeue`,
        409,
      );
    }

    this.activeTransitions.add(runKey);
    try {
      let currentStatus = task.status as TaskStatus;
      let currentAttempts = task.attempts;

      let requeueTrans: Transition;
      try {
        if (isAbandonOwner) {
          const abandonTrans = this.transition(
            { status: "running", attempts: 2 },
            { type: "check-failed" },
          );
          requeueTrans = this.transition(abandonTrans.state, { type: "requeue" });
          currentStatus = abandonTrans.state.status;
          currentAttempts = abandonTrans.state.attempts;
          this.db
            .update(tasks)
            .set({
              status: currentStatus,
              attempts: currentAttempts,
            })
            .where(eq(tasks.id, task.id))
            .run();
        } else {
          requeueTrans = this.transition(
            { status: currentStatus, attempts: currentAttempts },
            { type: "requeue" },
          );
        }
      } catch (err) {
        if (err instanceof NotImplementedError || (err as Error)?.name === "NotImplementedError") {
          throw new TaskRunnerError(503, "Needs the task state machine (T5.2)");
        }
        throw err;
      }

      const wtStat = lstatSafe(worktreeDir);
      if (wtStat) {
        if (wtStat.isSymbolicLink()) {
          throw new TaskRunnerError("Refusing to delete symlinked worktree", 400);
        }
        await this.gitOps.removeWorktree(project.localPath, worktreeDir);
        if (lstatSafe(worktreeDir) !== null) {
          throw new TaskRunnerError(
            `Worktree still exists after removal: ${worktreeDir}`,
            500,
          );
        }
      } else {
        const runExecGit = this.gitOps.execGit ?? execGit;
        await runExecGit(["worktree", "prune"], { cwd: project.localPath });
      }

      const branchName = `daedalus/${task.code.toLowerCase()}`;
      await this.gitOps.validateBranchName(branchName, project.localPath);
      const hasBranch = this.gitOps.branchExists ?? branchExists;
      if (await hasBranch(project.localPath, branchName)) {
        await this.gitOps.deleteBranch(project.localPath, branchName);
        if (await hasBranch(project.localPath, branchName)) {
          throw new TaskRunnerError(
            `Branch still exists after deletion: ${branchName}`,
            500,
          );
        }
      }

      let rawCheckOutput: string | null = this.lastCheckOutputs.get(runKey) ?? null;
      if (rawCheckOutput === null) {
        const latestImpl = this.db
          .select()
          .from(runs)
          .where(and(eq(runs.taskId, task.id), eq(runs.role, "implement")))
          .orderBy(desc(runs.id))
          .limit(1)
          .get();
        if (
          latestImpl &&
          ((latestImpl.checkExitCode !== null && latestImpl.checkExitCode !== 0) ||
            (latestImpl.checkExitCode === null && latestImpl.checkOutput !== null))
        ) {
          rawCheckOutput = latestImpl.checkOutput ?? "";
        }
      }

      const newReviewNotes = formatFailedCheckReviewNotes(task.reviewNotes, rawCheckOutput);

      this.db.transaction((tx) => {
        tx.delete(reviewAcks).where(eq(reviewAcks.taskId, task.id)).run();
        tx.update(tasks)
          .set({
            status: requeueTrans.state.status,
            attempts: requeueTrans.state.attempts,
            branch: null,
            reviewNotes: newReviewNotes,
          })
          .where(eq(tasks.id, task.id))
          .run();
      });

      this.lastCheckOutputs.delete(runKey);

      return {
        status: requeueTrans.state.status,
        reviewNotes: newReviewNotes,
      };
    } finally {
      this.activeTransitions.delete(runKey);
    }
  }

  private persistAgentInReview(
    projectId: number,
    taskId: number,
    taskCode: string,
    status: TaskStatus,
    attempts: number,
  ): void {
    this.db.transaction((tx) => {
      tx.update(tasks)
        .set({
          status,
          attempts,
        })
        .where(eq(tasks.id, taskId))
        .run();
      if (status === "in-review") {
        tx.insert(inbox)
          .values({
            projectId,
            kind: "review",
            link: `/projects/${projectId}/review#${taskCode}`,
          })
          .run();
      }
    });
  }
}
