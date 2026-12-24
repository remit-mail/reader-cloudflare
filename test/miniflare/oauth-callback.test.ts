import { AccountService } from "@remit/domain-enums";
import type { ListedProvider } from "@remit/mail-oauth-service";
import { afterEach, expect, it, vi } from "vitest";
import { apiConfig } from "../../src/api/config";
import { oauthCallbackPath } from "../../src/api/paths";
import { ORIGIN, personAt, workerWith } from "../fixtures/sign-in";

const { Mail, Calendar } = AccountService;
const server = { host: "mail.example.test", port: 993, tls: true, startTls: false };

const listed: ListedProvider = {
  client: {
    clientId: "example-client",
    clientSecret: "example-secret",
    redirectUri: `${ORIGIN}${oauthCallbackPath("example")}`,
    services: [Mail, Calendar],
  },
  provider: {
    key: "example",
    name: "Example",
    outsideClassificationNeedsConsent: false,
    signIn: {
      authorizationUrl: ({ state }) => `https://example.test/authorize?state=${state}`,
      redeem: async (_code, services) => ({
        providerAccountId: "example-person",
        email: "person@example.test",
        refreshToken: "a-refresh-token",
        grantedScopes: [...services],
      }),
      servicesGranted: (scopes) => [Mail, Calendar].filter((service) => scopes.includes(service)),
      refresh: async () => {
        throw new Error("nothing here uses the token");
      },
      sameMailbox: (a, b) => a === b,
    },
    mail: {
      imap: server,
      smtp: { ...server, port: 465 },
      imapHosts: [server.host],
      savesSentCopy: false,
      emptiedByServer: [],
    },
  },
};
const send = workerWith();

const callback = (state: string, cookie: string): Promise<Response> => {
  const query = new URLSearchParams({ code: "a-code", state });
  // The browser comes back from the provider without the person's Access session.
  return send(
    new Request(`${ORIGIN}${oauthCallbackPath("example")}?${query}`, { headers: { cookie } }),
  );
};

const landingOf = async (response: Response): Promise<URL> => {
  expect(response.status, await response.clone().text()).toBe(302);
  return new URL(response.headers.get("location") ?? "");
};

afterEach(() => vi.restoreAllMocks());

it("takes a sign-in with any listed provider back to the person who started it, and refuses a forged one", async () => {
  vi.spyOn(apiConfig, "providers").mockResolvedValue([listed]);
  const email = "any-provider@remit.test";
  const person = await personAt(email);
  const body = JSON.stringify({ services: [Mail, Calendar] });
  const started = await send(
    new Request(`${ORIGIN}/api/accounts/oauth/example/start`, {
      method: "POST",
      headers: {
        "x-dev-identity": email,
        origin: ORIGIN,
        "content-type": "application/json",
        "content-length": String(body.length),
      },
      body,
    }),
  );
  expect(started.status, await started.clone().text()).toBe(200);
  const { authorizationUrl } = await started.json<{ authorizationUrl: string }>();

  const [cookie = ""] = (started.headers.get("set-cookie") ?? "").split(";");

  const state = new URL(authorizationUrl).searchParams.get("state") ?? "";

  const [payload] = state.split(".");
  const forged = await landingOf(await callback(`${payload}.${"A".repeat(43)}`, cookie));
  expect(forged.searchParams.get("oauthError")).toBe("invalid_state");

  const finished = await callback(state, cookie);
  const landing = await landingOf(finished);
  expect(finished.headers.get("set-cookie")).toMatch(
    `${cookie.split("=")[0]}=1; Path=/; Max-Age=0`,
  );

  const again = await callback(state, "");
  expect(again.status).toBe(400);
  expect(await again.text()).toContain("connect the mailbox again");

  const accounts = await person.inObject(({ mail }) =>
    mail.account.listAllByAccountConfig(person.accountConfigId),
  );
  expect(accounts).toMatchObject([
    {
      accountId: landing.searchParams.get("connected"),
      authType: "oauth",
      provider: "example",
      providerAccountId: "example-person",
      syncedServices: [Mail, Calendar],
    },
  ]);
});
