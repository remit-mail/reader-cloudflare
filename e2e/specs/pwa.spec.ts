import { expect, type Page, test } from "@playwright/test";

const RENEWAL_KEY = "remit-access-renewal-at";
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

test.beforeEach(async ({ context, page }) => {
  consoleMessages = [];
  page.on("console", (message) => consoleMessages.push(message.text()));
  // Keep the expired-session screen stable while installing the real shell SW.
  // A renewal's return keeps the guard the app itself wrote.
  await context.addInitScript(() => {
    if (new URL(location.href).searchParams.get("reauth") === "1") return;
    sessionStorage.setItem("remit-access-renewal-at", String(Date.now()));
  });
  await context.route("**/api/session", (route) => route.fulfill({ status: 401, json: {} }));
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
  ] as const) {
    const response = await request.get(path, { headers });
    expect(response.status(), path).toBe(404);
    expect(response.headers()["content-type"] ?? "", path).not.toContain("text/html");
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

for (const path of ["/consent", "/device", "/apps"]) {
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
  await page.goto(securityPage);
  const security = page.getByRole("link", {
    name: "Manage two-factor authentication and passkeys",
  });
  await expect(security).toBeVisible();
  expired = true;
  const navigation = page.waitForNavigation();
  await page.evaluate((key) => {
    sessionStorage.removeItem(key);
    window.dispatchEvent(new Event("online"));
  }, RENEWAL_KEY);
  const response = await navigation;
  expect(response?.fromServiceWorker()).toBe(false);
  expect(new URL(response?.url() ?? "").searchParams.get("reauth")).toBe("1");
  // The renewal guard holds, so the remembered session settles signed out.
  const signIn = page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Sign in", exact: true });
  await expect(signIn).toBeVisible();
  expect(new URL(page.url()).searchParams.has("reauth")).toBe(false);
  expect(new URL(page.url()).searchParams.get("from")).toBe("mail");
  expect(new URL(page.url()).hash).toBe("#security");
  const signOutRequests: string[] = [];
  const renewals: string[] = [];
  page.context().on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/signout") signOutRequests.push(request.url());
    if (request.isNavigationRequest() && url.searchParams.get("reauth") === "1") {
      renewals.push(request.url());
    }
  });
  const renewal = page.waitForNavigation();
  await signIn.click();
  const renewed = await renewal;
  expect(renewed?.fromServiceWorker()).toBe(false);
  const renewedUrl = new URL(renewed?.url() ?? "");
  expect(renewedUrl.pathname).toBe("/settings/security");
  expect(renewedUrl.searchParams.get("reauth")).toBe("1");
  expect(renewedUrl.searchParams.get("from")).toBe("mail");
  await expect(signIn).toBeVisible();
  expect(renewals).toHaveLength(1);
  expect(signOutRequests).toEqual([]);
  expired = false;
  await page.reload();
  await expect(security).toBeVisible();
  expect(new URL(page.url()).searchParams.has("reauth")).toBe(false);
  expect(new URL(page.url()).searchParams.get("from")).toBe("mail");
  expect(new URL(page.url()).hash).toBe("#security");
});

test("Sign in again reaches the network with an active SW", async ({ page }) => {
  await page.goto(securityPage);
  const signIn = page.getByRole("link", { name: "Sign in again", exact: true });
  await expect(signIn).toHaveAttribute("href", "/settings/security?from=mail&reauth=1#security");
  const navigation = page.waitForNavigation();
  await signIn.click();
  const response = await navigation;
  expect(response?.fromServiceWorker()).toBe(false);
  expect(new URL(response?.url() ?? "").searchParams.get("reauth")).toBe("1");
});

test("session verification rejects a server failure without authenticating", async ({ page }) => {
  await page.route("**/api/session", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  await page.goto("/downloads");
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /^Session verified$/ })).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has("reauth")).toBe(false);
  expect(
    await page.evaluate(async () =>
      (await caches.keys()).some((name) => name.startsWith("remit-content-")),
    ),
  ).toBe(false);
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
});

