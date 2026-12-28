import { expect, type Page, type Response, test } from "@playwright/test";

const securityPage = "/settings/security?from=mail#security";
const navigate = { "Sec-Fetch-Mode": "navigate" };
let consoleMessages: string[] = [];
const ACCOUNT = {
  accountId: "00000000-0000-0000-0000-000000000000",
  accountConfigId: "pwa",
  username: "reader",
  email: "reader@remit.test",
  authType: "password",
  syncedServices: ["Mail"],
  grantedScopes: [],
  imapHost: "imap.remit.test",
  imapPort: 993,
  imapTls: true,
  imapStartTls: false,
  smtpEnabled: false,
  smtpHost: "",
  smtpPort: 587,
  smtpTls: false,
  smtpStartTls: true,
  smtpUsername: "",
  isActive: true,
  connectionState: "authenticated",
  createdAt: 0,
  updatedAt: 0,
  folderAppointments: [],
  composeLanguages: ["en", "nl"],
};

// Signs the page in with one empty mail account. Ancillary API requests still
// reach the real Worker and must agree with the mocked session and config
// about this tenant's provenance.
const signedIn = async (page: Page, expired = () => false) => {
  const session = await page.request.get("/api/session");
  expect(session.status()).toBe(200);
  const { partitionKey } = (await session.json()) as { partitionKey: string };
  const headers = { "X-Remit-Partition": partitionKey };
  await page.route("**/api/session", (route) =>
    route.fulfill(expired() ? { status: 401, json: {} } : { json: { partitionKey } }),
  );
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: {
        accounts: [ACCOUNT],
        accountConfig: {
          accountConfigId: "pwa",
          userId: "pwa",
          state: "active",
          createdAt: 0,
          updatedAt: 0,
        },
        buildCommit: process.env.E2E_COMMIT,
      },
      headers,
    }),
  );
  await page.route("**/api/accounts/**", (route) =>
    route.fulfill({ json: { items: [] }, headers }),
  );
};

test.beforeEach(async ({ page }) => {
  consoleMessages = [];
  page.on("console", (message) => consoleMessages.push(message.text()));
  await page.goto("/");
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
      timeout: 30_000,
    })
    .toBe(true);
});

test("an active SW serves app navigations from the shell cache", async ({ page }) => {
  const response = await page.goto("/calendar?view=week");
  expect(response?.status()).toBe(200);
  expect(response?.fromServiceWorker()).toBe(true);
  await expect(page.locator("#root")).toHaveCount(1);
});

const expectShellCsp = (csp: string | undefined): void => {
  const directives = (csp ?? "").split(";").map((directive) => directive.trim());
  expect(directives).toContain("frame-ancestors 'none'");
  const scriptSrc = directives.find((directive) => directive.startsWith("script-src "));
  expect(scriptSrc).toBeTruthy();
  expect(scriptSrc).not.toContain("'self'");
};

test("the Worker sends the shell CSP on app routes and keeps other misses 404", async ({
  request,
}) => {
  for (const path of ["/", "/mail/inbox?reauth=1"]) {
    const response = await request.get(path, { headers: navigate });
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/html");
    expectShellCsp(response.headers()["content-security-policy"]);
  }
  const head = await request.head("/mail/inbox", { headers: navigate });
  expect(head.status()).toBe(200);
  expectShellCsp(head.headers()["content-security-policy"]);
  for (const [path, headers] of [
    ["/assets/missing.js", navigate],
    ["/api", navigate],
    ["/content", navigate],
    ["/assets/nope", {}],
    ["/spellcheck/nope/dictionaries/en/index.dic", {}],
  ] as const) {
    const response = await request.get(path, { headers });
    expect(response.status(), path).toBe(404);
    expect(response.headers()["content-type"] ?? "", path).not.toContain("text/html");
    expect(response.headers()["cache-control"], path).toBeUndefined();
  }
});

test("an offline SW navigation keeps the shell CSP and starts the app", async ({
  context,
  page,
  request,
}) => {
  const network = await request.get("/", { headers: navigate });
  const csp = network.headers()["content-security-policy"];
  expectShellCsp(csp);
  await context.setOffline(true);
  const response = await page.goto("/mail/inbox");
  expect(response?.fromServiceWorker()).toBe(true);
  expect(response?.headers()["content-security-policy"]).toBe(csp);
  await expect(page.locator("#root > *").first()).toBeAttached();
  expect(consoleMessages.filter((message) => message.includes("Content Security Policy"))).toEqual(
    [],
  );
});

// The editor paints its marks as highlights, so no element carries them.
const markedWords = (page: Page) =>
  page.evaluate(() =>
    [...(CSS.highlights.get("spell-error") ?? [])].map((range) => (range as Range).toString()),
  );

test("the composer marks misspelled words, and loads a dictionary only then", async ({
  context,
  page,
}) => {
  const dictionaries: string[] = [];
  context.on("request", (request) => {
    const [, tag] = /\/dictionaries\/(.+)\/index\.dic$/.exec(request.url()) ?? [];
    if (tag) dictionaries.push(tag);
  });
  await signedIn(page);
  await page.goto("/mail/inbox");
  const compose = page.getByRole("button", { name: "Compose", exact: true }).first();
  await expect(compose).toBeVisible();
  expect(dictionaries).toEqual([]);

  await compose.click();
  await page.getByTestId("compose-body").click();
  await page.keyboard.type("The meetingg on Thursday goes ahead as we planned it last week.");
  await expect.poll(() => markedWords(page), { timeout: 30_000 }).toEqual(["meetingg"]);
  expect(new Set(dictionaries)).toEqual(new Set(["en"]));

  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("De vergaderingg van donderdag gaat door zoals we hadden afgesproken.");
  await expect.poll(() => markedWords(page), { timeout: 30_000 }).toEqual(["vergaderingg"]);

  expect(
    await page.evaluate(async () => {
      const cached = await Promise.all(
        (await caches.keys()).map(async (name) => (await caches.open(name)).keys()),
      );
      return cached.flat().filter(({ url }) => url.includes("/spellcheck/")).length;
    }),
  ).toBe(0);
  expect(consoleMessages.filter((message) => message.includes("Content Security Policy"))).toEqual(
    [],
  );
});

