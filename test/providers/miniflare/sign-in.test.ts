import { withEnv } from "cloudflare:workers";
import { offeredServices } from "@remit/mail-oauth-service";
import { beforeEach, expect, it, vi } from "vitest";
import { apiConfig } from "../../../src/api/config";
import { installRemitLogger } from "../../../src/log";

const inStore = (value: string): SecretsStoreSecret => ({ get: async () => value });

const GOOGLE = { id: "store.apps.googleusercontent.com", secret: "google-secret" };
const MICROSOFT = { id: "microsoft-client", secret: "microsoft-secret" };
const settings = {
  PUBLIC_ORIGIN: "https://remit.test",
  MSOAUTH_SERVICES: "Mail",
  MSOAUTH_CLIENT_ID: inStore(MICROSOFT.id),
  MSOAUTH_CLIENT_SECRET: inStore(MICROSOFT.secret),
  GOOGLE_OAUTH_SERVICES: "Calendar,Mail",
  GOOGLE_OAUTH_CLIENT_ID: inStore(GOOGLE.id),
  GOOGLE_OAUTH_CLIENT_SECRET: inStore(GOOGLE.secret),
};

const offeredWith = (bound: object) =>
  withEnv(bound, async () =>
    (await apiConfig.providers()).map((listed) => [
      listed.client?.redirectUri,
      offeredServices(listed),
    ]),
  );

const logged = vi.spyOn(console, "error").mockImplementation(() => {});

beforeEach(() => {
  installRemitLogger();
  logged.mockClear();
});

it("offers what the settings of the deploy say, at the addresses the clients know", async () => {
  expect(await offeredWith(settings)).toEqual([
    ["https://remit.test/api/accounts/oauth/microsoft/callback", ["Mail"]],
    ["https://remit.test/api/accounts/oauth/google/callback", ["Mail", "Calendar"]],
  ]);
  expect(logged).not.toHaveBeenCalled();
});

it.each([
  [
    "the id and the secret are in each other's place",
    {
      GOOGLE_OAUTH_CLIENT_ID: inStore(GOOGLE.secret),
      GOOGLE_OAUTH_CLIENT_SECRET: inStore(GOOGLE.id),
    },
    "The id is not a Google client ID",
  ],
  [
    "the Secrets Store doesn't answer",
    { GOOGLE_OAUTH_CLIENT_SECRET: { get: () => Promise.reject(new Error("no answer")) } },
    "no answer",
  ],
])("takes away only Google's button and logs why when %s", async (_what, wrong, error) => {
  expect(await offeredWith({ ...settings, ...wrong })).toEqual([
    ["https://remit.test/api/accounts/oauth/microsoft/callback", ["Mail"]],
    [undefined, []],
  ]);

  const lines = logged.mock.calls.map(([line]) => String(line));
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { alert: "sign_in_client_unreadable", provider: "google", error },
  ]);
  expect(lines.join()).not.toContain(GOOGLE.id);
  expect(lines.join()).not.toContain(GOOGLE.secret);
});
