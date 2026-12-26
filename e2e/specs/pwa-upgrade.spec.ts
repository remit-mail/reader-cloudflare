import { type BrowserContext, expect, test } from "@playwright/test";
import type { RemitImapSidebarFolderRow } from "@remit/api-http-client";

const partitionKey = "upgrade-tenant";
const subject = "Mail across an app upgrade";
const body = "This body must load without signing out.";
const email = "upgrade@remit.test";
const row = {
  accountConfigId: partitionKey,
  accountId: "account1",
  mailboxId: "inbox1",
  threadId: "thread1",
  threadMessageId: "tm1",
  messageId: "message1",
  subject,
  fromName: "Sender",
  fromEmail: "sender@remit.test",
  sentDate: Date.now(),
  snippet: body,
  category: "personal",
  isRead: true,
  hasAttachment: false,
  star: "yellow",
  hasStars: true,
  isDeleted: false,
  status: "active",
  syncStatus: "synced",
  abandonedMutation: "none",
  senderTrust: "unknown",
  muted: false,
  spamVerdict: { state: "NotChecked" },
  spamCleared: false,
};

const folder: RemitImapSidebarFolderRow = {
  kind: "Folder",
  accountId: row.accountId,
  mailboxId: row.mailboxId,
  namespaceType: "personal",
  namespacePrefix: "",
  hierarchyDelimiter: "/",
  fullPath: "INBOX",
  messageCount: 1,
  unseenCount: 0,
  deletedCount: 0,
  lastSyncUid: 1,
  highWaterMarkUid: 1,
  lastMessageSyncAt: row.sentDate,
  syncStatus: "synced",
  syncFailureReason: "",
  statusRefused: false,
  createdAt: row.sentDate,
  updatedAt: row.sentDate,
};

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async () => {
  if (process.env.E2E_UPGRADE_CONTROL) await control("baseline");
});

type Fixtures = {
  expired: boolean;
  renewals: number;
  configs: number;
  bodies: number;
  buildCommit: string | undefined;
};

const control = async (target: "baseline" | "upgrade") => {
  // biome-ignore lint/style/noNonNullAssertion: callers skip unless e2e:upgrade runs them.
  const url = new URL(process.env.E2E_UPGRADE_CONTROL!);
  if (target === "baseline") url.pathname = "/__e2e/baseline";
  const switched = await fetch(url, { method: "POST" });
  expect(switched.ok).toBe(true);
};

// Only Access and mail responses are fixtures; no browser storage or runtime
// methods are mocked.
const serveFixtures = async (context: BrowserContext, state: Fixtures) => {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.isNavigationRequest() && url.searchParams.get("reauth") === "1") {
      state.renewals++;
      state.expired = false; // Access silently renews from the existing login session.
      return route.continue();
    }
    const headers = { "X-Remit-Partition": partitionKey };
    const json = (value: unknown) => route.fulfill({ json: value, headers });
    if (url.pathname === "/api/session") {
      return state.expired
        ? route.fulfill({ status: 302, headers: { location: "https://access.remit.test/login" } })
        : json({ partitionKey });
    }
    if (url.pathname === "/api/config") {
      state.configs++;
      return json({
        accounts: [
          {
            accountConfigId: partitionKey,
            accountId: row.accountId,
            email,
            username: email,
            syncedServices: ["Mail"],
            grantedScopes: [],
            isActive: true,
            connectionState: "authenticated",
            folderAppointments: [{ role: "Inbox", source: "Detected", mailboxId: row.mailboxId }],
            lastSyncAt: Date.now(),
          },
        ],
        accountConfig: { accountConfigId: partitionKey, userId: "user1", state: "active" },
        buildCommit: state.buildCommit,
      });
    }
    // Builds before @remit/web-client 0.0.380 list folders per account.
    if (url.pathname === "/api/sidebar" || url.pathname.endsWith("/mailboxes"))
      return json({ items: [folder] });
    if (url.pathname === "/api/messages/message1")
      return json({
        message: { ...row, uid: 1, internalDate: row.sentDate },
        envelope: { subject, from: [], to: [], cc: [], bcc: [], replyTo: [] },
        flags: ["\\Seen"],
        references: [],
        bodyParts: [
          {
            bodyPartId: "part1",
            partPath: "1",
            mediaType: "TEXT",
            mediaSubtype: "HTML",
            isMultipart: false,
            sizeOctets: body.length,
            contentUrl: `${url.origin}/content/upgrade/body`,
          },
        ],
      });
    if (url.pathname.startsWith("/content/")) {
      state.bodies++;
      return route.fulfill({ body: `<p>${body}</p>`, contentType: "text/html", headers });
    }
    if (url.pathname === "/api/system/update") return json({ state: "idle" });
    if (url.pathname.startsWith("/api/")) {
      return json({ items: url.pathname.includes("threads") ? [row] : [], total: 0 });
    }
    return route.continue();
  });
};