for (const path of ["/consent", "/device"]) {
  test(`an active SW leaves ${path} with the production server route`, async ({
    page,
    request,
  }) => {
    const server = await request.get(path, { headers: { "Sec-Fetch-Mode": "navigate" } });
    expect(server.status()).toBeLessThan(500);
    expect(await server.text()).not.toContain('<div id="root">');
    const response = await page.goto(path);
    expect(response?.fromServiceWorker()).toBe(false);
    expect(response?.status()).toBe(server.status());
    expect(response?.headers()["x-correlation-id"]).toBeTruthy();
    await expect(page.locator("#root")).toHaveCount(0);
  });
}

test("an active SW leaves missing icon navigations as 404", async ({ page, request }) => {
  const server = await request.get("/icons/missing.png", {
    headers: { "Sec-Fetch-Mode": "navigate" },
  });
  expect(server.status()).toBe(404);
  const response = await page.goto("/icons/missing.png");
  expect(response?.status()).toBe(404);
  expect(response?.fromServiceWorker()).toBe(false);
  expect(response?.headers()["x-correlation-id"]).toBeTruthy();
  expect(response?.headers()["content-type"] ?? "").not.toContain("text/html");
  await expect(page.locator("#root")).toHaveCount(0);
});

test("Access expiry renews through the network with an active SW", async ({ page }) => {
  let expired = false;
  await signedIn(page, () => expired);
  // Access renews silently on the one navigation that reaches it.
  await page.route("**/*reauth=1*", (route) => {
    expired = false;
    return route.continue();
  });
  await page.goto(securityPage);
  const security = page.getByRole("link", {
    name: "Manage two-factor authentication and passkeys",
  });
  await expect(security).toBeVisible();
  expired = true;
  const navigation = page.waitForNavigation();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const response = await navigation;
  expect(response?.fromServiceWorker()).toBe(false);
  expect(new URL(response?.url() ?? "").searchParams.get("reauth")).toBe("1");
  await expect(security).toBeVisible();
  expect(new URL(page.url()).searchParams.has("reauth")).toBe(false);
  expect(new URL(page.url()).searchParams.get("from")).toBe("mail");
  expect(new URL(page.url()).hash).toBe("#security");
});

// Keeps the hop to the login Worker, which is another origin, local.
const loginSignOut = async (page: Page) => {
  const url = `${process.env.E2E_LOGIN_BASE_URL}/sign-out`;
  await page.context().route(url, (route) => route.abort());
  return page.waitForRequest(url);
};

// The app first asks with a GET whether the Worker is there.
const signOutResponse = (page: Page) =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/signout" && response.request().method() === "POST",
  );

const expectSignedOut = async (response: Response) => {
  expect(response.status()).toBe(303);
  expect(await response.headerValue("clear-site-data")).toBe('"cache", "storage"');
  expect(response.fromServiceWorker()).toBe(false);
};

test("a session that a renewal did not bring back signs out", async ({ page }) => {
  await signedIn(page, () => true);
  const login = loginSignOut(page);
  const signedOut = signOutResponse(page);
  const renewal = page.waitForRequest((request) => request.url().includes("reauth=1"));
  await page.goto(securityPage);
  await renewal;
  await expectSignedOut(await signedOut);
  await login;
});

test.describe("first visit", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const answer of ["Yes", "No"]) {
    test(`answering ${answer} opens the app and is remembered`, async ({ page }) => {
      await signedIn(page);
      await page.goto(securityPage);
      const prompt = page.getByRole("dialog", {
        name: "Do you want Remit to make your email available offline?",
      });
      await prompt.getByRole("button", { name: answer, exact: true }).click();
      const security = page.getByRole("link", {
        name: "Manage two-factor authentication and passkeys",
      });
      await expect(security).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => localStorage.getItem("remit:offline")))
        .toBe(answer.toLowerCase());
      await page.reload();
      await expect(security).toBeVisible();
      await expect(prompt).toHaveCount(0);
    });
  }

  test("a session check that the server fails keeps no mail and does not renew", async ({
    page,
  }) => {
    await page.evaluate(() => localStorage.setItem("remit:offline", "yes"));
    await page.route("**/api/session", (route) => route.fulfill({ status: 503, json: {} }));
    await page.goto("/downloads");
    await expect(page.getByText("Session check failed: 503")).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/downloads");
    expect(await page.evaluate(() => sessionStorage.getItem("remit-access-renewal-at"))).toBeNull();
    expect(
      await page.evaluate(async () => ({
        databases: (await indexedDB.databases()).map(({ name }) => name),
        mail: (await caches.keys()).filter((name) => name.startsWith("remit-content-")),
      })),
    ).toEqual({ databases: [], mail: [] });
  });
});

test("sign-out wipes the HTTP cache and hands on to the login Worker", async ({ page }) => {
  await signedIn(page);
  const login = loginSignOut(page);
  await page.goto("/mail/inbox");
  await page.getByRole("button", { name: "Account", exact: true }).click();
  const signedOut = signOutResponse(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expectSignedOut(await signedOut);
  await login;
});
