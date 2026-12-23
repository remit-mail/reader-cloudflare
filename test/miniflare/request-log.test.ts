import { listDurableObjectIds, runDurableObjectAlarm } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterAll, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { d1Queries, openAppDb, withD1Meter } from "../../src/db/client";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { TenantMail } from "../../src/mail/tenant-mail";

const ORIGIN = "http://localhost";
const OPERATOR = "operator@remit.test";

const { DB, TENANT_MAIL } = testEnv as unknown as Env;

const env = {
  DB,
  TENANT_MAIL,
  ACCESS_DEV_IDENTITY: "reader@remit.test",
  OPERATOR_EMAILS: OPERATOR,
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const tenantIdOf = async (): Promise<string> => {
  const verified = await verifyAccessIdentity(new Request(ORIGIN), env);
  if (!verified.ok) throw new Error(verified.reason);
  return verified.identity.tenantId;
};

const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

// Every line remit writes for a request carries the request's correlation id.
const linesOf = async (run: () => Promise<Response>) => {
  for (const spy of spies) spy.mockClear();
  const response = await run();
  const id = response.headers.get("x-correlation-id") ?? "";
  const lines = spies
    .flatMap((spy) => spy.mock.calls.map(([line]) => String(line)))
    .filter((line) => line.includes(id))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { response, lines };
};

const get = (path: string, email = "reader@remit.test") =>
  linesOf(() =>
    worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { "x-dev-identity": email } }), env),
  );

const recordOf = (lines: Record<string, unknown>[]) =>
  lines.find(({ event }) => event === "http.response");

// A new tenant object fills its search index in alarms, which must not outlive the test.
afterAll(async () => {
  for (const id of await listDurableObjectIds(TENANT_MAIL)) {
    while (await runDurableObjectAlarm(TENANT_MAIL.get(id)));
  }
});

it("records what the tenant object took on the one line the Worker leaves", async () => {
  const { response, lines } = await get("/api/config");
  expect(response.status).toBe(200);
  expect(response.headers.has("x-remit-tenant-ms")).toBe(false);
  expect(response.headers.has("x-remit-tenant-d1-queries")).toBe(false);
  const messages = lines.map(({ message }) => message);
  expect(messages).not.toContain("request");
  expect(messages).not.toContain("tenant api served");
  const recorded = recordOf(lines);
  expect(recorded).toEqual({
    level: "info",
    message: "response",
    time: expect.any(String),
    event: "http.response",
    correlationId: response.headers.get("x-correlation-id"),
    tenantId: await tenantIdOf(),
    route: "ConfigOperations_getConfig",
    method: "GET",
    path: "/api/config",
    status: 200,
    statusClass: "2xx",
    durationMs: expect.any(Number),
    d1Queries: expect.any(Number),
    tenantMs: expect.any(Number),
    tenantD1Queries: expect.any(Number),
  });
  expect(recorded?.tenantD1Queries).toBeGreaterThan(0);
});

it("adds the D1 statements of the person's object to an operator's request", async () => {
  await get("/api/config", "person@remit.test");
  const personApi = vi.spyOn(TenantMail.prototype, "personApi");
  const { lines } = await get("/api/people/login-id-of-a-person/settings", OPERATOR);
  const answer = await personApi.mock.results[0]?.value;
  const inPerson = Number(answer.headers.get("x-remit-tenant-d1-queries"));
  expect(inPerson).toBeGreaterThan(0);
  expect(recordOf(lines)?.tenantD1Queries).toBeGreaterThan(inPerson);
});

it("counts D1 statements of a metered call inside another on the outer one", async () => {
  const count = () => withD1Meter(async () => openAppDb(DB).run("SELECT 1"));
  const queries = await withD1Meter(async () => {
    await count();
    await count();
    return d1Queries();
  });
  expect(queries).toBe(2);
});
