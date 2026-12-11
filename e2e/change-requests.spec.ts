import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { E2E_DATA_DIR, E2E_PASSWORD } from "./env.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixtureRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `e2e-cr-${name}-`));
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

test.describe("Change requests (T6.7)", () => {
  test("create CR on Changes page, see docs/changes/CR-1.md on disk, write impact with fake agent, and reject with a reason", async ({
    page,
  }) => {
    const dir = fixtureRepo("changes-e2e");
    const docsDir = join(dir, "docs");
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, "README.md"), "Docs\n", "utf8");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "docs");

    await login(page);

    const imp = await post(page, "/api/projects/import", {
      source: dir,
      profile: "personal",
    });
    expect(imp.status).toBe(201);
    const projectId = (imp.json.project as { id: number }).id;

    try {
      await page.goto(`/projects/${projectId}/changes`);
      await page.getByRole("button", { name: "New change request" }).click();
      await page.getByLabel("Title").fill("Add CSV export");
      await page.getByLabel("Asked by").fill("Owner");
      await page.getByLabel("What changed").fill("Export the log as CSV.");
      await page.getByLabel("Why (optional)").fill("Requested by client.");
      await page.getByRole("button", { name: "Create change request" }).click();

      await expect(page.getByText("CR-1").first()).toBeVisible();
      await expect(page.getByText("Add CSV export").first()).toBeVisible();

      const crMdPath = join(dir, "docs", "changes", "CR-1.md");
      expect(existsSync(crMdPath)).toBe(true);
      expect(readFileSync(crMdPath, "utf8")).toContain("# CR-1: Add CSV export");

      // Write impact with fake agent
      await page.getByRole("button", { name: "Write impact" }).click();
      await expect(page.getByText("Fake impact summary for change request.").first()).toBeVisible({
        timeout: 15_000,
      });

      // Reject with a reason
      await page.getByRole("radio", { name: "Reject" }).check();
      await page.getByLabel(/Reason/).fill("Out of scope for the current release.");
      await page.getByRole("button", { name: "Save decision" }).click();

      await expect(page.getByText("rejected").first()).toBeVisible();
    } finally {
      deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
