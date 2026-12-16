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
  const dir = mkdtempSync(join(tmpdir(), `e2e-release-${name}-`));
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

test.describe("Release Gate and Security Checks (T6.3)", () => {
  test.beforeEach(() => {
    test.skip(notImplemented, "needs T5.2 task state machine");
  });

  test("milestone tasks done with planted secret in history: run checks, secret blocks, make fix task FIX-1, defer moderate finding with reason", async ({
    page,
  }) => {
    const dir = fixtureRepo("release-gate-e2e");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });

    writeFileSync(
      join(docsDir, "INTAKE.md"),
      "# Intake\n- **Problem:** Release Gate test\n- **Users:** QA\n- **Constraints:** None\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "SPEC.md"),
      "# Spec\n## Overview\nRelease Gate spec\n## Verify\nVerify item\n",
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
Done when: Release gate checks pass.
- [ ] **T1.1 Initial Release Task** \`[claude]\` — [[SPEC#Overview]]
  A task that builds the feature.
  check: echo pass-gate-ok
`,
      "utf8",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "add shaping docs");

    await login(page);

    const imp = await post(page, "/api/projects/import", {
      source: dir,
      profile: "personal",
      name: "Release Gate Test Project",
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

      // Plant secret in release-branch history
      git(dir, "checkout", "daedalus/release-v1.0");
      writeFileSync(join(dir, "auth-secret.ts"), 'export const KEY = "sk-ant-e2esecretplanted1234567890abcdef";\n');
      git(dir, "add", "auth-secret.ts");
      git(dir, "commit", "-m", "planted secret commit");

      // Remove secret in next commit on release branch
      git(dir, "rm", "auth-secret.ts");
      git(dir, "commit", "-m", "revert planted secret");
      git(dir, "checkout", "main");

      // Mark milestone tasks as done and set verify started
      db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ?").run(projectId);
      db.prepare("UPDATE shaping_state SET active_milestone_verify_started_at = ? WHERE project_id = ?").run(
        now,
        projectId,
      );

      // Seed a moderate dependency finding
      db.prepare(
        `INSERT INTO gate_findings (project_id, release_version, "check", fingerprint, severity, title, detail, location, blocking, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        "v1.0",
        "dependencies",
        "dependencies:minimist:GHSA-1234",
        "moderate",
        "Prototype Pollution in minimist",
        "Moderate vulnerability in minimist",
        "node_modules/minimist",
        0,
        "open",
      );

      db.close();

      // Navigate to Release gate page
      await page.goto(`/projects/${projectId}/release`);
      await expect(page.getByRole("heading", { level: 1, name: "Release gate" })).toBeVisible();

      // Click "Run checks"
      const runBtn = page.getByRole("button", { name: "Run checks" });
      await expect(runBtn).toBeVisible();
      await runBtn.click();

      // Wait for checks to complete and secret finding to appear
      await expect(page.locator(".release-finding-card", { hasText: "Secret detected" })).toBeVisible({
        timeout: 30_000,
      });

      // The secret finding shows as blocking
      const secretCard = page.locator(".release-finding-card", { hasText: "Secret detected" });
      await expect(secretCard.locator(".finding-blocking-badge")).toBeVisible();

      // "Make fix task" creates FIX-1
      const makeFixBtn = secretCard.getByRole("button", { name: "Make fix task" });
      await makeFixBtn.click();

      const input = secretCard.locator('input[type="text"]');
      await expect(input).toBeVisible();
      await input.fill("echo fix-secret-cmd");
      await secretCard.getByRole("button", { name: "Confirm" }).click();

      // Confirm FIX-1 task was created by checking Pipeline
      await page.goto(`/projects/${projectId}/pipeline`);
      await expect(page.getByRole("heading", { level: 1, name: "Pipeline" })).toBeVisible();
      await expect(page.locator('[data-testid="task-card-FIX-1"]')).toBeVisible({ timeout: 15_000 });

      // Return to Release page to test deferring the moderate finding
      await page.goto(`/projects/${projectId}/release`);
      const modCard = page.locator(".release-finding-card", { hasText: "Prototype Pollution in minimist" });
      await expect(modCard).toBeVisible();

      // Moderate finding has Defer action
      const deferBtn = modCard.getByRole("button", { name: "Defer" });
      await expect(deferBtn).toBeVisible();
      await deferBtn.click();

      const textarea = modCard.locator("textarea");
      await expect(textarea).toBeVisible();

      // Confirm button is disabled or rejected if reason is too short (< 10 chars)
      await textarea.fill("short");
      await expect(modCard.getByRole("button", { name: "Confirm" })).toBeDisabled();

      // Provide valid 10+ character reason
      await textarea.fill("Will patch in the next release cycle");
      await modCard.getByRole("button", { name: "Confirm" }).click();

      // Verify finding is now deferred
      await expect(modCard.locator(".finding-outcome-badge", { hasText: "defer" })).toBeVisible({
        timeout: 10_000,
      });
    } finally {
      deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
