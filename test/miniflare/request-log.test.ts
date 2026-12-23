import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { afterAll, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { d1Queries, openAppDb, withD1Meter } from "../../src/db/client";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { SEARCH_FILL_KEY } from "../../src/mail/search-fill";
import { TenantMail } from "../../src/mail/tenant-mail";

const ORIGIN = "http://localhost";
const OPERATOR = "operator@remit.test";
const CALL_ID = "mcp-call";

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
  const id = response.headers.get("x-correlation-id") ?? CALL_ID;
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

// A new tenant object fills its search index in an alarm and loads its mail
// transport in the background; neither may outlive the test.
afterAll(async () => {
  for (const id of await listDurableObjectIds(TENANT_MAIL)) {
    await runInDurableObject(TENANT_MAIL.get(id), async (object, { storage }) => {
      await (object as unknown as { workersTransport: Promise<unknown> | null }).workersTransport;
      await vi.waitFor(async () => {
        expect(await storage.get(SEARCH_FILL_KEY)).toMatchObject({ state: "Filled" });
        expect(await storage.getAlarm()).toBeNull();
      }, 20_000);
    });
  }
});

const callTool = (name: string, args: Record<string, unknown>) =>
  linesOf(async () => {
    const tenantId = await tenantIdOf();
    return TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)).mcp(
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
      { userId: tenantId, scopes: MCP_SCOPES },
      "reader@remit.test",
      false,
      CALL_ID,
    );
  });

it("leaves one line for a request that goes well, with what the tenant object took", async () => {
  const { response, lines } = await get("/api/config");
  expect(response.status).toBe(200);
  expect(response.headers.has("x-remit-tenant-ms")).toBe(false);
  expect(response.headers.has("x-remit-tenant-d1-queries")).toBe(false);
  expect(lines).toEqual([
    {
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
    },
  ]);
  expect(lines[0]?.tenantD1Queries).toBeGreaterThan(0);
});

it("keeps the reason a request is refused", async () => {
  const { lines } = await get("/api/threads?limit=many");
  expect(lines).toHaveLength(2);
  expect(lines).toContainEqual(expect.objectContaining({ event: "http.response", status: 400 }));
  expect(lines).toContainEqual(
    expect.objectContaining({ level: "error", message: "Validation failed" }),
  );
});

it("keeps reader's lines of a request made inside an MCP call", async () => {
  const { response, lines } = await callTool("get_calendar", { calendarId: "0".repeat(25) });
  expect(response.status).toBe(200);
  expect(lines.map(({ message }) => message)).toEqual(
    expect.arrayContaining(["Request received", "Request completed"]),
  );
});

it("keeps reader's lines of a request that goes well on the way in from MCP", async () => {
  const tenantId = await tenantIdOf();
  const { response, lines } = await linesOf(() =>
    TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)).personApi(
      new Request(`${ORIGIN}/api/config`),
      {
        kind: "user",
        accountConfigId: deriveAccountConfigId(tenantId),
        sub: tenantId,
        email: "reader@remit.test",
      },
      false,
      tenantId,
      CALL_ID,
      "reader@remit.test",
      "Mcp",
    ),
  );
  expect(response.status).toBe(200);
  expect(lines).toEqual([
    expect.objectContaining({ level: "debug", message: "Request received", path: "/config" }),
    expect.objectContaining({ level: "debug", message: "response", statusCode: 200 }),
    expect.objectContaining({
      level: "info",
      message: "Request completed",
      path: "/config",
      statusCode: 200,
    }),
  ]);
});

it("adds the D1 statements of the person's object to an operator's request", async () => {
  await get("/api/config", "person@remit.test");
  const personApi = vi.spyOn(TenantMail.prototype, "personApi");
  const { lines } = await get("/api/people/login-id-of-a-person/settings", OPERATOR);
  expect(lines.map(({ message }) => message)).not.toContain("Request completed");
  const answer = await personApi.mock.results[0]?.value;
  const inPerson = Number(answer.headers.get("x-remit-tenant-d1-queries"));
  expect(inPerson).toBeGreaterThan(0);
  const recorded = lines.find(({ event }) => event === "http.response");
  expect(recorded?.tenantD1Queries).toBeGreaterThan(inPerson);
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
