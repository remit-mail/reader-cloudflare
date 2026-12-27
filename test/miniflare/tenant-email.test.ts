import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { describe, expect, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { OperatorSettings } from "../../src/operator-settings";
import { emailOfTenant, enrolTenant, recordTenantEmail } from "../../src/tenant-email";

const db = (testEnv as unknown as { DB: D1Database }).DB;

const workerEnv = (email: string): Env =>
  ({ DB: db, ACCESS_DEV_IDENTITY: email }) as unknown as Env;

const operatorSettings = (): OperatorSettings =>
  new OperatorSettings(createExecutionContext(), workerEnv("unused@remit.test"));

const feedTokens = async (accountConfigId: string): Promise<number> => {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM calendar_feed_token WHERE account_config_id = ?")
    .bind(accountConfigId)
    .first<{ count: number }>();
  return row?.count ?? 0;
};

const addFeedToken = (accountConfigId: string): Promise<D1Result> =>
  db
    .prepare(
      "INSERT INTO calendar_feed_token (feed_token_id, account_config_id, calendar_id, token_hash, created_at, updated_at) VALUES (?, ?, 'calendar', ?, 0, 0)",
    )
    .bind(crypto.randomUUID(), accountConfigId, crypto.randomUUID())
    .run();

describe("tenant email join", () => {
  it("finds the mail tenant of a person admitted by Access", async () => {
    const email = `Person-${crypto.randomUUID()}@remit.test`;
    const verified = await verifyAccessIdentity(
      new Request("http://localhost/api/me"),
      workerEnv(email),
    );
    if (!verified.ok) throw new Error(verified.reason);
    const { tenantId } = await enrolTenant(db, verified.identity);
    await db
      .prepare(
        "INSERT INTO tenant_key (tenant_id, key_version, wrapped_key, iv) VALUES (?, 1, ?, ?)",
      )
      .bind(tenantId, new Uint8Array(32), new Uint8Array(12))
      .run();

    const settings = operatorSettings();
    expect(await settings.hasTenant(email.toLowerCase())).toBe(true);
    expect(await settings.listTenantEmails()).toContain(email.toLowerCase());
    for (const person of [email, tenantId]) {
      expect(await settings.mailPoints(person, "yesterday")).toMatchObject({
        message: expect.stringContaining("Give a time"),
      });
    }
    expect(await settings.restoreMail("stranger@remit.test", "bookmark")).toEqual({
      ok: false,
      armed: false,
      message: "stranger@remit.test has no mail.",
    });
    expect(await settings.hasTenant(`stranger-${crypto.randomUUID()}@remit.test`)).toBe(false);
  });

  it("reads an unchanged email with one statement and writes nothing", async () => {
    const prepared: string[] = [];
    const env = {
      ...workerEnv("returning@remit.test"),
      DB: {
        prepare: (query: string) => {
          prepared.push(query);
          return db.prepare(query);
        },
        batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      },
      OPERATOR_EMAILS: "",
      TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
      TENANT_MAIL: {
        idFromName: (name: string) => name,
        get: () => ({ api: async () => Response.json({}) }),
      },
    } as unknown as Env;
    const request = (): Promise<Response> =>
      worker.fetch(new Request("http://localhost/api/me"), env);

    expect((await request()).status).toBe(200);
    prepared.length = 0;
    expect((await request()).status).toBe(200);

    expect(prepared).toEqual([expect.stringMatching(/^select /)]);
  });

  it("replaces the stored email when it changes", async () => {
    await recordTenantEmail(db, "renamed-subject", "before@remit.test");
    await recordTenantEmail(db, "renamed-subject", "after@remit.test");

    expect(await emailOfTenant(db, "renamed-subject")).toBe("after@remit.test");
  });

  it("revokes the calendar feed tokens of a disabled person", async () => {
    const subject = crypto.randomUUID();
    const email = `disabled-${subject}@remit.test`;
    const bystander = deriveAccountConfigId(crypto.randomUUID());
    await recordTenantEmail(db, subject, email);
    await addFeedToken(deriveAccountConfigId(subject));
    await addFeedToken(bystander);

    await operatorSettings().revokePersonCredentials(email, true);

    expect(await feedTokens(deriveAccountConfigId(subject))).toBe(0);
    expect(await feedTokens(bystander)).toBe(1);
  });
});
