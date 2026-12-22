import { env as testEnv } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { emailOfTenant } from "../../src/tenant-email";

const db = (testEnv as unknown as { DB: D1Database }).DB;
const TEAM = "enrolment.cloudflareaccess.test";
const AUD = "enrolment-audience";
const ORIGIN = "https://app.remit.test";
let signingKey: CryptoKey;

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const encoded = (value: unknown): string =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

const assertion = async (claims: Record<string, unknown>): Promise<string> => {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const unsigned = `${encoded({ alg: "RS256", kid: "enrolment-key" })}.${encoded({ iss: `https://${TEAM}`, aud: AUD, exp, ...claims })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
};

const workerEnv = (withinRateLimit: boolean): Env =>
  ({
    DB: db,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    PUBLIC_ORIGIN: ORIGIN,
    OPERATOR_EMAILS: "",
    AGENT_TENANT: "enrolment-agent",
    TENANT_RATE_LIMIT: { limit: async () => ({ success: withinRateLimit }) },
    MCP_AUTH_SECRET: { get: async () => "enrolment-test-secret-of-at-least-32-chars" },
    LOGIN_OPERATOR: { isDisabled: async () => false, isOperator: async () => false },
    LOGIN_MAIL: { latest: async () => [] },
    TENANT_MAIL: {
      idFromName: (name: string) => name,
      get: () => ({ api: async (_request: Request, identity: unknown) => Response.json(identity) }),
    },
  }) as unknown as Env;

const get = async (path: string, env: Env, claims: Record<string, unknown>): Promise<Response> =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      headers: { "cf-access-jwt-assertion": await assertion(claims) },
    }),
    env,
  );

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  signingKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.stubGlobal("fetch", async () => Response.json({ keys: [{ ...jwk, kid: "enrolment-key" }] }));
});

afterAll(() => vi.unstubAllGlobals());

describe("enrolment", () => {
  // Every rate-limited route answers 429 here, so a recorded person was recorded
  // before the limit and before any mail object opened.
  it.each([
    ["/api/me", 429, true],
    ["/content/part", 429, true],
    ["/exports/archive", 429, true],
    ["/outbox-upload/attachment", 429, true],
    ["/consent", 429, true],
    ["/device", 429, true],
    ["/apps", 429, true],
    ["/auth/mcp/connected-apps", 200, true],
    ["/api/dev/login-mail", 403, true],
    ["/api/session", 429, false],
    ["/api/image-proxy", 429, false],
    ["/api/client-errors", 429, false],
    ["/api/mcp", 401, false],
  ])("on %s answers a new person %i and records them: %s", async (path, status, recorded) => {
    const sub = `person-on-${path}`;
    const response = await get(path, workerEnv(false), { sub, email: `${sub}@Remit.test` });

    expect(response.status).toBe(status);
    expect(await emailOfTenant(db, sub)).toBe(recorded ? `${sub}@remit.test` : undefined);
  });

  it.each([
    ["a person without an email", { sub: "no-email" }, "no-email", "no-email"],
    ["a person with an empty email", { sub: "empty", email: "" }, "empty", "empty"],
    ["a service token", { sub: "", common_name: "service" }, "service", "service"],
    [
      "a service token with an email",
      { sub: "", common_name: "mailed", email: "service@remit.test" },
      "mailed",
      "service@remit.test",
    ],
  ])("serves %s without recording them", async (_who, claims, tenantId, email) => {
    const response = await get("/api/me", workerEnv(true), claims);

    expect(await response.json()).toMatchObject({ sub: tenantId, email });
    expect(await emailOfTenant(db, tenantId)).toBeUndefined();
  });
});
