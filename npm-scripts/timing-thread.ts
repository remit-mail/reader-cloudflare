import { type Browser, chromium, type Page } from "@playwright/test";
import { accessHeaders, devTarget } from "./dev-api.ts";
import { parseStage } from "./stages.mjs";

const DEFAULT_RUNS = 7;
const STEP_TIMEOUT_MS = 60_000;
const STEPS = ["coldLoad", "coldThread", "reload", "warmThread"] as const;
type Step = (typeof STEPS)[number];
type Timings = Record<Step, number>;
const OFFLINE = { offlineYes: "yes", offlineNo: "no" } as const;
type Variant = keyof typeof OFFLINE;
const VARIANTS = Object.keys(OFFLINE) as Variant[];

const stage = parseStage(process.argv[2]);
const runs = Number(process.argv[3] ?? DEFAULT_RUNS);
if (!Number.isInteger(runs) || runs < 1) {
  console.error(`runs must be a positive integer, got ${process.argv[3]}`);
  process.exit(1);
}

const target = devTarget(stage);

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

const measure = async (browser: Browser, variant: Variant): Promise<Timings> => {
  const context = await browser.newContext({
    baseURL: target.appUrl,
    serviceWorkers: "allow",
    extraHTTPHeaders: accessHeaders(target),
  });
  await context.addInitScript(
    (value: string) => localStorage.setItem("remit:offline", value),
    OFFLINE[variant],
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

  const check = await page.evaluate(async () => ({
    controlled: navigator.serviceWorker.controller !== null,
    status: await fetch("/api/session", { credentials: "include" }).then(
      (response) => response.status,
    ),
  }));
  if (!check.controlled) {
    console.error("the service worker does not control the page after reload");
    process.exit(1);
  }
  if (check.status !== 200) {
    console.error(`/api/session answered ${check.status} on the controlled page after reload`);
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
  const sorted = values.toSorted((a, b) => a - b);
  return Math.min(...sorted.slice(Math.floor(sorted.length / 2)));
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
