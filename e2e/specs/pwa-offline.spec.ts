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
const IMAGE_URL = "https://images.remit.test/pixel.png?token=private";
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
  messageId = await syncMessage(
    SUBJECT,
    BODY,
    `<img alt="external test image" src="${IMAGE_URL}">`,
  );
  ({ partitionKey } = await json<{ partitionKey: string }>("GET", "/session"));
});

test("the mail shell has no offline storage bar", async ({ page }) => {
  await page.goto("/mail/inbox");
  await shellReady(page);
  await expect(page.getByText(SUBJECT, { exact: true }).first()).toBeVisible();
  for (const text of [
    "Storage used by this app",
    "Session verified",
    "Storage may be removed",
    "Keep downloads on this device",
  ]) {
    await expect(page.getByText(text, { exact: false })).toHaveCount(0);
  }
});

const refreshTag = "remit-refresh";
const refreshTags = (page: Page) =>
  page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.ready) as ServiceWorkerRegistration & {
      periodicSync: { getTags(): Promise<string[]> };
    };
    return registration.periodicSync.getTags();
  });

const backgroundTest = test.extend<{
  background: { context: BrowserContext; page: Page; dispatch(): Promise<void> };
}>({
  background: async ({ baseURL: origin }, use) => {
    if (!origin) throw new Error("Missing Playwright baseURL");
    const context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      baseURL: origin,
      extraHTTPHeaders: { "x-dev-identity": identity },
    });
    try {
      await offlineYes(context);
      await context.route("**/*", (route) => {
        const request = route.request();
        return request.serviceWorker()
          ? route.continue({ headers: { ...request.headers(), "x-dev-identity": identity } })
          : route.continue();
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Browser.setPermission", {
        permission: { name: "periodic-background-sync" },
        setting: "granted",
        origin,
      });
      const registrationId = new Promise<string>((resolve) => {
        cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
          const registration = registrations.find(({ scopeURL }) => scopeURL === `${origin}/`);
          if (registration) resolve(registration.registrationId);
        });
      });
      await cdp.send("ServiceWorker.enable");
      await page.goto("/downloads");
      await expect.poll(() => refreshTags(page), poll).toContain(refreshTag);
      await shellReady(page);
      await use({
        context,
        page,
        dispatch: async () => {
          await cdp.send("ServiceWorker.dispatchPeriodicSyncEvent", {
            origin,
            registrationId: await registrationId,
            tag: refreshTag,
          });
        },
      });
    } finally {
      await context.close();
    }
  },
});

backgroundTest(
  "one background refresh makes new mail readable offline in Downloads",
  async ({ background: { context, page, dispatch } }) => {
    const unique = crypto.randomUUID();
    const subject = `Background refresh ${unique}`;
    const body = `Downloaded in the background: ${unique}`;
    const id = await syncMessage(subject, body);

    expect(await savedMail(page, id)).toBe(false);
    await dispatch();
    await expect.poll(() => savedMail(page, id), poll).toBe(true);
    await context.setOffline(true);
    await page.goto(`/downloads/${id}`);
    await expect(page.getByRole("heading", { name: subject })).toBeVisible();
    await readBody(page, body);
  },
);

backgroundTest(
  "a background session refusal removes the refresh tag without fetching mail",
  async ({ background: { context, page, dispatch } }) => {
    const requests: string[] = [];
    let requestedWith: string | undefined;
    await context.route("**/api/session", async (route) => {
      const request = route.request();
      if (!request.serviceWorker()) return route.fallback();
      const headers = request.headers();
      requestedWith = headers["x-requested-with"];
      const response = await route.fetch({
        headers: { ...headers, "x-dev-identity": "none" },
        maxRedirects: 0,
      });
      expect(response.status()).toBe(401);
      await route.fulfill({ response });
    });
    const before = await stored(page);
    context.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (
        request.serviceWorker() &&
        (pathname.startsWith("/api/") || pathname.startsWith("/content/"))
      ) {
        requests.push(pathname);
      }
    });
    await dispatch();
    await expect.poll(() => refreshTags(page), poll).not.toContain(refreshTag);
    expect(await stored(page)).toEqual(before);
    expect(requests).toEqual(["/api/session"]);
    expect(requestedWith).toBe("XMLHttpRequest");
  },
);

