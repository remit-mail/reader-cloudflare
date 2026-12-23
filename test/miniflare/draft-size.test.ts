import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import {
  API_BODY_MAX_BYTES,
  DRAFT_BODY_MAX_BYTES,
  QUOTE_MAX_BYTES,
} from "../../src/api/host-limits";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantMail } from "../../src/mail/tenant-mail";
import type { QueueEnvelope } from "../../src/queue/routing";

const { smtpPort, control } = inject("mailServer");
const { DB, TENANT_MAIL } = testEnv as unknown as Env;
const env = {
  DB,
  TENANT_MAIL,
  ACCESS_DEV_IDENTITY: "drafts@remit.test",
  OPERATOR_EMAILS: "",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const jobs: QueueEnvelope[] = [];
const queue = { send: async (job: QueueEnvelope) => void jobs.push(job) };

const api = (method: string, path: string, body?: string): Promise<Response> => {
  const length = String(new TextEncoder().encode(body).length);
  return worker.fetch(
    new Request(`http://localhost/api${path}`, {
      method,
      headers: { "content-type": "application/json", "content-length": length },
      ...(body === undefined ? {} : { body }),
    }),
    env,
  );
};

const LINE = "A line of the mail that is quoted – as it was written.\n";
const quoteOf = (jsonBytes: number) => {
  const half = LINE.repeat(
    Math.floor(jsonBytes / 2 / new TextEncoder().encode(JSON.stringify(LINE)).length),
  );
  return { textBody: half, htmlBody: `<blockquote>${half}</blockquote>` };
};

/** A JSON body of exactly this many bytes. */
const bodyOf = (jsonBytes: number, fields: object): string => {
  const empty = new TextEncoder().encode(JSON.stringify({ ...fields, subject: "" })).length;
  return JSON.stringify({ ...fields, subject: "s".repeat(jsonBytes - empty) });
};

let accountId: string;

beforeAll(async () => {
  const verified = await verifyAccessIdentity(new Request("http://localhost"), env);
  if (!verified.ok) throw new Error(verified.reason);
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName(verified.identity.tenantId));
  await runInDurableObject(stub, (object: TenantMail) => {
    const { env: own } = object as unknown as { env: object };
    Object.assign(own, { SYNC: queue, SMTP_QUEUE: queue, MUTATION_QUEUE: queue });
  });
  const created = await api(
    "POST",
    "/accounts",
    JSON.stringify({
      email: "drafts@remit.test",
      username: "drafts@remit.test",
      password: "password",
      imapHost: "127.0.0.1",
      imapPort: 1,
      imapTls: false,
      imapStartTls: false,
      smtpEnabled: true,
      smtpHost: "127.0.0.1",
      smtpPort,
      smtpTls: false,
      smtpStartTls: false,
    }),
  );
  ({ accountId } = await created.json<{ accountId: string }>());
});

// A new tenant object fills its search index in alarms, which must not outlive the test.
afterAll(async () => {
  for (const id of await listDurableObjectIds(TENANT_MAIL)) {
    while (await runDurableObjectAlarm(TENANT_MAIL.get(id)));
  }
});

it("saves and sends a draft of the largest size, with the largest quote in it", async () => {
  const draft = { accountId, toAddresses: ["you@remit.test"], ...quoteOf(QUOTE_MAX_BYTES) };
  const created = await api("POST", "/outbox", JSON.stringify(draft));
  expect(created.status).toBe(200);
  const { outboxMessageId } = await created.json<{ outboxMessageId: string }>();

  const { accountId: _, ...edit } = draft;
  const room = DRAFT_BODY_MAX_BYTES - new TextEncoder().encode(JSON.stringify(edit)).length;
  const written = "w".repeat(Math.floor(room / 2) - 100);
  const edited = {
    ...edit,
    textBody: `${written}${edit.textBody}`,
    htmlBody: `${written}${edit.htmlBody}`,
  };
  const saved = await api(
    "PATCH",
    `/outbox/${outboxMessageId}`,
    bodyOf(DRAFT_BODY_MAX_BYTES, edited),
  );
  expect(saved.status).toBe(200);
  const { textBody, htmlBody } = await saved.json<typeof edited>();
  expect(textBody === edited.textBody && htmlBody === edited.htmlBody).toBe(true);

  await fetch(`${control}/reset`, { method: "POST" });
  await fetch(`${control}/answer`, { method: "POST" });
  expect((await api("POST", `/outbox/${outboxMessageId}/send`)).status).toBe(200);
  const job = jobs.find(({ event }) => event.type === "SEND_MESSAGE");
  if (job === undefined) throw new Error("the send was not queued");
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName(job.tenantId));
  expect(await stub.consume("smtp", job, 1)).toMatchObject({ outcome: "Acked" });

  const sent = await api("GET", `/outbox/${outboxMessageId}`);
  expect(await sent.json()).toMatchObject({ status: "sent" });
  expect(await (await fetch(control)).json()).toEqual({ connections: 1, mails: 1 });
});

it.each([
  ["POST", "/outbox", "A draft", DRAFT_BODY_MAX_BYTES],
  ["PATCH", "/outbox/some-draft", "A draft", DRAFT_BODY_MAX_BYTES],
  ["POST", "/outbox/some-draft/attachments", "An API request body", API_BODY_MAX_BYTES],
  ["POST", "/accounts", "An API request body", API_BODY_MAX_BYTES],
])("refuses %s %s one byte over its limit, and says the limit", async (method, path, what, max) => {
  const refused = await api(method, path, bodyOf(max + 1, {}));
  expect(refused.status).toBe(413);
  expect(await refused.json()).toEqual({
    code: "PayloadTooLarge",
    message: `${what} is larger than the ${max} byte limit`,
  });
});
