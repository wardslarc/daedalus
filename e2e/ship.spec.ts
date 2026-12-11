import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { NotImplementedError, transition } from "../packages/core/src/index.js";
import { E2E_DATA_DIR, E2E_PASSWORD, E2E_PORT } from "./env.js";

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
  const dir = mkdtempSync(join(tmpdir(), `e2e-ship-${name}-`));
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

test.describe("Accept and Ship (T6.8, ADR 0027)", () => {
  test("Ship and Accept are refused with an open finding through the API, invalid headSha returns 400, and unauthenticated POST is blocked", async ({
    page,
    request,
  }) => {
    const unauthRes = await request.post(
      `http://127.0.0.1:${E2E_PORT}/api/projects/1/release/ship`,
      { data: {} },
    );
    expect([401, 403]).toContain(unauthRes.status());

    const dir = fixtureRepo("ship-refuse");
    await login(page);

    const imp = await post(page, "/api/projects/import", {
      source: dir,
      profile: "personal",
      name: "Ship Refusal Project",
    });
    expect(imp.status).toBe(201);
    const projectId = (imp.json.project as { id: number }).id;

    try {
      git(dir, "checkout", "-b", "daedalus/release-v1.0");
      writeFileSync(join(dir, "feat.txt"), "feat\n");
      git(dir, "add", "feat.txt");
      git(dir, "commit", "-m", "feat");
      git(dir, "checkout", "main");

      const headSha = git(dir, "rev-parse", "daedalus/release-v1.0");
      const defaultSha = git(dir, "rev-parse", "main");
      const now = new Date().toISOString();
      const mockHtml = '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
      const mockSha = createHash("sha256").update(mockHtml, "utf8").digest("hex");

      const db = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });
      db.prepare(
        `INSERT OR REPLACE INTO shaping_state
         (project_id, spec_approved_at, mock_approved_at, mock_artifact_url, mock_approved_by, plan_approved_at,
          active_milestone_version, active_milestone_code, active_milestone_branch, active_milestone_started_at,
          active_milestone_frozen, active_milestone_verify_started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        projectId,
        now,
        now,
        "https://example.com/mock",
        "Tester",
        now,
        "v1.0",
        "M1",
        "daedalus/release-v1.0",
        now,
        now,
      );

      db.prepare(
        `INSERT INTO tasks (project_id, code, title, status, milestone_code, frozen_at)
         VALUES (?, 'T1.1', 'Task', 'done', 'M1', ?)`,
      ).run(projectId, now);

      db.prepare(
        `INSERT INTO gate_runs (project_id, release_version, head_sha, default_sha, status, checks, started_at, finished_at)
         VALUES (?, 'v1.0', ?, ?, 'done', ?, ?, ?)`,
      ).run(
        projectId,
        headSha,
        defaultSha,
        JSON.stringify({
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        }),
        now,
        now,
      );

      db.prepare(
        `INSERT INTO approved_mocks (project_id, release_version, html, sha256, source, confirmed_by, confirmed_at, created_at)
         VALUES (?, 'v1.0', ?, ?, 'start-milestone', 'Tester', ?, ?)`,
      ).run(projectId, mockHtml, mockSha, now, now);

      db.prepare(
        `INSERT INTO visual_runs (project_id, release_version, head_sha, mock_sha256, screen_source, status, started_at, finished_at)
         VALUES (?, 'v1.0', ?, ?, 'markers', 'done', ?, ?)`,
      ).run(projectId, headSha, mockSha, now, now);

      for (const itemId of ["release-notes", "changelog-reviewed"]) {
        db.prepare(
          `INSERT INTO ship_checklist_ticks (project_id, release_version, item_id, ticked_at)
           VALUES (?, 'v1.0', ?, ?)`,
        ).run(projectId, itemId, now);
      }

      // Open blocking finding blocks Accept and Ship
      db.prepare(
        `INSERT INTO gate_findings (project_id, release_version, "check", fingerprint, severity, title, detail, location, blocking, state)
         VALUES (?, 'v1.0', 'secrets', 'secrets:e2e-open', 'critical', 'Planted open finding', 'Secret in history', 'secret.ts', 1, 'open')`,
      ).run(projectId);

      // Even if a release row is already accepted, Ship refuses while an open finding exists
      db.prepare(
        `INSERT INTO releases (project_id, version, milestone_code, status, accepted_at, accepted_head_sha)
         VALUES (?, 'v1.0', 'M1', 'accepted', ?, ?)`,
      ).run(projectId, now, headSha);

      db.close();

      // Invalid headSha -> 400
      const badAccept = await post(page, `/api/projects/${projectId}/release/accept`, {
        headSha: "invalid-sha",
      });
      expect(badAccept.status).toBe(400);

      // Accept refused (409) with open finding
      const acceptRes = await post(page, `/api/projects/${projectId}/release/accept`, {
        headSha,
      });
      expect(acceptRes.status).toBe(409);

      // Ship refused (409) with open finding
      const shipRes = await post(page, `/api/projects/${projectId}/release/ship`, {
        localOnly: true,
      });
      expect(shipRes.status).toBe(409);
    } finally {
      deleteProject(projectId);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("full Accept -> Ship flow merges into main, tags v1.0, and pushes to local bare remote", async ({
    page,
  }) => {
    test.skip(notImplemented, "needs T5.2 task state machine");

    const root = mkdtempSync(join(tmpdir(), "e2e-ship-full-"));
    const bareDir = join(root, "remote.git");
    const repoDir = join(root, "local");
    mkdirSync(bareDir, { recursive: true });
    git(bareDir, "init", "--bare", "--initial-branch=main");

    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "--initial-branch=main");
    git(repoDir, "config", "user.name", "Fixture");
    git(repoDir, "config", "user.email", "fixture@example.com");
    writeFileSync(join(repoDir, "README.md"), "# Full Ship\n");
    git(repoDir, "add", "README.md");
    git(repoDir, "commit", "-m", "initial");
    git(repoDir, "remote", "add", "origin", bareDir);
    git(repoDir, "push", "-u", "origin", "main");

    git(repoDir, "checkout", "-b", "daedalus/release-v1.0");
    writeFileSync(join(repoDir, "release.txt"), "v1.0\n");
    git(repoDir, "add", "release.txt");
    git(repoDir, "commit", "-m", "feat: v1.0");
    git(repoDir, "checkout", "main");

    await login(page);

    const imp = await post(page, "/api/projects/import", {
      source: repoDir,
      profile: "personal",
      name: "Full Ship Project",
    });
    expect(imp.status).toBe(201);
    const projectId = (imp.json.project as { id: number }).id;

    try {
      const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
      const defaultSha = git(repoDir, "rev-parse", "main");
      const now = new Date().toISOString();
      const mockHtml = '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
      const mockSha = createHash("sha256").update(mockHtml, "utf8").digest("hex");

      const db = new DatabaseSync(join(E2E_DATA_DIR, "daedalus.db"), { timeout: 5000 });
      db.prepare("UPDATE projects SET git_host = 'github', git_remote = ? WHERE id = ?").run(
        bareDir,
        projectId,
      );
      db.prepare(
        `INSERT OR REPLACE INTO shaping_state
         (project_id, spec_approved_at, mock_approved_at, mock_artifact_url, mock_approved_by, plan_approved_at,
          active_milestone_version, active_milestone_code, active_milestone_branch, active_milestone_started_at,
          active_milestone_frozen, active_milestone_verify_started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        projectId,
        now,
        now,
        "https://example.com/mock",
        "Tester",
        now,
        "v1.0",
        "M1",
        "daedalus/release-v1.0",
        now,
        now,
      );
      db.prepare(
        `INSERT INTO tasks (project_id, code, title, status, milestone_code, frozen_at)
         VALUES (?, 'T1.1', 'Task', 'done', 'M1', ?)`,
      ).run(projectId, now);
      db.prepare(
        `INSERT INTO gate_runs (project_id, release_version, head_sha, default_sha, status, checks, started_at, finished_at)
         VALUES (?, 'v1.0', ?, ?, 'done', ?, ?, ?)`,
      ).run(
        projectId,
        headSha,
        defaultSha,
        JSON.stringify({
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        }),
        now,
        now,
      );
      db.prepare(
        `INSERT INTO approved_mocks (project_id, release_version, html, sha256, source, confirmed_by, confirmed_at, created_at)
         VALUES (?, 'v1.0', ?, ?, 'start-milestone', 'Tester', ?, ?)`,
      ).run(projectId, mockHtml, mockSha, now, now);
      db.prepare(
        `INSERT INTO visual_runs (project_id, release_version, head_sha, mock_sha256, screen_source, status, started_at, finished_at)
         VALUES (?, 'v1.0', ?, ?, 'markers', 'done', ?, ?)`,
      ).run(projectId, headSha, mockSha, now, now);
      for (const itemId of ["release-notes", "changelog-reviewed"]) {
        db.prepare(
          `INSERT INTO ship_checklist_ticks (project_id, release_version, item_id, ticked_at)
           VALUES (?, 'v1.0', ?, ?)`,
        ).run(projectId, itemId, now);
      }
      db.close();

      await page.goto(`/projects/${projectId}/release`);
      const acceptBtn = page.getByRole("button", { name: "Accept release" });
      await expect(acceptBtn).toBeEnabled({ timeout: 15_000 });
      await acceptBtn.click();

      await expect(page.getByText(`Release accepted on commit ${headSha.slice(0, 8)}`)).toBeVisible();

      const shipBtn = page.getByRole("button", { name: "Ship", exact: true });
      await expect(shipBtn).toBeEnabled();
      await shipBtn.click();

      await expect(page.getByText("shipped").first()).toBeVisible({ timeout: 15_000 });
      const mergeSha = git(repoDir, "rev-parse", "main");
      expect(git(bareDir, "rev-parse", "refs/heads/main")).toBe(mergeSha);
      expect(git(bareDir, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(mergeSha);
    } finally {
      deleteProject(projectId);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
