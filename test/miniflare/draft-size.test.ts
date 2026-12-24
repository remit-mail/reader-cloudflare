import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import { afterAll, expect, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { API_BODY_MAX_BYTES, QUOTE_MAX_BYTES } from "../../src/api/host-limits";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";

const { DB, TENANT_MAIL } = testEnv as unknown as Env;
const env = {
  DB,
  TENANT_MAIL,
  ACCESS_DEV_IDENTITY: "drafts@remit.test",
  OPERATOR_EMAILS: "",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const bytesOf = (value: object): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

const save = (method: string, path: string, draft: object): Promise<Response> =>
  worker.fetch(
    new Request(`http://localhost/api${path}`, {
      method,
      headers: { "content-type": "application/json", "content-length": String(bytesOf(draft)) },
      body: JSON.stringify(draft),
    }),
    env,
  );

const accountOf = async (): Promise<string> => {
  const verified = await verifyAccessIdentity(new Request("http://localhost"), env);
  if (!verified.ok) throw new Error(verified.reason);
  const { tenantId } = verified.identity;
  const accountConfigId = deriveAccountConfigId(tenantId);
  return runInDurableObject(TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)), async (object) => {
    const { mail } = object as unknown as { mail: TenantRepositories };
    await ensureAccountConfig(mail.accountConfig, accountConfigId);
    const { accountId } = await mail.account.create({
      accountConfigId,
      username: "me@example.test",
      email: "me@example.test",
      authType: AccountAuthType.Password,
      passwordHash: "{}",
      imapHost: "imap.example.test",
      imapPort: 993,
      imapTls: true,
      imapStartTls: false,
      isActive: true,
      connectionState: ConnectionState.Authenticated,
    });
    return accountId;
  });
};

// A new tenant object fills its search index in alarms, which must not outlive the test.
afterAll(async () => {
  for (const id of await listDurableObjectIds(TENANT_MAIL)) {
    while (await runDurableObjectAlarm(TENANT_MAIL.get(id)));
  }
});

it("saves 100,000 written characters beside the largest quote the app may make", async () => {
  const quote = "q".repeat((QUOTE_MAX_BYTES - bytesOf({ textBody: "", htmlBody: "" })) / 2);
  expect(QUOTE_MAX_BYTES - bytesOf({ textBody: quote, htmlBody: quote })).toBeLessThan(2);
  const body = `${"w".repeat(100_000)}${quote}`;

  const created = await save("POST", "/outbox", {
    accountId: await accountOf(),
    toAddresses: ["you@example.test"],
    textBody: quote,
    htmlBody: quote,
  });
  const { outboxMessageId } = await created.json<{ outboxMessageId: string }>();
  const edited = await save("PATCH", `/outbox/${outboxMessageId}`, {
    textBody: body,
    htmlBody: body,
  });

  expect([created.status, edited.status]).toEqual([200, 200]);
  const saved = await edited.json<{ textBody: string; htmlBody: string }>();
  expect(saved.textBody === body && saved.htmlBody === body).toBe(true);
});

it("refuses a draft over the limit of a request", async () => {
  const refused = await save("POST", "/outbox", { textBody: "w".repeat(API_BODY_MAX_BYTES) });
  expect(refused.status).toBe(413);
  expect(await refused.json()).toMatchObject({ code: "PayloadTooLarge" });
});