test("the Security settings Sign out runs the shared sign-out", async ({ context, page }) => {
  await signedIn(page);
  await context.route("http://127.0.0.1:8791/sign-out", (route) => route.abort());
  const login = page.waitForRequest("http://127.0.0.1:8791/sign-out");
  await page.goto(securityPage);
  const signedOut = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/signout",
  );
  await page.getByRole("main").getByRole("button", { name: "Sign out", exact: true }).click();
  expect((await signedOut).status()).toBe(303);
  await login;
  await page.goto(securityPage);
  expect(await page.evaluate(() => localStorage.getItem("remit-signed-out-at"))).not.toBeNull();
});

test("sign-out wipes the HTTP cache and hands on to the login Worker", async ({
  context,
  page,
}) => {
  await signedIn(page);
  // The login Worker is another origin; keep the hop local.
  await context.route("http://127.0.0.1:8791/sign-out", (route) => route.abort());
  const login = page.waitForRequest("http://127.0.0.1:8791/sign-out");
  await page.goto("/mail/brief");
  await page.getByRole("button", { name: "Account", exact: true }).click();
  const signedOut = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/signout",
  );
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  const response = await signedOut;
  expect(response.status()).toBe(303);
  expect(await response.headerValue("clear-site-data")).toBe('"cache"');
  expect(response.fromServiceWorker()).toBe(false);
  await login;
});

const EXPIRY_REPORT_KEY = "remit-access-expiry-report";
const accessNotice = "Your Cloudflare Access session has ended.";

const clientErrors = async (page: Page): Promise<unknown[]> => {
  const reports: unknown[] = [];
  await page.route("**/api/client-errors", (route) => {
    reports.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  return reports;
};

const heldSession = async (page: Page) => {
  let answer: (status: 200 | 401) => void = () => {};
  const answered = new Promise<200 | 401>((resolve) => {
    answer = resolve;
  });
  const session = await page.request.get("/api/session");
  const { partitionKey } = (await session.json()) as { partitionKey: string };
  await page.route("**/api/session", async (route) =>
    (await answered) === 200
      ? route.fulfill({ json: { partitionKey } })
      : route.fulfill({ status: 401, json: {} }),
  );
  return answer;
};

const settled = (page: Page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50))),
  );

test("a lapsed session reports its expiry once, after renewal, with its original time", async ({
  page,
}) => {
  let expired = false;
  await signedIn(page, () => expired);
  const reports = await clientErrors(page);
  page.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      new URL(request.url()).searchParams.get("reauth") === "1"
    ) {
      expired = false;
    }
  });
  await page.goto(securityPage);
  const security = page.getByRole("link", {
    name: "Manage two-factor authentication and passkeys",
  });
  await expect(security).toBeVisible();
  expired = true;
  const lapsedAt = Date.now();
  const navigation = page.waitForNavigation();
  await page.evaluate((key) => {
    sessionStorage.removeItem(key);
    window.dispatchEvent(new Event("online"));
  }, RENEWAL_KEY);
  await navigation;
  await expect.poll(() => reports.length).toBe(1);
  const report = reports[0] as { kind: string; status: number; clientTime: string };
  expect(report.kind).toBe("signedOut");
  expect(report.status).toBe(401);
  expect(Date.parse(report.clientTime)).toBeGreaterThanOrEqual(lapsedAt - 1_000);
  expect(Date.parse(report.clientTime)).toBeLessThan(Date.now());
  await page.reload();
  await expect(security).toBeVisible();
  await settled(page);
  expect(reports).toHaveLength(1);
});

