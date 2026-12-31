import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserContext,
  chromium,
  expect,
  type Page,
  type Request,
  test,
} from "@playwright/test";
import { waitFor } from "../.reader/packages/e2e/src/api.js";
import { appendRawMessage } from "../.reader/packages/e2e/src/imap.js";
import { baseUrl, connectImapAccount, type ImapAccount, mintIdentity, tenantJson } from "./tenant";

const identity = mintIdentity("pwa");
const json = tenantJson(identity);
const SUBJECT = "Mail retained after Access expires";
const BODY = "These downloaded bytes survive a cold offline launch.";
let messageId: string;
let partitionKey: string;
let account: ImapAccount;

const poll = { timeout: 52_000, intervals: Array.from({ length: 9 }, (_, i) => 100 * 2 ** i) };

// Persistent contexts skip the config's storageState, so they answer Yes here.
const offlineYes = (context: BrowserContext) =>
  context.addInitScript(() => localStorage.setItem("remit:offline", "yes"));

const shellReady = (page: Page) => expect(page.getByRole("main")).toBeVisible();
const readBody = (page: Page, body = BODY) =>
  expect(page.frameLocator('iframe[title="Email content"]').getByText(body)).toBeVisible();

const stored = (page: Page) =>
  page.evaluate(async () => {
    // Opening a database that is gone would make a new one.
    if (!(await indexedDB.databases()).some(({ name }) => name === "remit-offline"))
      return { records: [], caches: await caches.keys() };
    const request = indexedDB.open("remit-offline");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const records = await new Promise<{ key: IDBValidKey; value: unknown }[]>(
        (resolve, reject) => {
          const tx = db.transaction("data");
          const entries: { key: IDBValidKey; value: unknown }[] = [];
          const cursor = tx.objectStore("data").openCursor();
          cursor.onsuccess = () => {
            const entry = cursor.result;
            if (entry) {
              entries.push({ key: entry.key, value: entry.value });
              entry.continue();
            }
          };
          tx.oncomplete = () => resolve(entries);
          tx.onerror = () => reject(tx.error);
        },
      );
      return { records, caches: await caches.keys() };
    } finally {
      db.close();
    }
  });

// A description carries the text of its mail, unless that is too large.
const savedMail = async (page: Page, id: string) =>
  (await stored(page)).records.some(
    ({ key }) => String(key).startsWith("api:") && String(key).endsWith(`:/api/messages/${id}`),
  );

const controlled = (page: Page) =>
  expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), poll).toBe(true);

const downloaded = async (page: Page, id = messageId, body = BODY) => {
  await page.goto(`/downloads/${id}`);
  await shellReady(page);
  await controlled(page);
  // The worker stores only what it served, so only for a page it controls.
  await page.reload();
  await readBody(page, body);
  await expect.poll(() => savedMail(page, id), poll).toBe(true);
};

// Signing out leaves every tab of the app, so look from a page that is not the app.
const openObserver = async (context: BrowserContext) => {
  const observer = await context.newPage();
  await observer.goto("/icons/icon-192.png");
  return observer;
};

const isSignOut = (request: Request, method: string) =>
  new URL(request.url()).pathname === "/signout" && request.method() === method;

// Loses the form on its way and answers once the page posts it.
const signOutPost = async (page: Page) => {
  await page
    .context()
    .route("**/signout", (route) =>
      isSignOut(route.request(), "POST") ? route.abort() : route.continue(),
    );
  await page.waitForRequest((request) => isSignOut(request, "POST"));
};

const wiped = async (page: Page) => {
  expect(await stored(page)).toEqual({ records: [], caches: [] });
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
};

test.use({
  extraHTTPHeaders: { "x-dev-identity": identity },
  viewport: { width: 1440, height: 900 },
});

const syncMessage = async (subject: string, body: string, extraHtml = "") => {
  await appendRawMessage(
    account.imapUser,
    [
      `From: Sender <sender@remit.test>`,
      `To: ${account.imapUser}`,
      `Subject: ${subject}`,
      `Message-ID: <${crypto.randomUUID()}@remit.test>`,
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "",
      `<p>${body}</p>${extraHtml}`,
      "",
    ].join("\r\n"),
  );
  await json("POST", `/accounts/${account.accountId}/sync`);
  const mailboxes = await json<{ items: { mailboxId: string; fullPath: string }[] }>(
    "GET",
    `/accounts/${account.accountId}/mailboxes`,
  );
  const inbox = mailboxes.items.find((item) => item.fullPath === "INBOX");
  if (!inbox) throw new Error("No INBOX");
  const threads = await waitFor(
    () =>
      json<{ items: { messageId: string; subject: string }[] }>(
        "GET",
        `/mailboxes/${inbox.mailboxId}/threads`,
      ),
    (page) => page.items.some((item) => item.subject === subject),
  );
  const message = threads.items.find((item) => item.subject === subject);
  if (!message) throw new Error(`Expected synced message "${subject}"`);
  await waitFor(async () => {
    const description = await json<{ bodyParts: { contentUrl?: string }[] }>(
      "GET",
      `/messages/${message.messageId}`,
    );
    const url = description.bodyParts.find((part) => part.contentUrl)?.contentUrl;
    if (!url) return;
    const response = await fetch(url, { headers: { "x-dev-identity": identity } });
    return response.status === 200 && (await response.text()).includes(body);
  }, Boolean);
  return message.messageId;
};