const imageReady = (page: Page) =>
  expect
    .poll(
      () =>
        page.evaluate(() => {
          const image = document
            .querySelector<HTMLIFrameElement>('iframe[title="Email content"]')
            ?.contentDocument?.querySelector<HTMLImageElement>('img[alt="external test image"]');
          return (
            !!image && image.src.startsWith("blob:") && image.complete && image.naturalWidth === 1
          );
        }),
      poll,
    )
    .toBe(true);

test("a permitted external image uses the POST proxy and reopens offline", async ({
  context,
  page,
}) => {
  const requests: {
    method: string;
    url: string;
    body: string | null;
    contentType: string | undefined;
  }[] = [];
  // Fixture the remote image response; exercise the real renderer, runtime config,
  // partition admission and durable browser storage without an external server.
  await context.route("**/api/image-proxy", async (route) => {
    const request = route.request();
    requests.push({
      method: request.method(),
      url: request.url(),
      body: request.postData(),
      contentType: request.headers()["content-type"],
    });
    await route.fulfill({
      contentType: "image/png",
      headers: { "X-Remit-Partition": partitionKey },
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    });
  });
  const direct: string[] = [];
  context.on("request", (request) => {
    if (request.url() === IMAGE_URL) direct.push(request.url());
  });
  await downloaded(page);
  await page.getByRole("button", { name: "Load once", exact: true }).click();
  await imageReady(page);
  expect(requests).toEqual([
    {
      method: "POST",
      url: `${baseUrl()}/api/image-proxy`,
      body: IMAGE_URL,
      contentType: "text/plain;charset=UTF-8",
    },
  ]);
  await context.setOffline(true);
  await page.reload();
  await readBody(page);
  await page.getByRole("button", { name: "Load once", exact: true }).click();
  await imageReady(page);
  expect(requests).toHaveLength(1);
  expect(direct).toEqual([]);
});

test("a blocked external image sends no proxy request", async ({ context, page }) => {
  const requests: string[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/image-proxy" || request.url() === IMAGE_URL)
      requests.push(request.url());
  });
  await downloaded(page);
  await expect(page.getByRole("button", { name: "Load once", exact: true })).toBeVisible();
  expect(requests).toEqual([]);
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

test("a sign-out that an earlier release left in the browser is asked for once", async ({
  context,
  page,
}) => {
  await context.addCookies([{ name: "remit-signing-out", value: "true", url: baseUrl() }]);
  const posts: string[] = [];
  context.on("request", (request) => {
    if (isSignOut(request, "POST")) posts.push(request.url());
  });

  await page.goto("/mail/inbox", { waitUntil: "commit" });
  // The login Worker ends its session and hands on to Access.
  await page.waitForURL("**/cdn-cgi/access/logout?**");
  expect((await context.cookies()).map(({ name }) => name)).not.toContain("remit-signing-out");

  // Signed in again, the person stays signed in.
  await page.goto("/mail/inbox");
  // The browser is empty, so the app asks this once more.
  await page.getByRole("button", { name: "No", exact: true }).click();
  await expect(page.getByText(SUBJECT, { exact: true }).first()).toBeVisible();
  expect(posts).toHaveLength(1);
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

test("the Chromium install button consumes the browser's PWA prompt", async ({ page }) => {
  await page.goto("/mail/inbox");
  await shellReady(page);
  await page.evaluate(() => {
    const event = new Event("beforeinstallprompt", { cancelable: true });
    Object.assign(event, {
      prompt: async () => {
        document.documentElement.dataset.installPrompted = "true";
      },
      userChoice: Promise.resolve({ outcome: "accepted", platform: "web" }),
    });
    window.dispatchEvent(event);
  });
  const install = page.getByRole("button", { name: "Install app", exact: true });
  await expect(install).toBeVisible();
  await install.click();
  await expect(page.locator("html")).toHaveAttribute("data-install-prompted", "true");
  await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
  await expect(install).toHaveCount(0);
});
