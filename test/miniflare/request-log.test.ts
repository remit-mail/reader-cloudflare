import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MCP_OPERATOR_SCOPE, MCP_SCOPES } from "@remit/mcp-server/app";
import { afterAll, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { d1Queries, openAppDb, withD1Meter } from "../../src/db/client";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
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

// Connecting the first mailbox creates this row, which person settings need.
const signInPerson = async () => {
  await get("/api/config", "person@remit.test");
  const tenantId = await tenantIdOf("person@remit.test");
  await runInDurableObject(TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)), async (object) => {
    const { mail } = object as unknown as { mail: TenantRepositories };
    await ensureAccountConfig(mail.accountConfig, deriveAccountConfigId(tenantId));
  });
};

const callTool = async (name: string, args: Record<string, unknown>, correlationId: string) => {
  const response = await TENANT_MAIL.get(TENANT_MAIL.idFromName("operator")).mcp(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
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

it("adds the D1 statements of the person's object to an operator's request", async () => {
  await signInPerson();
  const personApi = vi.spyOn(TenantMail.prototype, "personApi");
  const { lines } = await get("/api/people/login-id-of-a-person/settings", OPERATOR);
  const answer = await personApi.mock.results[0]?.value;
  const inPerson = Number(answer.headers.get("x-remit-tenant-d1-queries"));
  expect(inPerson).toBeGreaterThan(0);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.tenantD1Queries).toBeGreaterThan(inPerson);
});

it("keeps the backend's three lines for each API call of an MCP request", async () => {
  const accessLines = ["Request received", "response", "Request completed"];
  expect(await callTool("list_calendars", {}, "mcp-own-object")).toEqual(accessLines);

  await signInPerson();
  const settings = { userId: "login-id-of-a-person" };
  const inPersonObject = await callTool("get_tenant_settings", settings, "mcp-person-object");
  expect(inPersonObject).toEqual(accessLines);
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
