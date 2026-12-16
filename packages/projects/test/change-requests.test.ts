import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  approvedMocks,
  changeRequests,
  gateFindings,
  gateRuns,
  openDb,
  projects,
  providers,
  sectestFindings,
  sectestRuns,
  shapingState,
  tasks,
  visualResults,
  visualRuns,
  type DaedalusDb,
} from "@daedalus/db";
import { shipChecklist } from "@daedalus/core/profiles";
import { addDetachedWorktree } from "@daedalus/git";
import type { AgentEvent } from "@daedalus/providers";
import {
  addChangeRequestTask,
  approveMockDoc,
  approvePlanDoc,
  approveSpecDoc,
  beginMockSession,
  beginPlanSession,
  beginSpecInterview,
  ChangeRequestError,
  createChangeRequest,
  createChangeRequestFromFinding,
  decideChangeRequest,
  decideFinding,
  getChangeRequestGateLine,
  getReleaseGate,
  getUatState,
  markUatItem,
  ParseError,
  parseImpact,
  recoverImpactRunsOnStartup,
  refreshChangeRequestStatus,
  refreshVerifyStage,
  renderChangeRequestMarkdown,
  saveIntakeDoc,
  setChecklistItem,
  setUatAppConfig,
  startImpactRun,
  startMilestoneRelease,
  startUatSession,
  stopAllImpactRuns,
  stopAllUatSessions,
  type ChangeRequestDeps,
  type UatDeps,
} from "../src/index.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeRepo(baseDir: string, name: string): string {
  const repoDir = join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "--initial-branch=main");
  git(repoDir, "config", "user.name", "CR Tester");
  git(repoDir, "config", "user.email", "cr@example.com");
  writeFileSync(join(repoDir, "README.md"), `# ${name}\n`);
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial commit");
  return repoDir;
}

