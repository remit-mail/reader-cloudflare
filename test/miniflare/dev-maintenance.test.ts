import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { personWith } from "../fixtures/person";

const TEAM = "team.example.com";
const AGENT = "agent.access";
const COUNT = "/api/dev/removed-mailbox-count";
const TIME_LOOKUP = "/api/dev/time-lookup";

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

const post = async (env: unknown, path: string, token?: string, body?: unknown) => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ keys: [{ ...jwk, kid: "key", alg: "RS256", use: "sig" }] }),
  );
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: token === undefined ? {} : { "cf-access-jwt-assertion": token },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
    env as Env,
  );
};

const count = (env: unknown, token?: string) => post(env, COUNT, token);

afterEach(() => {
  vi.restoreAllMocks();
});

const agent = () => accessToken({ sub: "", common_name: AGENT });

it.each([COUNT, TIME_LOOKUP])("lets nobody but the agent token on dev call %s", async (path) => {
  const others = [
    [undefined, 401],
    [await accessToken({ sub: "person", email: "operator@remit.test" }), 401],
    [await accessToken({ sub: "", common_name: "another.access" }), 403],
  ] as const;
  for (const [token, status] of others)
    expect((await post(devEnv, path, token)).status).toBe(status);
  expect((await post(prodEnv, path, await agent())).status).toBe(404);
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

it("writes made-up rows for the measurement, and leaves the mail database as it was", async () => {
  const { inObject } = await personWith(AGENT);
  const schema = () =>
    inObject((_, { storage }) =>
      storage.sql.exec("SELECT name, sql FROM sqlite_master ORDER BY name").toArray(),
    );
  const step = async (body: unknown) => post(devEnv, TIME_LOOKUP, await agent(), body);
  const before = await schema();

  await step({ kind: "Start" });
  await step({ kind: "Write", bookmark: false });
  expect(await (await step({ kind: "Write", bookmark: false })).json()).toMatchObject({ row: 2 });
  expect(await (await step({ kind: "Rows" })).json()).toEqual({ rows: 2, last: 2 });
  expect((await step({ kind: "Drop" })).status).toBe(400);

  expect((await step({ kind: "Finish" })).status).toBe(200);
  expect(await schema()).toEqual(before);
  expect(await (await step({ kind: "Rows" })).json()).toEqual({ rows: 0, last: null });
});
