import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { NotImplementedError, transition } from "../packages/core/src/index.js";
import { E2E_DATA_DIR, E2E_PASSWORD } from "./env.js";

let notImplemented = false;
try {
  transition({ status: "queued", attempts: 0 }, { type: "start" });
} catch (err) {
  if (err instanceof NotImplementedError) {
    notImplemented = true;
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixtureRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `e2e-uat-${name}-`));
  git(dir, "init", "--initial-branch=main");
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.com");
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "fixture");
  return dir;
}

function deleteProject(id: number) {
  try {
    const db = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });
    db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    db.close();
  } catch {
    // ignore
  }
}

async function login(page: Page) {
  await page.goto("/login");
  await page.locator("form[data-hydrated='true']").waitFor();
  await page.getByLabel("Password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/projects$/);
}

function post(page: Page, path: string, body: unknown = {}) {
  return page.evaluate(
    async ([p, b]) => {
      const token = /(?:^|;\s*)dae_csrf=([0-9a-f]{64})/.exec(document.cookie)?.[1] ?? "";
      const r = await fetch(p as string, {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": token },
        body: JSON.stringify(b),
      });
      return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    },
    [path, body] as const,
  );
}

test.describe("UAT checklist with a recorded browser (T6.4)", () => {
  test.beforeEach(() => {
    test.skip(notImplemented, "needs T5.2 task state machine");
  });

  test("the release page shows frozen UAT items and saves a mark; trace and screenshots land under data folder", async ({
    page,
  }) => {
    const dir = fixtureRepo("uat-e2e");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });

    writeFileSync(
      join(docsDir, "INTAKE.md"),
      "# Intake\n- **Problem:** UAT e2e\n- **Users:** QA\n- **Constraints:** None\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "SPEC.md"),
      "# Spec\n## Overview\nUAT spec\n## Verify\n- End-to-end check passes\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "mock.html"),
      "<!DOCTYPE html><html><body>Mock</body></html>",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "PLAN.md"),
      `# Plan
## M1 — v1.0 Initial Release
Done when: Verify user can browse catalog
- Export catalog report
- [ ] **T1.1 Task** \`[claude]\` — [[SPEC#Overview]]
  Task description
  check: echo pass-check
`,
      "utf8",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "shaping docs");

    await login(page);

    const imp = await post(page, "/api/projects/import", {
      source: dir,
      profile: "personal",
      name: "UAT Test Project",
    });
    expect(imp.status).toBe(201);
    const projectId = (imp.json.project as { id: number }).id;

    try {
      const db = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });

      const now = new Date().toISOString();
      const mockSha = createHash("sha256").update(readFileSync(join(docsDir, "mock.html"))).digest("hex");
      const planSha = createHash("sha256").update(readFileSync(join(docsDir, "PLAN.md"))).digest("hex");
      db.prepare(
        `INSERT OR REPLACE INTO shaping_state (project_id, spec_approved_at, mock_approved_at, mock_approved_sha256, mock_artifact_url, mock_approved_by, plan_approved_at, plan_approved_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(projectId, now, now, mockSha, "https://example.com/mock", "Tester", now, planSha);

      // Start milestone
      const startRes = await post(page, `/api/projects/${projectId}/chat/plan`, {
        action: "start-milestone",
        version: "v1.0",
      });
      expect(startRes.status).toBe(200);

      // Mark tasks done & set verify started
      db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ?").run(projectId);
      db.prepare("UPDATE shaping_state SET active_milestone_verify_started_at = ? WHERE project_id = ?").run(
        now,
        projectId,
      );

      // Seed UAT app config
      db.prepare(
        `INSERT OR REPLACE INTO uat_app_config (project_id, start_command, app_url)
         VALUES (?, ?, ?)`,
      ).run(projectId, "pnpm dev --port 5173", "http://127.0.0.1:5173");

      // Seed a completed session with trace and screenshots under E2E_DATA_DIR
      const sessionId = "e2e-session-1";
      const sessionDir = join(E2E_DATA_DIR, "uat", String(projectId), sessionId);
      mkdirSync(join(sessionDir, "screenshots"), { recursive: true });
      mkdirSync(join(sessionDir, "video"), { recursive: true });
      writeFileSync(join(sessionDir, "trace.zip"), "e2e-mock-trace-data");
      writeFileSync(join(sessionDir, "screenshots", "1.png"), "e2e-mock-screenshot");

      const headSha = git(dir, "rev-parse", "daedalus/release-v1.0");
      db.prepare(
        `INSERT INTO uat_sessions (id, project_id, release_version, head_sha, status)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(sessionId, projectId, "v1.0", headSha, "stopped");

      db.close();

      // Navigate to Release gate page
      await page.goto(`/projects/${projectId}/release`);
      await expect(page.getByRole("heading", { level: 1, name: "Release gate" })).toBeVisible();

      // Confirm UAT Section is visible
      const uatHeading = page.getByRole("heading", { level: 2, name: "User Acceptance Testing (UAT)" });
      await expect(uatHeading).toBeVisible();

      // Confirm frozen Done when items from PLAN.md appear in the checklist
      await expect(page.getByText("Verify user can browse catalog")).toBeVisible();
      await expect(page.getByText("Export catalog report")).toBeVisible();

      // Save a mark: click "Pass" on the first item
      const itemCard = page.locator(".uat-item-card", { hasText: "Verify user can browse catalog" });
      const passBtn = itemCard.getByRole("button", { name: "Pass" });
      await passBtn.click();

      // Confirm item status updates to pass
      await expect(itemCard.locator(".uat-mark-badge-pass")).toBeVisible({ timeout: 10_000 });

      // Confirm recordings list shows the trace and screenshot under data folder
      await expect(page.getByText("trace.zip")).toBeVisible();
      await expect(page.getByText("screenshots/1.png")).toBeVisible();
    } finally {
      deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
