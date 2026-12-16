import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  approvedMocks,
  gateFindings,
  gateRuns,
  openDb,
  projects,
  releases,
  shapingState,
  shipChecklistTicks,
  tasks,
  visualResults,
  visualRuns,
  type DaedalusDb,
} from "@daedalus/db";
import { shipChecklist } from "@daedalus/core/profiles";
import { GitError } from "@daedalus/git";
import {
  acceptRelease,
  decideFinding,
  getReleaseGate,
  getReleaseState,
  recoverReleasesOnStartup,
  retryPush,
  ShipError,
  shipRelease,
  type ShipDeps,
} from "../src/index.js";

const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("Accept and Ship (T6.8, ADR 0027)", () => {
  let testDir: string;
  let dataDir: string;
  let bareDir: string;
  let repoDir: string;
  let db: DaedalusDb;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "daedalus-ship-test-"));
    dataDir = join(testDir, "data");
    mkdirSync(dataDir, { recursive: true });
    db = openDb(join(dataDir, "test.db"));

    bareDir = join(testDir, "bare.git");
    mkdirSync(bareDir, { recursive: true });
    g(bareDir, "init", "--bare", "--initial-branch=main");
    g(bareDir, "config", "receive.advertisePushOptions", "true");

    repoDir = join(testDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    g(repoDir, "init", "--initial-branch=main");
    g(repoDir, "config", "user.name", "Ship Tester");
    g(repoDir, "config", "user.email", "ship@example.com");
    writeFileSync(join(repoDir, "README.md"), "# Ship Test\n");
    g(repoDir, "add", "README.md");
    g(repoDir, "commit", "-m", "initial commit");
    g(repoDir, "remote", "add", "origin", bareDir);
    g(repoDir, "push", "-u", "origin", "main");

    // Create release branch with a feature commit
    g(repoDir, "checkout", "-b", "daedalus/release-v1.0");
    writeFileSync(join(repoDir, "feature.txt"), "feature v1.0\n");
    g(repoDir, "add", "feature.txt");
    g(repoDir, "commit", "-m", "feat: v1.0 work");
    g(repoDir, "checkout", "main");
  });

  afterEach(() => {
    try {
      db.$client.close();
    } catch {
      // ignore
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  function seedProjectAndPassingGate(opts?: {
    profile?: "personal" | "client" | "work";
    gitRemote?: string | null;
    gitHost?: string | null;
    localPath?: string;
  }): { project: typeof projects.$inferSelect; headSha: string; defaultSha: string } {
    const profile = opts?.profile ?? "personal";
    const localPath = opts?.localPath ?? repoDir;
    const gitRemote = opts && "gitRemote" in opts ? opts.gitRemote : bareDir;
    const gitHost =
      opts && "gitHost" in opts
        ? opts.gitHost
        : profile === "work"
          ? "gitlab"
          : "github";

    const [project] = db
      .insert(projects)
      .values({
        name: "ShipProj",
        localPath,
        profile,
        gitRemote: gitRemote ?? null,
        gitHost: gitHost ?? null,
        defaultBranch: "main",
      })
      .returning()
      .all();

    const now = new Date().toISOString();
    const headSha = g(localPath, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = g(localPath, "rev-parse", "main");

    db.insert(shapingState)
      .values({
        projectId: project!.id,
        activeMilestoneVersion: "v1.0",
        activeMilestoneCode: "M1",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneStartedAt: now,
        activeMilestoneFrozen: true,
        activeMilestoneVerifyStartedAt: now,
      })
      .run();

    db.insert(tasks)
      .values({
        projectId: project!.id,
        code: "T1.1",
        title: "Build v1.0",
        status: "done",
        milestoneCode: "M1",
        frozenAt: now,
      })
      .run();

    db.insert(gateRuns)
      .values({
        projectId: project!.id,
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

    for (const item of shipChecklist(profile)) {
      db.insert(shipChecklistTicks)
        .values({
          projectId: project!.id,
          releaseVersion: "v1.0",
          itemId: item.id,
          tickedAt: now,
        })
        .run();
    }

    const mockHtml = '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
    const mockSha = createHash("sha256").update(mockHtml, "utf8").digest("hex");
    db.insert(approvedMocks)
      .values({
        projectId: project!.id,
        releaseVersion: "v1.0",
        html: mockHtml,
        sha256: mockSha,
        source: "start-milestone",
        confirmedBy: "Owner",
        confirmedAt: now,
        createdAt: now,
      })
      .run();

    const [vRun] = db
      .insert(visualRuns)
      .values({
        projectId: project!.id,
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
        projectId: project!.id,
        screenName: "home",
        appPath: "/",
        status: "same",
        diffRatio: 0,
        createdAt: now,
      })
      .run();

    return { project: project!, headSha, defaultSha };
  }

  function makeDeps(overrides?: Partial<ShipDeps>): ShipDeps {
    return { db, dataDir, ...overrides };
  }

  it("acceptRelease refuses unless gate is pass and refuses stale head SHA; allows re-accept only if head moved", async () => {
    const { project, headSha } = seedProjectAndPassingGate();
    const deps = makeDeps();

    // Open blocking finding -> gate is blocked -> accept refused (409)
    const [finding] = db
      .insert(gateFindings)
      .values({
        projectId: project.id,
        releaseVersion: "v1.0",
        check: "secrets",
        fingerprint: "sec-1",
        severity: "critical",
        title: "Secret in history",
        blocking: true,
        state: "open",
      })
      .returning()
      .all();

    await expect(acceptRelease(deps, project.id, { headSha })).rejects.toThrow(ShipError);
    await expect(acceptRelease(deps, project.id, { headSha })).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });

    // Resolve finding -> gate passes
    db.update(gateFindings)
      .set({ state: "resolved", outcome: "fix-task" })
      .where(eq(gateFindings.id, finding!.id))
      .run();

    // Invalid headSha -> 400
    await expect(acceptRelease(deps, project.id, { headSha: "not-a-sha" })).rejects.toMatchObject({
      status: 400,
    });

    // Stale headSha -> 409
    await expect(acceptRelease(deps, project.id, { headSha: "0".repeat(40) })).rejects.toMatchObject({
      status: 409,
    });

    // Valid accept succeeds
    const accepted = await acceptRelease(deps, project.id, { headSha });
    expect(accepted.status).toBe("accepted");
    expect(accepted.acceptedHeadSha).toBe(headSha);

    const gate = await getReleaseGate(db, project, { dataDir });
    expect(gate.status).toBe("pass");
    expect(gate.release?.status).toBe("accepted");

    // Re-accept on same head is refused (409)
    await expect(acceptRelease(deps, project.id, { headSha })).rejects.toMatchObject({
      status: 409,
    });

    // Advance release branch head + re-seed passing gate/visual runs on new head
    g(repoDir, "checkout", "daedalus/release-v1.0");
    writeFileSync(join(repoDir, "feature2.txt"), "more\n");
    g(repoDir, "add", "feature2.txt");
    g(repoDir, "commit", "-m", "feat: v1.0 second commit");
    g(repoDir, "checkout", "main");
    const newHeadSha = g(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = g(repoDir, "rev-parse", "main");
    const now = new Date().toISOString();
    const mock = db.select().from(approvedMocks).where(eq(approvedMocks.projectId, project.id)).get()!;
    db.insert(gateRuns)
      .values({
        projectId: project.id,
        releaseVersion: "v1.0",
        headSha: newHeadSha,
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
    const [vRun2] = db
      .insert(visualRuns)
      .values({
        projectId: project.id,
        releaseVersion: "v1.0",
        headSha: newHeadSha,
        mockSha256: mock.sha256,
        screenSource: "markers",
        status: "done",
        startedAt: now,
        finishedAt: now,
      })
      .returning()
      .all();
    db.insert(visualResults)
      .values({
        runId: vRun2!.id,
        projectId: project.id,
        screenName: "home",
        appPath: "/",
        status: "same",
        diffRatio: 0,
        createdAt: now,
      })
      .run();

    // Ship must refuse old acceptance after head moved
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });

    // Accept on new head updates the accepted row
    const reAccepted = await acceptRelease(deps, project.id, { headSha: newHeadSha });
    expect(reAccepted.acceptedHeadSha).toBe(newHeadSha);
  });

  it("shipRelease refuses before any write for unaccepted, moved head, failed gate, changed origin/pushurl, wrong host, existing local/remote tag, stale local default branch, and dirty checkout", async () => {
    const deps = makeDeps();
    const { project, headSha, defaultSha } = seedProjectAndPassingGate();

    // 1. Not accepted yet
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });

    // Accept it
    await acceptRelease(deps, project.id, { headSha });

    // 2. Head moved after accept
    g(repoDir, "checkout", "daedalus/release-v1.0");
    writeFileSync(join(repoDir, "extra.txt"), "extra\n");
    g(repoDir, "add", "extra.txt");
    g(repoDir, "commit", "-m", "moved head");
    g(repoDir, "checkout", "main");
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });
    // Reset release branch back to accepted head
    g(repoDir, "branch", "-f", "daedalus/release-v1.0", headSha);

    // 3. Gate stopped passing (open finding added)
    const [openF] = db
      .insert(gateFindings)
      .values({
        projectId: project.id,
        releaseVersion: "v1.0",
        check: "secrets",
        fingerprint: "sec-late",
        severity: "high",
        title: "Late finding",
        blocking: true,
        state: "open",
      })
      .returning()
      .all();
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });
    db.delete(gateFindings).where(eq(gateFindings.id, openF!.id)).run();

    // 4a. remote.origin.url changed
    const evilBare = join(testDir, "evil.git");
    mkdirSync(evilBare, { recursive: true });
    g(evilBare, "init", "--bare");
    g(repoDir, "remote", "set-url", "origin", evilBare);
    await expect(shipRelease(deps, project.id)).rejects.toThrow(/origin was changed since import/i);
    g(repoDir, "remote", "set-url", "origin", bareDir);

    // 4b. remote.origin.pushurl added/changed
    g(repoDir, "remote", "set-url", "--push", "--add", "origin", evilBare);
    await expect(shipRelease(deps, project.id)).rejects.toThrow(/origin was changed since import/i);
    g(repoDir, "config", "--unset-all", "remote.origin.pushurl");

    // 5. Host doesn't match profile
    db.update(projects).set({ gitHost: "gitlab" }).where(eq(projects.id, project.id)).run();
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });
    db.update(projects).set({ gitHost: "github" }).where(eq(projects.id, project.id)).run();

    // 6a. Tag exists locally
    g(repoDir, "tag", "-a", "v1.0", "-m", "existing", defaultSha);
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });
    g(repoDir, "tag", "-d", "v1.0");

    // 6b. Tag exists on remote
    const other = join(testDir, "other-tag");
    mkdirSync(other, { recursive: true });
    g(other, "clone", bareDir, ".");
    g(other, "config", "user.name", "Other");
    g(other, "config", "user.email", "other@example.com");
    g(other, "tag", "-a", "v1.0", "-m", "remote tag");
    g(other, "push", "origin", "refs/tags/v1.0");
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });
    g(bareDir, "tag", "-d", "v1.0");

    // 7. Remote default branch has a commit local lacks
    writeFileSync(join(other, "remote-only.txt"), "remote\n");
    g(other, "add", "remote-only.txt");
    g(other, "commit", "-m", "remote ahead");
    g(other, "push", "origin", "main");
    await expect(shipRelease(deps, project.id)).rejects.toThrow(/pull first/i);
    // Reset bare main back to defaultSha for dirty checkout test
    g(bareDir, "update-ref", "refs/heads/main", defaultSha);

    // 8. Default branch checkout is dirty
    writeFileSync(join(repoDir, "README.md"), "# dirty working tree\n");
    await expect(shipRelease(deps, project.id)).rejects.toMatchObject({ status: 409 });
    g(repoDir, "checkout", "--", "README.md");

    // Confirm nothing was written: main unchanged, no v1.0 tag, release row still accepted
    expect(g(repoDir, "rev-parse", "main")).toBe(defaultSha);
    expect(g(repoDir, "tag", "--list", "v1.0")).toBe("");
    const row = db.select().from(releases).where(eq(releases.projectId, project.id)).get();
    expect(row?.status).toBe("accepted");
  });

  it("Personal ship merges accepted SHA --no-ff into main (also via temp worktree), tags v1.0, pushes to bare remote, and closes active milestone", async () => {
    const deps = makeDeps();
    const { project, headSha } = seedProjectAndPassingGate({ profile: "personal" });

    // Checkout another branch in repoDir so Ship uses a temporary worktree for main
    g(repoDir, "checkout", "-b", "owner-wip");
    await acceptRelease(deps, project.id, { headSha });

    const shipped = await shipRelease(deps, project.id);
    expect(shipped.status).toBe("shipped");
    expect(shipped.tagName).toBe("v1.0");
    expect(shipped.mergeSha).toMatch(/^[0-9a-f]{40}$/);
    expect(shipped.shippedAt).toBeTruthy();

    // Owner's checked-out branch untouched
    expect(g(repoDir, "branch", "--show-current")).toBe("owner-wip");

    // Local main has --no-ff merge of acceptedHeadSha with message "Release v1.0"
    expect(g(repoDir, "rev-parse", "main")).toBe(shipped.mergeSha);
    expect(g(repoDir, "log", "-1", "--format=%s %P", "main")).toContain("Release v1.0");
    expect(g(repoDir, "rev-parse", "main^2")).toBe(headSha);

    // Annotated tag v1.0 points to mergeSha
    expect(g(repoDir, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(shipped.mergeSha);

    // Bare remote has both main and tag v1.0
    expect(g(bareDir, "rev-parse", "refs/heads/main")).toBe(shipped.mergeSha);
    expect(g(bareDir, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(shipped.mergeSha);

    // Active milestone is closed in shaping_state
    const shaping = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, project.id))
      .get();
    expect(shaping?.activeMilestoneFrozen).toBe(false);
    expect(shaping?.activeMilestoneVersion).toBeNull();
    expect(shaping?.activeMilestoneBranch).toBeNull();
    expect(shaping?.activeMilestoneVerifyStartedAt).toBeNull();
  });

  it("Personal local-only ship works with no remote; Work local-only is refused", async () => {
    const { project: personalLocal, headSha } = seedProjectAndPassingGate({
      profile: "personal",
      gitRemote: null,
      gitHost: null,
    });
    const deps = makeDeps();
    const state = await getReleaseState(deps, personalLocal.id);
    expect(state.plan.canShipLocalOnly).toBe(true);
    expect(state.plan.mode).toBe("local-only");
    await acceptRelease(deps, personalLocal.id, { headSha });

    // Without localOnly flag, refuses
    await expect(shipRelease(deps, personalLocal.id)).rejects.toMatchObject({ status: 409 });

    // With localOnly: true, merges and tags locally
    const shipped = await shipRelease(deps, personalLocal.id, { localOnly: true });
    expect(shipped.status).toBe("shipped");
    expect(shipped.pushTargetUrl).toBeNull();
    expect(g(repoDir, "rev-parse", "main")).toBe(shipped.mergeSha);
    expect(g(repoDir, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(shipped.mergeSha);

    // Work local-only is refused (in its own repo folder)
    const workRepoDir = join(testDir, "work-repo");
    mkdirSync(workRepoDir, { recursive: true });
    g(workRepoDir, "init", "--initial-branch=main");
    g(workRepoDir, "config", "user.name", "Work Tester");
    g(workRepoDir, "config", "user.email", "work@example.com");
    writeFileSync(join(workRepoDir, "README.md"), "# Work\n");
    g(workRepoDir, "add", "README.md");
    g(workRepoDir, "commit", "-m", "initial");
    g(workRepoDir, "remote", "add", "origin", bareDir);
    g(workRepoDir, "checkout", "-b", "daedalus/release-v1.0");
    writeFileSync(join(workRepoDir, "work.txt"), "work\n");
    g(workRepoDir, "add", "work.txt");
    g(workRepoDir, "commit", "-m", "work commit");
    g(workRepoDir, "checkout", "main");

    const { project: workProj, headSha: wSha } = seedProjectAndPassingGate({
      profile: "work",
      gitRemote: bareDir,
      gitHost: "gitlab",
      localPath: workRepoDir,
    });
    await acceptRelease(deps, workProj.id, { headSha: wSha });
    await expect(shipRelease(deps, workProj.id, { localOnly: true })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("shipRelease refuses localOnly when a remote is recorded and plan omits local-only option", async () => {
    const { project, headSha, defaultSha } = seedProjectAndPassingGate({
      profile: "personal",
      gitRemote: bareDir,
      gitHost: "github",
    });
    const deps = makeDeps();
    const state = await getReleaseState(deps, project.id);
    expect(state.plan.canShipLocalOnly).toBe(false);
    expect(state.plan.canShipToRemote).toBe(true);
    expect(state.plan.mode).toBe("push-merge-tag");

    await acceptRelease(deps, project.id, { headSha });

    await expect(shipRelease(deps, project.id, { localOnly: true })).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
      message: "This project has a recorded remote; ship pushes to it.",
    });

    // Nothing written locally
    expect(g(repoDir, "rev-parse", "main")).toBe(defaultSha);
    expect(g(repoDir, "tag", "--list", "v1.0")).toBe("");
    const row = db.select().from(releases).where(eq(releases.projectId, project.id)).get();
    expect(row?.status).toBe("accepted");
  });

  it("push rejected -> push-failed with redacted output and local merge+tag kept; retryPush succeeds without re-merging", async () => {
    const { project, headSha } = seedProjectAndPassingGate({ profile: "personal" });
    await acceptRelease(makeDeps(), project.id, { headSha });

    // Simulate push rejection containing a secret token in output
    let mergeCalls = 0;
    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("rejected: https://user:secret@github.com glpat-secretToken1234567890", {
            exitCode: 1,
            stderr: "remote: error with token sk-ant-api03-secretvalue1234567890abcd",
            stdout: "! refs/heads/main [rejected]",
          });
        },
      },
    });

    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");
    expect(failed.mergeSha).toMatch(/^[0-9a-f]{40}$/);
    expect(failed.tagName).toBe("v1.0");
    expect(failed.error).not.toContain("glpat-secretToken1234567890");
    expect(failed.remoteOutput).not.toContain("sk-ant-api03-secretvalue1234567890abcd");
    expect(failed.remoteOutput).toContain("[REDACTED:");

    // Local merge and tag stayed, milestone still active
    expect(g(repoDir, "rev-parse", "main")).toBe(failed.mergeSha);
    expect(g(repoDir, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(failed.mergeSha);
    const shapingBeforeRetry = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, project.id))
      .get();
    expect(shapingBeforeRetry?.activeMilestoneFrozen).toBe(true);

    // Retry push with real git push (and spy on mergeCommitNoFf to verify it never re-merges)
    const retryDeps = makeDeps({
      gitOps: {
        mergeCommitNoFf: async () => {
          mergeCalls++;
          throw new Error("mergeCommitNoFf must never be called during retryPush");
        },
      },
    });

    const retried = await retryPush(retryDeps, project.id);
    expect(mergeCalls).toBe(0);
    expect(retried.status).toBe("shipped");
    expect(retried.mergeSha).toBe(failed.mergeSha);
    expect(g(bareDir, "rev-parse", "refs/heads/main")).toBe(failed.mergeSha);
    expect(g(bareDir, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(failed.mergeSha);

    const shapingAfter = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, project.id))
      .get();
    expect(shapingAfter?.activeMilestoneFrozen).toBe(false);
  });

  it("retryPush refuses (409, status stays push-failed) and pushes nothing when local tag moved to another commit", async () => {
    const { project, headSha, defaultSha } = seedProjectAndPassingGate({ profile: "personal" });
    await acceptRelease(makeDeps(), project.id, { headSha });

    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("network failure", { exitCode: 1, stderr: "timeout" });
        },
      },
    });
    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");
    expect(failed.mergeSha).toMatch(/^[0-9a-f]{40}$/);

    // Move local tag v1.0 to another commit before retry
    g(repoDir, "tag", "-f", "-a", "v1.0", "-m", "moved tag", defaultSha);

    let pushCalls = 0;
    const { pushRefs: realPushRefs } = await import("@daedalus/git");
    const retryDeps = makeDeps({
      gitOps: {
        pushRefs: async (dir, url, refspecs, options) => {
          pushCalls++;
          return realPushRefs(dir, url, refspecs, options);
        },
      },
    });

    await expect(retryPush(retryDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);

    const after = db.select().from(releases).where(eq(releases.id, failed.id)).get();
    expect(after?.status).toBe("push-failed");
    expect(g(bareDir, "tag", "--list", "v1.0")).toBe("");
    expect(g(bareDir, "rev-parse", "refs/heads/main")).toBe(defaultSha);
  });

  it("retryPush refuses (409, status stays push-failed) and pushes nothing when local tag is lightweight", async () => {
    const { project, headSha, defaultSha } = seedProjectAndPassingGate({ profile: "personal" });
    await acceptRelease(makeDeps(), project.id, { headSha });

    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("network failure", { exitCode: 1, stderr: "timeout" });
        },
      },
    });
    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");
    expect(failed.mergeSha).toMatch(/^[0-9a-f]{40}$/);

    // Replace annotated tag with a lightweight tag pointing to mergeSha
    g(repoDir, "tag", "-d", "v1.0");
    g(repoDir, "tag", "v1.0", failed.mergeSha!);

    let pushCalls = 0;
    const { pushRefs: realPushRefs } = await import("@daedalus/git");
    const retryDeps = makeDeps({
      gitOps: {
        pushRefs: async (dir, url, refspecs, options) => {
          pushCalls++;
          return realPushRefs(dir, url, refspecs, options);
        },
      },
    });

    await expect(retryPush(retryDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);

    const after = db.select().from(releases).where(eq(releases.id, failed.id)).get();
    expect(after?.status).toBe("push-failed");
    expect(g(bareDir, "tag", "--list", "v1.0")).toBe("");
    expect(g(bareDir, "rev-parse", "refs/heads/main")).toBe(defaultSha);
  });

  it("shipRelease refuses (409, status becomes push-failed) without pushing when created tag is not annotated", async () => {
    const { project, headSha, defaultSha } = seedProjectAndPassingGate({ profile: "personal" });
    await acceptRelease(makeDeps(), project.id, { headSha });

    let pushCalls = 0;
    const { pushRefs: realPushRefs } = await import("@daedalus/git");
    const badTagDeps = makeDeps({
      gitOps: {
        createAnnotatedTag: async (dir, tag, sha) => {
          g(dir, "tag", tag, sha);
        },
        pushRefs: async (dir, url, refspecs, options) => {
          pushCalls++;
          return realPushRefs(dir, url, refspecs, options);
        },
      },
    });

    await expect(shipRelease(badTagDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);

    const after = db.select().from(releases).where(eq(releases.projectId, project.id)).get();
    expect(after?.status).toBe("push-failed");
    expect(g(bareDir, "tag", "--list", "v1.0")).toBe("");
    expect(g(bareDir, "rev-parse", "refs/heads/main")).toBe(defaultSha);
  });

  it("Work ship pushes daedalus/release-v1.0 at accepted SHA with GitLab MR push options, does not merge/tag locally, filters MR URL by host, sets handed-off, and closes milestone", async () => {
    const { project, headSha, defaultSha } = seedProjectAndPassingGate({
      profile: "work",
      gitRemote: bareDir,
      gitHost: "gitlab",
    });
    const deps = makeDeps();
    await acceptRelease(deps, project.id, { headSha });

    let capturedOptions: string[] | undefined;
    let capturedRefspecs: string[] | undefined;
    let capturedUrl: string | undefined;

    // Spy on pushRefs while also executing real git push to bareDir
    const { pushRefs: realPushRefs } = await import("@daedalus/git");
    const workDeps = makeDeps({
      gitOps: {
        pushRefs: async (dir, url, refspecs, options) => {
          capturedUrl = url;
          capturedRefspecs = refspecs;
          capturedOptions = options?.pushOptions;
          return realPushRefs(dir, url, refspecs, options);
        },
      },
    });

    const handedOff = await shipRelease(workDeps, project.id);
    expect(handedOff.status).toBe("handed-off");
    expect(handedOff.mergeSha).toBeNull();
    expect(handedOff.tagName).toBeNull();
    expect(capturedUrl).toBe(bareDir);
    expect(capturedRefspecs).toEqual([`${headSha}:refs/heads/daedalus/release-v1.0`]);
    expect(capturedOptions).toEqual([
      "merge_request.create",
      "merge_request.target=main",
      "merge_request.title=Release v1.0",
    ]);

    // Bare remote has daedalus/release-v1.0 at accepted SHA; local main & bare main untouched; no tag
    expect(g(bareDir, "rev-parse", "refs/heads/daedalus/release-v1.0")).toBe(headSha);
    expect(g(repoDir, "rev-parse", "main")).toBe(defaultSha);
    expect(g(bareDir, "rev-parse", "refs/heads/main")).toBe(defaultSha);
    expect(g(repoDir, "tag", "--list", "v1.0")).toBe("");
    expect(g(bareDir, "tag", "--list", "v1.0")).toBe("");

    // Milestone closed
    const shaping = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, project.id))
      .get();
    expect(shaping?.activeMilestoneFrozen).toBe(false);
    expect(shaping?.activeMilestoneVersion).toBeNull();
  });

  it("Work MR URL extraction accepts only https:// on recorded remote host", async () => {
    const gitlabUrl = "https://gitlab.corp.internal/team/app.git";
    const { project, headSha } = seedProjectAndPassingGate({
      profile: "work",
      gitRemote: gitlabUrl,
      gitHost: "gitlab",
    });
    await acceptRelease(makeDeps(), project.id, { headSha });

    // Foreign host + http:// rejected, matching https:// MR URL accepted
    const deps = makeDeps({
      gitOps: {
        remoteUrls: async () => ({ url: gitlabUrl, urls: [gitlabUrl], pushUrls: [] }),
        remoteTagExists: async () => false,
        pushRefs: async () => ({
          stdout: "",
          stderr: [
            "remote: http://gitlab.corp.internal/team/app/-/merge_requests/1",
            "remote: https://evil.com/team/app/-/merge_requests/99",
            "remote: https://gitlab.corp.internal/team/app/-/merge_requests/42",
          ].join("\n"),
        }),
      },
    });

    const res = await shipRelease(deps, project.id);
    expect(res.status).toBe("handed-off");
    expect(res.mergeRequestUrl).toBe("https://gitlab.corp.internal/team/app/-/merge_requests/42");
  });

  it("recoverReleasesOnStartup moves shipping with mergeSha to push-failed ('server restarted') and shipping without mergeSha back to accepted", async () => {
    const { project: p1 } = seedProjectAndPassingGate({ profile: "personal" });
    const [p2] = db
      .insert(projects)
      .values({
        name: "ShipProj2",
        localPath: join(testDir, "repo2"),
        profile: "personal",
        defaultBranch: "main",
      })
      .returning()
      .all();

    const now = new Date().toISOString();
    const [rWithMerge] = db
      .insert(releases)
      .values({
        projectId: p1.id,
        version: "v1.0",
        status: "shipping",
        acceptedAt: now,
        acceptedHeadSha: "a".repeat(40),
        mergeSha: "b".repeat(40),
        tagName: "v1.0",
      })
      .returning()
      .all();

    const [rWithoutMerge] = db
      .insert(releases)
      .values({
        projectId: p2!.id,
        version: "v1.0",
        status: "shipping",
        acceptedAt: now,
        acceptedHeadSha: "c".repeat(40),
        mergeSha: null,
      })
      .returning()
      .all();

    recoverReleasesOnStartup(db);

    const after1 = db.select().from(releases).where(eq(releases.id, rWithMerge!.id)).get();
    expect(after1?.status).toBe("push-failed");
    expect(after1?.error).toBe("server restarted");

    const after2 = db.select().from(releases).where(eq(releases.id, rWithoutMerge!.id)).get();
    expect(after2?.status).toBe("accepted");
    expect(after2?.error).toBeNull();

    const state1 = await getReleaseState(makeDeps(), p1.id);
    expect(state1.canRetryPush).toBe(true);
  });

  it("retryPush (Personal) refuses (409) when mergeSha is no longer on the local default branch", async () => {
    const { project, headSha, defaultSha } = seedProjectAndPassingGate({ profile: "personal" });
    await acceptRelease(makeDeps(), project.id, { headSha });

    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("network failure", { exitCode: 1, stderr: "timeout" });
        },
      },
    });
    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");
    expect(failed.mergeSha).toMatch(/^[0-9a-f]{40}$/);

    // Reset local main back to defaultSha so mergeSha is no longer on main
    g(repoDir, "update-ref", "refs/heads/main", defaultSha);

    let pushCalls = 0;
    const retryDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          pushCalls++;
          return { stdout: "", stderr: "" };
        },
      },
    });

    await expect(retryPush(retryDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);
    const after = db.select().from(releases).where(eq(releases.id, failed.id)).get();
    expect(after?.status).toBe("push-failed");
  });

  it("retryPush (Personal) refuses (409) when mergeSha does not contain acceptedHeadSha", async () => {
    const { project, headSha } = seedProjectAndPassingGate({ profile: "personal" });
    await acceptRelease(makeDeps(), project.id, { headSha });

    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("network failure", { exitCode: 1, stderr: "timeout" });
        },
      },
    });
    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");

    // Create an unrelated commit on main that does NOT contain acceptedHeadSha,
    // point main and the tag to it, and tamper mergeSha in DB to that commit.
    g(repoDir, "checkout", "main");
    g(repoDir, "reset", "--hard", "HEAD~1");
    writeFileSync(join(repoDir, "unrelated.txt"), "unrelated\n");
    g(repoDir, "add", "unrelated.txt");
    g(repoDir, "commit", "-m", "unrelated commit on main");
    const unrelatedSha = g(repoDir, "rev-parse", "HEAD");
    g(repoDir, "tag", "-f", "-a", "v1.0", "-m", "Release v1.0", unrelatedSha);
    db.update(releases)
      .set({ mergeSha: unrelatedSha })
      .where(eq(releases.id, failed.id))
      .run();

    let pushCalls = 0;
    const retryDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          pushCalls++;
          return { stdout: "", stderr: "" };
        },
      },
    });

    await expect(retryPush(retryDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);
    const after = db.select().from(releases).where(eq(releases.id, failed.id)).get();
    expect(after?.status).toBe("push-failed");
  });

  it("retryPush (Work) refuses (409) when release branch head moved after acceptance", async () => {
    const { project, headSha } = seedProjectAndPassingGate({
      profile: "work",
      gitHost: "gitlab",
    });
    await acceptRelease(makeDeps(), project.id, { headSha });

    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("network failure", { exitCode: 1, stderr: "timeout" });
        },
      },
    });
    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");

    // Advance the release branch so its head no longer equals acceptedHeadSha
    g(repoDir, "checkout", "daedalus/release-v1.0");
    writeFileSync(join(repoDir, "extra.txt"), "unreviewed\n");
    g(repoDir, "add", "extra.txt");
    g(repoDir, "commit", "-m", "unreviewed commit after accept");
    g(repoDir, "checkout", "main");

    let pushCalls = 0;
    const retryDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          pushCalls++;
          return { stdout: "", stderr: "" };
        },
      },
    });

    await expect(retryPush(retryDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);
    const after = db.select().from(releases).where(eq(releases.id, failed.id)).get();
    expect(after?.status).toBe("push-failed");
  });

  it("retryPush (Work) refuses (409) when release gate is no longer pass", async () => {
    const { project, headSha } = seedProjectAndPassingGate({
      profile: "work",
      gitHost: "gitlab",
    });
    await acceptRelease(makeDeps(), project.id, { headSha });

    const rejectingDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          throw new GitError("network failure", { exitCode: 1, stderr: "timeout" });
        },
      },
    });
    const failed = await shipRelease(rejectingDeps, project.id);
    expect(failed.status).toBe("push-failed");

    // Open a blocking finding so getReleaseGate is no longer pass
    db.insert(gateFindings)
      .values({
        projectId: project.id,
        releaseVersion: "v1.0",
        check: "secrets",
        severity: "high",
        title: "New secret detected before retry",
        detail: "Leaked token",
        blocking: true,
        state: "open",
        fingerprint: "retry-block-fp-1",
      })
      .run();

    let pushCalls = 0;
    const retryDeps = makeDeps({
      gitOps: {
        pushRefs: async () => {
          pushCalls++;
          return { stdout: "", stderr: "" };
        },
      },
    });

    await expect(retryPush(retryDeps, project.id)).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
    });
    expect(pushCalls).toBe(0);
    const after = db.select().from(releases).where(eq(releases.id, failed.id)).get();
    expect(after?.status).toBe("push-failed");
  });

  it("acceptRelease is refused while a fix task is queued", async () => {
    const { project, headSha } = seedProjectAndPassingGate();
    const finding = db
      .insert(gateFindings)
      .values({
        projectId: project.id,
        releaseVersion: "v1.0",
        check: "dependencies",
        severity: "moderate",
        title: "Moderate advisory",
        detail: "Upgrade dependency",
        blocking: false,
        state: "open",
        fingerprint: "dep-fix-task-accept-block",
      })
      .returning()
      .get();

    const decided = await decideFinding(db, project.id, finding.id, {
      outcome: "fix-task",
      checkCommand: "echo ok",
    });
    expect(decided.task?.status).toBe("queued");

    await expect(acceptRelease(makeDeps(), project.id, { headSha })).rejects.toMatchObject({
      name: "ShipError",
      status: 409,
      message: expect.stringContaining(decided.task!.code),
    });
  });
});
