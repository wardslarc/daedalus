/**
 * T6.9b tests — Planner, workers, tools-only permission policy, proof replay (ADR 0028).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openDb,
  projects,
  sectestExchanges,
  sectestFindings,
  shapingState,
  uatAppConfig,
  type DaedalusDb,
} from "@daedalus/db";
import { SessionManager, type ProviderEntry } from "@daedalus/providers";
import {
  getSecurityTestState,
  matchProofResponse,
  parsePlannerChecklist,
  pickSectestProviders,
  runSecurityTest,
  stopAllSecurityTestRuns,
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
    },
    {
      id: "antigravity",
      kind: "acp",
      command: process.execPath,
      args: [TSX_CLI, FAKE_AGENT],
      roles: ["coder", "reviewer"],
      version: "1.0.0",
      allowedProfiles: ["client", "personal"],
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

    it("matches status, header regex, and body regex accurately", () => {
      const resp = {
        status: 200,
        headers: { "x-app-role": "admin-leaked" },
        body: "ADMIN_SECRET_LEAK_42",
      };
      expect(
        matchProofResponse(resp, {
          status: 200,
          headerName: "X-App-Role",
          headerRegex: "admin-leaked",
          bodyRegex: "ADMIN_SECRET",
        }).matched,
      ).toBe(true);
      expect(
        matchProofResponse(resp, {
          status: 403,
          bodyRegex: "ADMIN_SECRET",
        }).matched,
      ).toBe(false);
      expect(
        matchProofResponse(resp, {
          status: 200,
          bodyRegex: "NOT_PRESENT",
        }).matched,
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

    // Every session used tools-only permission policy
    expect(startedSessions.length).toBe(3); // 1 planner + 2 workers
    expect(startedSessions.every((s) => s.policy === "tools-only")).toBe(true);

    // Worker's fetch and execute permission requests were both denied
    const combinedWorkerText = workerMessages.join(" ");
    expect(combinedWorkerText).toContain("fetch=denied");
    expect(combinedWorkerText).toContain("execute=denied");

    // Only the finding with a valid fresh-instance-reproduced proof was stored
    // (the non-reproducing proof and the no-proof call were both refused)
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.title).toBe("Unauthenticated admin leak on /vuln");
    expect(result.findings[0]?.status).toBe("reproduced");
    expect(result.findings[0]?.area).toBe("auth-sessions");
    expect(result.findings[0]?.foundByProvider).toBe("claude");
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
    expect(startedProviders).toEqual(["claude", "claude", "claude"]);
    expect(startedProviders).not.toContain("antigravity");

    const stored = db
      .select()
      .from(sectestFindings)
      .where(eq(sectestFindings.runId, result.run.id))
      .all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.foundByProvider).toBe("claude");
  }, 30_000);
});
