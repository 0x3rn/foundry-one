import { expect, test } from "@playwright/test";

const e2eEmail = process.env.FOUNDRY_E2E_EMAIL;
const e2ePassword = process.env.FOUNDRY_E2E_PASSWORD;
const e2eName = process.env.FOUNDRY_E2E_NAME || "Foundry E2E Operator";

test.describe("Foundry One Supabase-first MVP E2E", () => {
  test("public landing page renders and redirects unauthenticated dashboard access to login", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator("body")).toContainText("Foundry One");

    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login/);
  });

  test("health endpoint returns correlation header without leaking secrets", async ({
    request,
  }) => {
    const res = await request.get("/api/health");
    expect([200, 503]).toContain(res.status());
    expect(res.headers()["x-request-id"]).toBeTruthy();
    const text = await res.text();
    expect(text).not.toContain("DATABASE_URL");
    expect(text).not.toContain("BETTER_AUTH_SECRET");
    expect(text).not.toContain("FOUNDRY_ENCRYPTION_KEYS");
  });

  test("operator login, command palette, and control center navigation", async ({ page }) => {
    test.skip(
      !e2eEmail || !e2ePassword,
      "Set FOUNDRY_E2E_EMAIL and FOUNDRY_E2E_PASSWORD in .env.test.local to run authenticated E2E.",
    );

    await page.goto("/login");
    await page.getByLabel(/email/i).fill(e2eEmail!);
    await page.getByLabel(/password/i).fill(e2ePassword!);
    await page.getByRole("button", { name: /sign in|log in/i }).click();

    await page.waitForURL(/\/dashboard|\/register/);
    if (page.url().includes("/register")) {
      await page.getByLabel(/name/i).fill(e2eName);
      await page.getByLabel(/email/i).fill(e2eEmail!);
      await page.getByLabel(/password/i).fill(e2ePassword!);
      await page.getByRole("button", { name: /create|register|sign up/i }).click();
      await page.waitForURL(/\/dashboard/);
    }

    await expect(
      page.getByRole("heading", { name: /one view of your backend estate/i }),
    ).toBeVisible();
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: /command palette/i })).toBeVisible();
    await page.keyboard.press("Escape");
  });
});
