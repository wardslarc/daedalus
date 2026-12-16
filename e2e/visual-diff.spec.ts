import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), `e2e-visual-${name}-`));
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

test.describe("Visual diff against approved mock (T6.6)", () => {
  test.beforeEach(() => {
    test.skip(notImplemented, "needs T5.2 task state machine");
  });

  test("UAT runs visual diff, accept updates reference so rerun matches, reject creates FIX-1 visible on Pipeline", async ({
    page,
  }) => {
    const dir = fixtureRepo("visual-diff-e2e");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });

    writeFileSync(
      join(docsDir, "INTAKE.md"),
      "# Intake\n- **Problem:** Visual diff e2e\n- **Users:** Owner\n- **Constraints:** None\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "SPEC.md"),
      "# Spec\n## Overview\nTwo UI pages\n## Verify\n- UI matches approved mock\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "mock.html"),
      `<!DOCTYPE html>
<html>
  <body>
    <section data-screen="home" data-app-path="/"><h1>Home</h1></section>
    <section data-screen="settings" data-app-path="/settings"><h1>Settings</h1></section>
  </body>
</html>`,
      "utf8",
    );
    writeFileSync(
      join(docsDir, "PLAN.md"),
      `# Plan — Visual E2E

## M1 — v1.0 Initial Release

Done when: UI screens match mock

- [ ] **T1.1 Build pages** \`[claude]\` — [[SPEC#Overview]]
  Build home and settings screens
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
      name: "Visual Diff E2E Project",
    });
    expect(imp.status).toBe(201);
    const projectId = (imp.json.project as { id: number }).id;

    try {
      const db = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });
      const now = new Date().toISOString();
      db.prepare(
        `INSERT OR REPLACE INTO shaping_state (project_id, spec_approved_at) VALUES (?, ?)`,
      ).run(projectId, now);
      db.close();

      // Approve mock & plan via real endpoints, then start milestone (copies docs/mock.html to approved_mocks)
      const approveMockRes = await post(page, `/api/projects/${projectId}/chat/mock`, {
        action: "approve",
        artifactUrl: "https://example.com/mock",
        approvedBy: "Tester",
      });
      expect(approveMockRes.status).toBe(200);

      const approvePlanRes = await post(page, `/api/projects/${projectId}/chat/plan`, {
        action: "approve",
      });
      expect(approvePlanRes.status).toBe(200);

      const startRes = await post(page, `/api/projects/${projectId}/chat/plan`, {
        action: "start-milestone",
        version: "v1.0",
      });
      expect(startRes.status).toBe(200);

      // Mark tasks done, move to verify stage, configure UAT app
      const db2 = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });
      db2.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ?").run(projectId);
      db2.prepare(
        "UPDATE shaping_state SET active_milestone_verify_started_at = ? WHERE project_id = ?",
      ).run(now, projectId);
      db2.prepare(
        `INSERT OR REPLACE INTO uat_app_config (project_id, start_command, app_url) VALUES (?, ?, ?)`,
      ).run(projectId, "pnpm dev --port 5173", "http://127.0.0.1:5173");
      db2.close();

      // Open Release gate and start the recorded browser (triggers visual diff under DAE_UAT_FAKE=1)
      await page.goto(`/projects/${projectId}/release`);
      await expect(page.getByRole("heading", { level: 2, name: "Visual diff" })).toBeVisible();

      await page.getByRole("button", { name: "Start recorded browser" }).click();
      await expect(page.locator(".uat-session-bar").getByText("Running")).toBeVisible({
        timeout: 15_000,
      });

      const homeCard = page.locator(".visual-result-card", { hasText: "home" });
      const settingsCard = page.locator(".visual-result-card", { hasText: "settings" });
      await expect(homeCard).toBeVisible({ timeout: 15_000 });
      await expect(settingsCard).toBeVisible();
      await expect(homeCard.getByText("different")).toBeVisible();
      await expect(settingsCard.getByText("different")).toBeVisible();

      // Accept screen 1 (home)
      await homeCard.getByRole("button", { name: "Accept" }).click();
      await homeCard.locator("textarea").fill("Intentional home layout improvement");
      await homeCard.getByRole("button", { name: "Confirm accept" }).click();
      await expect(homeCard.getByText("accepted", { exact: true })).toBeVisible({ timeout: 10_000 });

      // Run visual diff again -> accepted home is now "same", settings remains "different"
      await page.getByRole("button", { name: "Run again" }).click();
      await expect(homeCard.getByText("same")).toBeVisible({ timeout: 15_000 });
      await expect(settingsCard.getByText("different")).toBeVisible();

      // Reject screen 2 (settings) with a check command -> creates blocking finding + FIX-1
      await settingsCard.getByRole("button", { name: "Reject" }).click();
      await settingsCard.locator("textarea").fill("Settings spacing differs from mock");
      await settingsCard.locator("input[type='text']").fill("pnpm test:settings");
      await settingsCard.getByRole("button", { name: "Confirm reject" }).click();
      await expect(settingsCard.getByText("rejected", { exact: true })).toBeVisible({ timeout: 10_000 });

      // Blocking visual finding appears on Release gate
      await expect(page.locator(".release-finding-card", { hasText: "settings" }).first()).toBeVisible();

      // Stop UAT session cleanly
      await page.getByRole("button", { name: "Stop session" }).click();
      await expect(page.locator(".uat-session-bar").getByText("Stopped")).toBeVisible({
        timeout: 10_000,
      });

      // Confirm FIX-1 appears on Pipeline page
      await page.goto(`/projects/${projectId}/pipeline`);
      await expect(page.getByText("FIX-1")).toBeVisible({ timeout: 10_000 });
    } finally {
      deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