test.describe("choice No", () => {
  test.use({
    storageState: {
      cookies: [],
      origins: [
        {
          origin: process.env.E2E_BASE_URL ?? "",
          localStorage: [{ name: "remit:offline", value: "no" }],
        },
      ],
    },
  });

  const syncWrites = (page: Page): string[] => {
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/sync")) {
        writes.push(request.url());
      }
    });
    return writes;
  };

  test("reads go before the session check and writes wait for it", async ({ page }) => {
    await signedIn(page);
    const answer = await heldSession(page);
    const writes = syncWrites(page);
    await page.goto("/mail/brief");
    await expect(page.getByRole("main")).toBeVisible();
    await settled(page);
    expect(writes).toEqual([]);
    answer(200);
    await expect.poll(() => writes.length).toBeGreaterThan(0);
  });

  test("a refused check renews through the shared gate without a notice", async ({ page }) => {
    await signedIn(page);
    const answer = await heldSession(page);
    const writes = syncWrites(page);
    await page.route("**/api/accounts/*/sync", (route) => route.fulfill({ status: 401, json: {} }));
    await page.goto("/mail/brief");
    await expect(page.getByRole("main")).toBeVisible();
    await page.evaluate(
      ({ key, notice }) => {
        sessionStorage.removeItem(key);
        new MutationObserver(() => {
          const shown =
            (document.body.textContent ?? "").includes(notice) ||
            document.querySelector('[role="alertdialog"]') !== null;
          if (shown) sessionStorage.setItem("notice-seen", "1");
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
      },
      { key: RENEWAL_KEY, notice: accessNotice },
    );
    const navigation = page.waitForNavigation();
    answer(401);
    const response = await navigation;
    expect(writes.length).toBeGreaterThan(0);
    expect(response?.fromServiceWorker()).toBe(false);
    expect(new URL(response?.url() ?? "").searchParams.get("reauth")).toBe("1");
    expect(await page.evaluate(() => sessionStorage.getItem("notice-seen"))).toBeNull();
  });

  test("a refusal waits for a scheduled draft save before it renews", async ({ page }) => {
    await signedIn(page);
    const answer = await heldSession(page);
    const events: string[] = [];
    await page.route("**/api/outbox**", (route) => {
      if (route.request().method() !== "GET") events.push("save");
      return route.fulfill({ status: 401, json: {} });
    });
    page.on("request", (request) => {
      if (
        request.isNavigationRequest() &&
        new URL(request.url()).searchParams.get("reauth") === "1"
      ) {
        events.push("renewal");
      }
    });
    await page.goto("/mail/brief/compose");
    await page.evaluate((key) => sessionStorage.removeItem(key), RENEWAL_KEY);
    const recipients = page.getByPlaceholder("Recipients");
    await recipients.fill("someone@remit.test");
    await recipients.press("Enter");
    await page.getByPlaceholder("Subject").fill("Kept through renewal");
    const navigation = page.waitForNavigation();
    answer(401);
    await navigation;
    expect(events[0]).toBe("save");
    expect(events.filter((event) => event === "renewal")).toHaveLength(1);
  });

  const returnWith = async (
    page: Page,
    options: {
      partition: "same" | "other";
      signedOutAfter?: boolean;
      reauth?: boolean;
    },
  ) => {
    const session = await page.request.get("/api/session");
    const { partitionKey } = (await session.json()) as { partitionKey: string };
    await signedIn(page);
    const reports = await clientErrors(page);
    await page.goto("/");
    const clientTime = new Date(Date.now() - 60_000).toISOString();
    await page.evaluate(
      ({ key, report, signedOutAfter }) => {
        sessionStorage.setItem(key, JSON.stringify(report));
        if (signedOutAfter) localStorage.setItem("remit-signed-out-at", String(Date.now()));
      },
      {
        key: EXPIRY_REPORT_KEY,
        report: {
          clientTime,
          partition: options.partition === "same" ? partitionKey : `${partitionKey}-other`,
        },
        signedOutAfter: options.signedOutAfter ?? false,
      },
    );
    const answered = page.waitForResponse((response) => response.url().endsWith("/api/session"));
    await page.goto(
      options.reauth === false ? securityPage : "/settings/security?from=mail&reauth=1#security",
    );
    await answered;
    await settled(page);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), EXPIRY_REPORT_KEY)).toBeNull();
    return { reports, clientTime };
  };

  test("the renewal return document reports the kept expiry in its partition", async ({ page }) => {
    const { reports, clientTime } = await returnWith(page, { partition: "same" });
    await expect.poll(() => reports.length).toBe(1);
    expect(reports[0]).toMatchObject({ kind: "signedOut", status: 401, clientTime });
  });

  test("a kept expiry from another partition is dropped", async ({ page }) => {
    const { reports } = await returnWith(page, { partition: "other" });
    expect(reports).toHaveLength(0);
  });

  test("a sign-out in any tab after the expiry drops its report", async ({ page }) => {
    const { reports } = await returnWith(page, { partition: "same", signedOutAfter: true });
    expect(reports).toHaveLength(0);
  });

  test("a document that is not a renewal return drops the kept expiry", async ({ page }) => {
    const { reports } = await returnWith(page, { partition: "same", reauth: false });
    expect(reports).toHaveLength(0);
  });
});
