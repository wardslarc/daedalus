import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_PASSWORD } from "./env.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixtureRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `e2e-docs-${name}-`));
  git(dir, "init", "--initial-branch=main");
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.com");

  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "# Agent Guide\nFollow project rules.\n", "utf8");
  writeFileSync(
    join(dir, "docs", "SPEC.md"),
    [
      "# Spec",
      "",
      "## Linked Feature",
      "This section is linked by T1.1.",
      "",
      "## Unlinked Feature",
      "This section has no task yet.",
      "",
      "Broken link test: [[MISSING#Nowhere]]",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "docs", "PLAN.md"),
    [
      "# Plan",
      "",
      "## M1 — v1.0",
      "Done when: feature works.",
      "",
      "- [ ] **T1.1 Build linked feature** `[claude]` — [[SPEC#Linked Feature]]",
      "  check: `true`",
    ].join("\n"),
    "utf8",
  );

  git(dir, "add", ".");
  git(dir, "commit", "-m", "fixture docs");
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

test.describe("Project Docs tab (T7.2)", () => {
  test("refuses unauthenticated GET /api/projects/1/docs", async ({ request }) => {
    const res = await request.get("/api/projects/1/docs");
    expect(res.status()).toBe(401);
  });

  test("renders docs, backlinks, warnings, and whole-project + per-task graph", async ({ page }) => {
    const dir = fixtureRepo("viewer");
    let projectId: number | null = null;
    try {
      await login(page);
      const imported = await post(page, "/api/projects/import", {
        source: dir,
        name: "docs-e2e-project",
        profile: "personal",
      });
      expect(imported.status).toBe(201);
      projectId = (imported.json.project as { id: number }).id;

      await page.goto(`/projects/${projectId}/docs`);
      await expect(page.getByRole("heading", { level: 1, name: "Docs" })).toBeVisible();

      // SPEC.md is selected first and shows its sections and backlinks from T1.1
      await expect(page.getByText("This section is linked by T1.1.")).toBeVisible();
      const inspector = page.getByRole("complementary", { name: "Backlinks and warnings" });
      await expect(inspector.getByText("T1.1").first()).toBeVisible();

      // Switch to Warnings tab and verify broken link and unlinked spec warnings are shown
      const warningsTab = page.getByRole("tab", { name: /Warnings/ });
      await warningsTab.click();
      await expect(warningsTab).toHaveAttribute("aria-selected", "true");
      const warningsList = page.locator(".docs-warnings-list");
      await expect(warningsList.getByText(/document "MISSING" not found/)).toBeVisible();
      await expect(warningsList.getByText(/Unlinked Feature/)).toBeVisible();

      // Switch to Graph tab and verify whole-project + per-task scope
      const graphTab = page.getByRole("tab", { name: "Graph" });
      await graphTab.click();
      await expect(graphTab).toHaveAttribute("aria-selected", "true");
      const graphSvg = page.getByRole("img", { name: "Project docs and tasks graph" });
      await expect(graphSvg).toBeVisible();

      const scopeSelect = page.getByLabel("Scope");
      await scopeSelect.selectOption("T1.1");
      await expect(graphSvg.getByText("T1.1: Build", { exact: false })).toBeVisible();
      await expect(graphSvg.getByText("# Linked Feature")).toBeVisible();
    } finally {
      if (projectId !== null) deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("displays skipped unsafe and oversized docs on the Docs page", async ({ page }) => {
    const dir = fixtureRepo("skipped");
    writeFileSync(join(dir, "docs", "HUGE.md"), "x".repeat(600 * 1024), "utf8");
    symlinkSync(join(dir, "AGENTS.md"), join(dir, "docs", "SYMLINK.md"));

    let projectId: number | null = null;
    try {
      await login(page);
      const imported = await post(page, "/api/projects/import", {
        source: dir,
        name: "docs-skipped-e2e",
        profile: "personal",
      });
      expect(imported.status).toBe(201);
      projectId = (imported.json.project as { id: number }).id;

      await page.goto(`/projects/${projectId}/docs`);
      await expect(page.getByTestId("docs-skipped-pill")).toHaveText("2 skipped");
      const skippedList = page.getByTestId("docs-skipped-list");
      await expect(skippedList).toContainText("docs/HUGE.md");
      await expect(skippedList).toContainText("too-large");
      await expect(skippedList).toContainText("docs/SYMLINK.md");
      await expect(skippedList).toContainText("unsafe");
    } finally {
      if (projectId !== null) deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
