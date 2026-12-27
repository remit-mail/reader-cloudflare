import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const ORIGIN = "http://localhost";
const OPERATOR = "operator@remit.test";

const { DB, TENANT_MAIL } = testEnv as unknown as Env;

const env = {
  DB,
  TENANT_MAIL,
  ACCESS_DEV_IDENTITY: OPERATOR,
  OPERATOR_EMAILS: OPERATOR,
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const statusFor = async (email: string, method: string, path: string, body?: object) => {
  const response = await worker.fetch(
    new Request(`${ORIGIN}/api${path}`, {
      method,
      headers: {
        "x-dev-identity": email,
        origin: ORIGIN,
        "content-type": "application/json",
        ...(body && { "content-length": String(JSON.stringify(body).length) }),
      },
      ...(body && { body: JSON.stringify(body) }),
    }),
    env,
  );
  return response.status;
};

it("has no list of people and no classifier for somebody else, also for an operator", async () => {
  for (const [method, path, body] of [
    ["GET", "/people", undefined],
    ["GET", "/people/audit", undefined],
    ["POST", "/people/invites", { email: "person@remit.test" }],
    ["DELETE", "/people/invites/person%40remit.test", undefined],
    ["PATCH", "/people/person", { status: "Disabled" }],
    ["POST", "/people/person/factors/reset", undefined],
    ["POST", "/people/person/sign-out", undefined],
    ["GET", "/people/person/settings", undefined],
    ["GET", "/system/classification-default", undefined],
  ] as const) {
    expect(await statusFor(OPERATOR, method, path, body), `${method} ${path}`).toBe(404);
  }
});

it("tells an operator from anybody else", async () => {
  expect(await statusFor("reader@remit.test", "GET", "/people/audit")).toBe(403);
});
