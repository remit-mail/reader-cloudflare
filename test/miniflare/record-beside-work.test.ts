import { env as testEnv } from "cloudflare:workers";
import type { UserIdentity } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { describe, expect, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { personSettingsRoute } from "../../src/api/serve";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { emailOfTenant, recordTenantEmail } from "../../src/tenant-email";

const ORIGIN = "http://localhost";
const { DB: db, MAIL: mail } = testEnv as unknown as Env;

type Api = (request: Request, identity: UserIdentity, operator: boolean) => Promise<Response>;

/** Someone the directory has never seen, whose record is written after `beforeRecord`. */
const newcomer = async (beforeRecord: () => Promise<void>, api: Api) => {
  const email = `newcomer-${crypto.randomUUID()}@remit.test`;
  const env = {
    DB: {
      prepare: (query: string) => db.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await beforeRecord();
        return db.batch(statements);
      },
    },
    MAIL: mail,
    PUBLIC_ORIGIN: ORIGIN,
    ACCESS_DEV_IDENTITY: email,
    OPERATOR_EMAILS: email,
    MCP_AUTH_SECRET: { get: async () => "record-beside-test-secret-of-at-least-32-chars" },
    LOGIN_OPERATOR: {
      isDisabled: async () => false,
      isOperator: async () => false,
      personEmail: async () => ({ ok: true, email }),
    },
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
    TENANT_MAIL: { idFromName: (name: string) => name, get: () => ({ api }) },
  } as unknown as Env;
  const verified = await verifyAccessIdentity(new Request(ORIGIN), env);
  if (!verified.ok) throw new Error(verified.reason);
  const { tenantId, accountConfigId } = verified.identity;
  return {
    email,
    env,
    tenantId,
    accountConfigId,
    ask: (path: string, init?: RequestInit) =>
      worker.fetch(new Request(`${ORIGIN}${path}`, init), env),
  };
};

const late = () => scheduler.wait(50);

const unused: Api = async () => {
  throw new Error("this request must not reach the tenant object");
};

describe("a request whose work does not read the record", () => {
  const heldRecord = () => {
    const started = Promise.withResolvers<void>();
    const record = Promise.withResolvers<void>();
    // Resolves only when the work starts while the record is still held.
    const expectBeside = async (answer: Promise<Response>): Promise<Response> => {
      let answered = false;
      void answer.then(() => {
        answered = true;
      });
      await started.promise;
      await late();
      expect(answered).toBe(false);
      record.resolve();
      return answer;
    };
    return { started, record, expectBeside };
  };

  it("calls the tenant object meanwhile and answers once the record is written", async () => {
    const { started, record, expectBeside } = heldRecord();
    const person = await newcomer(
      () => record.promise,
      async () => {
        started.resolve();
        return Response.json({});
      },
    );

    expect((await expectBeside(person.ask("/api/me"))).status).toBe(200);
    expect(await emailOfTenant(db, person.tenantId)).toBe(person.email);
  });

  it("reads the text of an email meanwhile and answers once the record is written", async () => {
    const { started, record, expectBeside } = heldRecord();
    const person = await newcomer(() => record.promise, unused);
    const key = `accounts/${person.accountConfigId}/account/messages/message/parts/1`;
    await mail.put(key, "text");
    const env = {
      ...person.env,
      MAIL: {
        get: (asked: string) => {
          started.resolve();
          return mail.get(asked);
        },
      },
    } as unknown as Env;

    const response = await expectBeside(worker.fetch(new Request(`${ORIGIN}/content/${key}`), env));
    expect(await response.text()).toBe("text");
    expect(await emailOfTenant(db, person.tenantId)).toBe(person.email);
  });

  it("fails when the record fails, after the work is done", async () => {
    let worked = false;
    const person = await newcomer(
      async () => {
        throw new Error("D1 is down");
      },
      async () => {
        await late();
        worked = true;
        return Response.json({});
      },
    );

    expect((await person.ask("/api/me")).status).toBe(500);
    expect(worked).toBe(true);
  });
});

describe("a request whose work reads the record", () => {
  it.each(["no", "an older"])("finds an operator's own settings with %s record", async (kept) => {
    const person = await newcomer(late, async (request, identity, operator) => {
      const route = await personSettingsRoute(
        request,
        identity,
        operator,
        db,
        person.env.LOGIN_OPERATOR,
      );
      return Response.json(route.kind);
    });
    await db
      .prepare(
        "INSERT INTO tenant_key (tenant_id, key_version, wrapped_key, iv) VALUES (?, 1, x'00', x'00')",
      )
      .bind(person.tenantId)
      .run();
    if (kept === "an older") await recordTenantEmail(db, person.tenantId, `old-${person.email}`);

    const response = await person.ask("/api/people/login-id/settings");
    expect(await response.json()).toBe("Person");
  });

  it("opens an MCP page only once the record is written", async () => {
    const person = await newcomer(late, unused);
    let recorded: string | undefined;
    const secret = person.env.MCP_AUTH_SECRET;
    const env = {
      ...person.env,
      MCP_AUTH_SECRET: {
        get: async () => {
          recorded = await emailOfTenant(db, person.tenantId);
          return secret.get();
        },
      },
    } as unknown as Env;

    expect((await worker.fetch(new Request(`${ORIGIN}/apps`), env)).status).toBe(200);
    expect(recorded).toBe(person.email);
  });

  it("keeps the calendar feed address made by a first request", async () => {
    const tokensOf = (accountConfigId: string) =>
      db
        .prepare("SELECT COUNT(*) AS count FROM calendar_feed_token WHERE account_config_id = ?")
        .bind(accountConfigId)
        .first("count");
    const person = await newcomer(late, async (_request, identity) => {
      await db
        .prepare(
          "INSERT INTO calendar_feed_token (feed_token_id, account_config_id, calendar_id, token_hash, created_at, updated_at) VALUES (?, ?, 'calendar', ?, 0, 0)",
        )
        .bind(crypto.randomUUID(), identity.accountConfigId, crypto.randomUUID())
        .run();
      return Response.json({});
    });

    const response = await person.ask("/api/calendars/calendar/feed", { method: "PUT" });
    expect(response.status).toBe(200);
    expect(await tokensOf(deriveAccountConfigId(person.tenantId))).toBe(1);
  });
});
