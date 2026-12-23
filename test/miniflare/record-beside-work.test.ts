import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { emailOfTenant, recordTenantEmail } from "../../src/tenant-email";

const ORIGIN = "http://localhost";
const OPERATOR = "operator@remit.test";
const { DB: db, MAIL: mail, TENANT_MAIL: tenants } = testEnv as unknown as Env;

const allow = { limit: async () => ({ success: true }) };

const envOf = (email: string): Env =>
  ({
    DB: db,
    MAIL: mail,
    TENANT_MAIL: tenants,
    PUBLIC_ORIGIN: ORIGIN,
    ACCESS_DEV_IDENTITY: email,
    AGENT_TENANT: "agent-tenant",
    OPERATOR_EMAILS: OPERATOR,
    MCP_AUTH_SECRET: { get: async () => "record-beside-test-secret-of-at-least-32-chars" },
    LOGIN_OPERATOR: { isDisabled: async () => false, isOperator: async () => false },
    TENANT_RATE_LIMIT: allow,
    CALENDAR_FEED_RATE_LIMIT: allow,
  }) as unknown as Env;

const requestOf = (path: string, method = "GET", body?: unknown): Request => {
  if (body === undefined) return new Request(`${ORIGIN}${path}`, { method });
  const text = JSON.stringify(body);
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", "content-length": String(text.length) },
    body: text,
  });
};

const personOf = async (email: string) => {
  const env = envOf(email);
  const verified = await verifyAccessIdentity(new Request(ORIGIN), env);
  if (!verified.ok) throw new Error(verified.reason);
  const { tenantId } = verified.identity;
  return {
    env,
    email,
    tenantId,
    accountConfigId: deriveAccountConfigId(tenantId),
    ask: (path: string, method?: string, body?: unknown) =>
      worker.fetch(requestOf(path, method, body), env),
    forget: () => db.prepare("DELETE FROM tenant_email WHERE tenant_id = ?").bind(tenantId).run(),
  };
};

const newcomer = () => personOf(`newcomer-${crypto.randomUUID()}@remit.test`);

/**
 * Sends one request and returns the order of its steps. Of a record and work that
 * run together, the one that must not decide the answer alone goes first: a record
 * is written after the work ends, and one that fails does so before the work runs.
 */
const traced = async (env: Env, request: Request, record: "Written" | "Fails" = "Written") => {
  const steps: string[] = [];
  const worked = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const work = async <T>(run: () => Promise<T>): Promise<T> => {
    steps.push("work starts");
    if (record === "Fails") await failed.promise;
    try {
      return await run();
    } finally {
      steps.push("work ends");
      worked.resolve();
    }
  };
  const response = await worker.fetch(request, {
    ...env,
    DB: {
      prepare: (query: string) => db.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        if (record === "Fails") {
          steps.push("record fails");
          failed.resolve();
          throw new Error("D1 is down");
        }
        if (steps.includes("work starts")) await worked.promise;
        const results = await db.batch(statements);
        steps.push("recorded");
        return results;
      },
    },
    MAIL: { get: (key: string) => work(() => mail.get(key)) },
    MCP_AUTH_SECRET: { get: () => work(() => env.MCP_AUTH_SECRET.get()) },
    TENANT_MAIL: {
      idFromName: (name: string) => tenants.idFromName(name),
      get: (id: DurableObjectId) => {
        const tenant = tenants.get(id);
        return {
          api: (...call: Parameters<typeof tenant.api>) => work(async () => tenant.api(...call)),
        };
      },
    },
  } as unknown as Env);
  steps.push("answered");
  return { steps, response };
};

const BESIDE = ["work starts", "work ends", "recorded", "answered"];
const RECORDED_FIRST = ["recorded", "work starts", "work ends", "answered"];

describe("a first request whose work does not read the record", () => {
  it("reads the text of an email beside the record and answers after both", async () => {
    const { env, email, tenantId, accountConfigId } = await newcomer();
    const key = `accounts/${accountConfigId}/account/messages/message/parts/1`;
    await mail.put(key, "text", { httpMetadata: { contentType: "text/plain" } });

    const { steps, response } = await traced(env, requestOf(`/content/${key}`));

    expect(steps).toEqual(BESIDE);
    expect(await response.text()).toBe("text");
    expect(await emailOfTenant(db, tenantId)).toBe(email);
  });

  it("fails when the record fails, once the tenant object is done", async () => {
    const { env, ask } = await newcomer();
    const create = requestOf("/api/calendars", "POST", {
      displayName: "Kept",
      urlSegment: "kept",
    });

    const { steps, response } = await traced(env, create, "Fails");

    expect(steps).toEqual(["work starts", "record fails", "work ends", "answered"]);
    expect(response.status).toBe(500);
    expect(await (await ask("/api/calendars")).json()).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ urlSegment: "kept" })]),
    });
  });
});

describe("a request whose work reads the record", () => {
  beforeAll(async () => {
    const { ask, tenantId, accountConfigId } = await personOf(OPERATOR);
    // Creates the tenant key that the settings look for next to the record.
    expect((await ask("/api/config")).status).toBe(200);
    await runInDurableObject(
      tenants.get(tenants.idFromName(tenantId)),
      async (object: TenantMail) => {
        const { mail } = object as unknown as { mail: TenantRepositories };
        await mail.accountConfig.create({ accountConfigId, userId: tenantId, name: "Operator" });
      },
    );
  });

  it.each(["no", "an older"])("finds an operator's own settings with %s record", async (kept) => {
    const operator = await personOf(OPERATOR);
    if (kept === "no") await operator.forget();
    else await recordTenantEmail(db, operator.tenantId, "older@remit.test");

    const { steps, response } = await traced(
      operator.env,
      requestOf("/api/people/login-id-of-the-operator/settings"),
    );

    expect(steps).toEqual(RECORDED_FIRST);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Remit-Partition")).toBe(operator.accountConfigId);
  });

  it("opens an MCP page on a first request", async () => {
    const { env } = await newcomer();

    const { steps, response } = await traced(env, requestOf("/apps"));

    expect(steps).toEqual(RECORDED_FIRST);
    expect(response.status).toBe(200);
  });

  it.each(["", "//"])("serves the feed address made by PUT /feed%s", async (slashes) => {
    const person = await newcomer();
    const created = await person.ask("/api/calendars", "POST", {
      displayName: "Shared",
      urlSegment: "shared",
    });
    const { calendarId } = await created.json<{ calendarId: string }>();
    await person.forget();

    const { steps, response } = await traced(
      person.env,
      requestOf(`/api/calendars/${calendarId}/feed${slashes}`, "PUT"),
    );

    expect(steps).toEqual(RECORDED_FIRST);
    const { feedToken } = await response.json<{ feedToken: string }>();
    const feed = await person.ask(`/api/feeds/calendar/${feedToken}.ics`);
    expect(feed.status).toBe(200);
    expect(await feed.text()).toContain("BEGIN:VCALENDAR");
  });
});
