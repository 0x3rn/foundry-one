import { defineConfig } from "@playwright/test";

const baseURL = process.env.FOUNDRY_E2E_URL || "http://127.0.0.1:3000";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  retries: 0,
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
});
