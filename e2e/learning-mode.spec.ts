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
  const dir = mkdtempSync(join(tmpdir(), `e2e-learn-${name}-`));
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

async function setupInReviewTask(page: Page, profile: "personal" | "client", name: string) {
  const dir = fixtureRepo(name);
  const docsDir = join(dir, "docs");
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(join(docsDir, "INTAKE.md"), "# Intake\nLearning mode test\n", "utf8");
  writeFileSync(join(docsDir, "SPEC.md"), "# Spec\n\n## Verify\n- works\n", "utf8");
  writeFileSync(join(docsDir, "mock.html"), "<html><body>Mock</body></html>", "utf8");
  writeFileSync(
    join(docsDir, "PLAN.md"),
    [
      "# Plan",
      "",
      "## M1 — v1.0",
      "Done when: task merges.",
      "",
      "- [ ] **T1.1 Implement feature** `[claude]` — [[SPEC#Verify]]",
      "  check: `true`",
    ].join("\n"),
    "utf8",
  );
  git(dir, "add", ".");
  git(dir, "commit", "-m", "add shaping docs");

  const imported = await post(page, "/api/projects/import", {
    source: dir,
    name,
    profile,
  });
  expect(imported.status).toBe(201);
  const projectId = (imported.json.project as { id: number }).id;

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

  let runRes = await post(page, `/api/projects/${projectId}/tasks/T1.1/run`, {});
  while (
    runRes.status === 409 &&
    runRes.json.error === "2 tasks already running across all projects"
  ) {
    await page.waitForTimeout(250);
    runRes = await post(page, `/api/projects/${projectId}/tasks/T1.1/run`, {});
  }
  expect(runRes.status).toBe(200);
  expect(runRes.json.status).toBe("in-review");

  const revGet = await page.evaluate(async (pid) => {
    const r = await fetch(`/api/projects/${pid}/review/T1.1`);
    return r.json() as Promise<{
      headSha: string;
      gates: Array<{ id: string; status: string; fingerprint: string }>;
    }>;
  }, projectId);

  for (const g of revGet.gates) {
    if (g.status === "needs-ack") {
      await post(page, `/api/projects/${projectId}/review/T1.1/ack-gate`, {
        gateId: g.id,
        note: "ack",
        headSha: revGet.headSha,
        fingerprint: g.fingerprint,
      });
    }
  }

  return { dir, projectId, headSha: revGet.headSha };
}

test.describe("Learning mode (T8.4)", () => {
  test("Personal requires explanation in API and UI; Client approves without explanation", async ({ page }) => {
    await login(page);

    const personal = await setupInReviewTask(page, "personal", "learn-personal-e2e");
    const client = await setupInReviewTask(page, "client", "learn-client-e2e");

    try {
      // 1. Personal direct POST without explanation -> 400
      const refused = await post(page, `/api/projects/${personal.projectId}/review/T1.1/approve`, {
        headSha: personal.headSha,
      });
      expect(refused.status).toBe(400);

      // 2. Personal UI: Approve locked until explanation is entered
      await page.goto(`/projects/${personal.projectId}/review`);
      const approveBtn = page.getByRole("button", { name: "Approve & Merge" });
      await expect(approveBtn).toBeDisabled();
      const explanationBox = page.getByLabel("Explain this change (Personal learning mode)");
      await expect(explanationBox).toBeVisible();
      await explanationBox.fill("Adds the feature and passes the check.");
      await expect(approveBtn).toBeEnabled();
      await approveBtn.click();
      await expect(page.getByText("Nothing waiting for review.")).toBeVisible();

      // 3. Client UI: no explanation field shown and Approve is immediately enabled
      await page.goto(`/projects/${client.projectId}/review`);
      await expect(page.getByLabel("Explain this change (Personal learning mode)")).toHaveCount(0);
      const clientApproveBtn = page.getByRole("button", { name: "Approve & Merge" });
      await expect(clientApproveBtn).toBeEnabled();
      await clientApproveBtn.click();
      await expect(page.getByText("Nothing waiting for review.")).toBeVisible();
    } finally {
      deleteProject(personal.projectId);
      deleteProject(client.projectId);
      rmSync(personal.dir, { recursive: true, force: true });
      rmSync(client.dir, { recursive: true, force: true });
    }
  });
});
