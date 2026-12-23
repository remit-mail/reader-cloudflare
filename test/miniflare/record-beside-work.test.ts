import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { emailOfTenant } from "../../src/tenant-email";

const ORIGIN = "http://localhost";
const { DB: db, MAIL: mail, TENANT_MAIL: tenants } = testEnv as unknown as Env;

/** Someone the directory does not hold yet. */
const newcomer = async (email: string) => {
  const env = {
    DB: db,
    MAIL: mail,
    TENANT_MAIL: tenants,
    ACCESS_DEV_IDENTITY: email,
    OPERATOR_EMAILS: "",
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
  } as unknown as Env;
  const verified = await verifyAccessIdentity(new Request(ORIGIN), env);
  if (!verified.ok) throw new Error(verified.reason);
  return { env, ...verified.identity };
};

/**
 * Sends one request and returns the order of its steps. Of a record and work that
 * run together, the one that must not decide the answer alone goes first: a record
 * is written after the work ends, and one that fails does so before the work runs.
 */
const traced = async (env: Env, request: Request, record: "Written" | "Fails") => {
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
    TENANT_MAIL: {
      idFromName: (name: string) => tenants.idFromName(name),
      get: (id: DurableObjectId) => {
        const tenant = tenants.get(id);
        return {
          api: (...call: Parameters<typeof tenant.api>) => work(async () => tenant.api(...call)),
          bodyReadMiss: (...call: Parameters<typeof tenant.bodyReadMiss>) =>
            work(async () => tenant.bodyReadMiss(...call)),
        };
      },
    },
  } as unknown as Env);
  steps.push("answered");
  return { steps, response };
};

it("reads the text of an email beside the record of who asks and answers after both", async () => {
  const email = "first-read@remit.test";
  const { env, tenantId, accountConfigId } = await newcomer(email);
  const key = `accounts/${accountConfigId}/account/messages/message/parts/1`;
  await mail.put(key, "text", { httpMetadata: { contentType: "text/plain" } });
  const read = () => new Request(`${ORIGIN}/content/${key}`);

  const refused = await traced(env, read(), "Fails");
  expect(refused.steps).toEqual(["work starts", "record fails", "work ends", "answered"]);
  expect(refused.response.status).toBe(500);

  const { steps, response } = await traced(env, read(), "Written");
  expect(steps).toEqual(["work starts", "work ends", "recorded", "answered"]);
  expect(await response.text()).toBe("text");
  expect(await emailOfTenant(db, tenantId)).toBe(email);
});

it("asks the tenant object for a missing part only once who asks is recorded", async () => {
  const { env, accountConfigId } = await newcomer("first-miss@remit.test");
  const path = `/content/accounts/${accountConfigId}/account/messages/missing/parts/1`;
  const read = () => new Request(`${ORIGIN}${path}`);
  const lookup = ["work starts", "work ends"];

  const refused = await traced(env, read(), "Fails");
  expect(refused.steps).toEqual(["work starts", "record fails", "work ends", "answered"]);
  expect(refused.response.status).toBe(500);

  const { steps, response } = await traced(env, read(), "Written");
  expect(steps).toEqual([...lookup, "recorded", ...lookup, "answered"]);
  expect(response.status).toBe(404);
});

it("never sends a write to the tenant object when the record of who asks fails", async () => {
  const { env } = await newcomer("first-write@remit.test");
  const body = JSON.stringify({ displayName: "Refused", urlSegment: "refused" });
  const create = new Request(`${ORIGIN}/api/calendars`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(body.length) },
    body,
  });

  const { steps, response } = await traced(env, create, "Fails");

  expect(steps).toEqual(["record fails", "answered"]);
  expect(response.status).toBe(500);
  const kept = await worker.fetch(new Request(`${ORIGIN}/api/calendars`), env);
  expect(kept.status).toBe(200);
  expect(await kept.text()).not.toContain("refused");
});