describe("Change requests (T6.7, ADR 0026)", () => {
  let testDir: string;
  let dataDir: string;
  let repoDir: string;
  let db: DaedalusDb;
  let projectRow: typeof projects.$inferSelect;

  const samplePlan = [
    "# Plan — CRProj",
    "",
    "## M1 — v1.0 Initial",
    "",
    "Done when: Ready.",
    "",
    "- [ ] **T1.1 Base task** `[claude]` — [[SPEC#Overview]]",
    "  Base task.",
    "  check: `echo ok`",
    "",
  ].join("\n");

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "daedalus-cr-test-"));
    dataDir = join(testDir, "data");
    mkdirSync(dataDir, { recursive: true });
    db = openDb(join(dataDir, "test.db"));
    repoDir = makeRepo(testDir, "repo1");

    const [proj] = db
      .insert(projects)
      .values({
        name: "CRProj",
        localPath: repoDir,
        profile: "personal",
        defaultBranch: "main",
        geminiAllowed: true,
      })
      .returning()
      .all();
    projectRow = proj!;

    db.insert(providers)
      .values({
        name: "claude",
        kind: "acp",
        launchCommand: "echo",
        roles: ["coder"],
        allowedProfiles: ["work", "client", "personal"],
      })
      .run();
  });

  afterEach(async () => {
    await stopAllImpactRuns(db);
    await stopAllUatSessions(db, dataDir);
    try {
      db.$client.close();
    } catch {
      // ignore
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  function setupMilestone(proj = projectRow, repo = repoDir): void {
    const docsDir = join(repo, "docs");
    mkdirSync(docsDir, { recursive: true });
    saveIntakeDoc(
      db,
      proj.id,
      repo,
      { fields: { problem: "CR test", users: "Owner", constraints: "None" } },
      proj,
    );
    beginSpecInterview(db, proj.id, repo, proj);
    writeFileSync(
      join(docsDir, "SPEC.md"),
      "# Spec\n\n## Overview\nCore.\n\n## Verify\n- Everything works.\n",
      "utf8",
    );
    approveSpecDoc(db, proj.id, repo, undefined, proj);
    beginMockSession(db, proj.id, repo, "claude", proj);
    writeFileSync(
      join(docsDir, "mock.html"),
      '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">H</div></body></html>',
      "utf8",
    );
    approveMockDoc(
      db,
      proj.id,
      repo,
      { artifactUrl: "https://example.com/mock", approvedBy: "Owner" },
      proj,
    );
    beginPlanSession(db, proj.id, repo, proj);
    writeFileSync(join(docsDir, "PLAN.md"), samplePlan, "utf8");
    approvePlanDoc(db, proj.id, repo, undefined, proj);
  }

  it("createChangeRequest validates inputs, numbers per project (two projects both get CR-1), writes docs/changes/CR-1.md, and refuses symlinked docs/changes", () => {
    expect(() =>
      createChangeRequest(db, projectRow.id, {
        title: "   ",
        what: "Details",
        askedBy: "Owner",
      }),
    ).toThrow(ChangeRequestError);

    expect(() =>
      createChangeRequest(db, projectRow.id, {
        title: "Valid title",
        what: "   ",
        askedBy: "Owner",
      }),
    ).toThrow(ChangeRequestError);

    const cr1 = createChangeRequest(db, projectRow.id, {
      title: "  Add CSV export  ",
      what: "  Export table as CSV.  ",
      why: "  Requested by user.  ",
      askedBy: "  Alice  ",
      source: "changes",
    });
    expect(cr1.number).toBe(1);
    expect(cr1.title).toBe("Add CSV export");
    expect(cr1.askedBy).toBe("Alice");
    const mdPath = join(repoDir, "docs", "changes", "CR-1.md");
    expect(existsSync(mdPath)).toBe(true);
    expect(readFileSync(mdPath, "utf8")).toContain("# CR-1: Add CSV export");

    // Second project also gets CR-1
    const repo2 = makeRepo(testDir, "repo2");
    const [proj2] = db
      .insert(projects)
      .values({
        name: "CRProj2",
        localPath: repo2,
        profile: "personal",
        defaultBranch: "main",
        geminiAllowed: true,
      })
      .returning()
      .all();

    const p2cr1 = createChangeRequest(db, proj2!.id, {
      title: "Dark mode",
      what: "Add dark theme",
      askedBy: "Bob",
      source: "chat",
    });
    expect(p2cr1.number).toBe(1);
    expect(existsSync(join(repo2, "docs", "changes", "CR-1.md"))).toBe(true);

    // Symlinked docs/changes is refused
    const repoSym = makeRepo(testDir, "repo-sym");
    mkdirSync(join(repoSym, "docs"), { recursive: true });
    const outsideDir = join(testDir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(repoSym, "docs", "changes"));
    const [projSym] = db
      .insert(projects)
      .values({
        name: "CRSym",
        localPath: repoSym,
        profile: "personal",
        defaultBranch: "main",
        geminiAllowed: true,
      })
      .returning()
      .all();

    expect(() =>
      createChangeRequest(db, projSym!.id, {
        title: "Symlink test",
        what: "Should fail",
        askedBy: "Eve",
      }),
    ).toThrow(/symbolic link/i);
  });

  it("renderChangeRequestMarkdown keeps user text from forming headings", () => {
    const cr = createChangeRequest(db, projectRow.id, {
      title: "# Fake Heading",
      what: "Line 1\n## Injected Heading\n~~~\n### Another Heading",
      why: "# Why Heading",
      askedBy: "# Mallory",
    });

    const rendered = renderChangeRequestMarkdown(cr);
    const lines = rendered.split("\n");
    const headingsOutsideFences: string[] = [];
    const linesInsideFences: string[] = [];
    let fenceChar: "~" | "`" | null = null;
    let fenceLen = 0;

    for (const line of lines) {
      if (fenceChar === null) {
        const openMatch = /^(~{3,}|`{3,})/.exec(line);
        if (openMatch && openMatch[1]) {
          fenceChar = openMatch[1].startsWith("~") ? "~" : "`";
          fenceLen = openMatch[1].length;
          continue;
        }
        if (/^#{1,6}\s/.test(line)) {
          headingsOutsideFences.push(line);
        }
      } else {
        const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(line)) {
          fenceChar = null;
          fenceLen = 0;
        } else {
          linesInsideFences.push(line);
        }
      }
    }

    expect(fenceChar).toBeNull();
    // Only the structural headings created by the renderer should appear outside fences
    expect(headingsOutsideFences).toEqual([
      "# CR-1: \\# Fake Heading",
      "## What",
      "## Why",
      "## Impact",
      "## Decision",
    ]);
    expect(linesInsideFences).toContain("## Injected Heading");
    expect(linesInsideFences).toContain("### Another Heading");
    expect(linesInsideFences).toContain("# Why Heading");
  });

  it("createChangeRequestFromFinding links both, refuses a second CR (409), and refuses a blocking non-UAT finding (400)", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    const [blockingSec] = db
      .insert(gateFindings)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        check: "secrets",
        fingerprint: "sec-1",
        severity: "critical",
        title: "Leaked key",
        blocking: true,
        state: "open",
      })
      .returning()
      .all();

    expect(() => createChangeRequestFromFinding(db, projectRow.id, blockingSec!.id)).toThrowError(
      ChangeRequestError,
    );

    const [nonBlockingDep] = db
      .insert(gateFindings)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        check: "dependencies",
        fingerprint: "dep-low-1",
        severity: "low",
        title: "Minor audit advisory",
        detail: "Upgrade foo when convenient",
        blocking: false,
        state: "open",
      })
      .returning()
      .all();

    const fromDep = createChangeRequestFromFinding(db, projectRow.id, nonBlockingDep!.id);
    expect(fromDep.changeRequest.gateFindingId).toBe(nonBlockingDep!.id);
    expect(fromDep.finding.outcome).toBe("change-request");

    // Second CR from same finding refused 409
    try {
      createChangeRequestFromFinding(db, projectRow.id, nonBlockingDep!.id);
      expect.unreachable("Should have thrown 409");
    } catch (err) {
      expect(err).toBeInstanceOf(ChangeRequestError);
      expect((err as ChangeRequestError).status).toBe(409);
    }
  });

  it("decideChangeRequest enforces reject reason, into-current milestone/verify guards, single decision, and client approval", async () => {
    // 1. No milestone -> into-current refused 409
    const crNoMs = createChangeRequest(db, projectRow.id, {
      title: "Before milestone",
      what: "Do X",
      askedBy: "Owner",
    });
    expect(() =>
      decideChangeRequest(db, projectRow.id, crNoMs.number, { decision: "into-current" }),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    // Reject without reason -> 400
    expect(() =>
      decideChangeRequest(db, projectRow.id, crNoMs.number, { decision: "reject", reason: "short" }),
    ).toThrowError(expect.objectContaining({ status: 400 }));

    // Next succeeds, second decision -> 409
    const decidedNext = decideChangeRequest(db, projectRow.id, crNoMs.number, { decision: "next" });
    expect(decidedNext.status).toBe("next");
    expect(() =>
      decideChangeRequest(db, projectRow.id, crNoMs.number, {
        decision: "reject",
        reason: "Changing my mind later",
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    // 2. Active milestone + Verify started -> into-current refused 409
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const crInMs = createChangeRequest(db, projectRow.id, {
      title: "After verify",
      what: "Change Y",
      askedBy: "Owner",
    });
    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    expect(() =>
      decideChangeRequest(db, projectRow.id, crInMs.number, { decision: "into-current" }),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    // 3. Client project requires approval for next and into-current
    const clientRepo = makeRepo(testDir, "client-repo");
    const [clientProj] = db
      .insert(projects)
      .values({
        name: "ClientProj",
        localPath: clientRepo,
        profile: "client",
        defaultBranch: "main",
        geminiAllowed: false,
      })
      .returning()
      .all();

    const clientCr = createChangeRequest(db, clientProj!.id, {
      title: "Client CR",
      what: "Change Z",
      askedBy: "Client",
    });
    expect(() =>
      decideChangeRequest(db, clientProj!.id, clientCr.number, { decision: "next" }),
    ).toThrowError(expect.objectContaining({ status: 400 }));

    const approvedClientCr = decideChangeRequest(db, clientProj!.id, clientCr.number, {
      decision: "next",
      clientApprovedBy: "Jane Client",
      clientApprovedOn: "2026-12-11",
    });
    expect(approvedClientCr.status).toBe("next");
    expect(approvedClientCr.clientApprovedBy).toBe("Jane Client");
    expect(approvedClientCr.clientApprovedAt).toBe("2026-12-11");
  });

  it("addChangeRequestTask creates frozen CR<n>-<k> tasks only for accepted-current, promotes to applied when done, and updates gate line & release gate", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    const cr = createChangeRequest(db, projectRow.id, {
      title: "Add footer link",
      what: "Add privacy link in footer",
      askedBy: "Owner",
    });

    // Cannot add task while CR is 'new'
    expect(() =>
      addChangeRequestTask(db, projectRow.id, cr.number, {
        title: "Add link",
        description: "Put link in footer",
        checkCommand: "echo ok",
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    // Gate line fails while CR is 'new'
    expect(getChangeRequestGateLine(db, projectRow.id).status).toBe("fail");
    expect(getChangeRequestGateLine(db, projectRow.id).detail).toContain("CR-1");

    // Decide into-current while still in Build
    decideChangeRequest(db, projectRow.id, cr.number, { decision: "into-current" });

    // Add CR task
    const added = addChangeRequestTask(db, projectRow.id, cr.number, {
      title: "Implement footer link",
      description: "Render privacy link",
      checkCommand: "pnpm test",
    });
    expect(added.task.code).toBe("CR1-1");
    expect(added.task.frozenAt).toBeTruthy();
    expect(added.task.checkCommand).toBe("pnpm test");
    expect(added.task.tag).toBe("claude");
    expect(added.task.changeRequestId).toBe(cr.id);

    // Gate line still fails while CR task is not done
    expect(getChangeRequestGateLine(db, projectRow.id).status).toBe("fail");

    // Mark all tasks done -> Verify starts, CR becomes applied, gate line passes
    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    refreshChangeRequestStatus(db, projectRow.id);
    const updatedCr = db.select().from(changeRequests).where(eq(changeRequests.id, cr.id)).get();
    expect(updatedCr?.status).toBe("applied");
    expect(getChangeRequestGateLine(db, projectRow.id).status).toBe("pass");

    // Seed passing gate run, checklist, UAT, and verify open CR blocks getReleaseGate
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    db.update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: new Date().toISOString() })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();
    db.insert(gateRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        defaultSha,
        status: "done",
        checks: {
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        },
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      })
      .run();
    for (const item of shipChecklist(projectRow.profile)) {
      await setChecklistItem(db, projectRow.id, item.id, true);
    }
    setUatAppConfig(db, projectRow.id, {
      startCommand: "pnpm dev",
      appUrl: "http://127.0.0.1:5173",
    });
    const uatDeps: UatDeps = {
      db,
      dataDir,
      processRunner: async () => ({ pid: 1, kill: () => {} }),
      urlProbe: async () => true,
      portProbe: async () => false,
      browserLauncher: async () => ({
        browser: { close: async () => {} },
        context: { close: async () => {}, tracing: { stop: async () => {} }, newPage: async () => ({}) as never },
        page: {} as never,
      }),
    };
    await startUatSession(uatDeps, projectRow.id);
    const uatState = await getUatState(uatDeps, projectRow.id);
    for (const item of uatState.items) {
      await markUatItem(uatDeps, projectRow.id, item.id, { result: "pass", headSha });
    }

    // Create a new undecided CR -> blocks getReleaseGate
    const cr2 = createChangeRequest(db, projectRow.id, {
      title: "Late CR",
      what: "Late change",
      askedBy: "Owner",
    });
    const blockedGate = await getReleaseGate(db, projectRow, { dataDir });
    expect(blockedGate.changeRequests.status).toBe("fail");
    expect(blockedGate.status).toBe("blocked");
    expect(blockedGate.blockedReason).toContain("CR-2");

    // Reject CR-2 -> gate line passes
    decideChangeRequest(db, projectRow.id, cr2.number, {
      decision: "reject",
      reason: "Out of scope for this release.",
    });
    expect(getChangeRequestGateLine(db, projectRow.id).status).toBe("pass");
  });

  it("parseImpact accepts valid JSON block and rejects unknown keys, oversized fields, and missing block", () => {
    const valid = [
      "Here is the analysis:",
      "```json",
      JSON.stringify({
        specSections: ["SPEC#Overview"],
        tasks: [{ code: "T1.1", status: "done" }],
        mockScreens: ["home"],
        shippedVersions: ["v1.0"],
        estimatedNewTasks: 2,
        summary: "Touches overview and home screen.",
      }),
      "```",
    ].join("\n");

    const parsed = parseImpact(valid);
    expect(parsed.estimatedNewTasks).toBe(2);
    expect(parsed.specSections).toEqual(["SPEC#Overview"]);

    // Missing block
    expect(() => parseImpact("No JSON here")).toThrow(ParseError);

    // Unknown key
    expect(() =>
      parseImpact(
        "```json\n" +
          JSON.stringify({
            specSections: [],
            tasks: [],
            mockScreens: [],
            shippedVersions: [],
            estimatedNewTasks: 0,
            summary: "ok",
            extraKey: true,
          }) +
          "\n```",
      ),
    ).toThrow(ParseError);

    // Oversized summary
    expect(() =>
      parseImpact(
        "```json\n" +
          JSON.stringify({
            specSections: [],
            tasks: [],
            mockScreens: [],
            shippedVersions: [],
            estimatedNewTasks: 0,
            summary: "x".repeat(2001),
          }) +
          "\n```",
      ),
    ).toThrow(ParseError);

    // Out of range count
    expect(() =>
      parseImpact(
        "```json\n" +
          JSON.stringify({
            specSections: [],
            tasks: [],
            mockScreens: [],
            shippedVersions: [],
            estimatedNewTasks: 201,
            summary: "ok",
          }) +
          "\n```",
      ),
    ).toThrow(ParseError);
  });

  it("startImpactRun uses read-only policy, takes task statuses from DB, and removes worktree on success, error, and stop", async () => {
    setupMilestone();
    const cr = createChangeRequest(db, projectRow.id, {
      title: "Impact test",
      what: "Check impact",
      askedBy: "Owner",
    });

    // Insert T1.1 as 'done' in DB, while fake model claims 'queued'
    db.insert(tasks)
      .values({
        projectId: projectRow.id,
        code: "T1.1",
        title: "Base task",
        status: "done",
        milestoneCode: "M1",
      })
      .run();

    let capturedPolicy: string | undefined;
    let capturedWorktreePath: string | undefined;
    const depsSuccess: ChangeRequestDeps = {
      db,
      dataDir,
      sessions: {
        start: async (proj, _providerId, opts) => {
          capturedPolicy = opts?.permissionPolicy;
          capturedWorktreePath = proj.localPath;
          let listener: ((e: AgentEvent) => void) | undefined;
          return {
            id: "imp-1",
            startedAt: new Date().toISOString(),
            onEvent: (fn: (e: AgentEvent) => void) => {
              listener = fn;
              return () => {};
            },
            prompt: async () => {
              listener?.({
                type: "message",
                seq: 1,
                at: new Date().toISOString(),
                text:
                  "```json\n" +
                  JSON.stringify({
                    specSections: ["SPEC#Overview"],
                    tasks: [
                      { code: "T1.1", status: "queued" },
                      { code: "T99.9", status: "done" },
                    ],
                    mockScreens: ["home"],
                    shippedVersions: [],
                    estimatedNewTasks: 1,
                    summary: "Real summary.",
                  }) +
                  "\n```",
              });
              return "";
            },
            stop: async () => {},
          };
        },
      },
    };

    const run1 = await startImpactRun(depsSuccess, projectRow.id, cr.number);
    await run1.promise;

    expect(capturedPolicy).toBe("read-only");
    expect(capturedWorktreePath).toBeTruthy();
    expect(existsSync(capturedWorktreePath!)).toBe(false);

    const afterSuccess = db
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get();
    expect(afterSuccess?.impactStatus).toBe("done");
    // Status comes from DB ('done'), hallucinated T99.9 is filtered out
    expect(afterSuccess?.impact?.tasks).toEqual([{ code: "T1.1", status: "done" }]);

    // Error path cleans up worktree
    const depsError: ChangeRequestDeps = {
      db,
      dataDir,
      sessions: {
        start: async (proj) => {
          capturedWorktreePath = proj.localPath;
          return {
            id: "imp-2",
            startedAt: new Date().toISOString(),
            prompt: async () => {
              throw new Error("boom");
            },
            stop: async () => {},
          };
        },
      },
    };
    const run2 = await startImpactRun(depsError, projectRow.id, cr.number);
    await run2.promise;
    expect(existsSync(capturedWorktreePath!)).toBe(false);
    const afterError = db
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get();
    expect(afterError?.impactStatus).toBe("error");
    expect(afterError?.impactError).toContain("boom");

    // Stop / startup recovery path
    let releaseStall!: () => void;
    const stallPromise = new Promise<void>((resolve) => {
      releaseStall = resolve;
    });
    const depsStop: ChangeRequestDeps = {
      db,
      dataDir,
      sessions: {
        start: async (proj) => {
          capturedWorktreePath = proj.localPath;
          return {
            id: "imp-3",
            startedAt: new Date().toISOString(),
            prompt: async () => {
              await stallPromise;
              return "";
            },
            cancel: async () => {
              releaseStall();
            },
            stop: async () => {
              releaseStall();
            },
          };
        },
      },
    };
    const run3 = await startImpactRun(depsStop, projectRow.id, cr.number);
    await stopAllImpactRuns(db);
    await run3.promise;
    expect(existsSync(capturedWorktreePath!)).toBe(false);

    // Startup recovery marks lingering 'running' as 'error'
    db.update(changeRequests)
      .set({ impactStatus: "running", impactError: null })
      .where(eq(changeRequests.id, cr.id))
      .run();
    recoverImpactRunsOnStartup(db);
    const afterRecover = db
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get();
    expect(afterRecover?.impactStatus).toBe("error");
    expect(afterRecover?.impactError).toBe("server restarted");
  });

  it("stopAllImpactRuns while addDetachedWorktree is pending skips sessions.start, removes worktree, and marks error/server stopped", async () => {
    setupMilestone();
    const cr = createChangeRequest(db, projectRow.id, {
      title: "Stop during setup",
      what: "Stop before session starts",
      askedBy: "Owner",
    });

    let markAddEntered!: () => void;
    const addEnteredPromise = new Promise<void>((resolve) => {
      markAddEntered = resolve;
    });
    let releaseAdd!: () => void;
    const addDeferred = new Promise<void>((resolve) => {
      releaseAdd = resolve;
    });
    let sessionsStartCalled = false;
    let capturedWorktreeDir: string | undefined;

    const depsPendingAdd: ChangeRequestDeps = {
      db,
      dataDir,
      gitOps: {
        addDetachedWorktree: async (repoPath, worktreePath, commitish) => {
          capturedWorktreeDir = worktreePath;
          await addDetachedWorktree(repoPath, worktreePath, commitish);
          markAddEntered();
          await addDeferred;
        },
      },
      sessions: {
        start: async () => {
          sessionsStartCalled = true;
          throw new Error("sessions.start should not be called when stopped during worktree setup");
        },
      },
    };

    const run = await startImpactRun(depsPendingAdd, projectRow.id, cr.number);
    await addEnteredPromise;
    expect(existsSync(capturedWorktreeDir!)).toBe(true);

    const stopPromise = stopAllImpactRuns(db);
    releaseAdd();
    await stopPromise;
    await run.promise;

    expect(sessionsStartCalled).toBe(false);
    expect(capturedWorktreeDir).toBeTruthy();
    expect(existsSync(capturedWorktreeDir!)).toBe(false);

    const afterStop = db
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get();
    expect(afterStop?.impactStatus).toBe("error");
    expect(afterStop?.impactError).toBe("server stopped");
  });

  it("refreshVerifyStage does not start Verify while an accepted-current CR has no tasks, and starts once its task is done", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    const cr = createChangeRequest(db, projectRow.id, {
      title: "Add footer note",
      what: "Add copyright line",
      askedBy: "Owner",
    });
    decideChangeRequest(db, projectRow.id, cr.number, { decision: "into-current" });

    // All other milestone tasks finish before a CR task is added -> Verify must NOT start
    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    expect(refreshVerifyStage(db, projectRow.id)).toBeNull();
    const shapingBefore = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectRow.id))
      .get();
    expect(shapingBefore?.activeMilestoneVerifyStartedAt).toBeNull();

    // Owner can still add the CR task because Verify has not started
    const added = addChangeRequestTask(db, projectRow.id, cr.number, {
      title: "Render copyright line",
      description: "Add copyright line in footer",
      checkCommand: "echo ok",
    });
    expect(added.task.code).toBe("CR1-1");
    expect(refreshVerifyStage(db, projectRow.id)).toBeNull();

    // Once the CR task is done, Verify starts
    db.update(tasks).set({ status: "done" }).where(eq(tasks.id, added.task.id)).run();
    const startedAt = refreshVerifyStage(db, projectRow.id);
    expect(startedAt).toBeTruthy();
    const shapingAfter = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectRow.id))
      .get();
    expect(shapingAfter?.activeMilestoneVerifyStartedAt).toBe(startedAt);
  });

  it("decideChangeRequest rejects non-YYYY-MM-DD, invalid calendar dates, and future dates for clientApprovedOn with 400", () => {
    const clientRepo = makeRepo(testDir, "client-date-repo");
    const [clientProj] = db
      .insert(projects)
      .values({
        name: "ClientDateProj",
        localPath: clientRepo,
        profile: "client",
        defaultBranch: "main",
        geminiAllowed: false,
      })
      .returning()
      .all();

    const cr = createChangeRequest(db, clientProj!.id, {
      title: "Date validation CR",
      what: "Check approved date",
      askedBy: "Client",
    });

    const futureDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const badDates = [
      "Dec 11",
      "tomorrow 3pm",
      "2026/12/11",
      "2026-12-11T10:00:00Z",
      "2026-02-30",
      "2026-04-31",
      "2026-13-01",
      futureDate,
    ];

    for (const badDate of badDates) {
      expect(() =>
        decideChangeRequest(db, clientProj!.id, cr.number, {
          decision: "next",
          clientApprovedBy: "Jane Client",
          clientApprovedOn: badDate,
        }),
      ).toThrowError(expect.objectContaining({ status: 400 }));
    }

    const today = new Date().toISOString().slice(0, 10);
    const decided = decideChangeRequest(db, clientProj!.id, cr.number, {
      decision: "next",
      clientApprovedBy: "Jane Client",
      clientApprovedOn: today,
    });
    expect(decided.status).toBe("next");
    expect(decided.clientApprovedAt).toBe(today);
  });

  it("getReleaseGate includes open CR detail in blockedReason even when UAT or visual diff also fail", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    db.update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: new Date().toISOString() })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();
    db.insert(gateRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        defaultSha,
        status: "done",
        checks: {
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        },
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      })
      .run();
    for (const item of shipChecklist(projectRow.profile)) {
      await setChecklistItem(db, projectRow.id, item.id, true);
    }

    createChangeRequest(db, projectRow.id, {
      title: "Blocking CR",
      what: "Blocks ship",
      askedBy: "Owner",
    });

    // 1. Both UAT and visual diff fail alongside the open CR -> blockedReason still names CR-1
    const gateUatAndVisualFail = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateUatAndVisualFail.uat.gateLine.status).toBe("fail");
    expect(gateUatAndVisualFail.visual.gateLine.status).toBe("fail");
    expect(gateUatAndVisualFail.changeRequests.status).toBe("fail");
    expect(gateUatAndVisualFail.status).toBe("blocked");
    expect(gateUatAndVisualFail.blockedReason).toContain("CR-1");

    // 2. UAT passes while visual diff still fails alongside the open CR -> both reasons joined with "; "
    const uatDeps: UatDeps = { db, dataDir };
    const uatState = await getUatState(uatDeps, projectRow.id);
    for (const item of uatState.items) {
      await markUatItem(uatDeps, projectRow.id, item.id, { result: "pass", headSha });
    }

    const gateVisualFail = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateVisualFail.uat.gateLine.status).toBe("pass");
    expect(gateVisualFail.visual.gateLine.status).toBe("fail");
    expect(gateVisualFail.changeRequests.status).toBe("fail");
    expect(gateVisualFail.status).toBe("blocked");
    expect(gateVisualFail.blockedReason).toBe(
      `${gateVisualFail.visual.gateLine.detail}; ${gateVisualFail.changeRequests.detail}`,
    );
  });

  it("confirmed critical finding -> createChangeRequestFromFinding 400; plausible critical -> CR allowed, then confirmed -> next is 409, reject leaves finding open and undecided and gate not pass", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    const now = new Date().toISOString();
    db.update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: now })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();

    db.insert(gateRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        defaultSha,
        status: "done",
        checks: {
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        },
        startedAt: now,
        finishedAt: now,
      })
      .run();
    for (const item of shipChecklist(projectRow.profile)) {
      await setChecklistItem(db, projectRow.id, item.id, true);
    }

    const sr = db
      .insert(sectestRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        status: "done",
        budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        startedAt: now,
        endedAt: now,
      })
      .returning()
      .get();

    // 1. Confirmed critical finding -> createChangeRequestFromFinding 400
    const confirmedSf = db
      .insert(sectestFindings)
      .values({
        runId: sr.id,
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        area: "auth-sessions",
        severity: "critical",
        title: "Confirmed critical auth bypass",
        detail: "Bypass detail",
        foundByProvider: "claude",
        status: "confirmed",
        proof: {
          exchangeIds: [1],
          requests: [{ method: "GET", path: "/admin" }],
          matcher: { status: 200, bodyRegex: "SECRET" },
        },
        proofReplayable: true,
        replayedAt: now,
      })
      .returning()
      .get();

    const confirmedGf = db
      .insert(gateFindings)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        check: "security-tests",
        fingerprint: `sectest:${confirmedSf.id}`,
        severity: "critical",
        title: confirmedSf.title,
        detail: confirmedSf.detail,
        blocking: false,
        state: "open",
        sectestFindingId: confirmedSf.id,
      })
      .returning()
      .get();

    expect(() =>
      createChangeRequestFromFinding(db, projectRow.id, confirmedGf.id),
    ).toThrowError(expect.objectContaining({ status: 400 }));

    // Resolve confirmedGf so it doesn't interfere with the plausible finding test below
    db.update(gateFindings).set({ state: "resolved" }).where(eq(gateFindings.id, confirmedGf.id)).run();

    // 2. Plausible critical -> CR allowed; confirmed afterwards -> next is 409; reject leaves finding open & undecided
    const plausibleSf = db
      .insert(sectestFindings)
      .values({
        runId: sr.id,
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        area: "injection-traversal",
        severity: "critical",
        title: "Plausible critical SQLi",
        detail: "Needs confirmation",
        foundByProvider: "claude",
        status: "plausible",
        proof: {
          exchangeIds: [2],
          requests: [{ method: "GET", path: "/search?q=1" }],
          matcher: { status: 500 },
        },
        proofReplayable: true,
        replayedAt: now,
      })
      .returning()
      .get();

    const plausibleGf = db
      .insert(gateFindings)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        check: "security-tests",
        fingerprint: `sectest:${plausibleSf.id}`,
        severity: "critical",
        title: plausibleSf.title,
        detail: plausibleSf.detail,
        blocking: false,
        state: "open",
        sectestFindingId: plausibleSf.id,
      })
      .returning()
      .get();

    const { changeRequest: cr } = createChangeRequestFromFinding(db, projectRow.id, plausibleGf.id);
    expect(cr.status).toBe("new");

    // Finding becomes confirmed afterwards
    db.update(sectestFindings)
      .set({ status: "confirmed" })
      .where(eq(sectestFindings.id, plausibleSf.id))
      .run();

    // next is 409 and nothing changes
    expect(() =>
      decideChangeRequest(db, projectRow.id, cr.number, { decision: "next" }),
    ).toThrowError(
      expect.objectContaining({
        status: 409,
        message: expect.stringMatching(/withdraw.*fix task/i),
      }),
    );
    const crAfterRefusedNext = db
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get();
    expect(crAfterRefusedNext?.status).toBe("new");
    expect(crAfterRefusedNext?.decision).toBeNull();

    // reject closes the CR, leaves finding open & undecided, and gate is not pass
    const rejected = decideChangeRequest(db, projectRow.id, cr.number, {
      decision: "reject",
      reason: "Withdrawing CR to create a fix task for confirmed critical.",
    });
    expect(rejected.status).toBe("rejected");

    const findingAfterReject = db
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, plausibleGf.id))
      .get();
    expect(findingAfterReject?.state).toBe("open");
    expect(findingAfterReject?.outcome).toBeNull();
    expect(findingAfterReject?.reason).toBeNull();
    expect(findingAfterReject?.decidedAt).toBeNull();

    const gateAfterReject = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateAfterReject.status).not.toBe("pass");
    expect(gateAfterReject.status).toBe("needs-decision");
  });

  it("pending CR on a needsManualRetest finding: next -> 409 nothing changed; reject -> finding open & undecided, gate not pass; then accept with reason -> pass", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    const now = new Date().toISOString();
    db.update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: now })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();

    db.insert(gateRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        defaultSha,
        status: "done",
        checks: {
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        },
        startedAt: now,
        finishedAt: now,
      })
      .run();
    for (const item of shipChecklist(projectRow.profile)) {
      await setChecklistItem(db, projectRow.id, item.id, true);
    }

    const uatDeps: UatDeps = { db, dataDir };
    const uatState = await getUatState(uatDeps, projectRow.id);
    for (const item of uatState.items) {
      await markUatItem(uatDeps, projectRow.id, item.id, { result: "pass", headSha });
    }

    const mockRow = db
      .select()
      .from(approvedMocks)
      .where(eq(approvedMocks.projectId, projectRow.id))
      .get();
    const mockSha =
      mockRow?.sha256 ??
      createHash("sha256")
        .update('<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">H</div></body></html>', "utf8")
        .digest("hex");
    const [vRun] = db
      .insert(visualRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        mockSha256: mockSha,
        screenSource: "markers",
        status: "done",
        startedAt: now,
        finishedAt: now,
      })
      .returning()
      .all();
    db.insert(visualResults)
      .values({
        runId: vRun!.id,
        projectId: projectRow.id,
        screenName: "home",
        appPath: "/",
        status: "same",
        diffRatio: 0,
        createdAt: now,
      })
      .run();

    const sr = db
      .insert(sectestRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        status: "done",
        budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        startedAt: now,
        endedAt: now,
      })
      .returning()
      .get();

    const sf = db
      .insert(sectestFindings)
      .values({
        runId: sr.id,
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        area: "auth-sessions",
        severity: "critical",
        title: "Login-gated leak",
        detail: "Needs manual retest",
        foundByProvider: "claude",
        status: "plausible",
        proof: {
          exchangeIds: [1],
          requests: [{ method: "GET", path: "/profile" }],
          matcher: { status: 200, bodyRegex: "LEAK" },
        },
        proofReplayable: false,
        replayedAt: now,
      })
      .returning()
      .get();

    const gf = db
      .insert(gateFindings)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        check: "security-tests",
        fingerprint: `sectest:${sf.id}`,
        severity: "critical",
        title: sf.title,
        detail: sf.detail,
        blocking: false,
        state: "open",
        sectestFindingId: sf.id,
      })
      .returning()
      .get();

    // CR created while finding was plausible and not yet needsManualRetest
    const { changeRequest: cr } = createChangeRequestFromFinding(db, projectRow.id, gf.id);

    // Later, finding becomes needsManualRetest (e.g. after fix merged and proof not replayable)
    db.update(gateFindings)
      .set({ needsManualRetest: true })
      .where(eq(gateFindings.id, gf.id))
      .run();

    // next -> 409 and nothing changes
    expect(() =>
      decideChangeRequest(db, projectRow.id, cr.number, { decision: "next" }),
    ).toThrowError(
      expect.objectContaining({
        status: 409,
        message: expect.stringMatching(/reject.*accept or defer/i),
      }),
    );
    const crAfterRefused = db
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get();
    expect(crAfterRefused?.status).toBe("new");
    expect(crAfterRefused?.decision).toBeNull();

    // reject -> CR closed, finding stays open & undecided, gate is not pass
    const rejected = decideChangeRequest(db, projectRow.id, cr.number, {
      decision: "reject",
      reason: "Rejecting CR to enter manual retest decision with reason.",
    });
    expect(rejected.status).toBe("rejected");

    const findingAfterReject = db
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, gf.id))
      .get();
    expect(findingAfterReject?.state).toBe("open");
    expect(findingAfterReject?.outcome).toBeNull();
    expect(findingAfterReject?.reason).toBeNull();
    expect(findingAfterReject?.decidedAt).toBeNull();

    const gateBeforeAccept = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateBeforeAccept.status).not.toBe("pass");
    expect(gateBeforeAccept.status).toBe("needs-decision");

    // Accept with a written reason -> pass
    await decideFinding(db, projectRow.id, gf.id, {
      outcome: "accept",
      reason: "Manually retested with session cookie after fix; verified safe.",
    });
    const gateAfterAccept = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateAfterAccept.status).toBe("pass");
  });

  it("pending CR on a confirmed critical with a queued fix task: reject keeps outcome fix-task", async () => {
    setupMilestone();
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    const now = new Date().toISOString();
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    db.update(tasks).set({ status: "done" }).where(eq(tasks.projectId, projectRow.id)).run();
    db.update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: now })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();

    const sr = db
      .insert(sectestRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        status: "done",
        budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        startedAt: now,
        endedAt: now,
      })
      .returning()
      .get();

    const sf = db
      .insert(sectestFindings)
      .values({
        runId: sr.id,
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        area: "auth-sessions",
        severity: "critical",
        title: "Critical auth bypass",
        detail: "Bypass detail",
        foundByProvider: "claude",
        status: "plausible",
        proof: {
          exchangeIds: [1],
          requests: [{ method: "GET", path: "/admin" }],
          matcher: { status: 200, bodyRegex: "SECRET" },
        },
        proofReplayable: true,
        replayedAt: now,
      })
      .returning()
      .get();

    const gf = db
      .insert(gateFindings)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        check: "security-tests",
        fingerprint: `sectest:${sf.id}`,
        severity: "critical",
        title: sf.title,
        detail: sf.detail,
        blocking: false,
        state: "open",
        sectestFindingId: sf.id,
      })
      .returning()
      .get();

    // CR created while plausible, then finding becomes confirmed and gets a queued fix task
    const { changeRequest: cr } = createChangeRequestFromFinding(db, projectRow.id, gf.id);
    db.update(sectestFindings).set({ status: "confirmed" }).where(eq(sectestFindings.id, sf.id)).run();
    const fixRes = await decideFinding(db, projectRow.id, gf.id, {
      outcome: "fix-task",
      checkCommand: "echo ok",
    });
    expect(fixRes.task?.status).toBe("queued");

    const rejected = decideChangeRequest(db, projectRow.id, cr.number, {
      decision: "reject",
      reason: "Rejecting CR; fix task FIX-1 is already queued.",
    });
    expect(rejected.status).toBe("rejected");

    const findingAfterReject = db
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, gf.id))
      .get();
    expect(findingAfterReject?.state).toBe("open");
    expect(findingAfterReject?.outcome).toBe("fix-task");
    expect(findingAfterReject?.fixTaskId).toBe(fixRes.task!.id);
    expect(findingAfterReject?.decidedAt).toBe(fixRes.finding.decidedAt);
  });
});
