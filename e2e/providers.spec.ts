import { test, expect, type Page } from "@playwright/test";
import { E2E_PASSWORD } from "./env.js";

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

test.describe("Providers & usage screen (T8.3)", () => {
  test("refuses unauthenticated GET /api/providers", async ({ request }) => {
    const res = await request.get("/api/providers");
    expect(res.status()).toBe(401);
  });

  test("saves and displays Antigravity manual percentage with timestamp, and shows a version mismatch", async ({ page }) => {
    await login(page);

    try {
      await page.goto("/providers");
      await expect(page.getByRole("heading", { level: 1, name: "Providers & usage" })).toBeVisible();

      const claudeCard = page.getByTestId("provider-card-claude");
      await expect(claudeCard).toBeVisible();
      await expect(claudeCard).toContainText("Version ok");
      await expect(claudeCard).toContainText("Permissions verified");
      await expect(claudeCard).toContainText("work, client, personal");

      // Enter Antigravity manual percentage and save
      const agInput = page.getByLabel("Antigravity weekly quota (%)");
      await agInput.fill("62");
      await page.getByRole("button", { name: "Save Antigravity usage" }).click();
      await expect(page.getByText("Saved Antigravity usage.")).toBeVisible();

      // Reload and verify persistence + timestamp
      await page.reload();
      const agCard = page.getByTestId("antigravity-usage-card");
      await expect(agCard).toContainText("62%");
      await expect(agCard).toContainText("Entered by you · updated");

      // Verify version mismatch rendering via intercepted /api/providers response
      await page.route("**/api/providers", async (route) => {
        const resp = await route.fetch();
        const json = (await resp.json()) as {
          providers: Array<Record<string, unknown>>;
        };
        if (json.providers[0]) {
          json.providers[0].pinnedVersion = "1.0.0";
          json.providers[0].installedVersion = "2.5.0";
          json.providers[0].versionStatus = "mismatch";
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(json),
        });
      });

      await page.reload();
      await expect(claudeCard).toContainText("Version mismatch");
      await expect(claudeCard).toContainText("1.0.0");
      await expect(claudeCard).toContainText("2.5.0");
    } finally {
      // Reset Antigravity manual usage so other E2E tests see a clean state
      await post(page, "/api/providers/usage", {
        antigravity: { percentage: null, usedUp: false },
      }).catch(() => undefined);
    }
  });
});
