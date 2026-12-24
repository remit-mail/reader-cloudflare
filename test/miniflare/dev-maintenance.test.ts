import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { personWith } from "../fixtures/person";

const TEAM = "team.example.com";
const AGENT = "agent.access";
const COUNT = "/api/dev/removed-mailbox-count";

const env = testEnv as unknown as Env;
const devEnv = {
  DB: env.DB,
  MAIL: env.MAIL,
  TENANT_MAIL: env.TENANT_MAIL,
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

const count = async (env: unknown, token?: string) => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ keys: [{ ...jwk, kid: "key", alg: "RS256", use: "sig" }] }),
  );
  return worker.fetch(
    new Request(`http://localhost${COUNT}`, {
      method: "POST",
      headers: token === undefined ? {} : { "cf-access-jwt-assertion": token },
    }),
    env as Env,
  );
};

afterEach(() => {
  vi.restoreAllMocks();
});

const agent = () => accessToken({ sub: "", common_name: AGENT });

it("lets nobody but the agent token on dev count", async () => {
  const others = [
    [undefined, 401],
    [await accessToken({ sub: "person", email: "operator@remit.test" }), 401],
    [await accessToken({ sub: "", common_name: "another.access" }), 403],
  ] as const;
  for (const [token, status] of others) expect((await count(devEnv, token)).status).toBe(status);
  expect((await count(prodEnv, await agent())).status).toBe(404);
});

it("counts, and answers with the error of a mail database that it cannot read", async () => {
  const { inObject } = await personWith(AGENT);
  await env.DB.prepare(
    "INSERT INTO tenant_key (tenant_id, key_version, wrapped_key, iv) VALUES (?, 1, x'00', x'00')",
  )
    .bind(AGENT)
    .run();
  expect(await (await count(devEnv, await agent())).json()).toMatchObject({ missing: 1 });

  await env.DB.prepare(
    "INSERT INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)",
  )
    .bind(deriveAccountConfigId(AGENT), AGENT)
    .run();
  const counted = await count(devEnv, await agent());
  expect(counted.status).toBe(200);
  expect(await counted.json()).toMatchObject({ expected: 1, counted: 1, missing: 0 });

  await inObject((_, { storage }) => storage.sql.exec("DROP TABLE mailbox_flag"));
  const failed = await count(devEnv, await agent());
  expect(failed.status).toBe(500);
  expect(await failed.text()).toContain("no such table: mailbox_flag");
});
