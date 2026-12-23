import { env as testEnv } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { person } from "../fixtures/mailbox-owner";
import { remember } from "../fixtures/point-in-time";

const TEAM = "team.example.com";
const AGENT = "agent.access";
const RESTORE = "/api/dev/mail-restore";
const COUNT = "/api/dev/removed-mailbox-count";

const base = testEnv as unknown as Env;
const devEnv = {
  DB: base.DB,
  MAIL: base.MAIL,
  TENANT_MAIL: base.TENANT_MAIL,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: "app",
  AGENT_TENANT: AGENT,
  DEV_MAINTENANCE: "on",
} as unknown as Env;

const { DEV_MAINTENANCE: _, ...prodEnv } = devEnv;

const keys = (await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const encoded = (value: unknown): string =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

const accessToken = async (who: Record<string, string>): Promise<string> => {
  const claims = {
    iss: `https://${TEAM}`,
    aud: ["app"],
    exp: Math.floor(Date.now() / 1000) + 60,
    ...who,
  };
  const signed = `${encoded({ alg: "RS256", kid: "key" })}.${encoded(claims)}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${base64Url(new Uint8Array(signature))}`;
};

const post = async (env: unknown, path: string, token?: string, body?: unknown) => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ keys: [{ ...jwk, kid: "key", alg: "RS256", use: "sig" }] }),
  );
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: token === undefined ? {} : { "cf-access-jwt-assertion": token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env as Env,
  );
};

afterEach(() => {
  vi.restoreAllMocks();
});

const agent = () => accessToken({ sub: "", common_name: AGENT });

it("lets nobody but the agent token on dev restore or count", async () => {
  const others = [
    [undefined, 401],
    [await accessToken({ sub: "person", email: "operator@remit.test" }), 401],
    [await accessToken({ sub: "", common_name: "another.access" }), 403],
  ] as const;
  for (const path of [RESTORE, COUNT]) {
    for (const [token, status] of others) {
      expect((await post(devEnv, path, token, {})).status).toBe(status);
    }
    expect((await post(prodEnv, path, await agent(), {})).status).toBe(404);
  }
});

it("puts back the agent's own mail database, and counts", async () => {
  const owner = person(AGENT);
  const moment = await owner.inObject((_object, _storage, state) =>
    Promise.resolve(remember(state)),
  );

  const restored = await post(devEnv, RESTORE, await agent(), { moment });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ bookmark: moment, stoppedMails: 0 });
  expect((await post(devEnv, RESTORE, await agent(), { moment: "yesterday" })).status).toBe(400);
  expect((await post(devEnv, RESTORE, await agent(), {})).status).toBe(400);

  const counted = await post(devEnv, COUNT, await agent());
  expect(await counted.json()).toMatchObject({ expected: 0, missing: 0 });
});
