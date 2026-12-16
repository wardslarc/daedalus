import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_PASSWORD } from "./env.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixtureRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `e2e-inbox-${name}-`));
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
  await page.locator("header.main-header[data-hydrated='true']").waitFor();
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

test.describe("Inbox and browser notifications (T8.2)", () => {
  test("refuses unauthenticated GET /api/inbox", async ({ request }) => {
    const res = await request.get("/api/inbox");
    expect(res.status()).toBe(401);
  });

  test("failed check appears in Needs you, opens its task, and is marked read", async ({ page }) => {
    const dir = fixtureRepo("failed-check");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, "INTAKE.md"), "# Intake\nInbox test\n", "utf8");
    writeFileSync(join(docsDir, "SPEC.md"), "# Spec\n\n## Verify\n- check works\n", "utf8");
    writeFileSync(join(docsDir, "mock.html"), "<html><body>Mock</body></html>", "utf8");
    writeFileSync(
      join(docsDir, "PLAN.md"),
      [
        "# Plan",
        "",
        "## M1 — v1.0",
        "Done when: check runs.",
        "",
        "- [ ] **T1.1 Failing task** `[claude]` — [[SPEC#Verify]]",
        "  check: `false`",
      ].join("\n"),
      "utf8",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "add shaping docs");

    let projectId: number | null = null;
    try {
      await login(page);
      const imported = await post(page, "/api/projects/import", {
        source: dir,
        name: "inbox-e2e-project",
        profile: "personal",
      });
      expect(imported.status).toBe(201);
      projectId = (imported.json.project as { id: number }).id;

      // Approve shaping & start milestone
      expect((await post(page, `/api/projects/${projectId}/chat/intake`, { content: "# Intake\n" })).status).toBe(200);
      expect((await post(page, `/api/projects/${projectId}/chat/spec`, { action: "approve" })).status).toBe(200);
      expect(
        (
          await post(page, `/api/projects/${projectId}/chat/mock`, {
            action: "approve",
            artifactUrl: "https://claude.ai/artifacts/mock-1",
            approvedBy: "Owner",
          })
        ).status,
      ).toBe(200);
      expect((await post(page, `/api/projects/${projectId}/chat/plan`, { action: "approve" })).status).toBe(200);
      expect((await post(page, `/api/projects/${projectId}/chat/plan`, { action: "start-milestone", version: "v1.0" })).status).toBe(200);

      // Run failing task -> inserts failed_check inbox item
      const runRes = await post(page, `/api/projects/${projectId}/tasks/T1.1/run`, {});
      expect(runRes.status).toBe(200);
      expect(runRes.json.status).toBe("check-failed");

      // Visit /projects and verify Needs you panel shows Check failed: T1.1
      await page.goto("/projects");
      const inboxAside = page.locator("#inbox");
      await expect(inboxAside.locator(".inbox-badge")).toHaveText("1");
      const itemBtn = inboxAside.locator(".inbox-item-open", { hasText: "Check failed: T1.1" });
      await expect(itemBtn).toBeVisible();

      // Click the item -> opens task on pipeline and marks it read
      await itemBtn.click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/pipeline#T1\\.1$`));
      const card = page.locator('[data-testid="task-card-T1.1"]');
      await expect(card).toBeVisible();
      await expect(card).toHaveAttribute("data-highlighted", "true");

      // Return to /projects -> item is marked read
      await page.goto("/projects");
      await expect(page.locator("#inbox .inbox-badge")).toHaveText("0");
      await expect(page.locator("#inbox")).toContainText("Nothing needs you.");
    } finally {
      if (projectId !== null) deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("polls and notifies from other screens while never showing the same item twice", async ({ page }) => {
    test.setTimeout(60_000);
    await page.addInitScript(() => {
      const sent: Array<{ title: string; body?: string; tag?: string }> = [];
      (window as unknown as { __notifications: typeof sent }).__notifications = sent;
      class MockNotification {
        static permission: NotificationPermission = "granted";
        static async requestPermission(): Promise<NotificationPermission> {
          return "granted";
        }
        constructor(title: string, options?: NotificationOptions) {
          sent.push({ title, body: options?.body, tag: options?.tag });
        }
      }
      Object.defineProperty(window, "Notification", {
        value: MockNotification,
        configurable: true,
        writable: true,
      });
    });

    const dir = fixtureRepo("global-notify");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, "INTAKE.md"), "# Intake\nNotify test\n", "utf8");
    writeFileSync(join(docsDir, "SPEC.md"), "# Spec\n\n## Verify\n- check works\n", "utf8");
    writeFileSync(join(docsDir, "mock.html"), "<html><body>Mock</body></html>", "utf8");
    writeFileSync(
      join(docsDir, "PLAN.md"),
      [
        "# Plan",
        "",
        "## M1 — v1.0",
        "Done when: check runs.",
        "",
        "- [ ] **T2.1 Global fail** `[claude]` — [[SPEC#Verify]]",
        "  check: `false`",
      ].join("\n"),
      "utf8",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-m", "add shaping docs");

    let projectId: number | null = null;
    try {
      await login(page);
      const notifyBtn = page.locator("#inbox .inbox-notify-btn");
      await notifyBtn.click();
      await expect(notifyBtn).toHaveText("Notifications on");
      await expect(notifyBtn).toHaveAttribute("aria-pressed", "true");

      const imported = await post(page, "/api/projects/import", {
        source: dir,
        name: "inbox-global-e2e",
        profile: "personal",
      });
      expect(imported.status).toBe(201);
      projectId = (imported.json.project as { id: number }).id;

      expect((await post(page, `/api/projects/${projectId}/chat/intake`, { content: "# Intake\n" })).status).toBe(200);
      expect((await post(page, `/api/projects/${projectId}/chat/spec`, { action: "approve" })).status).toBe(200);
      expect(
        (
          await post(page, `/api/projects/${projectId}/chat/mock`, {
            action: "approve",
            artifactUrl: "https://claude.ai/artifacts/mock-1",
            approvedBy: "Owner",
          })
        ).status,
      ).toBe(200);
      expect((await post(page, `/api/projects/${projectId}/chat/plan`, { action: "approve" })).status).toBe(200);
      expect((await post(page, `/api/projects/${projectId}/chat/plan`, { action: "start-milestone", version: "v1.0" })).status).toBe(200);

      // Navigate away from /projects so we are on another screen (/providers)
      await page.locator('nav[aria-label="Main"] a[href="/providers"]').click();
      await expect(page).toHaveURL(/\/providers$/);

      const runRes = await post(page, `/api/projects/${projectId}/tasks/T2.1/run`, {});
      expect(runRes.status).toBe(200);
      expect(runRes.json.status).toBe("check-failed");

      // Wait for global poller on /providers to emit 1 notification for T2.1
      await expect
        .poll(
          () =>
            page.evaluate(
              () =>
                (
                  (window as unknown as { __notifications?: Array<{ title: string }> })
                    .__notifications ?? []
                ).filter((n) => n.title === "Check failed: T2.1").length,
            ),
          { timeout: 25_000 },
        )
        .toBe(1);

      // Wait through another poll cycle -> still only 1 notification (never shown twice)
      await page.waitForTimeout(16_000);
      const sentForTask = await page.evaluate(
        () =>
          (
            (window as unknown as { __notifications?: Array<{ title: string }> }).__notifications ??
            []
          ).filter((n) => n.title === "Check failed: T2.1"),
      );
      expect(sentForTask).toHaveLength(1);
    } finally {
      if (projectId !== null) deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps notifications off and explains when browser permission is denied", async ({ page }) => {
    await page.addInitScript(() => {
      class DeniedNotification {
        static permission: NotificationPermission = "default";
        static async requestPermission(): Promise<NotificationPermission> {
          DeniedNotification.permission = "denied";
          return "denied";
        }
      }
      Object.defineProperty(window, "Notification", {
        value: DeniedNotification,
        configurable: true,
        writable: true,
      });
    });

    await login(page);
    const notifyBtn = page.locator("#inbox .inbox-notify-btn");
    await notifyBtn.click();

    await expect(notifyBtn).toHaveText("Notifications off");
    await expect(notifyBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("#inbox")).toContainText(/browser blocks notifications/i);
  });
});
