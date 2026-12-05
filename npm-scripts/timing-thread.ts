import { type Browser, chromium, type Page, type Response } from "@playwright/test";
import { accessHeaders, stageTarget } from "./dev-api.ts";
import { parseStage } from "./stages.mjs";

const DEFAULT_RUNS = 7;
const STEP_TIMEOUT_MS = 60_000;
const CONTROLLER_TIMEOUT_MS = 10_000;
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

const target = stageTarget(stage);
const appOrigin = new URL(target.appUrl).origin;
const headers = accessHeaders(target);

const threadLinks = (page: Page) => page.locator("main a[data-message-row]");
const emailFrame = (page: Page) => page.locator('iframe[title="Email content"]');

const timed = async (action: () => Promise<unknown>): Promise<number> => {
  const started = performance.now();
  await action();
  return Math.round(performance.now() - started);
};

const frameSignature = (page: Page): Promise<string | null> =>
  emailFrame(page)
    .first()
    .evaluate((frame) => `${frame.getAttribute("src")}|${frame.getAttribute("srcdoc")}`, null, {
      timeout: 1_000,
    })
    .catch(() => null);

const openThread = async (page: Page, index: number, previous: string | null): Promise<void> => {
  const link = threadLinks(page).nth(index);
  await link.click();
  await page.waitForFunction(
    (before: string | null) => {
      const frame = document.querySelector('iframe[title="Email content"]');
      if (!frame) return false;
      return `${frame.getAttribute("src")}|${frame.getAttribute("srcdoc")}` !== before;
    },
    previous,
    { timeout: STEP_TIMEOUT_MS },
  );
  await emailFrame(page)
    .first()
    .contentFrame()
    .locator("body")
    .getByText(/\S/)
    .first()
    .waitFor({ timeout: STEP_TIMEOUT_MS });
};

const waitForFirstRow = (page: Page): Promise<unknown> =>
  threadLinks(page).first().waitFor({ timeout: STEP_TIMEOUT_MS });

const isWorkerBoundRead = (response: Response): boolean =>
  response.request().method() === "GET" &&
  response.fromServiceWorker() &&
  response.headers()["x-remit-binding"] === "checked";

const measure = async (browser: Browser, variant: Variant): Promise<Timings> => {
  const context = await browser.newContext({
    baseURL: target.appUrl,
    serviceWorkers: "allow",
  });
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin !== appOrigin) return route.continue();
    return route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
  await context.addInitScript(
    (value: string) => localStorage.setItem("remit:offline", value),
    OFFLINE[variant],
  );
  const page = await context.newPage();

  const coldLoad = await timed(async () => {
    await page.goto("/", { waitUntil: "commit" });
    await waitForFirstRow(page);
  });
  const beforeCold = await frameSignature(page);
  const coldThread = await timed(() => openThread(page, 0, beforeCold));

  await page
    .waitForFunction(() => navigator.serviceWorker.controller !== null, null, {
      timeout: CONTROLLER_TIMEOUT_MS,
    })
    .catch(() => {
      console.error(
        `the service worker did not control the page within ${CONTROLLER_TIMEOUT_MS} ms`,
      );
      process.exit(1);
    });

  const workerRead =
    variant === "offlineYes"
      ? page
          .waitForResponse(isWorkerBoundRead, { timeout: STEP_TIMEOUT_MS })
          .catch((error: unknown) => {
            console.error(
              `no bound read came from the service worker after reload: ${error instanceof Error ? error.message : error}`,
            );
            return process.exit(1);
          })
      : undefined;
  const reload = await timed(async () => {
    await page.reload({ waitUntil: "commit" });
    await waitForFirstRow(page);
  });
  const bound = await workerRead;
  if (bound && bound.status() !== 200) {
    console.error(`the service worker bound read answered HTTP ${bound.status()} after reload`);
    process.exit(1);
  }

  const beforeWarm = await frameSignature(page);
  const warmThread = await timed(() => openThread(page, 1, beforeWarm));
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
