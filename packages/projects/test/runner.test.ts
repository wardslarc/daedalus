import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  inbox,
  openDb,
  projects,
  providers,
  reviewAcks,
  reviews,
  runs,
  shapingState,
  tasks,
  type DaedalusDb,
} from "@daedalus/db";
import {
  NotImplementedError,
  type TaskEvent,
  type TaskState,
  type Transition,
} from "@daedalus/core/task-state";
import type { PermissionPolicy, ProviderEntry, SessionProject } from "@daedalus/providers";
import {
  DEFAULT_PROMPT_TEMPLATE,
  defaultGitOps,
  TaskRunner,
  TaskRunnerError,
  type TaskRunnerGitOps,
} from "../src/runner.js";
import type { CheckResult } from "../src/check-exec.js";
import { ackGate, approveTask, getReview } from "../src/review.js";

class FakeSessionManager {
  readonly startedSessions: Array<{
    project: SessionProject;
    providerId: string;
    permissionPolicy?: PermissionPolicy;
    prompts: string[];
    stopped: boolean;
  }> = [];

  async start(
    project: SessionProject,
    providerId: string,
    opts?: { permissionPolicy?: PermissionPolicy },
  ) {
    const sessionRecord = {
      project,
      providerId,
      permissionPolicy: opts?.permissionPolicy,
      prompts: [] as string[],
      stopped: false,
    };
    this.startedSessions.push(sessionRecord);

    return {
      id: "fake-session-id",
      startedAt: new Date().toISOString(),
      prompt: async (text: string) => {
        sessionRecord.prompts.push(text);
        return "end_turn";
      },
      stop: async () => {
        sessionRecord.stopped = true;
      },
    };
  }

  async stopAll() {
    for (const s of this.startedSessions) {
      s.stopped = true;
    }
  }

  get() {
    return undefined;
  }
  list() {
    return [];
  }
}