// Real built shell, packaged SW, IndexedDB and Cache Storage.
test("remembered mail renews expired Access on reload without signing out", async ({
  context,
  page,
}) => {
  const state: Fixtures = {
    expired: false,
    renewals: 0,
    configs: 0,
    bodies: 0,
    buildCommit: process.env.E2E_UPGRADE_FROM_COMMIT ?? process.env.E2E_COMMIT,
  };
  await serveFixtures(context, state);

  await page.goto("/mail/flagged");
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(subject, { exact: true }).first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 30_000 })
    .toBe(true);
  // The worker stores a list that it served, so only a page it controls has one.
  // Deliberately do not open the mail: this is the existing-user profile that
  // exposed the regression.
  await page.reload();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const request = indexedDB.open("remit-offline");
        const db = await new Promise<IDBDatabase>((resolve) => {
          request.onsuccess = () => resolve(request.result);
        });
        try {
          return await new Promise<boolean>((resolve) => {
            const read = db.transaction("data").objectStore("data").getAll();
            read.onsuccess = () => resolve(JSON.stringify(read.result).includes("thread1"));
          });
        } finally {
          db.close();
        }
      }),
    )
    .toBe(true);
  const cachedShell = await page.reload();
  expect(cachedShell?.fromServiceWorker()).toBe(true);
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  expect(state.renewals).toBe(0);
  expect(state.bodies).toBe(0);
  const priorConfigs = state.configs;
  state.expired = true;
  if (process.env.E2E_UPGRADE_CONTROL) {
    // The upgrade runner switches the real Worker behind this same origin.
    state.buildCommit = process.env.E2E_COMMIT;
    await control("upgrade");
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update());
  } else {
    // SW navigation keeps serving the signed-in shell after Access expires.
    await page.reload();
  }
  await expect.poll(() => state.renewals, { timeout: 30_000 }).toBe(1);
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  expect(state.configs).toBeGreaterThan(priorConfigs);
  await page.goto("/downloads/message1");
  await expect(page.frameLocator('iframe[title="Email content"]').getByText(body)).toBeVisible();
  expect(state.bodies).toBeGreaterThan(0);
});

// A reauth=1 navigation bypasses the SW, so the document is the server's build
// while the old worker still controls the page until its update lands.
test("a reauth landing on a newer build than the active worker settles", async ({
  context,
  page,
}) => {
  test.skip(!process.env.E2E_UPGRADE_CONTROL, "needs two builds: npm run e2e:upgrade");
  const state: Fixtures = {
    expired: false,
    renewals: 0,
    configs: 0,
    bodies: 0,
    buildCommit: process.env.E2E_UPGRADE_FROM_COMMIT,
  };
  await serveFixtures(context, state);
  // Hold the old worker in control, as a pending or failed update does.
  let upgraded = false;
  await context.route("**/sw.js", (route) =>
    upgraded ? route.fulfill({ status: 503 }) : route.continue(),
  );
  await page.goto("/mail/flagged");
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 30_000 })
    .toBe(true);
  upgraded = true;
  state.buildCommit = process.env.E2E_COMMIT;
  await control("upgrade");
  const response = await page.goto("/mail/flagged?reauth=1");
  expect(response?.fromServiceWorker()).toBe(false);
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
  await page.waitForTimeout(5_000);
  expect(state.renewals).toBe(1);
  expect(new URL(page.url()).searchParams.has("reauth")).toBe(false);
  await expect(page.getByText(email, { exact: true }).first()).toBeVisible();
});
