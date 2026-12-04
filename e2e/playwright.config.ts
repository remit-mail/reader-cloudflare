import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL;
if (baseURL === undefined) throw new Error("E2E_BASE_URL is not set; run `npm run e2e`");

export default defineConfig({
  testDir: "./specs",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"]],
  timeout: 120_000,
  outputDir: "../.tmp/e2e-results",
  use: {
    baseURL,
    // web-client asks each new browser whether to keep mail offline; every spec
    // here runs as a browser that answered Yes.
    storageState: {
      cookies: [],
      origins: [{ origin: baseURL, localStorage: [{ name: "remit:offline", value: "yes" }] }],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
