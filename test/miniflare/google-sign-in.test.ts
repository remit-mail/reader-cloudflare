import { env as testEnv, withEnv } from "cloudflare:workers";
import { offeredServices } from "@remit/mail-oauth-service";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiConfig } from "../../src/api/config";
import { sealSecret } from "../../src/crypto/envelope";
import { openAppDb } from "../../src/db/client";
import { signInClients } from "../../src/db/schema";
import type { MailEnv } from "../../src/env";
import { googleClient } from "../../src/google-sign-in";
import { installRemitLogger } from "../../src/log";

const secretOf = (value: string): SecretsStoreSecret => ({ get: async () => value });

const { DB, MASTER_KEY } = testEnv as unknown as { DB: D1Database; MASTER_KEY: string };
const env = { DB, MASTER_KEY: secretOf(MASTER_KEY) } as unknown as MailEnv;
const on = { ...env, GOOGLE_OAUTH_SERVICES: "Calendar" };

const REDIRECT = "https://remit.test/callback";
const IN_STORE = { clientId: "store.apps.googleusercontent.com", clientSecret: "store-secret" };
const IN_DATABASE = { clientId: "old.apps.googleusercontent.com", clientSecret: "old-secret" };
const bound = ({ clientId, clientSecret }: typeof IN_STORE): MailEnv => ({
  ...on,
  GOOGLE_OAUTH_CLIENT_ID: secretOf(clientId),
  GOOGLE_OAUTH_CLIENT_SECRET: secretOf(clientSecret),
});

const clientWith = (of: MailEnv) => googleClient(of, REDIRECT)();

const storeInDatabase = async () => {
  const { sealed, iv, keyVersion } = await sealSecret(
    env,
    "sign_in_client:google",
    IN_DATABASE.clientSecret,
  );
  await openAppDb(DB)
    .insert(signInClients)
    .values({
      provider: "google",
      clientId: IN_DATABASE.clientId,
      clientSecretSealed: sealed,
      iv,
      keyVersion,
      services: ["Calendar", "Mail"],
      version: 1,
      updatedAt: 0,
      updatedBy: "operator@remit.test",
    });
};

const logged = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
const lines = () => JSON.stringify(logged.map((spy) => spy.mock.calls));
const unreadable = () =>
  logged
    .flatMap((spy) => spy.mock.calls.map(([line]) => JSON.parse(line)))
    .filter(({ alert }) => alert === "sign_in_client_unreadable")
    .map(({ provider, error }) => ({ provider, error }));
const refusing = (value: string) => ({
  get: async () => {
    throw new Error(`no answer for ${value}`);
  },
});

beforeEach(async () => {
  installRemitLogger();
  for (const spy of logged) spy.mockClear();
  await openAppDb(DB).delete(signInClients);
});

afterEach(() => {
  for (const { clientId, clientSecret } of [IN_STORE, IN_DATABASE]) {
    expect(lines()).not.toContain(clientId);
    expect(lines()).not.toContain(clientSecret);
  }
});

it("shows Google's button only on a stage that has the setting", async () => {
  const offered = (of: MailEnv) =>
    withEnv(of, async () => {
      const listed = await apiConfig.providers();
      const google = listed.find(({ provider }) => provider.key === "google");
      return google && offeredServices(google);
    });
  const { GOOGLE_OAUTH_SERVICES: _off, ...off } = bound(IN_STORE);
  expect(await offered(off)).toEqual([]);
  expect(await offered(bound(IN_STORE))).toEqual(["Calendar"]);
});

it("offers what the setting says", async () => {
  const both = { ...bound(IN_STORE), GOOGLE_OAUTH_SERVICES: "Calendar,Mail" };
  expect(await clientWith(both)).toEqual({
    ...IN_STORE,
    redirectUri: REDIRECT,
    services: ["Calendar", "Mail"],
  });
});

it.each([
  [
    "the id and the secret are in each other's place",
    IN_STORE.clientSecret,
    IN_STORE.clientId,
    "GOOGLE_OAUTH_CLIENT_ID is not a Google client ID",
  ],
  [
    "the id is in both places",
    IN_STORE.clientId,
    IN_STORE.clientId,
    "GOOGLE_OAUTH_CLIENT_SECRET is not a Google client secret",
  ],
])("takes away the button when %s", async (_what, clientId, clientSecret, reason) => {
  expect(await clientWith(bound({ clientId, clientSecret }))).toBeUndefined();
  expect(unreadable()).toEqual([{ provider: "google", error: { reason } }]);
});

it("says that the Secrets Store can't be read, for each provider", async () => {
  const broken = {
    ...bound(IN_STORE),
    GOOGLE_OAUTH_CLIENT_SECRET: refusing(IN_STORE.clientSecret),
    MSOAUTH_CLIENT_ID: IN_STORE.clientId,
    MSOAUTH_CLIENT_SECRET: refusing(IN_STORE.clientSecret),
  };
  const error = { reason: "the Secrets Store can't be read", errorKind: "unknown" };
  expect(await clientWith(broken)).toBeUndefined();
  expect(unreadable()).toEqual([{ provider: "google", error }]);
  await withEnv(broken, () => apiConfig.providers());
  expect(unreadable()).toContainEqual({ provider: "microsoft", error });
});

it("says that the database can't be read", async () => {
  const broken = {
    ...on,
    get DB(): D1Database {
      throw new Error(`D1_ERROR: no answer for ${IN_DATABASE.clientId}`);
    },
  };
  expect(await clientWith(broken)).toBeUndefined();
  expect(unreadable()).toEqual([
    { provider: "google", error: { reason: "the database can't be read", errorKind: "storage" } },
  ]);
});

it("keeps a client that was stored earlier working until the Secrets Store has one", async () => {
  expect(await clientWith(on)).toBeUndefined();
  expect(unreadable()).toEqual([
    { provider: "google", error: { reason: "this deployment has no Google client" } },
  ]);
  await storeInDatabase();
  expect(await clientWith(env)).toBeUndefined();
  expect(await clientWith(on)).toMatchObject({ ...IN_DATABASE, services: ["Calendar"] });
  expect(await clientWith(bound(IN_STORE))).toMatchObject(IN_STORE);
});

it("shows no button when the stored client can't be opened", async () => {
  await storeInDatabase();
  const otherKey = { ...on, MASTER_KEY: secretOf(btoa("k".repeat(32))) };
  expect(await clientWith(otherKey)).toBeUndefined();
  expect(unreadable()).toEqual([
    {
      provider: "google",
      error: { reason: "the stored client can't be decrypted", errorKind: "credential" },
    },
  ]);
});

it("keeps the stored client while the database doesn't answer", async () => {
  await storeInDatabase();
  let answers = true;
  const read = googleClient(
    {
      ...on,
      get DB() {
        if (!answers) throw new Error("D1 unavailable");
        return DB;
      },
    },
    REDIRECT,
  );
  expect(await read()).toMatchObject(IN_DATABASE);
  answers = false;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  expect(await read()).toMatchObject(IN_DATABASE);
  clock.mockRestore();
});
