/**
 * E2E tests for T6.9b Security test by agents API (ADR 0028).
 */
import { test, expect, type Page } from "@playwright/test";
import { E2E_PASSWORD, E2E_PORT } from "./env.js";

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

function get(page: Page, path: string) {
  return page.evaluate(async (p) => {
    const r = await fetch(p);
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  }, path);
}

test.describe("Security test API (T6.9b)", () => {
  test("unauthenticated access is refused; preview returns budgets and Work enforces Claude-only", async ({
    page,
    request,
  }) => {
    // Unauthenticated GET and POST are refused
    const unauthGet = await request.get(`http://127.0.0.1:${E2E_PORT}/api/projects/1/release/sectest`);
    expect(unauthGet.status()).toBe(401);
    const unauthPost = await request.post(
      `http://127.0.0.1:${E2E_PORT}/api/projects/1/release/sectest/start`,
      { data: {} },
    );
    expect([401, 403]).toContain(unauthPost.status());

    await login(page);

    // Create a Work project
    const name = `sectest-work-${Date.now()}`;
    const createRes = await post(page, "/api/projects/new", { name, profile: "work" });
    expect(createRes.status).toBe(201);
    const project = createRes.json.project as { id: number };

    // Preview returns default budgets and strictly Claude-only providers for Work
    const getRes = await get(page, `/api/projects/${project.id}/release/sectest`);
    expect(getRes.status).toBe(200);
    const preview = getRes.json.preview as {
      defaultBudgets: { maxRequests: number; maxSeconds: number; maxBytes: number };
      providers: { planner: string; workers: string[]; all: string[] } | null;
      canStart: boolean;
      blockedReason: string | null;
    };
    expect(getRes.json.ok).toBe(true);
    expect(preview.defaultBudgets.maxRequests).toBeGreaterThan(0);
    expect(preview.defaultBudgets.maxSeconds).toBeGreaterThan(0);
    expect(preview.providers?.planner).toBe("claude");
    expect(preview.providers?.workers).toEqual(["claude"]);
    expect(preview.canStart).toBe(false); // No active frozen release yet

    // Starting without an active release is refused with 409
    const startNoRelease = await post(page, `/api/projects/${project.id}/release/sectest/start`, {});
    expect(startNoRelease.status).toBe(409);

    // Starting with out-of-range budgets is refused with 400
    const startBadBudget = await post(page, `/api/projects/${project.id}/release/sectest/start`, {
      maxRequests: 999999,
    });
    expect(startBadBudget.status).toBe(400);

    // Release gate API includes savedSecurityTests array
    const gateRes = await get(page, `/api/projects/${project.id}/release`);
    expect(gateRes.status).toBe(200);
    expect(Array.isArray(gateRes.json.savedSecurityTests)).toBe(true);

    // Release page loads cleanly
    await page.goto(`/projects/${project.id}/release`);
    await expect(page.getByText("Stage: Build")).toBeVisible();
  });
});
