import { type BrowserContext, chromium, type Page } from "@playwright/test";
import { accessEnvOf, readEnvFile } from "./env.mjs";
import { parseStage } from "./stages.mjs";

const DEFAULT_RUNS = 7;
const STEP_TIMEOUT_MS = 60_000;
const STEPS = ["coldLoad", "coldThread", "reload", "warmThread"] as const;
type Step = (typeof STEPS)[number];
type Timings = Record<Step, number>;
type Variant = "offlineYes" | "offlineNo";
const VARIANTS: readonly Variant[] = ["offlineYes", "offlineNo"];

const stage = parseStage(process.argv[2]);
const runs = Number(process.argv[3] ?? DEFAULT_RUNS);
if (!Number.isInteger(runs) || runs < 1) {
  console.error(`runs must be a positive integer, got ${process.argv[3]}`);
  process.exit(1);
}

const accessEnv = accessEnvOf(stage);
const env = readEnvFile(accessEnv);
const appUrl = env.APP_URL;
const clientId = env.CF_ACCESS_CLIENT_ID;
const clientSecret = env.CF_ACCESS_CLIENT_SECRET;
if (!appUrl || !clientId || !clientSecret) {
  console.error(
    `${accessEnv} does not set APP_URL, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET; run npm run access-env:write ${stage}`,
  );
  process.exit(1);
}

const THREAD_LINK =
  "xpath=//main//a[starts-with(@href, '/mail/') and string-length(@href) - string-length(translate(@href, '/', '')) >= 4]";
const threadLinks = (page: Page) => page.locator(THREAD_LINK);
const emailBody = (page: Page) =>
  page.frameLocator('iframe[title="Email content"]').locator("body");

const timed = async (action: () => Promise<unknown>): Promise<number> => {
  const started = performance.now();
  await action();
  return Math.round(performance.now() - started);
};

const waitForBodyText = (page: Page): Promise<unknown> =>
  emailBody(page).getByText(/\S/).first().waitFor({ timeout: STEP_TIMEOUT_MS });

const waitForFirstRow = (page: Page): Promise<unknown> =>
  threadLinks(page).first().waitFor({ timeout: STEP_TIMEOUT_MS });

const newContext = (
  browser: Awaited<ReturnType<typeof chromium.launch>>,
): Promise<BrowserContext> =>
  browser.newContext({
    baseURL: appUrl,
    serviceWorkers: "allow",
    extraHTTPHeaders: {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
    },
  });

const measure = async (
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  variant: Variant,
): Promise<Timings> => {
  const context = await newContext(browser);
  const offline = variant === "offlineYes" ? "yes" : "no";
  await context.addInitScript(
    (value: string) => localStorage.setItem("remit:offline", value),
    offline,
  );
  const page = await context.newPage();

  const coldLoad = await timed(async () => {
    await page.goto("/");
    await waitForFirstRow(page);
  });
  const coldThread = await timed(async () => {
    await threadLinks(page).first().click();
    await waitForBodyText(page);
  });
  const reload = await timed(async () => {
    await page.reload();
    await waitForFirstRow(page);
  });

  const session = await page.request.get("/api/session");
  if (session.status() !== 200) {
    console.error(`/api/session answered ${session.status()} on the controlled page after reload`);
    process.exit(1);
  }

  const warmThread = await timed(async () => {
    await threadLinks(page).nth(1).click();
    await waitForBodyText(page);
  });
  await context.close();
  return { coldLoad, coldThread, reload, warmThread };
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const low = sorted[middle - 1] ?? 0;
  const high = sorted[middle] ?? 0;
  return sorted.length % 2 === 0 ? Math.round((low + high) / 2) : high;
};

const browser = await chromium.launch({ headless: true });
const results: Record<Variant, Timings[]> = { offlineYes: [], offlineNo: [] };

for (let run = 1; run <= runs; run++) {
  for (const variant of VARIANTS) {
    const timings = await measure(browser, variant);
    results[variant].push(timings);
    console.log(JSON.stringify({ stage, run, variant, ...timings }));
  }
}
await browser.close();

for (const variant of VARIANTS) {
  const medians = Object.fromEntries(
    STEPS.map((step) => [step, median(results[variant].map((timings) => timings[step]))]),
  );
  console.log(JSON.stringify({ stage, variant, runs, median: medians }));
}
