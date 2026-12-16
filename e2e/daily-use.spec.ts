import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_PASSWORD } from "./env.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixtureRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `e2e-daily-${name}-`));
  git(dir, "init", "--initial-branch=main");
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.com");
  writeFileSync(join(dir, "README.md"), `# ${name}\n`, "utf8");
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

test.describe("Daily use: owner tasks & requeue (T5.4)", () => {
  test("owner task moves from Start to In review and failed agent task requeues via inline Run again", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const dir = fixtureRepo("daily-use");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });

    writeFileSync(
      join(docsDir, "INTAKE.md"),
      "# Intake\n- **Problem:** Daily use e2e\n- **Users:** Owner\n- **Constraints:** None\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "SPEC.md"),
      "# Spec\n## Overview\nOwner and agent workflow\n## Verify\n- Pipeline handles owner check and requeue\n",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "mock.html"),
      "<!DOCTYPE html><html><body><h1>Mock</h1></body></html>",
      "utf8",
    );
    writeFileSync(
      join(docsDir, "PLAN.md"),
      `# Plan — Daily Use E2E

## M1 — v1.0 Initial Release

Done when: Owner task reaches review and failed agent task can be run again

- [ ] **T1.1 Manual owner task** \`[you]\` — [[SPEC#Overview]]
  Complete manual deliverable in worktree
  check: test -f owner-done.txt || { echo MISSING_OWNER_FILE; exit 1; }
- [ ] **T1.2 Failing agent task** \`[claude]\` — [[SPEC#Verify]]
  Verify failure recovery
  check: echo AGENT_CHECK_FAILED && exit 1
`,
      "utf8",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "shaping docs");

    let nativeDialogOpened = false;
    page.on("dialog", async (dialog) => {
      nativeDialogOpened = true;
      await dialog.dismiss();
    });

    await login(page);

    const imp = await post(page, "/api/projects/import", {
      source: dir,
      profile: "personal",
      name: "Daily Use E2E Project",
    });
    expect(imp.status).toBe(201);
    const projectId = (imp.json.project as { id: number }).id;

    try {
      const db = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });
      const now = new Date().toISOString();
      db.prepare(`INSERT OR REPLACE INTO shaping_state (project_id, spec_approved_at) VALUES (?, ?)`).run(
        projectId,
        now,
      );
      db.close();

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

      await page.goto(`/projects/${projectId}/pipeline`);
      await expect(page.getByRole("region", { name: "Pipeline board" })).toBeVisible();

      const queuedCol = page.locator(".pipeline-column").filter({ hasText: "Queued ·" });
      const runningCol = page.locator(".pipeline-column").filter({ hasText: "Running ·" });
      const checkFailedCol = page.locator(".pipeline-column").filter({ hasText: "Check failed ·" });
      const inReviewCol = page.locator(".pipeline-column").filter({ hasText: "In review ·" });

      // 1. Owner task: Queued -> Start -> Running (shows worktree path, Run check, Abandon) -> failed check shows output -> write file -> Run check -> In review
      const ownerCardQueued = queuedCol.getByTestId("task-card-T1.1");
      await expect(ownerCardQueued).toBeVisible();
      await ownerCardQueued.getByRole("button", { name: "Start" }).click();

      const ownerCardRunning = runningCol.getByTestId("task-card-T1.1");
      await expect(ownerCardRunning).toBeVisible();
      const worktreeEl = ownerCardRunning.getByTestId("task-worktree-path");
      await expect(worktreeEl).toBeVisible();
      const worktreePath = (await worktreeEl.textContent())?.trim() ?? "";
      expect(worktreePath.length).toBeGreaterThan(0);
      expect(existsSync(worktreePath)).toBe(true);
      await expect(ownerCardRunning.getByRole("button", { name: "Abandon" })).toBeVisible();

      // Failing owner check keeps card in Running and displays output
      await ownerCardRunning.getByRole("button", { name: "Run check" }).click();
      await expect(ownerCardRunning.locator(".pipeline-check-output-text")).toContainText(
        "MISSING_OWNER_FILE",
      );
      await expect(ownerCardRunning.getByRole("button", { name: "Run check" })).toBeEnabled();

      // Passing owner check moves card to In review
      writeFileSync(join(worktreePath, "owner-done.txt"), "finished\n", "utf8");
      await ownerCardRunning.getByRole("button", { name: "Run check" }).click();
      await expect(inReviewCol.getByTestId("task-card-T1.1")).toBeVisible();

      // 2. Agent task: Run -> Check failed -> inline Run again -> Queued
      const agentCardQueued = queuedCol.getByTestId("task-card-T1.2");
      const agentCardFailed = checkFailedCol.getByTestId("task-card-T1.2");
      const actionErrorAlert = page.locator(".pipeline-action-error");
      await expect(agentCardQueued).toBeVisible();

      for (;;) {
        await agentCardQueued.getByRole("button", { name: "Run" }).click();
        await expect(agentCardFailed.or(actionErrorAlert)).toBeVisible({ timeout: 20_000 });
        if (await actionErrorAlert.isVisible()) {
          const msg = (await actionErrorAlert.locator("span").first().textContent())?.trim() ?? "";
          expect(msg).toBe("2 tasks already running across all projects");
          await actionErrorAlert.getByRole("button", { name: "Dismiss" }).click();
          await expect(actionErrorAlert).toHaveCount(0);
          await page.waitForTimeout(250);
          continue;
        }
        break;
      }

      await expect(agentCardFailed).toBeVisible({ timeout: 20_000 });
      await expect(agentCardFailed.locator(".pipeline-check-output-text")).toContainText(
        "AGENT_CHECK_FAILED",
      );

      await agentCardFailed.getByRole("button", { name: "Run again" }).click();
      await expect(
        agentCardFailed.getByText(/uncommitted work in the task's folder is deleted/i),
      ).toBeVisible();
      await agentCardFailed.getByRole("button", { name: "Confirm Run again" }).click();

      await expect(queuedCol.getByTestId("task-card-T1.2")).toBeVisible();
      expect(nativeDialogOpened).toBe(false);
    } finally {
      deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