test.beforeAll(async () => {
  account = await connectImapAccount(json);
  messageId = await syncMessage(SUBJECT, BODY);
  ({ partitionKey } = await json<{ partitionKey: string }>("GET", "/session"));
});

// Local Wrangler has no Access edge. The edge answers an expired session with a
// 302 to its login page, until the navigation with `reauth=1` renews it.
const expireAccess = async (context: BrowserContext, paths = "**/api/session") => {
  let expired = true;
  await context.route(paths, (route) =>
    expired
      ? route.fulfill({ status: 302, headers: { location: "https://access.remit.test/login" } })
      : route.fallback(),
  );
  await context.route("**/*reauth=1*", (route) => {
    expired = false;
    return route.continue();
  });
};

test("cold offline launch keeps downloaded mail after the Access cookie expires, then reconnects", async () => {
  const profile = await mkdtemp(join(tmpdir(), "remit-access-offline-"));
  const launch = async (offline = false) => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      offline,
      baseURL: baseUrl(),
      extraHTTPHeaders: { "x-dev-identity": identity },
    });
    await offlineYes(context);
    return context;
  };
  let context = await launch();
  try {
    await context.addCookies([
      { name: "CF_Authorization", value: "simulated-session", url: baseUrl() },
    ]);
    let page = await context.newPage();
    await downloaded(page);
    await page.goto("/mail/inbox");
    await expect(page.getByText(SUBJECT, { exact: true }).first()).toBeVisible();
    await context.clearCookies();
    await context.close();
    context = await launch(true);
    page = await context.newPage();
    await page.goto(`/downloads/${messageId}`);
    await readBody(page);
    // Return to the remembered list while still offline, before recovery starts.
    await page.goto("/mail/inbox");
    await expect(page.getByText(SUBJECT, { exact: true }).first()).toBeVisible();
    await expireAccess(context);
    // Refused until the renewal, so a 200 can only reach the renewed page.
    const session = page.waitForResponse(
      (response) => response.url().endsWith("/api/session") && response.status() === 200,
    );
    await context.setOffline(false);
    await session;
    await expect(page.getByText(SUBJECT, { exact: true }).first()).toBeVisible();
    await page.goto(`/downloads/${messageId}`);
    await readBody(page);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("a different server partition wipes the previous tenant before it signs out", async ({
  context,
  page,
}) => {
  await downloaded(page);
  const observer = await openObserver(context);
  await context.setOffline(true);
  const otherIdentity = mintIdentity("pwa-other");
  const other = await tenantJson(otherIdentity)<{ partitionKey: string }>("GET", "/session");
  expect(other.partitionKey).not.toBe(partitionKey);
  await context.setExtraHTTPHeaders({ "x-dev-identity": otherIdentity });
  const signedOut = signOutPost(page);
  await context.setOffline(false);
  await signedOut;
  await wiped(observer);
});

test("a sign-out without a connection keeps the person signed in and says so", async ({
  context,
  page,
}) => {
  await downloaded(page);
  await page.goto("/mail/inbox");
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await context.setOffline(true);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByText("You are still signed in.")).toBeVisible();
  expect((await stored(page)).records).not.toEqual([]);

  await context.setOffline(false);
  expect((await context.request.get("/api/session")).status()).toBe(200);
});

// Under `redirect: "manual"` the redirect of the edge is opaque, never a 200 page.
test("an Access login redirect is not stored as a mail part", async ({ context, page }) => {
  // Over 768 KiB a description leaves the text out, and the app reads the part.
  // A mail may mention Access without passing for its login page.
  const body = `Your Cloudflare Access login code is 482913. ${crypto.randomUUID()}`;
  const filler = `<!--\r\n${`${"x".repeat(76)}\r\n`.repeat(11_000)}-->`;
  const id = await syncMessage(`Large mail ${crypto.randomUUID()}`, body, filler);
  await page.goto("/downloads");
  await shellReady(page);
  await controlled(page);
  await expireAccess(context, "**/content/**");
  const renewal = page.waitForRequest((request) => request.url().includes("reauth=1"));
  await page.goto(`/downloads/${id}`);
  await renewal;
  await readBody(page, body);
  await expect
    .poll(
      async () =>
        (await stored(page)).records.filter(({ key }) => String(key).startsWith("part:")).length,
      poll,
    )
    .toBe(1);
  await context.setOffline(true);
  await page.reload();
  await readBody(page, body);
});