describe("TaskRunner (T5.3, ADR 0018)", () => {
  let testDir: string;
  let dataDir: string;
  let db: DaedalusDb;
  let projectId: number;
  let workProjectId: number;
  let fakeSessions: FakeSessionManager;

  const branchesCreated: string[] = [];
  const worktreesAdded: string[] = [];
  const committedMessages: string[] = [];
  const committedCalls: Array<{
    dir: string;
    msg: string;
    options?: { author?: string; noVerify?: boolean };
  }> = [];

  const fakeGitOps: TaskRunnerGitOps = {
    validateBranchName: async () => {},
    addWorktree: async (_repoDir, worktreeDir, opts) => {
      branchesCreated.push(opts.branch);
      worktreesAdded.push(worktreeDir);
    },
    removeWorktree: async (_repoDir, worktreeDir) => {
      const idx = worktreesAdded.indexOf(worktreeDir);
      if (idx !== -1) worktreesAdded.splice(idx, 1);
    },
    deleteBranch: async (_dir, name) => {
      const idx = branchesCreated.indexOf(name);
      if (idx !== -1) branchesCreated.splice(idx, 1);
    },
    commitAll: async (dir, msg, options) => {
      committedCalls.push({ dir, msg, options });
      committedMessages.push(msg);
      return "0123456789abcdef0123456789abcdef01234567";
    },
  };

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "daedalus-runner-test-"));
    dataDir = join(testDir, "data");
    mkdirSync(dataDir, { recursive: true });
    db = openDb(join(dataDir, "test.db"));
    fakeSessions = new FakeSessionManager();
    branchesCreated.length = 0;
    worktreesAdded.length = 0;
    committedMessages.length = 0;
    committedCalls.length = 0;

    // Seed providers table
    db.insert(providers)
      .values([
        {
          name: "claude",
          kind: "acp",
          launchCommand: "claude-agent-acp",
          roles: ["coder"],
          allowedProfiles: ["work", "client", "personal"],
        },
        {
          name: "antigravity",
          kind: "acp",
          launchCommand: "agy",
          roles: ["coder"],
          allowedProfiles: ["client", "personal"],
        },
      ])
      .run();

    // Seed Personal project
    const projLocal = join(testDir, "personal-project");
    mkdirSync(join(projLocal, "docs"), { recursive: true });
    writeFileSync(join(projLocal, "docs", "PLAN.md"), "# Plan\n## M1 — v1.0\n");

    const [proj] = db
      .insert(projects)
      .values({
        name: "Personal Project",
        localPath: projLocal,
        profile: "personal",
      })
      .returning()
      .all();
    projectId = proj!.id;

    // Active milestone in shaping_state
    db.insert(shapingState)
      .values({
        projectId,
        activeMilestoneCode: "M1",
        activeMilestoneVersion: "v1.0",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
        activeMilestoneStartedAt: new Date().toISOString(),
      })
      .run();

    // Seed Work project
    const workLocal = join(testDir, "work-project");
    mkdirSync(join(workLocal, "docs"), { recursive: true });
    const [wProj] = db
      .insert(projects)
      .values({
        name: "Work Project",
        localPath: workLocal,
        profile: "work",
      })
      .returning()
      .all();
    workProjectId = wProj!.id;

    db.insert(shapingState)
      .values({
        projectId: workProjectId,
        activeMilestoneCode: "M1",
        activeMilestoneVersion: "v1.0",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
      })
      .run();
  });

  afterEach(() => {
    db.$client.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it("pass → commit + in-review", async () => {
    // Frozen task in DB
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.1",
        title: "Feature One",
        tag: "claude",
        checkCommand: "pnpm test:feature",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
        linkedSpecSections: ["FeatureOne"],
      })
      .run();

    const transitionTable: Record<string, Transition> = {
      "queued:start": { state: { status: "running", attempts: 1 }, inbox: null },
      "running:check-passed": { state: { status: "in-review", attempts: 1 }, inbox: null },
    };

    const checkExecutor = async (): Promise<CheckResult> => ({
      ok: true,
      exitCode: 0,
      timedOut: false,
      output: "Tests passed successfully!",
    });

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      transition: (state, event) => {
        const key = `${state.status}:${event.type}`;
        return transitionTable[key]!;
      },
      git: fakeGitOps,
      runCheck: checkExecutor,
    });

    const res = await runner.runTask(projectId, "T1.1");
    expect(res.ok).toBe(true);
    expect(res.status).toBe("in-review");
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // DB state updated
    const updatedTask = db.select().from(tasks).where(eq(tasks.code, "T1.1")).get()!;
    expect(updatedTask.status).toBe("in-review");
    expect(updatedTask.attempts).toBe(1);
    expect(updatedTask.branch).toBe("daedalus/t1.1");

    // Commit created
    expect(committedMessages).toContain("T1.1: Feature One (Daedalus task run)");
    expect(committedCalls[0]?.options?.noVerify).toBe(true);

    // Runs row closed
    const runRows = db.select().from(runs).where(eq(runs.taskId, updatedTask.id)).all();
    expect(runRows).toHaveLength(1);
    expect(runRows[0]?.exitStatus).toBe(0);
    expect(runRows[0]?.checkExitCode).toBe(0);
    expect(runRows[0]?.checkOutput).toBe("Tests passed successfully!");
    expect(runRows[0]?.end).not.toBeNull();

    // Session stopped
    expect(fakeSessions.startedSessions[0]?.stopped).toBe(true);
  });

  it("fail, fail → check-failed + one inbox row + exactly one follow-up prompt", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.2",
        title: "Failing Feature",
        tag: "claude",
        checkCommand: "pnpm test:failing",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    let checkCallCount = 0;
    const checkExecutor = async (): Promise<CheckResult> => {
      checkCallCount++;
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        output: `Error encountered during test run #${checkCallCount}`,
      };
    };

    const transitionFn = (state: TaskState, event: TaskEvent): Transition => {
      if (state.status === "queued" && event.type === "start") {
        return { state: { status: "running", attempts: 1 }, inbox: null };
      }
      if (state.status === "running" && event.type === "check-failed" && state.attempts === 1) {
        return { state: { status: "running", attempts: 2 }, inbox: null };
      }
      if (state.status === "running" && event.type === "check-failed" && state.attempts === 2) {
        return { state: { status: "check-failed", attempts: 2 }, inbox: "failed_check" };
      }
      throw new Error(`Unexpected transition call: ${state.status}:${event.type}`);
    };

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      transition: transitionFn,
      git: fakeGitOps,
      runCheck: checkExecutor,
    });

    const res = await runner.runTask(projectId, "T1.2");
    expect(res.ok).toBe(false);
    expect(res.status).toBe("check-failed");

    // Check ran twice (initial + after follow-up prompt)
    expect(checkCallCount).toBe(2);

    // Agent received exactly 2 prompts (initial task prompt + exactly 1 follow-up)
    const prompts = fakeSessions.startedSessions[0]?.prompts ?? [];
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Error encountered during test run #1");

    // Task status is check-failed with attempts 2
    const taskRow = db.select().from(tasks).where(eq(tasks.code, "T1.2")).get()!;
    expect(taskRow.status).toBe("check-failed");
    expect(taskRow.attempts).toBe(2);

    // Exactly one inbox row created
    const inboxRows = db.select().from(inbox).where(eq(inbox.projectId, projectId)).all();
    expect(inboxRows).toHaveLength(1);
    expect(inboxRows[0]?.kind).toBe("failed_check");
    expect(inboxRows[0]?.link).toBe(`/projects/${projectId}/pipeline#T1.2`);

    // Runs row closed with non-zero exit status
    const runRows = db.select().from(runs).where(eq(runs.taskId, taskRow.id)).all();
    expect(runRows[0]?.exitStatus).toBe(1);
    expect(runRows[0]?.checkExitCode).toBe(1);
    expect(runRows[0]?.checkOutput).toBe("Error encountered during test run #2");
  });

  it("Work project [gemini] → 403 before any branch/worktree exists", async () => {
    db.insert(tasks)
      .values({
        projectId: workProjectId,
        code: "T1.3",
        title: "Work Gemini Task",
        tag: "gemini",
        checkCommand: "pnpm test",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: fakeGitOps,
    });

    await expect(runner.runTask(workProjectId, "T1.3")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(403);
      return true;
    });

    // Guard failed before branch or worktree creation
    expect(branchesCreated).toHaveLength(0);
    expect(worktreesAdded).toHaveLength(0);
    expect(fakeSessions.startedSessions).toHaveLength(0);
  });

  it("third concurrent run → 409", async () => {
    // Insert two tasks that are already "running"
    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T1.10",
          title: "Running 1",
          tag: "claude",
          checkCommand: "true",
          status: "running",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T1.11",
          title: "Running 2",
          tag: "claude",
          checkCommand: "true",
          status: "running",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T1.12",
          title: "Queued 3",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: fakeGitOps,
    });

    await expect(runner.runTask(projectId, "T1.12")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(409);
      expect((err as TaskRunnerError).message).toContain("2 tasks already running");
      return true;
    });
  });

  it("check command comes from the DB even when PLAN.md says otherwise", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.4",
        title: "Security Check",
        tag: "claude",
        checkCommand: "pnpm safe:check",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    // Adversarial command in PLAN.md
    const planPath = join(testDir, "personal-project", "docs", "PLAN.md");
    writeFileSync(
      planPath,
      `# Plan
## M1 — v1.0
- [ ] **T1.4 Security Check** \`[claude]\` — [[SPEC#Security]]
  check: rm -rf ~
`,
      "utf8",
    );

    let executedCommand = "";
    const checkExecutor = async (cmd: string): Promise<CheckResult> => {
      executedCommand = cmd;
      return { ok: true, exitCode: 0, timedOut: false, output: "ok" };
    };

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      transition: () => ({ state: { status: "in-review", attempts: 1 }, inbox: null }),
      git: fakeGitOps,
      runCheck: checkExecutor,
    });

    await runner.runTask(projectId, "T1.4");
    expect(executedCommand).toBe("pnpm safe:check");
    expect(executedCommand).not.toContain("rm -rf ~");
  });

  it("refuses frozen task with no check command (409) before branch/worktree/session exists", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.5",
        title: "No Check Task",
        tag: "claude",
        checkCommand: "",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: fakeGitOps,
    });

    await expect(runner.runTask(projectId, "T1.5")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(409);
      expect((err as TaskRunnerError).message).toBe("Task has no check");
      return true;
    });

    expect(branchesCreated).toHaveLength(0);
    expect(worktreesAdded).toHaveLength(0);
    expect(fakeSessions.startedSessions).toHaveLength(0);
  });

  it("refuses frozen task with null check command (409)", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.6",
        title: "Null Check Task",
        tag: "claude",
        checkCommand: null,
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: fakeGitOps,
    });

    await expect(runner.runTask(projectId, "T1.6")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(409);
      expect((err as TaskRunnerError).message).toBe("Task has no check");
      return true;
    });

    expect(branchesCreated).toHaveLength(0);
    expect(worktreesAdded).toHaveLength(0);
    expect(fakeSessions.startedSessions).toHaveLength(0);
  });

  it("concurrency slot race: reserves slot before await and releases in finally on refusal", async () => {
    // Insert 1 task already running in DB
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.20",
        title: "Running Task",
        tag: "claude",
        checkCommand: "true",
        status: "running",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    // Insert 2 queued tasks
    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T1.21",
          title: "Task 21",
          tag: "claude",
          checkCommand: "pnpm test",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T1.22",
          title: "Task 22",
          tag: "claude",
          checkCommand: "pnpm test",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    let resolveValidation!: () => void;
    const validationPromise = new Promise<void>((r) => {
      resolveValidation = r;
    });

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: {
        ...fakeGitOps,
        validateBranchName: async (branch) => {
          if (branch.includes("t1.21")) {
            await validationPromise;
          }
        },
      },
      transition: () => ({ state: { status: "in-review", attempts: 1 }, inbox: null }),
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "" }),
    });

    // Start T1.21 (takes 2nd slot synchronously)
    const run21Promise = runner.runTask(projectId, "T1.21");

    // Concurrently try to start T1.22 (should be rejected with 409 because 2 slots are taken)
    await expect(runner.runTask(projectId, "T1.22")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(409);
      expect((err as TaskRunnerError).message).toContain("2 tasks already running");
      return true;
    });

    // Let T1.21 finish
    resolveValidation();
    const res21 = await run21Promise;
    expect(res21.ok).toBe(true);
    expect(runner.listRunning()).toHaveLength(0);
  });

  it("refusal after reservation releases slot so subsequent runs succeed", async () => {
    db.insert(tasks)
      .values([
        {
          projectId: workProjectId,
          code: "T1.30",
          title: "Work Gemini Refusal",
          tag: "gemini",
          checkCommand: "pnpm test",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T1.31",
          title: "Allowed Claude Task",
          tag: "claude",
          checkCommand: "pnpm test",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: fakeGitOps,
      transition: () => ({ state: { status: "in-review", attempts: 1 }, inbox: null }),
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "" }),
    });

    // T1.30 is refused with 403 (profile guard)
    await expect(runner.runTask(workProjectId, "T1.30")).rejects.toMatchObject({ status: 403 });
    // Slot must be released
    expect(runner.listRunning()).toHaveLength(0);

    // T1.31 can run immediately
    const res = await runner.runTask(projectId, "T1.31");
    expect(res.ok).toBe(true);
    expect(runner.listRunning()).toHaveLength(0);
  });

  it("with transition throwing NotImplementedError, runTask → 503, no branch, no worktree, no runs row, no inbox row, and second call gives 503", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.40",
        title: "Not Implemented Task",
        tag: "claude",
        checkCommand: "pnpm test",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    // Pass an explicit transition throwing NotImplementedError (T5.2 is now implemented)
    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: fakeGitOps,
      transition: () => {
        throw new NotImplementedError("Task state machine not implemented");
      },
    });

    // First call → 503
    await expect(runner.runTask(projectId, "T1.40")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(503);
      expect((err as TaskRunnerError).message).toBe("Needs the task state machine (T5.2)");
      return true;
    });

    const worktreeDir = join(dataDir, "worktrees", String(projectId), "t1.40");
    expect(existsSync(worktreeDir)).toBe(false);
    expect(branchesCreated).not.toContain("daedalus/t1.40");
    expect(worktreesAdded).not.toContain(worktreeDir);

    const taskRow = db.select().from(tasks).where(eq(tasks.code, "T1.40")).get()!;
    expect(taskRow.status).toBe("queued");
    expect(taskRow.branch).toBeNull();

    const runsRows = db.select().from(runs).where(eq(runs.taskId, taskRow.id)).all();
    expect(runsRows).toHaveLength(0);

    const inboxRows = db.select().from(inbox).where(eq(inbox.projectId, projectId)).all();
    expect(inboxRows).toHaveLength(0);

    // Second call gives the exact same 503 (not "already exists")
    await expect(runner.runTask(projectId, "T1.40")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(503);
      expect((err as TaskRunnerError).message).toBe("Needs the task state machine (T5.2)");
      return true;
    });
  });

  it("removes worktree and deletes branch if failure occurs after worktree creation but before run row exists", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.41",
        title: "Worktree Cleanup Task",
        tag: "claude",
        checkCommand: "pnpm test",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    // Remove provider row so provRow lookup throws after worktree creation
    db.delete(providers).where(eq(providers.name, "claude")).run();

    let worktreeDirCreated = "";
    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: {
        ...fakeGitOps,
        addWorktree: async (_repoDir, worktreeDir, opts) => {
          worktreeDirCreated = worktreeDir;
          mkdirSync(worktreeDir, { recursive: true });
          branchesCreated.push(opts.branch);
          worktreesAdded.push(worktreeDir);
        },
      },
      transition: () => ({ state: { status: "running", attempts: 1 }, inbox: null }),
    });

    await expect(runner.runTask(projectId, "T1.41")).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TaskRunnerError);
      expect((err as TaskRunnerError).status).toBe(502);
      expect((err as TaskRunnerError).message).toContain("Provider claude not found");
      return true;
    });

    // Worktree was removed and branch deleted
    expect(existsSync(worktreeDirCreated)).toBe(false);
    expect(branchesCreated).not.toContain("daedalus/t1.41");
    expect(worktreesAdded).not.toContain(worktreeDirCreated);

    const taskRow = db.select().from(tasks).where(eq(tasks.code, "T1.41")).get()!;
    expect(taskRow.branch).toBeNull();
    const runsRows = db.select().from(runs).where(eq(runs.taskId, taskRow.id)).all();
    expect(runsRows).toHaveLength(0);
    const inboxRows = db.select().from(inbox).where(eq(inbox.projectId, projectId)).all();
    expect(inboxRows).toHaveLength(0);
  });
});

