import { listDurableObjectIds, runDurableObjectAlarm } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { afterAll, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { d1Queries, openAppDb, withD1Meter } from "../../src/db/client";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { toolCall } from "../fixtures/mcp-tool-call";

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

const tenantIdOf = async (email: string): Promise<string> => {
  const verified = await verifyAccessIdentity(
    new Request(ORIGIN, { headers: { "x-dev-identity": email } }),
    env,
  );
  if (!verified.ok) throw new Error(verified.reason);
  return verified.identity.tenantId;
};

const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

// Every line remit writes for a request carries the request's correlation id.
const linesWith = (correlationId: string) =>
  spies
    .flatMap((spy) => spy.mock.calls.map(([line]) => String(line)))
    .filter((line) => line.includes(correlationId))
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const get = async (path: string, email = "reader@remit.test") => {
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { headers: { "x-dev-identity": email } }),
    env,
  );
  return { response, lines: linesWith(response.headers.get("x-correlation-id") ?? "") };
};

const callTool = async (name: string, args: Record<string, unknown>, correlationId: string) => {
  const response = await TENANT_MAIL.get(TENANT_MAIL.idFromName("operator")).mcp(
    toolCall(name, args),
    { userId: "operator", scopes: [...MCP_SCOPES, MCP_OPERATOR_SCOPE] },
    OPERATOR,
    true,
    correlationId,
  );
  expect(await response.json()).not.toMatchObject({ result: { isError: true } });
  return linesWith(correlationId).map(({ message }) => message);
};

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
  expect(lines).toHaveLength(1);
  const [recorded] = lines;
  expect(recorded).toEqual({
    level: "info",
    message: "response",
    time: expect.any(String),
    event: "http.response",
    correlationId: response.headers.get("x-correlation-id"),
    tenantId: await tenantIdOf("reader@remit.test"),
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

it("keeps the backend's three lines for each API call of an MCP request", async () => {
  const accessLines = ["Request received", "response", "Request completed"];
  expect(await callTool("list_calendars", {}, "mcp-own-object")).toEqual(accessLines);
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
