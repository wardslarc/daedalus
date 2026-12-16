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
  const dir = mkdtempSync(join(tmpdir(), `e2e-palette-${name}-`));
  git(dir, "init", "--initial-branch=main");
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.com");

  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "# Agent Guide\nFollow rules.\n", "utf8");
  writeFileSync(
    join(dir, "docs", "SPEC.md"),
    [
      "# Spec",
      "",
      "## Palette Feature",
      "Spec section for palette quick switcher.",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "docs", "PLAN.md"),
    [
      "# Plan",
      "",
      "## M1 — v1.0",
      "Done when: palette works.",
      "",
      "- [ ] **T99.1 Implement palette** `[claude]` — [[SPEC#Palette Feature]]",
      "  check: `true`",
    ].join("\n"),
    "utf8",
  );

  git(dir, "add", ".");
  git(dir, "commit", "-m", "fixture palette docs");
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

test.describe("Quick switcher and command palette (T7.3)", () => {
  test("refuses unauthenticated GET /api/search", async ({ request }) => {
    const res = await request.get("/api/search");
    expect(res.status()).toBe(401);
  });

  test("Ctrl+K opens a task and a doc by name with keyboard only, Ctrl+P runs page actions, and neither opens in a terminal", async ({ page }) => {
    const dir = fixtureRepo("kbd");
    let projectId: number | null = null;
    try {
      await login(page);
      const imported = await post(page, "/api/projects/import", {
        source: dir,
        name: "palette-e2e-project",
        profile: "personal",
      });
      expect(imported.status).toBe(201);
      projectId = (imported.json.project as { id: number }).id;

      // 1. Keyboard-only Ctrl+K -> jump to task T99.1
      await page.keyboard.press("Control+k");
      const switcherDialog = page.getByRole("dialog", { name: "Quick switcher" });
      await expect(switcherDialog).toBeVisible();
      const switcherInput = page.getByLabel("Quick switcher search");
      await expect(switcherInput).toBeFocused();
      await switcherInput.fill("T99.1");
      await expect(switcherDialog.getByText("T99.1 — Implement palette")).toBeVisible();
      await page.keyboard.press("Enter");

      await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/pipeline\\?task=T99\\.1$`));
      const highlightedCard = page.locator('[data-testid="task-card-T99.1"]');
      await expect(highlightedCard).toBeVisible();
      await expect(highlightedCard).toHaveAttribute("data-highlighted", "true");

      // 1b. Add a task to docs/PLAN.md after Pipeline loaded and sync via Ctrl+P -> "Sync tasks from PLAN.md"
      await expect(page.locator('[data-testid="task-card-T99.2"]')).toHaveCount(0);
      writeFileSync(
        join(dir, "docs", "PLAN.md"),
        [
          "# Plan",
          "",
          "## M1 — v1.0",
          "Done when: palette works.",
          "",
          "- [ ] **T99.1 Implement palette** `[claude]` — [[SPEC#Palette Feature]]",
          "  check: `true`",
          "- [ ] **T99.2 Synced via palette** `[claude]` — [[SPEC#Palette Feature]]",
          "  check: `true`",
        ].join("\n"),
        "utf8",
      );

      await page.keyboard.press("Control+p");
      const commandDialog = page.getByRole("dialog", { name: "Command palette" });
      await expect(commandDialog).toBeVisible();
      const commandInput = page.getByLabel("Command palette search");
      await expect(commandInput).toBeFocused();
      await commandInput.fill("Sync tasks from PLAN.md");
      await page.keyboard.press("Enter");

      await expect(commandDialog).toHaveCount(0);
      await expect(page.locator('[data-testid="task-card-T99.2"]')).toBeVisible();

      // 2. Keyboard-only Ctrl+K -> jump to doc SPEC
      await page.keyboard.press("Control+k");
      await expect(switcherDialog).toBeVisible();
      await switcherInput.fill("palette-e2e-project docs/SPEC.md");
      await expect(switcherDialog.getByText("palette-e2e-project · docs/SPEC.md")).toBeVisible();
      await page.keyboard.press("Enter");

      await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/docs\\?doc=docs%2FSPEC\\.md$`));
      await expect(page.getByText("Spec section for palette quick switcher.")).toBeVisible();

      // 3. Keyboard-only Ctrl+P -> open Docs Graph view
      await page.keyboard.press("Control+p");
      await expect(commandDialog).toBeVisible();
      await expect(commandInput).toBeFocused();
      await commandInput.fill("Open Docs Graph");
      await page.keyboard.press("Enter");

      await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/docs\\?view=graph$`));
      await expect(page.getByRole("img", { name: "Project docs and tasks graph" })).toBeVisible();

      // 4. Terminal guard: neither Ctrl+K nor Ctrl+P opens while typing inside a Workshop terminal
      const openedTerm = await post(page, "/api/terminals", { projectId });
      expect(openedTerm.status).toBe(201);
      await page.goto("/workshop");

      const termTextarea = page.locator(".console-terminal .xterm-helper-textarea");
      await termTextarea.waitFor({ state: "attached", timeout: 10000 });
      await termTextarea.focus();

      await page.keyboard.press("Control+k");
      await expect(switcherDialog).toHaveCount(0);

      await page.keyboard.press("Control+p");
      await expect(commandDialog).toHaveCount(0);
    } finally {
      if (projectId !== null) deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