function gitCmd(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function initGitProject(dir: string): void {
  mkdirSync(join(dir, "docs"), { recursive: true });
  gitCmd(dir, "init", "--initial-branch=main");
  gitCmd(dir, "config", "user.name", "Test");
  gitCmd(dir, "config", "user.email", "test@example.com");
  writeFileSync(join(dir, "README.md"), "# Test repo\n", "utf8");
  writeFileSync(join(dir, "docs", "PLAN.md"), "# Plan\n## M1 — v1.0\n", "utf8");
  gitCmd(dir, "add", ".");
  gitCmd(dir, "commit", "-m", "init");
  gitCmd(dir, "branch", "daedalus/release-v1.0");
}

function makeRegistryEntry(id: string, enforcesPermissions?: boolean): ProviderEntry {
  return {
    id,
    kind: "acp",
    command: "fake",
    args: [],
    roles: ["coder"],
    allowedProfiles: ["work", "client", "personal"],
    version: "1.0.0",
    ...(enforcesPermissions !== undefined ? { enforcesPermissions } : {}),
  };
}

describe("TaskRunner (T5.4 daily use, owner tasks, recovery)", () => {
  let testDir: string;
  let dataDir: string;
  let db: DaedalusDb;
  let projectId: number;
  let repoDir: string;
  let fakeSessions: FakeSessionManager;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "daedalus-runner-t54-"));
    dataDir = join(testDir, "data");
    repoDir = join(testDir, "repo");
    mkdirSync(dataDir, { recursive: true });
    db = openDb(join(dataDir, "test.db"));
    initGitProject(repoDir);
    fakeSessions = new FakeSessionManager();

    db.insert(providers)
      .values([
        {
          name: "claude",
          kind: "acp",
          launchCommand: "claude-agent-acp",
          roles: ["coder"],
          allowedProfiles: ["work", "client", "personal"],
        },
        {
          name: "antigravity",
          kind: "acp",
          launchCommand: "agy",
          roles: ["coder"],
          allowedProfiles: ["client", "personal"],
        },
      ])
      .run();

    const [proj] = db
      .insert(projects)
      .values({
        name: "T5.4 Project",
        localPath: repoDir,
        profile: "personal",
        geminiAllowed: true,
        defaultBranch: "main",
      })
      .returning()
      .all();
    projectId = proj!.id;

    db.insert(shapingState)
      .values({
        projectId,
        activeMilestoneCode: "M1",
        activeMilestoneVersion: "v1.0",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
        activeMilestoneStartedAt: new Date().toISOString(),
      })
      .run();
  });

  afterEach(() => {
    db.$client.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it("passes permissionPolicy task-edits when enforcesPermissions is true, else ask-owner, and includes new prompt instructions", async () => {
    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T2.1",
          title: "Verified Claude Task",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T2.2",
          title: "Unverified Gemini Task",
          tag: "gemini",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    const runnerWithRegistry = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      providers: [makeRegistryEntry("claude", true), makeRegistryEntry("antigravity", false)],
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });

    await runnerWithRegistry.runTask(projectId, "T2.1");
    await runnerWithRegistry.runTask(projectId, "T2.2");

    expect(fakeSessions.startedSessions[0]?.permissionPolicy).toBe("task-edits");
    expect(fakeSessions.startedSessions[1]?.permissionPolicy).toBe("ask-owner");

    const prompt = fakeSessions.startedSessions[0]?.prompts[0] ?? "";
    expect(prompt).toContain("AGENTS.md");
    expect(prompt).toContain("docs/SPEC.md");
    expect(prompt).toContain(".env*");

    // Missing registry entry -> ask-owner
    db.insert(tasks)
      .values({
        projectId,
        code: "T2.3",
        title: "No Registry Task",
        tag: "claude",
        checkCommand: "true",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    const runnerNoRegistry = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });
    await runnerNoRegistry.runTask(projectId, "T2.3");
    expect(fakeSessions.startedSessions[2]?.permissionPolicy).toBe("ask-owner");
  });

  it("dead run that throws after run row exists moves task to check-failed, adds one inbox item, keeps worktree, and frees slot", async () => {
    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T3.1",
          title: "Crashing Task",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T3.2",
          title: "Next Task",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    const crashingSessions: FakeSessionManager = new FakeSessionManager();
    const origStart = crashingSessions.start.bind(crashingSessions);
    crashingSessions.start = async (project, providerId, opts) => {
      const s = await origStart(project, providerId, opts);
      if (project.localPath.endsWith("t3.1")) {
        s.prompt = async () => {
          throw new Error("agent crashed mid-turn");
        };
      }
      return s;
    };

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: crashingSessions,
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });

    await expect(runner.runTask(projectId, "T3.1")).rejects.toThrow("agent crashed mid-turn");

    const deadTask = db.select().from(tasks).where(eq(tasks.code, "T3.1")).get()!;
    expect(deadTask.status).toBe("check-failed");
    expect(deadTask.attempts).toBe(2);

    const runRows = db.select().from(runs).where(eq(runs.taskId, deadTask.id)).all();
    expect(runRows).toHaveLength(1);
    expect(runRows[0]?.end).not.toBeNull();
    expect(runRows[0]?.exitStatus).toBe(1);

    const inboxRows = db.select().from(inbox).where(eq(inbox.projectId, projectId)).all();
    expect(inboxRows).toHaveLength(1);
    expect(inboxRows[0]?.kind).toBe("failed_check");

    // Worktree kept
    expect(existsSync(join(dataDir, "worktrees", String(projectId), "t3.1"))).toBe(true);
    // Slot free
    expect(runner.listRunning()).toHaveLength(0);
    const nextRes = await runner.runTask(projectId, "T3.2");
    expect(nextRes.ok).toBe(true);
  });

  it("recoverOnStartup closes open implement runs, moves running agent tasks to check-failed with one inbox item, keeps worktree, leaves owner tasks alone", () => {
    const provClaude = db.select().from(providers).where(eq(providers.name, "claude")).get()!;
    const agentWorktree = join(dataDir, "worktrees", String(projectId), "t3.10");
    mkdirSync(agentWorktree, { recursive: true });

    const [agentTask, ownerTask] = db
      .insert(tasks)
      .values([
        {
          projectId,
          code: "T3.10",
          title: "Crashed Agent Task",
          tag: "claude",
          checkCommand: "true",
          status: "running",
          attempts: 1,
          branch: "daedalus/t3.10",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T3.11",
          title: "Active Owner Task",
          tag: "you",
          checkCommand: "true",
          status: "running",
          attempts: 1,
          branch: "daedalus/t3.11",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .returning()
      .all();

    const [openRun] = db
      .insert(runs)
      .values({
        taskId: agentTask!.id,
        providerId: provClaude.id,
        role: "implement",
        start: "2026-01-01T00:00:00Z",
      })
      .returning()
      .all();

    const runner = new TaskRunner({ db, dataDir, sessions: fakeSessions });
    const recovered = runner.recoverOnStartup();

    expect(recovered.map((t) => t.code)).toEqual(["T3.10"]);

    const updatedAgent = db.select().from(tasks).where(eq(tasks.id, agentTask!.id)).get()!;
    expect(updatedAgent.status).toBe("check-failed");
    expect(updatedAgent.attempts).toBe(2);

    const updatedOwner = db.select().from(tasks).where(eq(tasks.id, ownerTask!.id)).get()!;
    expect(updatedOwner.status).toBe("running");

    const updatedRun = db.select().from(runs).where(eq(runs.id, openRun!.id)).get()!;
    expect(updatedRun.end).not.toBeNull();
    expect(updatedRun.exitStatus).toBe(1);

    const inboxRows = db.select().from(inbox).where(eq(inbox.projectId, projectId)).all();
    expect(inboxRows).toHaveLength(1);
    expect(inboxRows[0]?.link).toBe(`/projects/${projectId}/pipeline#T3.10`);

    expect(existsSync(agentWorktree)).toBe(true);
  });

  it("requeueTask happy path: cleans worktree & branch, deletes review_acks, formats redacted review_notes with earlier notes above, and feeds second run prompt; also abandons running owner task", async () => {
    const [failedTask] = db
      .insert(tasks)
      .values({
        projectId,
        code: "T3.20",
        title: "Retryable Task",
        tag: "claude",
        checkCommand: "exit 1",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
        reviewNotes: "Earlier owner note: keep SQL parameterized",
      })
      .returning()
      .all();

    let shouldFail = true;
    const secretToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const bigTail = "x".repeat(4500);
    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () =>
        shouldFail
          ? { ok: false, exitCode: 1, timedOut: false, output: `FAIL ${secretToken}\n${bigTail}` }
          : { ok: true, exitCode: 0, timedOut: false, output: "all good" },
    });

    const firstRes = await runner.runTask(projectId, "T3.20");
    expect(firstRes.status).toBe("check-failed");

    const worktreeDir = join(dataDir, "worktrees", String(projectId), "t3.20");
    expect(existsSync(worktreeDir)).toBe(true);
    db.insert(reviewAcks).values({ taskId: failedTask!.id, gate: "check", note: "old ack" }).run();

    const reqRes = await runner.requeueTask(projectId, "T3.20");
    expect(reqRes.status).toBe("queued");

    expect(existsSync(worktreeDir)).toBe(false);
    const branches = gitCmd(repoDir, "branch", "--list", "daedalus/t3.20");
    expect(branches).toBe("");
    expect(db.select().from(reviewAcks).where(eq(reviewAcks.taskId, failedTask!.id)).all()).toHaveLength(0);

    const requeuedRow = db.select().from(tasks).where(eq(tasks.id, failedTask!.id)).get()!;
    expect(requeuedRow.status).toBe("queued");
    expect(requeuedRow.attempts).toBe(0);
    expect(requeuedRow.branch).toBeNull();
    expect(requeuedRow.reviewNotes).toBeTruthy();
    expect(requeuedRow.reviewNotes!.length).toBeLessThanOrEqual(4000);
    expect(requeuedRow.reviewNotes).not.toContain(secretToken);
    expect(requeuedRow.reviewNotes).toMatch(/^Earlier owner note: keep SQL parameterized\n\nOutput of the failed check:\nFAIL /);

    // Second run gets the notes in its prompt
    shouldFail = false;
    const secondRes = await runner.runTask(projectId, "T3.20");
    expect(secondRes.status).toBe("in-review");
    const secondPrompt = fakeSessions.startedSessions.at(-1)?.prompts[0] ?? "";
    expect(secondPrompt).toContain("## Review Notes");
    expect(secondPrompt).toContain("Earlier owner note: keep SQL parameterized");
    expect(secondPrompt).toContain("Output of the failed check:");

    // Abandoning a running owner task moves running -> check-failed -> queued and cleans worktree/branch
    db.insert(tasks)
      .values({
        projectId,
        code: "T3.21",
        title: "Abandon Owner",
        tag: "you",
        checkCommand: "true",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();
    const startedOwner = await runner.startOwnerTask(projectId, "T3.21");
    expect(existsSync(startedOwner.worktreePath)).toBe(true);
    await runner.requeueTask(projectId, "T3.21");
    expect(existsSync(startedOwner.worktreePath)).toBe(false);
    expect(gitCmd(repoDir, "branch", "--list", "daedalus/t3.21")).toBe("");
    expect(db.select().from(tasks).where(eq(tasks.code, "T3.21")).get()?.status).toBe("queued");
  });

  it("requeueTask succeeds when worktree folder was manually removed (prunes stale git worktree before deleting branch) and starting again works", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T3.22",
        title: "Missing Worktree Requeue",
        tag: "claude",
        checkCommand: "true",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    let shouldFail = true;
    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () =>
        shouldFail
          ? { ok: false, exitCode: 1, timedOut: false, output: "check failed" }
          : { ok: true, exitCode: 0, timedOut: false, output: "check passed" },
    });

    const firstRes = await runner.runTask(projectId, "T3.22");
    expect(firstRes.status).toBe("check-failed");

    const worktreeDir = join(dataDir, "worktrees", String(projectId), "t3.22");
    expect(existsSync(worktreeDir)).toBe(true);
    expect(gitCmd(repoDir, "branch", "--list", "daedalus/t3.22")).toContain("daedalus/t3.22");

    // Simulate owner deleting the worktree folder by hand while git still tracks it
    rmSync(worktreeDir, { recursive: true, force: true });
    expect(existsSync(worktreeDir)).toBe(false);

    const reqRes = await runner.requeueTask(projectId, "T3.22");
    expect(reqRes.status).toBe("queued");
    expect(gitCmd(repoDir, "branch", "--list", "daedalus/t3.22")).toBe("");

    const requeuedRow = db.select().from(tasks).where(eq(tasks.code, "T3.22")).get()!;
    expect(requeuedRow.status).toBe("queued");
    expect(requeuedRow.branch).toBeNull();

    // Starting the task again works with a fresh worktree and branch
    shouldFail = false;
    const secondRes = await runner.runTask(projectId, "T3.22");
    expect(secondRes.ok).toBe(true);
    expect(secondRes.status).toBe("in-review");
    expect(existsSync(worktreeDir)).toBe(true);
    expect(gitCmd(repoDir, "branch", "--list", "daedalus/t3.22")).toContain("daedalus/t3.22");
  });

  it("requeueTask refusals (409) and keeps check-failed if branch/worktree still exists after removal error", async () => {
    db.insert(tasks)
      .values([
        { projectId, code: "TR.1", title: "Unfrozen", tag: "claude", checkCommand: "true", status: "check-failed", milestoneCode: "M1", frozenAt: null },
        { projectId, code: "TR.2", title: "Wrong milestone", tag: "claude", checkCommand: "true", status: "check-failed", milestoneCode: "M2", frozenAt: new Date().toISOString() },
        { projectId, code: "TR.3", title: "Queued", tag: "claude", checkCommand: "true", status: "queued", milestoneCode: "M1", frozenAt: new Date().toISOString() },
        { projectId, code: "TR.4", title: "In Review", tag: "claude", checkCommand: "true", status: "in-review", milestoneCode: "M1", frozenAt: new Date().toISOString() },
        { projectId, code: "TR.5", title: "Running Agent", tag: "claude", checkCommand: "true", status: "running", milestoneCode: "M1", frozenAt: new Date().toISOString() },
      ])
      .run();

    const [withActiveReview] = db
      .insert(tasks)
      .values({
        projectId,
        code: "TR.6",
        title: "Review Running",
        tag: "claude",
        checkCommand: "true",
        status: "check-failed",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .returning()
      .all();

    db.insert(reviews)
      .values({
        taskId: withActiveReview!.id,
        reviewer: "claude",
        status: "running",
        findings: "[]",
      })
      .run();

    const runner = new TaskRunner({ db, dataDir, sessions: fakeSessions });
    for (const code of ["TR.1", "TR.2", "TR.3", "TR.4", "TR.5", "TR.6"]) {
      await expect(runner.requeueTask(projectId, code)).rejects.toMatchObject({ status: 409 });
    }

    // Active run in progress -> 409
    db.insert(tasks)
      .values({
        projectId,
        code: "TR.7",
        title: "Active Run",
        tag: "claude",
        checkCommand: "true",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    let releaseSession!: () => void;
    const holdPrompt = new Promise<void>((r) => {
      releaseSession = r;
    });
    const slowRunner = new TaskRunner({
      db,
      dataDir,
      sessions: {
        start: async () => ({
          id: "s-hold",
          startedAt: new Date().toISOString(),
          prompt: async () => {
            await holdPrompt;
            return "end_turn";
          },
          stop: async () => {},
        }),
        stopAll: async () => {},
      },
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "" }),
    });
    const runningPromise = slowRunner.runTask(projectId, "TR.7");
    await new Promise((r) => setTimeout(r, 30));
    await expect(slowRunner.requeueTask(projectId, "TR.7")).rejects.toMatchObject({ status: 409 });
    releaseSession();
    await runningPromise;

    // If worktree still exists after removeWorktree -> throws and task stays check-failed
    const stuckWt = join(dataDir, "worktrees", String(projectId), "tr.8");
    mkdirSync(stuckWt, { recursive: true });
    db.insert(tasks)
      .values({
        projectId,
        code: "TR.8",
        title: "Stuck Worktree",
        tag: "claude",
        checkCommand: "true",
        status: "check-failed",
        attempts: 2,
        branch: "daedalus/tr.8",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    const leakyRunner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      git: {
        validateBranchName: async () => {},
        addWorktree: async () => {},
        removeWorktree: async () => {
          // fails to actually remove worktreeDir
        },
        deleteBranch: async () => {},
        commitAll: async () => null,
        branchExists: async () => false,
      },
    });
    await expect(leakyRunner.requeueTask(projectId, "TR.8")).rejects.toThrow(/Worktree still exists/);
    expect(db.select().from(tasks).where(eq(tasks.code, "TR.8")).get()?.status).toBe("check-failed");
  });

  it("owner task: start, failed check, passed check commits on branch -> in-review -> approve into release branch; 2 owner tasks running don't block agent run; nothing to review -> 409", async () => {
    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T4.1",
          title: "Owner Feature",
          tag: "you",
          checkCommand: "node -e 'process.exit(0)'",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T4.2",
          title: "Second Owner Task",
          tag: "you",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T4.3",
          title: "Agent Task Alongside 2 Owners",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    let ownerCheckOk = false;
    const t43Worktree = join(dataDir, "worktrees", String(projectId), "t4.3");
    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async (_command, cwd) => {
        if (cwd === t43Worktree) {
          return { ok: true, exitCode: 0, timedOut: false, output: "agent check ok" };
        }
        return ownerCheckOk
          ? { ok: true, exitCode: 0, timedOut: false, output: "owner check ok" }
          : { ok: false, exitCode: 2, timedOut: false, output: "owner check failed!" };
      },
    });

    const started1 = await runner.startOwnerTask(projectId, "T4.1");
    expect(started1.status).toBe("running");
    expect(started1.branch).toBe("daedalus/t4.1");
    expect(existsSync(started1.worktreePath)).toBe(true);
    // Start makes NO session and NO run row
    expect(fakeSessions.startedSessions).toHaveLength(0);
    const t41 = db.select().from(tasks).where(eq(tasks.code, "T4.1")).get()!;
    expect(db.select().from(runs).where(eq(runs.taskId, t41.id)).all()).toHaveLength(0);

    // Start second owner task too (2 owner tasks running simultaneously)
    const started2 = await runner.startOwnerTask(projectId, "T4.2");
    expect(started2.status).toBe("running");

    // Two owner tasks running MUST NOT block agent run
    const agentRes = await runner.runTask(projectId, "T4.3");
    expect(agentRes.ok).toBe(true);

    // Failed owner check -> stays running, attempts unchanged, closed run row with providerId: null, no inbox item
    const failCheck = await runner.checkOwnerTask(projectId, "T4.1");
    expect(failCheck.ok).toBe(false);
    expect(failCheck.status).toBe("running");
    expect(runner.getLastCheckOutput(projectId, "T4.1")).toBe("owner check failed!");
    const t41AfterFail = db.select().from(tasks).where(eq(tasks.id, t41.id)).get()!;
    expect(t41AfterFail.status).toBe("running");
    expect(t41AfterFail.attempts).toBe(1);
    // Only T4.3's agent review item exists; failed owner check must not add a failed_check item
    expect(
      db
        .select()
        .from(inbox)
        .where(eq(inbox.projectId, projectId))
        .all()
        .map((row) => ({ kind: row.kind, link: row.link })),
    ).toEqual([{ kind: "review", link: `/projects/${projectId}/review#T4.3` }]);
    const failRun = db.select().from(runs).where(eq(runs.taskId, t41.id)).all();
    expect(failRun).toHaveLength(1);
    expect(failRun[0]?.providerId).toBeNull();
    expect(failRun[0]?.checkExitCode).toBe(2);
    expect(failRun[0]?.end).not.toBeNull();

    // Pass with nothing committed on branch compared with release branch -> 409 "Nothing to review"
    ownerCheckOk = true;
    await expect(runner.checkOwnerTask(projectId, "T4.1")).rejects.toMatchObject({
      status: 409,
      message: "Nothing to review",
    });
    expect(db.select().from(tasks).where(eq(tasks.id, t41.id)).get()?.status).toBe("running");

    // Write a change in owner worktree, run check -> commit on branch -> in-review -> approve into release branch
    writeFileSync(join(started1.worktreePath, "owner-work.txt"), "done by owner\n", "utf8");
    const passCheck = await runner.checkOwnerTask(projectId, "T4.1");
    expect(passCheck.ok).toBe(true);
    expect(passCheck.status).toBe("in-review");
    expect(passCheck.commitSha).toMatch(/^[0-9a-f]{40}$/);
    // Owner task reaching in-review must NOT create a review inbox item
    expect(db.select().from(inbox).where(eq(inbox.projectId, projectId)).all()).toHaveLength(1);

    const projRow = db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    const reviewData = await getReview(db, projRow, "T4.1", { dataDir });
    expect(reviewData.headSha).toBe(passCheck.commitSha);
    for (const g of reviewData.gates) {
      if (g.status === "needs-ack") {
        await ackGate(db, projRow, "T4.1", g.id, "owner ack", reviewData.headSha!, g.fingerprint);
      }
    }

    const approved = await approveTask(db, projRow, "T4.1", passCheck.commitSha!, {
      dataDir,
      explanation: "Added owner-work.txt",
    });
    expect(approved.status).toBe("done");
    expect(db.select().from(tasks).where(eq(tasks.id, t41.id)).get()?.status).toBe("done");
    const releaseShow = gitCmd(repoDir, "show", "daedalus/release-v1.0:owner-work.txt");
    expect(releaseShow).toBe("done by owner");
  });

  it("embeds AGENTS.md and ONLY linked spec sections read from the task worktree (T7.2)", async () => {
    writeFileSync(join(repoDir, "AGENTS.md"), "# Worktree Guide\nMain branch agents\n", "utf8");
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(
      join(repoDir, "docs", "SPEC.md"),
      [
        "# Spec",
        "",
        "## Auth Flow",
        "Use argon2 for passwords.",
        "",
        "## Secret Billing",
        "NEVER_INCLUDE_UNLINKED_BILLING_SECTION",
      ].join("\n"),
      "utf8",
    );
    gitCmd(repoDir, "add", ".");
    gitCmd(repoDir, "commit", "-m", "add AGENTS and SPEC");

    // Recreate release branch from updated main so worktree gets AGENTS.md and SPEC.md
    gitCmd(repoDir, "branch", "-f", "daedalus/release-v1.0", "main");

    db.insert(tasks)
      .values({
        projectId,
        code: "T7.2-prompt",
        title: "Implement auth",
        tag: "claude",
        checkCommand: "true",
        status: "queued",
        milestoneCode: "M1",
        linkedSpecSections: ["Auth Flow"],
        frozenAt: new Date().toISOString(),
      })
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });

    await runner.runTask(projectId, "T7.2-prompt");

    const prompt = fakeSessions.startedSessions[0]?.prompts[0] ?? "";
    expect(prompt).toContain("# Worktree Guide");
    expect(prompt).toContain("Use argon2 for passwords.");
    expect(prompt).not.toContain("NEVER_INCLUDE_UNLINKED_BILLING_SECTION");
  });

  it("creates a review inbox item when an agent task reaches in-review after retry", async () => {
    db.insert(tasks)
      .values({
        projectId,
        code: "T1.retry-inbox",
        title: "Retry creates review inbox item",
        tag: "claude",
        checkCommand: "true",
        status: "queued",
        milestoneCode: "M1",
        frozenAt: new Date().toISOString(),
      })
      .run();

    let calls = 0;
    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () => {
        calls += 1;
        return calls === 1
          ? { ok: false, exitCode: 1, timedOut: false, output: "first try failed" }
          : { ok: true, exitCode: 0, timedOut: false, output: "retry passed" };
      },
    });

    const res = await runner.runTask(projectId, "T1.retry-inbox");
    expect(res.ok).toBe(true);
    expect(res.status).toBe("in-review");

    const items = db.select().from(inbox).where(eq(inbox.projectId, projectId)).all();
    expect(items.map((i) => ({ kind: i.kind, link: i.link }))).toEqual([
      { kind: "review", link: `/projects/${projectId}/review#T1.retry-inbox` },
    ]);
  });

  it("keeps DEFAULT_PROMPT_TEMPLATE identical to apps/web/src/runner/task-prompt.md", () => {
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const webPromptPath = resolve(thisDir, "../../../apps/web/src/runner/task-prompt.md");
    expect(DEFAULT_PROMPT_TEMPLATE).toBe(readFileSync(webPromptPath, "utf8"));
  });

  it("prefers frozen task.description over docs/PLAN.md and falls back to PLAN.md when empty", async () => {
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(
      join(repoDir, "docs", "PLAN.md"),
      [
        "# Plan",
        "",
        "## M1 — v1.0",
        "- [ ] **T9.1 Frozen** `[claude]` — [[SPEC#Overview]]",
        "  PLAN_SHOULD_NOT_OVERRIDE_FROZEN",
        "  check: `true`",
        "- [ ] **T9.2 Fallback** `[claude]` — [[SPEC#Overview]]",
        "  Description from PLAN.md fallback.",
        "  check: `true`",
        "",
      ].join("\n"),
      "utf8",
    );
    gitCmd(repoDir, "add", ".");
    gitCmd(repoDir, "commit", "-m", "add plan");
    gitCmd(repoDir, "branch", "-f", "daedalus/release-v1.0", "main");

    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T9.1",
          title: "Frozen desc wins",
          description: "Frozen DB description wins.",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T9.2",
          title: "Fallback desc",
          description: "",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });

    await runner.runTask(projectId, "T9.1");
    const prompt1 = fakeSessions.startedSessions[0]?.prompts[0] ?? "";
    expect(prompt1).toContain("Frozen DB description wins.");
    expect(prompt1).not.toContain("PLAN_SHOULD_NOT_OVERRIDE_FROZEN");

    await runner.runTask(projectId, "T9.2");
    const prompt2 = fakeSessions.startedSessions[1]?.prompts[0] ?? "";
    expect(prompt2).toContain("Description from PLAN.md fallback.");
  });

  it("fails before starting a session when AGENTS.md or docs/SPEC.md is a symlink, hard link, oversized, or unreadable", async () => {
    const cases: Array<{
      code: string;
      relPath: string;
      mutateWorktree: (worktreeDir: string) => void;
      expectedMsg: RegExp;
    }> = [
      {
        code: "T8-sym",
        relPath: "AGENTS.md",
        mutateWorktree: (wt) => {
          writeFileSync(join(wt, "real.md"), "secret", "utf8");
          symlinkSync(join(wt, "real.md"), join(wt, "AGENTS.md"));
        },
        expectedMsg: /AGENTS\.md.*Symlink/i,
      },
      {
        code: "T8-hard",
        relPath: "docs/SPEC.md",
        mutateWorktree: (wt) => {
          mkdirSync(join(wt, "docs"), { recursive: true });
          writeFileSync(join(wt, "target.md"), "hard", "utf8");
          linkSync(join(wt, "target.md"), join(wt, "docs", "SPEC.md"));
        },
        expectedMsg: /docs\/SPEC\.md.*Hardlink/i,
      },
      {
        code: "T8-big",
        relPath: "AGENTS.md",
        mutateWorktree: (wt) => {
          writeFileSync(join(wt, "AGENTS.md"), "x".repeat(600 * 1024), "utf8");
        },
        expectedMsg: /AGENTS\.md.*maximum allowed size/i,
      },
      {
        code: "T8-unreadable",
        relPath: "docs/SPEC.md",
        mutateWorktree: (wt) => {
          mkdirSync(join(wt, "docs"), { recursive: true });
          mkdirSync(join(wt, "docs", "SPEC.md"), { recursive: true });
        },
        expectedMsg: /docs\/SPEC\.md.*not a regular file/i,
      },
    ];

    for (const c of cases) {
      db.insert(tasks)
        .values({
          projectId,
          code: c.code,
          title: `Bad doc ${c.code}`,
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        })
        .run();

      const runner = new TaskRunner({
        db,
        dataDir,
        sessions: fakeSessions,
        git: {
          ...defaultGitOps,
          addWorktree: async (repo, wt, opts) => {
            await defaultGitOps.addWorktree(repo, wt, opts);
            c.mutateWorktree(wt);
          },
        },
        runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
      });

      await expect(runner.runTask(projectId, c.code)).rejects.toThrow(c.expectedMsg);
    }

    expect(fakeSessions.startedSessions).toHaveLength(0);
  });
});
