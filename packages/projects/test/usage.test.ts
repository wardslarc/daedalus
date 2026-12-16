import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, projects, providers, shapingState, tasks, usage as usageTable, type DaedalusDb } from "@daedalus/db";
import {
  getUsageSnapshot,
  recordClaudeRateLimit,
  recordProviderTokens,
  SessionTokenTracker,
  setAntigravityManualUsage,
  setClaudeWeeklyCap,
  TaskRunner,
  TaskRunnerError,
  UsageError,
  type TaskRunnerSessions,
} from "../src/index.js";

function gitCmd(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("usage persistence and TaskRunner quota enforcement (T8.1)", () => {
  let dbDir: string;
  let dataDir: string;
  let repoDir: string;
  let db: DaedalusDb;
  let projectId: number;
  let startedProviders: string[];
  let fakeSessions: TaskRunnerSessions;

  beforeEach(() => {
    dbDir = mkdtempSync(join(tmpdir(), "daedalus-usage-db-"));
    dataDir = mkdtempSync(join(tmpdir(), "daedalus-usage-data-"));
    repoDir = mkdtempSync(join(tmpdir(), "daedalus-usage-repo-"));
    db = openDb(join(dbDir, "test.db"));

    gitCmd(repoDir, "init", "--initial-branch=main");
    gitCmd(repoDir, "config", "user.name", "Test");
    gitCmd(repoDir, "config", "user.email", "test@example.com");
    writeFileSync(join(repoDir, "README.md"), "# Test\n", "utf8");
    gitCmd(repoDir, "add", ".");
    gitCmd(repoDir, "commit", "-m", "init");
    gitCmd(repoDir, "branch", "daedalus/release-v1.0", "main");

    db.insert(providers)
      .values([
        {
          name: "claude",
          kind: "acp",
          launchCommand: "fake-claude",
          roles: ["implement"],
          allowedProfiles: ["work", "client", "personal"],
        },
        {
          name: "antigravity",
          kind: "acp",
          launchCommand: "fake-agy",
          roles: ["implement"],
          allowedProfiles: ["client", "personal"],
        },
      ])
      .run();

    const [proj] = db
      .insert(projects)
      .values({
        name: "Usage Project",
        localPath: repoDir,
        profile: "personal",
        geminiAllowed: true,
      })
      .returning()
      .all();
    projectId = proj!.id;

    db.insert(shapingState)
      .values({
        projectId,
        activeMilestoneVersion: "v1.0",
        activeMilestoneCode: "M1",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
      })
      .run();

    db.insert(tasks)
      .values([
        {
          projectId,
          code: "T1.1",
          title: "Claude task",
          tag: "claude",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
        {
          projectId,
          code: "T1.2",
          title: "Gemini task",
          tag: "gemini",
          checkCommand: "true",
          status: "queued",
          milestoneCode: "M1",
          frozenAt: new Date().toISOString(),
        },
      ])
      .run();

    startedProviders = [];
    fakeSessions = {
      start: async (proj, providerId) => {
        startedProviders.push(providerId);
        // Write a tiny file so commitAll has a change
        mkdirSync(proj.localPath, { recursive: true });
        writeFileSync(join(proj.localPath, "out.txt"), providerId, "utf8");
        return {
          id: `sess-${startedProviders.length}`,
          startedAt: new Date().toISOString(),
          prompt: async () => "end_turn",
          stop: async () => undefined,
        };
      },
      stopAll: async () => undefined,
    };
  });

  afterEach(() => {
    rmSync(dbDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("persists Claude rate limits, weekly cap, Antigravity manual usage, and weekly tokens", () => {
    const initial = getUsageSnapshot(db);
    expect(initial.claude.reading).toBeNull();
    expect(initial.claude.weeklyCapPct).toBeNull();
    expect(initial.antigravity).toEqual({ percentage: null, usedUp: false, updatedAt: null });

    recordClaudeRateLimit(db, {
      fiveHour: { utilization: 0.4, resetsAt: 1_900_000_000, status: "allowed" },
      sevenDay: { utilization: 0.65, resetsAt: 1_900_500_000, status: "allowed" },
      overageStatus: "allowed",
      readAt: "2026-12-16T07:00:00.000Z",
    });
    setClaudeWeeklyCap(db, 80);
    setAntigravityManualUsage(db, { percentage: 55, usedUp: false }, "2026-12-16T07:05:00.000Z");

    const snap = getUsageSnapshot(db);
    expect(snap.claude.reading?.sevenDay?.utilization).toBe(0.65);
    expect(snap.claude.weeklyCapPct).toBe(80);
    expect(snap.antigravity).toEqual({
      percentage: 55,
      usedUp: false,
      updatedAt: "2026-12-16T07:05:00.000Z",
    });

    expect(() => setClaudeWeeklyCap(db, 101)).toThrow(UsageError);
    expect(() => setAntigravityManualUsage(db, { percentage: -1 })).toThrow(UsageError);

    recordProviderTokens(db, "antigravity", 1200, new Date("2026-12-16T07:00:00.000Z"));
    recordProviderTokens(db, "antigravity", 300, new Date("2026-12-16T08:00:00.000Z"));
    const rows = db.select().from(usageTable).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.amountUsed).toBe(1500);
  });

  it("refuses new agent runs at Claude limit (409) and starts 0 sessions", async () => {
    recordClaudeRateLimit(db, {
      fiveHour: { utilization: 1.0, resetsAt: 4_000_000_000, status: "rejected" },
      sevenDay: { utilization: 0.5, resetsAt: 4_000_500_000, status: "allowed" },
      overageStatus: "rejected",
      readAt: "2026-12-16T07:00:00.000Z",
    });

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });

    await expect(runner.runTask(projectId, "T1.1")).rejects.toMatchObject({
      name: TaskRunnerError.name,
      status: 409,
    });
    expect(startedProviders).toEqual([]);
  });

  it("moves [gemini] tasks to Claude when Antigravity is marked used up", async () => {
    setAntigravityManualUsage(db, { percentage: 100, usedUp: true });

    const runner = new TaskRunner({
      db,
      dataDir,
      sessions: fakeSessions,
      runCheck: async () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }),
    });

    const res = await runner.runTask(projectId, "T1.2");
    expect(res.status).toBe("in-review");
    expect(startedProviders).toEqual(["claude"]);
  });

  it("SessionTokenTracker adds only context growth per session", () => {
    const tracker = new SessionTokenTracker();
    const fixedDate = new Date("2026-12-16T07:00:00.000Z");

    // Repeated usage_update calls in one session emit current context size
    expect(tracker.recordUsage(db, "sess-a", "claude", 1000, fixedDate)).toBe(1000);
    expect(tracker.recordUsage(db, "sess-a", "claude", 1400, fixedDate)).toBe(400);
    expect(tracker.recordUsage(db, "sess-a", "claude", 1400, fixedDate)).toBe(0);
    // Compaction shrinks context -> adds 0, then future growth adds from new baseline
    expect(tracker.recordUsage(db, "sess-a", "claude", 900, fixedDate)).toBe(0);
    expect(tracker.recordUsage(db, "sess-a", "claude", 1100, fixedDate)).toBe(200);

    // Another session starts independently from 0
    expect(tracker.recordUsage(db, "sess-b", "claude", 500, fixedDate)).toBe(500);

    const rows = db.select().from(usageTable).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.amountUsed).toBe(2100);
  });

  it("recordClaudeRateLimit preserves existing window when partial reading omits it", () => {
    // Full initial reading with both 5h and 7d windows
    recordClaudeRateLimit(db, {
      fiveHour: { utilization: 1.0, resetsAt: 4_000_000_000, status: "rejected" },
      sevenDay: { utilization: 0.85, resetsAt: 4_000_500_000, status: "allowed_warning" },
      overageStatus: "rejected",
      readAt: "2026-12-16T07:00:00.000Z",
    });

    // Partial reading with ONLY fiveHour -> sevenDay must remain intact
    const afterOnly5h = recordClaudeRateLimit(db, {
      fiveHour: { utilization: 0.25, resetsAt: 4_000_020_000, status: "allowed" },
      sevenDay: null,
      overageStatus: null,
      readAt: "2026-12-16T12:00:00.000Z",
    });
    expect(afterOnly5h.claude.reading?.fiveHour).toEqual({
      utilization: 0.25,
      resetsAt: 4_000_020_000,
      status: "allowed",
    });
    expect(afterOnly5h.claude.reading?.sevenDay).toEqual({
      utilization: 0.85,
      resetsAt: 4_000_500_000,
      status: "allowed_warning",
    });

    // Partial reading with ONLY sevenDay -> fiveHour must remain intact
    const afterOnly7d = recordClaudeRateLimit(db, {
      fiveHour: null,
      sevenDay: { utilization: 0.9, resetsAt: 4_000_500_000, status: "allowed_warning" },
      overageStatus: null,
      readAt: "2026-12-16T12:05:00.000Z",
    });
    expect(afterOnly7d.claude.reading?.fiveHour).toEqual({
      utilization: 0.25,
      resetsAt: 4_000_020_000,
      status: "allowed",
    });
    expect(afterOnly7d.claude.reading?.sevenDay).toEqual({
      utilization: 0.9,
      resetsAt: 4_000_500_000,
      status: "allowed_warning",
    });
  });
});
