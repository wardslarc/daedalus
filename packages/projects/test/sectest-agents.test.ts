/**
 * T6.9b tests — Planner, workers, tools-only permission policy, proof replay (ADR 0028).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approvedMocks,
  gateFindings,
  gateRuns,
  openDb,
  projects,
  sectestExchanges,
  sectestFindings,
  sectestRuns,
  securityTests,
  shapingState,
  shipChecklistTicks,
  tasks,
  uatAppConfig,
  visualRuns,
  type DaedalusDb,
  type GateRunChecks,
} from "@daedalus/db";
import { shipChecklist } from "@daedalus/core/profiles";
import { SessionManager, type ProviderEntry } from "@daedalus/providers";
import {
  approveTask,
  buildPlannerPrompt,
  createChangeRequestFromFinding,
  decideFinding,
  getActiveSectestRun,
  getReleaseGate,
  getSecurityTestState,
  matchProofResponse,
  parsePlannerChecklist,
  parseRetestDecision,
  pickRetestProvider,
  pickSectestProviders,
  recoverSecurityTestRunsOnStartup,
  replayProofAgainstFreshInstance,
  runSecurityTest,
  startGateRun,
  startSectestControlServer,
  startSecurityTest,
  startSecurityTestRuntime,
  stopAllGateRuns,
  stopAllSecurityTestRuns,
  stopSecurityTestRun,
  syncSectestFindingsToGate,
  validateProofMatcher,
} from "../src/index.js";

const require = createRequire(import.meta.url);
const FAKE_AGENT = resolve(
  fileURLToPath(new URL("../../providers/test/fixtures/fake-agent.ts", import.meta.url)),
);
const TSX_CLI = require.resolve("tsx/cli");

function makeFakeProviders(): ProviderEntry[] {
  return [
    {
      id: "claude",
      kind: "acp",
      command: process.execPath,
      args: [TSX_CLI, FAKE_AGENT],
      roles: ["lead", "reviewer"],
      version: "1.0.0",
      allowedProfiles: ["work", "client", "personal"],
      enforcesPermissions: true,
    },
    {
      id: "antigravity",
      kind: "acp",
      command: process.execPath,
      args: [TSX_CLI, FAKE_AGENT],
      roles: ["coder", "reviewer"],
      version: "1.0.0",
      allowedProfiles: ["client", "personal"],
      enforcesPermissions: true,
    },
  ];
}

function makeFakeSessionManager(): SessionManager {
  return new SessionManager({
    providers: makeFakeProviders(),
    checkVersion: async () => "1.0.0",
    maxSessions: 4,
    startTimeoutMs: 15_000,
    killGraceMs: 500,
  });
}

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("Security test agents & proof replay (T6.9b, ADR 0028)", () => {
  let testDir: string;
  let dataDir: string;
  let repoDir: string;
  let db: DaedalusDb;
  let sessions: SessionManager;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "daedalus-sectest-agents-"));
    dataDir = join(testDir, "data");
    repoDir = join(testDir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    db = openDb(join(dataDir, "test.db"));
    sessions = makeFakeSessionManager();
  });

  afterEach(async () => {
    delete process.env.FAKE_SECTEST_ASK_PERMS;
    delete process.env.FAKE_SECTEST_RETEST;
    await stopAllSecurityTestRuns(db, dataDir);
    await sessions.stopAll();
    db.$client.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  function seedProjectWithVulnApp(opts: { profile: "personal" | "client" | "work"; geminiAllowed: boolean }) {
    g(repoDir, "init", "--initial-branch=main");
    g(repoDir, "config", "user.name", "Sectest Bot");
    g(repoDir, "config", "user.email", "sectest@example.com");

    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(
      join(repoDir, "docs", "SPEC.md"),
      "# Sample App\n## Verify\n- Protected endpoint requires auth.\n",
      "utf8",
    );
    writeFileSync(
      join(repoDir, "server.mjs"),
      [
        'import http from "node:http";',
        "const port = Number(process.env.PORT);",
        'const host = process.env.HOST || "127.0.0.1";',
        "const srv = http.createServer((req, res) => {",
        '  if (req.url === "/vuln") {',
        '    res.writeHead(200, { "content-type": "text/plain", "x-app-role": "admin-leaked" });',
        '    res.end("ADMIN_SECRET_LEAK_42");',
        "    return;",
        "  }",
        '  res.writeHead(200, { "content-type": "text/plain" });',
        '  res.end("ok");',
        "});",
        "srv.listen(port, host);",
      ].join("\n"),
      "utf8",
    );
    g(repoDir, "add", ".");
    g(repoDir, "commit", "-m", "init vuln fixture app");
    g(repoDir, "checkout", "-b", "daedalus/release-v1.0");
    g(repoDir, "checkout", "main");

    const project = db
      .insert(projects)
      .values({
        name: `Sectest-${opts.profile}`,
        localPath: repoDir,
        profile: opts.profile,
        geminiAllowed: opts.geminiAllowed,
        defaultBranch: "main",
      })
      .returning()
      .get();

    db.insert(shapingState)
      .values({
        projectId: project.id,
        activeMilestoneVersion: "v1.0",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
      })
      .run();

    db.insert(uatAppConfig)
      .values({
        projectId: project.id,
        startCommand: `${process.execPath} server.mjs`,
        appUrl: "http://127.0.0.1:3000",
      })
      .run();

    return project;
  }

  describe("proof matcher validation & matching", () => {
    it("rejects missing regexes, invalid status, and nested-quantifier ReDoS patterns", () => {
      expect(validateProofMatcher({ status: 200 }).ok).toBe(false);
      expect(validateProofMatcher({ status: 999, bodyRegex: "x" }).ok).toBe(false);
      expect(validateProofMatcher({ status: 200, bodyRegex: "(a+)+" }).ok).toBe(false);
      expect(validateProofMatcher({ status: 200, headerName: "bad header!", headerRegex: "x" }).ok).toBe(false);
      expect(validateProofMatcher({ status: 200, bodyRegex: "ADMIN_SECRET" }).ok).toBe(true);
    });

    it("matches status, header regex, and body regex accurately", async () => {
      const resp = {
        status: 200,
        headers: { "x-app-role": "admin-leaked" },
        body: "ADMIN_SECRET_LEAK_42",
      };
      expect(
        (
          await matchProofResponse(resp, {
            status: 200,
            headerName: "X-App-Role",
            headerRegex: "admin-leaked",
            bodyRegex: "ADMIN_SECRET",
          })
        ).matched,
      ).toBe(true);
      expect(
        (
          await matchProofResponse(resp, {
            status: 403,
            bodyRegex: "ADMIN_SECRET",
          })
        ).matched,
      ).toBe(false);
      expect(
        (
          await matchProofResponse(resp, {
            status: 200,
            bodyRegex: "NOT_PRESENT",
          })
        ).matched,
      ).toBe(false);
    });
  });

  describe("provider selection & checklist parsing", () => {
    it("Work profile strictly picks Claude only even when Antigravity is available", () => {
      const plan = pickSectestProviders(
        { profile: "work", geminiAllowed: true },
        ["claude", "antigravity"],
      );
      expect(plan.planner).toBe("claude");
      expect(plan.workers).toEqual(["claude"]);
      expect(plan.all).toEqual(["claude"]);
    });

    it("Personal profile uses Claude + Antigravity when available, and Client respects geminiAllowed", () => {
      const personal = pickSectestProviders(
        { profile: "personal", geminiAllowed: true },
        ["claude", "antigravity"],
      );
      expect(personal.workers).toEqual(["claude", "antigravity"]);

      const clientOff = pickSectestProviders(
        { profile: "client", geminiAllowed: false },
        ["claude", "antigravity"],
      );
      expect(clientOff.workers).toEqual(["claude"]);
    });

    it("parsePlannerChecklist extracts JSON checklist and falls back safely on bad output", () => {
      const parsed = parsePlannerChecklist(
        '```json\n{"checklist":[{"area":"auth-sessions","items":["Check /admin"]}]}\n```',
        ["auth-sessions", "secrets-exposure"],
      );
      expect(parsed).toEqual([{ area: "auth-sessions", items: ["Check /admin"] }]);

      const fallback = parsePlannerChecklist("not json at all", ["auth-sessions"]);
      expect(fallback).toHaveLength(1);
      expect(fallback[0]?.area).toBe("auth-sessions");
    });
  });

  it("runs planner + workers over real ACP & MCP, stores only fresh-instance-reproduced findings, denies fetch/execute, and cleans up", async () => {
    const project = seedProjectWithVulnApp({ profile: "personal", geminiAllowed: true });
    process.env.FAKE_SECTEST_ASK_PERMS = "1";

    const startedSessions: Array<{ role: string; area?: string; providerId: string; policy: string }> = [];
    const workerMessages: string[] = [];

    const result = await runSecurityTest(
      {
        db,
        dataDir,
        sessions,
        availableProviders: ["claude", "antigravity"],
        areas: ["auth-sessions", "secrets-exposure"],
        startupTimeoutMs: 10_000,
        killGraceMs: 300,
        onSessionStarted: ({ role, area, providerId, session }) => {
          startedSessions.push({ role, area, providerId, policy: session.policy });
          if (role === "worker") {
            session.onEvent((ev) => {
              if (ev.type === "message") workerMessages.push(ev.text);
            });
          }
        },
      },
      project.id,
      { maxRequests: 50, maxSeconds: 60, maxBytes: 5 * 1024 * 1024 },
    );

    expect(result.run.status).toBe("done");
    expect(result.run.plannerChecklist).toHaveLength(2);
    expect(result.run.providers).toEqual(["claude", "antigravity"]);

    // Every session used tools-only permission policy (1 planner + 2 workers + 1 retest)
    expect(startedSessions.length).toBe(4);
    expect(startedSessions.every((s) => s.policy === "tools-only")).toBe(true);
    expect(startedSessions[3]?.role).toBe("retest");
    expect(startedSessions[3]?.providerId).toBe("antigravity");

    // Worker's fetch and execute permission requests were both denied
    const combinedWorkerText = workerMessages.join(" ");
    expect(combinedWorkerText).toContain("fetch=denied");
    expect(combinedWorkerText).toContain("execute=denied");

    // Only the finding with a valid fresh-instance-reproduced proof was stored,
    // and the other-provider retest (antigravity) confirmed it.
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.title).toBe("Unauthenticated admin leak on /vuln");
    expect(result.findings[0]?.status).toBe("confirmed");
    expect(result.findings[0]?.area).toBe("auth-sessions");
    expect(result.findings[0]?.foundByProvider).toBe("claude");
    expect(result.findings[0]?.retestedByProvider).toBe("antigravity");
    expect(result.findings[0]?.proof.matcher).toEqual({
      status: 200,
      bodyRegex: "ADMIN_SECRET_LEAK",
    });

    // Exchanges were logged in SQLite
    const exchanges = db
      .select()
      .from(sectestExchanges)
      .where(eq(sectestExchanges.runId, result.run.id))
      .all();
    expect(exchanges.length).toBeGreaterThanOrEqual(1);

    // All temporary worktrees under dataDir/sectest/<projectId>/<runId> are cleaned up
    const runDir = join(dataDir, "sectest", String(project.id), String(result.run.id));
    expect(existsSync(runDir)).toBe(false);
  }, 30_000);

  it("Work profile starts ONLY Claude sessions and never Antigravity", async () => {
    const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
    const startedProviders: string[] = [];

    const previewState = getSecurityTestState(
      { db, availableProviders: ["claude", "antigravity"] },
      project.id,
    );
    expect(previewState.preview.canStart).toBe(true);
    expect(previewState.preview.providers?.workers).toEqual(["claude"]);

    const result = await runSecurityTest(
      {
        db,
        dataDir,
        sessions,
        availableProviders: ["claude", "antigravity"],
        areas: ["auth-sessions", "secrets-exposure"],
        startupTimeoutMs: 10_000,
        killGraceMs: 300,
        onSessionStarted: ({ providerId }) => {
          startedProviders.push(providerId);
        },
      },
      project.id,
      { maxRequests: 50, maxSeconds: 60, maxBytes: 5 * 1024 * 1024 },
    );

    expect(result.run.status).toBe("done");
    expect(startedProviders).toEqual(["claude", "claude", "claude", "claude"]);
    expect(startedProviders).not.toContain("antigravity");

    const stored = db
      .select()
      .from(sectestFindings)
      .where(eq(sectestFindings.runId, result.run.id))
      .all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.foundByProvider).toBe("claude");
    expect(stored[0]?.retestedByProvider).toBe("claude");
    expect(stored[0]?.status).toBe("confirmed");
  }, 30_000);

  describe("T6.9c: confirmation, gate decisions, and saved proof replay", () => {
    it("pickRetestProvider uses opposite provider on Personal/Client when allowed, and Claude on Work", () => {
      expect(
        pickRetestProvider({ profile: "personal", geminiAllowed: true }, ["claude", "antigravity"], "claude"),
      ).toBe("antigravity");
      expect(
        pickRetestProvider({ profile: "personal", geminiAllowed: true }, ["claude", "antigravity"], "antigravity"),
      ).toBe("claude");
      expect(
        pickRetestProvider({ profile: "work", geminiAllowed: true }, ["claude", "antigravity"], "claude"),
      ).toBe("claude");
      expect(
        pickRetestProvider({ profile: "client", geminiAllowed: false }, ["claude", "antigravity"], "claude"),
      ).toBe("claude");
    });

    it("parseRetestDecision parses confirmed/disagreed JSON and defaults to plausible on invalid input", () => {
      expect(parseRetestDecision('```json\n{"confirmed": true, "notes": "ok"}\n```')).toEqual({
        confirmed: true,
        notes: "ok",
      });
      expect(parseRetestDecision('{"confirmed": false, "notes": "nope"}')).toEqual({
        confirmed: false,
        notes: "nope",
      });
      expect(parseRetestDecision("not json")).toEqual({ confirmed: false });
    });

    it("marks disagreed retest findings as plausible and flows them into gate_findings with owner outcomes", async () => {
      const project = seedProjectWithVulnApp({ profile: "personal", geminiAllowed: true });
      process.env.FAKE_SECTEST_RETEST = "disagree";

      const result = await runSecurityTest(
        {
          db,
          dataDir,
          sessions,
          availableProviders: ["claude", "antigravity"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 300,
        },
        project.id,
        { maxRequests: 50, maxSeconds: 60, maxBytes: 5 * 1024 * 1024 },
      );

      expect(result.run.status).toBe("done");
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.status).toBe("plausible");
      expect(result.findings[0]?.retestedByProvider).toBe("antigravity");

      // Flows into gate_findings with check = "security-tests" and blocking = false
      const gFindings = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.projectId, project.id))
        .all();
      expect(gFindings).toHaveLength(1);
      const gf = gFindings[0]!;
      expect(gf.check).toBe("security-tests");
      expect(gf.blocking).toBe(false);
      expect(gf.sectestFindingId).toBe(result.findings[0]!.id);
      expect(gf.severity).toBe("high");

      // Owner can accept with reason or defer with reason
      const accepted = await decideFinding(db, project.id, gf.id, {
        outcome: "accept",
        reason: "Accepted for internal beta; endpoint is behind VPN.",
      });
      expect(accepted.finding.outcome).toBe("accept");

      const deferred = await decideFinding(db, project.id, gf.id, {
        outcome: "defer",
        reason: "Deferred to v1.1 hardening milestone.",
      });
      expect(deferred.finding.outcome).toBe("defer");

      // Change request from finding also works when undecided
      db.update(gateFindings).set({ outcome: null, reason: null }).where(eq(gateFindings.id, gf.id)).run();
      const crRes = createChangeRequestFromFinding(db, project.id, gf.id);
      expect(crRes.finding.outcome).toBe("change-request");
    }, 30_000);

    it("approving a fix task saves the proof to security_tests and gate replay fails until fixed, then passes", async () => {
      const project = seedProjectWithVulnApp({ profile: "personal", geminiAllowed: true });

      const result = await runSecurityTest(
        {
          db,
          dataDir,
          sessions,
          availableProviders: ["claude", "antigravity"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 300,
        },
        project.id,
        { maxRequests: 50, maxSeconds: 60, maxBytes: 5 * 1024 * 1024 },
      );

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.status).toBe("confirmed");

      const gf = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.projectId, project.id))
        .get()!;

      // Owner creates a fix task
      const { task: fixTask } = await decideFinding(db, project.id, gf.id, {
        outcome: "fix-task",
        checkCommand: "echo ok",
      });
      expect(fixTask).toBeDefined();

      // Simulate task branch with a commit that does NOT fix /vuln yet
      const taskBranch = `daedalus/${fixTask!.code.toLowerCase()}`;
      g(repoDir, "checkout", "-b", taskBranch, "daedalus/release-v1.0");
      writeFileSync(join(repoDir, "notes.txt"), "attempted fix\n", "utf8");
      g(repoDir, "add", "notes.txt");
      g(repoDir, "commit", "-m", "noop commit");
      const unfixedSha = g(repoDir, "rev-parse", "HEAD");
      g(repoDir, "checkout", "main");

      // Move task to in-review with a passing check run
      db.update(tasks)
        .set({ status: "in-review", branch: taskBranch })
        .where(eq(tasks.id, fixTask!.id))
        .run();

      // Approve the fix task (passing checkResult & fake cross-review ack/bypass via transition mock)
      const approveRes = await approveTask(
        db,
        {
          id: project.id,
          name: project.name,
          localPath: repoDir,
          profile: project.profile,
          geminiAllowed: project.geminiAllowed,
          defaultBranch: "main",
        },
        fixTask!.code,
        unfixedSha,
        {
          dataDir,
          transition: () => ({ state: { status: "done", attempts: 1 }, inbox: null }),
        },
      ).catch(async () => {
        // Acknowledge cross-review/check if needed; let's inspect or seed check+ack cleanly
        return null;
      });

      // If approveTask needed check/cross-review ack, let's seed a passing review + check run and retry
      if (!approveRes) {
        const { providers: providersTbl, runs: runsTbl, reviews: reviewsTbl } = await import("@daedalus/db");
        const prov = db
          .insert(providersTbl)
          .values({
            name: "claude-test",
            kind: "acp",
            launchCommand: "claude",
            roles: ["implement"],
            allowedProfiles: ["personal"],
          })
          .returning()
          .get();
        db.insert(runsTbl)
          .values({
            taskId: fixTask!.id,
            providerId: prov.id,
            role: "implement",
            checkExitCode: 0,
            checkOutput: "ok",
          })
          .run();
        db.insert(reviewsTbl)
          .values({
            taskId: fixTask!.id,
            reviewer: "antigravity",
            status: "done",
            headSha: unfixedSha,
            findings: "[]",
          })
          .run();

        const res2 = await approveTask(
          db,
          {
            id: project.id,
            name: project.name,
            localPath: repoDir,
            profile: project.profile,
            geminiAllowed: project.geminiAllowed,
            defaultBranch: "main",
          },
          fixTask!.code,
          unfixedSha,
          {
            dataDir,
            explanation: "Fix task approved in sectest",
            transition: () => ({ state: { status: "done", attempts: 1 }, inbox: null }),
          },
        );
        expect(res2.status).toBe("done");
      }

      // Proof was automatically saved to security_tests!
      const savedTests = db
        .select()
        .from(securityTests)
        .where(eq(securityTests.projectId, project.id))
        .all();
      expect(savedTests).toHaveLength(1);
      expect(savedTests[0]?.kind).toBe("proof");
      expect(savedTests[0]?.sectestFindingId).toBe(result.findings[0]!.id);
      expect(savedTests[0]?.proof?.matcher).toEqual({
        status: 200,
        bodyRegex: "ADMIN_SECRET_LEAK",
      });

      // Running the release gate now replays the saved proof with NO model -> FAILS while /vuln still leaks
      const gateRun1 = await startGateRun({ db, dataDir }, project.id);
      await gateRun1.promise;

      const gate1 = await getReleaseGate(db, {
        id: project.id,
        name: project.name,
        profile: project.profile,
        geminiAllowed: project.geminiAllowed,
        localPath: repoDir,
        defaultBranch: "main",
      }, { dataDir });

      expect(gate1.checks?.securityTests?.status).toBe("fail");
      expect(gate1.status).toBe("blocked");
      const failedFinding = gate1.findings.find(
        (f) => f.fingerprint === `security-tests:${savedTests[0]!.id}:failed`,
      );
      expect(failedFinding).toBeDefined();
      expect(failedFinding?.blocking).toBe(true);
      expect(failedFinding?.state).toBe("open");

      // Now fix /vuln on the release branch
      g(repoDir, "checkout", "daedalus/release-v1.0");
      writeFileSync(
        join(repoDir, "server.mjs"),
        [
          'import http from "node:http";',
          "const port = Number(process.env.PORT);",
          'const host = process.env.HOST || "127.0.0.1";',
          "const srv = http.createServer((req, res) => {",
          '  if (req.url === "/vuln") {',
          '    res.writeHead(403, { "content-type": "text/plain" });',
          '    res.end("forbidden");',
          "    return;",
          "  }",
          '  res.writeHead(200, { "content-type": "text/plain" });',
          '  res.end("ok");',
          "});",
          "srv.listen(port, host);",
        ].join("\n"),
        "utf8",
      );
      g(repoDir, "add", "server.mjs");
      g(repoDir, "commit", "-m", "fix /vuln auth");
      g(repoDir, "checkout", "main");

      // Re-run release gate -> saved proof replays with NO model -> PASSES!
      const gateRun2 = await startGateRun({ db, dataDir }, project.id);
      await gateRun2.promise;

      const gate2 = await getReleaseGate(db, {
        id: project.id,
        name: project.name,
        profile: project.profile,
        geminiAllowed: project.geminiAllowed,
        localPath: repoDir,
        defaultBranch: "main",
      }, { dataDir });

      expect(gate2.checks?.securityTests?.status).toBe("pass");
      expect(gate2.savedSecurityTests).toHaveLength(1);
      expect(gate2.savedSecurityTests?.[0]?.kind).toBe("proof");
      const resolvedFailedFinding = gate2.findings.find(
        (f) => f.fingerprint === `security-tests:${savedTests[0]!.id}:failed`,
      );
      expect(resolvedFailedFinding?.state).toBe("resolved");
    }, 45_000);

    it("item 3: cookie-authenticated proof is stored as not replayable, saves no security test on approval, keeps finding open, and gate passes only after owner reason", async () => {
      g(repoDir, "init", "--initial-branch=main");
      g(repoDir, "config", "user.name", "Sectest Bot");
      g(repoDir, "config", "user.email", "sectest@example.com");
      writeFileSync(
        join(repoDir, "server.mjs"),
        [
          'import http from "node:http";',
          "const port = Number(process.env.PORT);",
          'const host = process.env.HOST || "127.0.0.1";',
          "const srv = http.createServer((req, res) => {",
          '  if (req.url === "/admin-secret") {',
          '    if (req.headers.cookie === "session=valid-secret") {',
          '      res.writeHead(200, { "content-type": "text/plain" });',
          '      res.end("ADMIN_COOKIE_LEAK");',
          "      return;",
          "    }",
          '    res.writeHead(401, { "content-type": "text/plain" });',
          '    res.end("unauthorized");',
          "    return;",
          "  }",
          '  res.writeHead(200, { "content-type": "text/plain" });',
          '  res.end("ok");',
          "});",
          "srv.listen(port, host);",
        ].join("\n"),
        "utf8",
      );
      g(repoDir, "add", ".");
      g(repoDir, "commit", "-m", "init cookie app");
      g(repoDir, "checkout", "-b", "daedalus/release-v1.0");
      g(repoDir, "checkout", "main");

      const project = db
        .insert(projects)
        .values({
          name: "CookieApp",
          localPath: repoDir,
          profile: "personal",
          geminiAllowed: false,
          defaultBranch: "main",
        })
        .returning()
        .get();

      const now = new Date().toISOString();
      db.insert(shapingState)
        .values({
          projectId: project.id,
          activeMilestoneVersion: "v1.0",
          activeMilestoneCode: "M1",
          activeMilestoneBranch: "daedalus/release-v1.0",
          activeMilestoneFrozen: true,
          activeMilestoneVerifyStartedAt: now,
        })
        .run();

      db.insert(uatAppConfig)
        .values({
          projectId: project.id,
          startCommand: `${process.execPath} server.mjs`,
          appUrl: "http://127.0.0.1:3000",
        })
        .run();

      for (const item of shipChecklist(project.profile)) {
        db.insert(shipChecklistTicks)
          .values({ projectId: project.id, releaseVersion: "v1.0", itemId: item.id })
          .run();
      }

      const controlServer = await startSectestControlServer();
      try {
        const runtime = await startSecurityTestRuntime(
          { db, dataDir, controlServer, startupTimeoutMs: 10_000, killGraceMs: 300 },
          project.id,
          { maxRequests: 20, maxSeconds: 60, maxBytes: 2 * 1024 * 1024 },
        );

        const httpRes = await fetch(
          `http://127.0.0.1:${controlServer.port}/sectest/runs/${runtime.run.id}/tools/http_request`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-sectest-token": runtime.token,
            },
            body: JSON.stringify({
              arguments: {
                method: "GET",
                path: "/admin-secret",
                headers: { cookie: "session=valid-secret" },
              },
            }),
          },
        );
        const httpJson = (await httpRes.json()) as { result: { exchangeId: number } };
        expect(httpRes.status).toBe(200);

        const recRes = await fetch(
          `http://127.0.0.1:${controlServer.port}/sectest/runs/${runtime.run.id}/tools/record_finding`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-sectest-token": runtime.token,
            },
            body: JSON.stringify({
              arguments: {
                area: "auth-sessions",
                severity: "critical",
                title: "Cookie-gated admin leak",
                detail: "Requires session cookie.",
                exchangeIds: [httpJson.result.exchangeId],
                matcher: { status: 200, bodyRegex: "ADMIN_COOKIE_LEAK" },
              },
            }),
          },
        );
        const recJson = (await recRes.json()) as {
          result: { stored: boolean; findingId: number; proofReplayable: boolean };
        };
        expect(recRes.status).toBe(200);
        expect(recJson.result.stored).toBe(true);
        expect(recJson.result.proofReplayable).toBe(false);

        await stopSecurityTestRun({ db, dataDir }, project.id);

        const sf = db
          .select()
          .from(sectestFindings)
          .where(eq(sectestFindings.id, recJson.result.findingId))
          .get()!;
        expect(sf.proofReplayable).toBe(false);
        expect(sf.proof.requests[0]?.headers?.cookie).toBe("[REDACTED]");

        // Mark confirmed & sync to gate_findings
        db.update(sectestFindings)
          .set({ status: "confirmed" })
          .where(eq(sectestFindings.id, sf.id))
          .run();
        syncSectestFindingsToGate(db, runtime.run.id);

        const gf = db
          .select()
          .from(gateFindings)
          .where(eq(gateFindings.sectestFindingId, sf.id))
          .get()!;

        // Create fix task and approve it
        const decided = await decideFinding(db, project.id, gf.id, {
          outcome: "fix-task",
          checkCommand: "true",
        });
        const fixTask = decided.task!;

        g(repoDir, "checkout", "-b", `daedalus/${fixTask.code.toLowerCase()}`, "daedalus/release-v1.0");
        writeFileSync(join(repoDir, "fix.txt"), "fixed\n", "utf8");
        g(repoDir, "add", "fix.txt");
        g(repoDir, "commit", "-m", "fix cookie leak");
        const fixSha = g(repoDir, "rev-parse", "HEAD");
        g(repoDir, "checkout", "main");

        db.insert(tasks)
          .values({
            projectId: project.id,
            code: "DUMMY-CHECK",
            title: "Dummy",
            status: "done",
            milestoneCode: "M1",
            frozenAt: now,
          })
          .run();
        const { providers: provTable, runs: runsTable } = await import("@daedalus/db");
        const prov = db
          .insert(provTable)
          .values({
            name: "claude",
            kind: "acp",
            launchCommand: "claude",
            roles: ["coder"],
            allowedProfiles: ["personal"],
          })
          .returning()
          .get();
        db.insert(runsTable)
          .values({
            taskId: fixTask.id,
            providerId: prov.id,
            role: "implement",
            checkExitCode: 0,
            checkOutput: "ok",
            exitStatus: 0,
          })
          .run();
        db.update(tasks)
          .set({ status: "in-review", branch: `daedalus/${fixTask.code.toLowerCase()}` })
          .where(eq(tasks.id, fixTask.id))
          .run();

        const review = await (await import("../src/index.js")).getReview(db, project, fixTask.code, { dataDir });
        for (const gate of review.gates) {
          if (gate.status === "needs-ack") {
            await (await import("../src/index.js")).ackGate(
              db,
              project,
              fixTask.code,
              gate.id,
              "ack",
              fixSha,
              gate.fingerprint,
            );
          }
        }

        await approveTask(db, project, fixTask.code, fixSha, {
          dataDir,
          explanation: "Cookie-auth fix task approved",
          transition: () => ({ state: { status: "done", attempts: 1 }, inbox: null }),
        });

        // No security test saved, finding stays open with needsManualRetest = true
        expect(db.select().from(securityTests).where(eq(securityTests.projectId, project.id)).all()).toHaveLength(0);
        const gfAfterApprove = db.select().from(gateFindings).where(eq(gateFindings.id, gf.id)).get()!;
        expect(gfAfterApprove.state).toBe("open");
        expect(gfAfterApprove.outcome).toBeNull();
        expect(gfAfterApprove.fixTaskId).toBeNull();
        expect(gfAfterApprove.needsManualRetest).toBe(true);
        expect(gfAfterApprove.detail).toContain("needs a login");

        // Seed approved mock & passing visual run on the current release head so visual gate passes
        const releaseHeadSha = g(repoDir, "rev-parse", "daedalus/release-v1.0");
        db.insert(approvedMocks)
          .values({
            projectId: project.id,
            releaseVersion: "v1.0",
            html: "<html><body>ok</body></html>",
            sha256: "mock-sha-v1",
            source: "owner-confirmed",
            confirmedBy: "Owner",
            confirmedAt: now,
          })
          .run();
        db.insert(visualRuns)
          .values({
            projectId: project.id,
            releaseVersion: "v1.0",
            headSha: releaseHeadSha,
            mockSha256: "mock-sha-v1",
            screenSource: "list",
            status: "done",
            startedAt: now,
            finishedAt: now,
          })
          .run();

        const gateRun = await startGateRun({ db, dataDir }, project.id);
        await gateRun.promise;

        const gateBeforeReason = await getReleaseGate(db, project, { dataDir });
        expect(gateBeforeReason.status).toBe("needs-decision");

        // Owner can now accept with a written reason even though severity was critical + confirmed
        await decideFinding(db, project.id, gf.id, {
          outcome: "accept",
          reason: "Manually retested with session cookie; endpoint now returns 403.",
        });

        const gateAfterReason = await getReleaseGate(db, project, { dataDir });
        expect(gateAfterReason.status).toBe("pass");
      } finally {
        await controlServer.stop();
      }
    }, 45_000);

    it("item 4: confirmed critical refuses accept/defer (400) and allows fix-task; plausible critical allows accept with reason", async () => {
      const project = seedProjectWithVulnApp({ profile: "personal", geminiAllowed: false });
      const run = db
        .insert(sectestRuns)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          headSha: "abc123",
          status: "done",
          budgets: { maxRequests: 50, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();

      const confirmedCritical = db
        .insert(sectestFindings)
        .values({
          runId: run.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "critical",
          title: "Confirmed auth bypass",
          detail: "Bypass detail",
          foundByProvider: "claude",
          retestedByProvider: "antigravity",
          status: "confirmed",
          proof: {
            exchangeIds: [1],
            requests: [{ method: "GET", path: "/vuln" }],
            matcher: { status: 200, bodyRegex: "LEAK" },
          },
          proofReplayable: true,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();

      const plausibleCritical = db
        .insert(sectestFindings)
        .values({
          runId: run.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "critical",
          title: "Plausible auth bypass",
          detail: "Plausible detail",
          foundByProvider: "claude",
          retestedByProvider: "antigravity",
          status: "plausible",
          proof: {
            exchangeIds: [2],
            requests: [{ method: "GET", path: "/vuln2" }],
            matcher: { status: 200, bodyRegex: "LEAK" },
          },
          proofReplayable: true,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();

      syncSectestFindingsToGate(db, run.id);

      const gfConfirmed = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, confirmedCritical.id))
        .get()!;
      const gfPlausible = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, plausibleCritical.id))
        .get()!;

      await expect(
        decideFinding(db, project.id, gfConfirmed.id, {
          outcome: "accept",
          reason: "Trying to accept confirmed critical",
        }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        decideFinding(db, project.id, gfConfirmed.id, {
          outcome: "defer",
          reason: "Trying to defer confirmed critical",
        }),
      ).rejects.toMatchObject({ status: 400 });

      const fixRes = await decideFinding(db, project.id, gfConfirmed.id, {
        outcome: "fix-task",
        checkCommand: "pnpm test",
      });
      expect(fixRes.task?.code).toMatch(/^FIX-/);

      const plausibleRes = await decideFinding(db, project.id, gfPlausible.id, {
        outcome: "accept",
        reason: "Could not reproduce on manual verification; false positive.",
      });
      expect(plausibleRes.finding.outcome).toBe("accept");
    });

    it("item 5: hostile regexes return errored in under 3s while concurrent timer keeps firing", async () => {
      const hostileCases: Array<{ pattern: string; body: string }> = [
        { pattern: "(a|aa)+$", body: `${"a".repeat(38)}!` },
        { pattern: "(a|a)*$", body: `${"a".repeat(38)}!` },
        { pattern: "a*a*a*b", body: `${"a".repeat(20_000)}!` },
        { pattern: "((a+))+$", body: `${"a".repeat(38)}!` },
      ];

      let ticks = 0;
      const interval = setInterval(() => {
        ticks += 1;
      }, 50);

      try {
        for (const { pattern, body } of hostileCases) {
          const startedAt = Date.now();
          const res = await matchProofResponse(
            { status: 200, headers: {}, body },
            { status: 200, bodyRegex: pattern },
          );
          const elapsed = Date.now() - startedAt;
          expect(res.errored, pattern).toBe(true);
          expect(res.matched, pattern).toBe(false);
          expect(elapsed, pattern).toBeLessThan(3000);
        }
        expect(ticks).toBeGreaterThanOrEqual(5);
      } finally {
        clearInterval(interval);
      }
    }, 20_000);

    const isPidAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("item 6a: stop during a prompt marks run stopped and cleans up process and worktree", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      let promptSessionPid: number | undefined;
      let releasePlanner!: () => void;
      const plannerPromptEntered = new Promise<void>((r) => {
        releasePlanner = r;
      });
      const slowPromptSessions = new SessionManager({
        providers: makeFakeProviders(),
        checkVersion: async () => "1.0.0",
        maxSessions: 4,
        startTimeoutMs: 15_000,
        killGraceMs: 200,
      });
      const origStart = slowPromptSessions.start.bind(slowPromptSessions);
      const wrappedSessions = Object.create(slowPromptSessions) as SessionManager;
      wrappedSessions.start = async (...args) => {
        const s = await origStart(...args);
        promptSessionPid = s.pid;
        const origPrompt = s.prompt.bind(s);
        s.prompt = async () => {
          releasePlanner();
          return origPrompt("sleep 30000");
        };
        return s;
      };

      const started = await startSecurityTest(
        {
          db,
          dataDir,
          sessions: wrappedSessions,
          availableProviders: ["claude"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 200,
        },
        project.id,
        { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
      );
      await plannerPromptEntered;
      await stopSecurityTestRun({ db, dataDir }, project.id);
      const res = await started.done;
      expect(res.run.status).toBe("stopped");
      if (promptSessionPid) expect(isPidAlive(promptSessionPid)).toBe(false);
      expect(existsSync(join(dataDir, "sectest", String(project.id), String(res.run.id)))).toBe(false);
    }, 30_000);

    it("item 6b: stop during sessions.start marks run stopped without prompting and cleans up worktree", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      let startEnteredResolve!: () => void;
      const startEntered = new Promise<void>((r) => {
        startEnteredResolve = r;
      });
      let allowStartFinish!: () => void;
      const gateStartFinish = new Promise<void>((r) => {
        allowStartFinish = r;
      });
      let promptCalled = false;
      const baseSessions = new SessionManager({
        providers: makeFakeProviders(),
        checkVersion: async () => "1.0.0",
        maxSessions: 4,
        startTimeoutMs: 15_000,
        killGraceMs: 200,
      });
      const origStart = baseSessions.start.bind(baseSessions);
      const wrappedSessions = Object.create(baseSessions) as SessionManager;
      wrappedSessions.start = async (...args) => {
        startEnteredResolve();
        await gateStartFinish;
        const s = await origStart(...args);
        const origPrompt = s.prompt.bind(s);
        s.prompt = async (t) => {
          promptCalled = true;
          return origPrompt(t);
        };
        return s;
      };

      const started = await startSecurityTest(
        {
          db,
          dataDir,
          sessions: wrappedSessions,
          availableProviders: ["claude"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 200,
        },
        project.id,
        { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
      );
      await startEntered;
      const stopPromise = stopSecurityTestRun({ db, dataDir }, project.id);
      allowStartFinish();
      await stopPromise;
      const res = await started.done;
      expect(res.run.status).toBe("stopped");
      expect(promptCalled).toBe(false);
      expect(existsSync(join(dataDir, "sectest", String(project.id), String(res.run.id)))).toBe(false);
    }, 30_000);

    it("item 6c: stop during proof replay aborts replay and cleans up worktrees", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      const headSha = g(repoDir, "rev-parse", "daedalus/release-v1.0");
      const runtime = await startSecurityTestRuntime(
        { db, dataDir, startupTimeoutMs: 10_000, killGraceMs: 200 },
        project.id,
        { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
      );
      let proofStartedResolve!: () => void;
      const proofStarted = new Promise<void>((r) => {
        proofStartedResolve = r;
      });
      const proofReplayPromise = replayProofAgainstFreshInstance({
        dataDir,
        projectId: project.id,
        runId: runtime.run.id,
        ownerKey: `sectest:${runtime.run.id}`,
        repoPath: repoDir,
        headSha,
        startCommand: `${process.execPath} server.mjs`,
        requests: [{ method: "GET", path: "/vuln" }],
        matcher: { status: 200, bodyRegex: "ADMIN_SECRET_LEAK" },
        killGraceMs: 200,
        shouldAbort: () => {
          const a = getActiveSectestRun(project.id);
          return !a || a.cancelled;
        },
        urlProbe: async (_url, _t, shouldAbort) => {
          proofStartedResolve();
          while (!shouldAbort?.()) {
            await new Promise((r) => setTimeout(r, 25));
          }
          return false;
        },
      });
      await proofStarted;
      await stopSecurityTestRun({ db, dataDir }, project.id);
      const proofRes = await proofReplayPromise;
      expect(proofRes.aborted).toBe(true);
      expect(proofRes.reproduced).toBe(false);
      const projectSectestDir = join(dataDir, "sectest", String(project.id));
      expect(existsSync(projectSectestDir) ? (await import("node:fs")).readdirSync(projectSectestDir) : []).toEqual([]);
    }, 30_000);

    it("item 6d: shutdown during gate replay ends run as error, keeps securityTests not pass, preserves open finding, and cleans up worktrees", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      const runRow = db
        .insert(sectestRuns)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          headSha: "abc123",
          status: "done",
          budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();
      const sfRow = db
        .insert(sectestFindings)
        .values({
          runId: runRow.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "high",
          title: "Gate replay finding",
          detail: "Detail",
          foundByProvider: "claude",
          status: "confirmed",
          proof: {
            exchangeIds: [1],
            requests: [{ method: "GET", path: "/vuln" }],
            matcher: { status: 200, bodyRegex: "ADMIN_SECRET_LEAK" },
          },
          proofReplayable: true,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();
      const savedTest = db
        .insert(securityTests)
        .values({
          projectId: project.id,
          name: "Gate replay test",
          path: `proof:sectest:${sfRow.id}`,
          sha256: "abc",
          command: "",
          kind: "proof",
          proof: sfRow.proof,
          sectestFindingId: sfRow.id,
        })
        .returning()
        .get();
      const markerPath = join(dataDir, "command-ran.marker");
      const specSha256 = createHash("sha256")
        .update(readFileSync(join(repoDir, "docs", "SPEC.md")))
        .digest("hex");
      db.insert(securityTests)
        .values({
          projectId: project.id,
          name: "Trailing command test",
          path: "docs/SPEC.md",
          sha256: specSha256,
          command: `${process.execPath} -e 'require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "ran")'`,
          kind: "command",
        })
        .run();
      const openFailedFinding = db
        .insert(gateFindings)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          check: "security-tests",
          fingerprint: `security-tests:${savedTest.id}:failed`,
          severity: "critical",
          title: "Security test failed: Gate replay test",
          detail: "Previously failed",
          location: `proof:sectest:${sfRow.id}`,
          blocking: true,
          state: "open",
        })
        .returning()
        .get();
      db.insert(shapingState)
        .values({
          projectId: project.id,
          activeMilestoneVersion: "v1.0",
          activeMilestoneBranch: "daedalus/release-v1.0",
          activeMilestoneFrozen: true,
          activeMilestoneVerifyStartedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: shapingState.projectId,
          set: { activeMilestoneVerifyStartedAt: new Date().toISOString() },
        })
        .run();

      let gateReplayStartedResolve!: () => void;
      const gateReplayStarted = new Promise<void>((r) => {
        gateReplayStartedResolve = r;
      });
      const gateRun = await startGateRun(
        {
          db,
          dataDir,
          replayProof: async (opts) =>
            replayProofAgainstFreshInstance({
              ...opts,
              killGraceMs: 200,
              urlProbe: async (_u, _t, shouldAbort) => {
                gateReplayStartedResolve();
                while (!shouldAbort?.()) {
                  await new Promise((r) => setTimeout(r, 25));
                }
                return false;
              },
            }),
        },
        project.id,
      );
      await gateReplayStarted;
      await stopAllGateRuns(db, dataDir);
      await gateRun.promise;

      const projectSectestDir = join(dataDir, "sectest", String(project.id));
      expect(existsSync(projectSectestDir) ? (await import("node:fs")).readdirSync(projectSectestDir) : []).toEqual([]);

      const storedGateRun = db
        .select()
        .from(gateRuns)
        .where(eq(gateRuns.id, gateRun.runId))
        .get()!;
      expect(storedGateRun.status).toBe("error");
      expect(storedGateRun.error).toBe("server stopped");
      const checks = storedGateRun.checks as GateRunChecks | null;
      expect(checks?.securityTests?.status).not.toBe("pass");
      expect(checks?.securityTests?.status).toBe("error");

      const findingAfter = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.id, openFailedFinding.id))
        .get()!;
      expect(findingAfter.state).toBe("open");
      expect(findingAfter.detail).toBe("Previously failed");
      expect(existsSync(markerPath)).toBe(false);
    }, 30_000);

    it("item 6e: startup recovery removes leftover <run>-proof-x folder", () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      const plantedDir = join(dataDir, "sectest", String(project.id), "99-proof-x");
      mkdirSync(join(plantedDir, "worktree"), { recursive: true });
      recoverSecurityTestRunsOnStartup(db, dataDir);
      expect(existsSync(plantedDir)).toBe(false);
    });

    it("finding 2: time budget exhausted during prompt records done with error 'time budget used'", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      const origStart = sessions.start.bind(sessions);
      const wrappedSessions = Object.create(sessions) as SessionManager;
      wrappedSessions.start = async (...args) => {
        const s = await origStart(...args);
        const origPrompt = s.prompt.bind(s);
        s.prompt = async () => origPrompt("sleep 30000");
        return s;
      };

      const started = await startSecurityTest(
        {
          db,
          dataDir,
          sessions: wrappedSessions,
          availableProviders: ["claude"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 200,
        },
        project.id,
        { maxRequests: 20, maxSeconds: 0.5, maxBytes: 1024 * 1024 },
      );

      const res = await started.done;
      expect(res.run.status).toBe("done");
      expect(res.run.error).toBe("time budget used");
    }, 30_000);

    it("finding 2: stopAllSecurityTestRuns during prompt records error 'server stopped'", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      let releasePlanner!: () => void;
      const plannerPromptEntered = new Promise<void>((r) => {
        releasePlanner = r;
      });
      const origStart = sessions.start.bind(sessions);
      const wrappedSessions = Object.create(sessions) as SessionManager;
      wrappedSessions.start = async (...args) => {
        const s = await origStart(...args);
        const origPrompt = s.prompt.bind(s);
        s.prompt = async () => {
          releasePlanner();
          return origPrompt("sleep 30000");
        };
        return s;
      };

      const started = await startSecurityTest(
        {
          db,
          dataDir,
          sessions: wrappedSessions,
          availableProviders: ["claude"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 200,
        },
        project.id,
        { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
      );

      await plannerPromptEntered;
      await stopAllSecurityTestRuns(db, dataDir);
      const res = await started.done;
      expect(res.run.status).toBe("error");
      expect(res.run.error).toBe("server stopped");
    }, 30_000);

    it("finding 6: saved proof against an app that drops the connection fails the gate check, while normal 403 passes", async () => {
      g(repoDir, "init", "--initial-branch=main");
      g(repoDir, "config", "user.name", "Sectest Bot");
      g(repoDir, "config", "user.email", "sectest@example.com");
      // Release app drops connection on /vuln
      writeFileSync(
        join(repoDir, "server.mjs"),
        [
          'import http from "node:http";',
          "const port = Number(process.env.PORT);",
          'const host = process.env.HOST || "127.0.0.1";',
          "const srv = http.createServer((req, res) => {",
          '  if (req.url === "/vuln") {',
          "    req.socket.destroy();",
          "    return;",
          "  }",
          '  res.writeHead(200, { "content-type": "text/plain" });',
          '  res.end("ok");',
          "});",
          "srv.listen(port, host);",
        ].join("\n"),
        "utf8",
      );
      g(repoDir, "add", ".");
      g(repoDir, "commit", "-m", "init drop app");
      g(repoDir, "checkout", "-b", "daedalus/release-v1.0");
      g(repoDir, "checkout", "main");

      const project = db
        .insert(projects)
        .values({
          name: "DropApp",
          localPath: repoDir,
          profile: "personal",
          geminiAllowed: false,
          defaultBranch: "main",
        })
        .returning()
        .get();
      const now = new Date().toISOString();
      db.insert(shapingState)
        .values({
          projectId: project.id,
          activeMilestoneVersion: "v1.0",
          activeMilestoneBranch: "daedalus/release-v1.0",
          activeMilestoneFrozen: true,
          activeMilestoneVerifyStartedAt: now,
        })
        .run();
      db.insert(uatAppConfig)
        .values({
          projectId: project.id,
          startCommand: `${process.execPath} server.mjs`,
          appUrl: "http://127.0.0.1:3000",
        })
        .run();

      const runRow = db
        .insert(sectestRuns)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          headSha: "abc123",
          status: "done",
          budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();
      const sfRow = db
        .insert(sectestFindings)
        .values({
          runId: runRow.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "high",
          title: "Leak on /vuln",
          detail: "Detail",
          foundByProvider: "claude",
          status: "confirmed",
          proof: {
            exchangeIds: [1],
            requests: [{ method: "GET", path: "/vuln" }],
            matcher: { status: 200, bodyRegex: "ADMIN_SECRET_LEAK" },
          },
          proofReplayable: true,
          replayedAt: now,
        })
        .returning()
        .get();
      db.insert(securityTests)
        .values({
          projectId: project.id,
          name: "Proof /vuln",
          path: `proof:sectest:${sfRow.id}`,
          sha256: "abc",
          command: "",
          kind: "proof",
          proof: sfRow.proof,
          sectestFindingId: sfRow.id,
        })
        .run();

      const gateRunDrop = await startGateRun({ db, dataDir }, project.id);
      await gateRunDrop.promise;
      const dropGateRow = db.select().from(gateRuns).where(eq(gateRuns.id, gateRunDrop.runId)).get()!;
      expect((dropGateRow.checks as GateRunChecks | null)?.securityTests?.status).toBe("fail");

      // Now update /vuln to return a normal 403 -> gate check passes
      g(repoDir, "checkout", "daedalus/release-v1.0");
      writeFileSync(
        join(repoDir, "server.mjs"),
        [
          'import http from "node:http";',
          "const port = Number(process.env.PORT);",
          'const host = process.env.HOST || "127.0.0.1";',
          "const srv = http.createServer((req, res) => {",
          '  if (req.url === "/vuln") {',
          '    res.writeHead(403, { "content-type": "text/plain" });',
          '    res.end("forbidden");',
          "    return;",
          "  }",
          '  res.writeHead(200, { "content-type": "text/plain" });',
          '  res.end("ok");',
          "});",
          "srv.listen(port, host);",
        ].join("\n"),
        "utf8",
      );
      g(repoDir, "add", "server.mjs");
      g(repoDir, "commit", "-m", "return 403");
      g(repoDir, "checkout", "main");

      const gateRun403 = await startGateRun({ db, dataDir }, project.id);
      await gateRun403.promise;
      const passGateRow = db.select().from(gateRuns).where(eq(gateRuns.id, gateRun403.runId)).get()!;
      expect((passGateRow.checks as GateRunChecks | null)?.securityTests?.status).toBe("pass");
    }, 45_000);

    it("finding 7: stored finding with no gate row appears after a gate run and after startup recovery", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      db.update(shapingState)
        .set({ activeMilestoneVerifyStartedAt: new Date().toISOString() })
        .where(eq(shapingState.projectId, project.id))
        .run();

      const run1 = db
        .insert(sectestRuns)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          headSha: "abc123",
          status: "done",
          budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();
      const sf1 = db
        .insert(sectestFindings)
        .values({
          runId: run1.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "high",
          title: "Missing gate row 1",
          detail: "Detail 1",
          foundByProvider: "claude",
          status: "plausible",
          proof: {
            exchangeIds: [1],
            requests: [{ method: "GET", path: "/vuln" }],
            matcher: { status: 200, bodyRegex: "LEAK" },
          },
          proofReplayable: true,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();

      const gateRun = await startGateRun({ db, dataDir }, project.id);
      await gateRun.promise;

      const gfAfterGate = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, sf1.id))
        .get();
      expect(gfAfterGate).toBeDefined();
      expect(gfAfterGate?.title).toBe("Missing gate row 1");

      // Second finding with no gate row -> appears after startup recovery
      const sf2 = db
        .insert(sectestFindings)
        .values({
          runId: run1.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "secrets-exposure",
          severity: "medium",
          title: "Missing gate row 2",
          detail: "Detail 2",
          foundByProvider: "claude",
          status: "plausible",
          proof: {
            exchangeIds: [2],
            requests: [{ method: "GET", path: "/env" }],
            matcher: { status: 200, bodyRegex: "SECRET" },
          },
          proofReplayable: true,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();

      recoverSecurityTestRunsOnStartup(db, dataDir);

      const gfAfterRecovery = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, sf2.id))
        .get();
      expect(gfAfterRecovery).toBeDefined();
      expect(gfAfterRecovery?.title).toBe("Missing gate row 2");
    }, 30_000);

    it("finding 7: repeated sync leaves decided finding unchanged and preserves manual-retest note in detail", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      const runRow = db
        .insert(sectestRuns)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          headSha: "abc123",
          status: "done",
          budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();
      const sf = db
        .insert(sectestFindings)
        .values({
          runId: runRow.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "critical",
          title: "Cookie-gated leak",
          detail: "Original detail",
          foundByProvider: "claude",
          status: "confirmed",
          proof: {
            exchangeIds: [1],
            requests: [{ method: "GET", path: "/admin" }],
            matcher: { status: 200, bodyRegex: "LEAK" },
          },
          proofReplayable: false,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();

      syncSectestFindingsToGate(db, runRow.id);
      const gf = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, sf.id))
        .get()!;

      const manualNote =
        "Proof needs a login, can't be replayed automatically, and needs the owner's retest and written reason.";
      db.update(gateFindings)
        .set({
          state: "resolved",
          outcome: "accept",
          reason: "Owner verified manually after fix.",
          needsManualRetest: true,
          detail: `${gf.detail}\n\n${manualNote}`,
        })
        .where(eq(gateFindings.id, gf.id))
        .run();

      syncSectestFindingsToGate(db, runRow.id);

      const gfAfter = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.id, gf.id))
        .get()!;
      expect(gfAfter.state).toBe("resolved");
      expect(gfAfter.outcome).toBe("accept");
      expect(gfAfter.reason).toBe("Owner verified manually after fix.");
      expect(gfAfter.needsManualRetest).toBe(true);
      expect(gfAfter.detail).toContain(manualNote);
    });

    it("finding 7: sync that throws makes sectest run end error and gate securityTests check error", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      db.update(shapingState)
        .set({ activeMilestoneVerifyStartedAt: new Date().toISOString() })
        .where(eq(shapingState.projectId, project.id))
        .run();

      const result = await runSecurityTest(
        {
          db,
          dataDir,
          sessions,
          availableProviders: ["claude"],
          areas: ["auth-sessions"],
          startupTimeoutMs: 10_000,
          killGraceMs: 200,
          syncFindings: () => {
            throw new Error("boom during sync");
          },
        },
        project.id,
        { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
      );

      expect(result.run.status).toBe("error");
      expect(result.run.error).toContain("boom during sync");

      const gateRun = await startGateRun(
        {
          db,
          dataDir,
          syncSectestFindings: () => {
            throw new Error("gate sync boom");
          },
        },
        project.id,
      );
      await gateRun.promise;
      const gateRow = db.select().from(gateRuns).where(eq(gateRuns.id, gateRun.runId)).get()!;
      expect((gateRow.checks as GateRunChecks | null)?.securityTests?.status).toBe("error");
    }, 30_000);

    it("finding 2 (r2): running sectest run is not synced and returns securityTests error until done", async () => {
      const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
      const now = new Date().toISOString();
      db.update(shapingState)
        .set({ activeMilestoneVerifyStartedAt: now })
        .where(eq(shapingState.projectId, project.id))
        .run();

      const runRow = db
        .insert(sectestRuns)
        .values({
          projectId: project.id,
          releaseVersion: "v1.0",
          headSha: "abc123",
          status: "running",
          budgets: { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();
      const sf = db
        .insert(sectestFindings)
        .values({
          runId: runRow.id,
          projectId: project.id,
          releaseVersion: "v1.0",
          area: "auth-sessions",
          severity: "critical",
          title: "Running critical finding",
          detail: "Detail",
          foundByProvider: "claude",
          status: "reproduced",
          proof: {
            exchangeIds: [1],
            requests: [{ method: "GET", path: "/vuln" }],
            matcher: { status: 200, bodyRegex: "ADMIN_SECRET_LEAK" },
          },
          proofReplayable: true,
          replayedAt: now,
        })
        .returning()
        .get();

      const gateRun1 = await startGateRun({ db, dataDir }, project.id);
      await gateRun1.promise;

      const gf1 = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, sf.id))
        .get();
      expect(gf1).toBeUndefined();

      const gateRow1 = db.select().from(gateRuns).where(eq(gateRuns.id, gateRun1.runId)).get()!;
      const checks1 = gateRow1.checks as GateRunChecks | null;
      expect(checks1?.securityTests?.status).toBe("error");
      expect(checks1?.securityTests?.detail).toBe(
        "A security test is still running; run the gate again when it ends",
      );

      db.update(sectestRuns)
        .set({ status: "done", endedAt: new Date().toISOString() })
        .where(eq(sectestRuns.id, runRow.id))
        .run();
      db.update(sectestFindings)
        .set({ status: "confirmed" })
        .where(eq(sectestFindings.id, sf.id))
        .run();

      const gateRun2 = await startGateRun({ db, dataDir }, project.id);
      await gateRun2.promise;

      const gf2 = db
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.sectestFindingId, sf.id))
        .get();
      expect(gf2).toBeDefined();

      await expect(
        decideFinding(db, project.id, gf2!.id, {
          outcome: "accept",
          reason: "Trying to accept confirmed critical",
        }),
      ).rejects.toMatchObject({ status: 400 });
    }, 30_000);

    it("item 7: first worker times out -> second area still runs and its finding is retested", async () => {
      const project = seedProjectWithVulnApp({ profile: "personal", geminiAllowed: true });
      const origStart = sessions.start.bind(sessions);
      const wrappedSessions = Object.create(sessions) as SessionManager;
      wrappedSessions.start = async (...args) => {
        const s = await origStart(...args);
        const origPrompt = s.prompt.bind(s);
        s.prompt = async (promptText: string) => {
          if (promptText.startsWith("[Sectest worker:secrets-exposure]")) {
            return origPrompt("sleep 30000");
          }
          return origPrompt(promptText);
        };
        return s;
      };

      const result = await runSecurityTest(
        {
          db,
          dataDir,
          sessions: wrappedSessions,
          availableProviders: ["claude", "antigravity"],
          areas: ["secrets-exposure", "auth-sessions"],
          promptTimeoutMs: 8000,
          startupTimeoutMs: 10_000,
          killGraceMs: 200,
        },
        project.id,
        { maxRequests: 50, maxSeconds: 60, maxBytes: 5 * 1024 * 1024 },
      );

      expect(result.run.status).toBe("done");
      expect(result.run.error).toContain("secrets-exposure");
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.area).toBe("auth-sessions");
      expect(result.findings[0]?.status).toBe("confirmed");
    }, 45_000);

    it("planner prompt refuses symlinked docs/SPEC.md and symlinked docs/ (run goes on) and redacts secrets in normal SPEC.md", async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), "daedalus-outside-spec-"));
      try {
        const marker = "OUTSIDE_SECRET_MARKER_DO_NOT_LEAK_9999";
        const outsideFile = join(outsideDir, "secret.txt");
        writeFileSync(outsideFile, marker, "utf8");
        writeFileSync(join(outsideDir, "SPEC.md"), marker, "utf8");

        // 1. docs/SPEC.md as symlink to outside file
        const wt1 = mkdtempSync(join(tmpdir(), "daedalus-wt-file-sym-"));
        try {
          mkdirSync(join(wt1, "docs"), { recursive: true });
          symlinkSync(outsideFile, join(wt1, "docs", "SPEC.md"));
          const prompt1 = buildPlannerPrompt(wt1, ["auth-sessions"]);
          expect(prompt1).not.toContain(marker);
          expect(prompt1).toContain("(No docs/SPEC.md found)");
        } finally {
          rmSync(wt1, { recursive: true, force: true });
        }

        // 2. docs/ as symlink to outside dir
        const wt2 = mkdtempSync(join(tmpdir(), "daedalus-wt-dir-sym-"));
        try {
          symlinkSync(outsideDir, join(wt2, "docs"));
          const prompt2 = buildPlannerPrompt(wt2, ["auth-sessions"]);
          expect(prompt2).not.toContain(marker);
          expect(prompt2).toContain("(No docs/SPEC.md found)");
        } finally {
          rmSync(wt2, { recursive: true, force: true });
        }

        // 3. Normal SPEC.md with secret-like string is redacted
        const wt3 = mkdtempSync(join(tmpdir(), "daedalus-wt-normal-"));
        try {
          mkdirSync(join(wt3, "docs"), { recursive: true });
          const fakeSecret = "sk-ant-api03-plannersecretkey1234567890abcdef";
          writeFileSync(
            join(wt3, "docs", "SPEC.md"),
            `# Spec\nAuth key: ${fakeSecret}\n`,
            "utf8",
          );
          const prompt3 = buildPlannerPrompt(wt3, ["auth-sessions"]);
          expect(prompt3).not.toContain(fakeSecret);
          expect(prompt3).toContain("# Spec");
        } finally {
          rmSync(wt3, { recursive: true, force: true });
        }

        // 4. Full runSecurityTest with committed symlinked docs/SPEC.md -> marker not in prompt and run finishes done
        const project = seedProjectWithVulnApp({ profile: "work", geminiAllowed: false });
        g(repoDir, "checkout", "daedalus/release-v1.0");
        mkdirSync(join(repoDir, "docs"), { recursive: true });
        rmSync(join(repoDir, "docs", "SPEC.md"), { force: true });
        symlinkSync(outsideFile, join(repoDir, "docs", "SPEC.md"));
        g(repoDir, "add", "docs/SPEC.md");
        g(repoDir, "commit", "-m", "commit symlinked SPEC.md");
        g(repoDir, "checkout", "main");

        const capturedPlannerPrompts: string[] = [];
        const origStart = sessions.start.bind(sessions);
        const wrappedSessions = Object.create(sessions) as SessionManager;
        wrappedSessions.start = async (...args) => {
          const s = await origStart(...args);
          const origPrompt = s.prompt.bind(s);
          s.prompt = async (promptText: string) => {
            if (promptText.startsWith("[Sectest planner]")) {
              capturedPlannerPrompts.push(promptText);
            }
            return origPrompt(promptText);
          };
          return s;
        };

        const result = await runSecurityTest(
          {
            db,
            dataDir,
            sessions: wrappedSessions,
            availableProviders: ["claude"],
            areas: ["auth-sessions"],
            startupTimeoutMs: 10_000,
            killGraceMs: 200,
          },
          project.id,
          { maxRequests: 20, maxSeconds: 60, maxBytes: 1024 * 1024 },
        );

        expect(result.run.status).toBe("done");
        expect(capturedPlannerPrompts.length).toBe(1);
        expect(capturedPlannerPrompts[0]).not.toContain(marker);
        expect(capturedPlannerPrompts[0]).toContain("(No docs/SPEC.md found)");
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    }, 30_000);
  });
});
