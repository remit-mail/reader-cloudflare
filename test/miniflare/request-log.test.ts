import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { afterEach, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const ORIGIN = "http://localhost";
const CALL_ID = "mcp-call";

const { DB, TENANT_MAIL, MASTER_KEY } = testEnv as unknown as Env;

const env = {
  DB,
  TENANT_MAIL,
  ACCESS_DEV_IDENTITY: "reader@remit.test",
  OPERATOR_EMAILS: "",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const tenantIdOf = async (): Promise<string> => {
  const verified = await verifyAccessIdentity(new Request(ORIGIN), env);
  if (!verified.ok) throw new Error(verified.reason);
  return verified.identity.tenantId;
};

// The test config holds the master key as a plain variable, not in a Secrets Store.
const giveMasterKey = async (): Promise<void> => {
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName(await tenantIdOf()));
  await runInDurableObject(stub, (object) => {
    const held = object as unknown as { env: Env };
    held.env = { ...held.env, MASTER_KEY: { get: async () => String(MASTER_KEY) } };
  });
};

// Every line remit writes for a request carries the request's correlation id.
const linesOf = async (run: () => Promise<Response>) => {
  const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  const response = await run();
  const id = response.headers.get("x-correlation-id") ?? CALL_ID;
  const lines = spies
    .flatMap((spy) => spy.mock.calls.map(([line]) => String(line)))
    .filter((line) => line.includes(id))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  vi.restoreAllMocks();
  return { response, lines };
};

const get = (path: string) => linesOf(() => worker.fetch(new Request(`${ORIGIN}${path}`), env));

afterEach(() => vi.restoreAllMocks());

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
  await giveMasterKey();
  const { response, lines } = await get("/api/config");
  expect(response.status).toBe(200);
  expect(response.headers.has("x-remit-tenant-work")).toBe(false);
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

it("keeps the reason and the status of a refused request", async () => {
  await giveMasterKey();
  const { lines } = await get("/api/threads?limit=many");
  expect(lines).toHaveLength(3);
  expect(lines).toContainEqual(expect.objectContaining({ event: "http.response", status: 400 }));
  expect(lines).toContainEqual(
    expect.objectContaining({ message: "Request completed", path: "/threads", statusCode: 400 }),
  );
  expect(lines).toContainEqual(
    expect.objectContaining({ level: "error", message: "Validation failed" }),
  );
});

it("counts the requests inside an MCP call, and logs only the ones refused", async () => {
  await giveMasterKey();
  const created = await callTool("create_calendar", { name: "Home" });
  const calendarId = /calendarId\W+([\w-]+)/.exec(await created.response.text())?.[1];
  const feed = await callTool("get_calendar_feed", { calendarId });
  expect(feed.lines).toEqual([]);
  const work = JSON.parse(feed.response.headers.get("x-remit-tenant-work") ?? "");
  expect(work.tenantD1Queries, await feed.response.text()).toBeGreaterThan(0);

  const refused = await callTool("get_calendar", { calendarId: "no-such-calendar" });
  expect(refused.response.status).toBe(200);
  expect(refused.lines).toContainEqual(
    expect.objectContaining({ message: "Request completed", statusCode: 404 }),
  );
});
