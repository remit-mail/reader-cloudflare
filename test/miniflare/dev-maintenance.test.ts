import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { afterEach, expect, inject, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { MailPoints } from "../../src/operator-settings-contract";
import { personWith } from "../fixtures/person";
import { remember } from "../fixtures/point-in-time";

const TEAM = "team.example.com";
const AGENT = "agent.access";
const MAILER = "mailer.access";
const COUNT = "/api/dev/removed-mailbox-count";
const POINTS = "/api/dev/mail-points";
const RESTORE = "/api/dev/mail-restore";
const LARGE_MAIL = "/api/dev/large-mail-check";

const env = testEnv as unknown as Env;
const devEnv = {
  DB: env.DB,
  MAIL: env.MAIL,
  TENANT_MAIL: env.TENANT_MAIL,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: "app",
  AGENT_TENANT: AGENT,
  DEV_MAINTENANCE: "on",
} as unknown as Env;

const { DEV_MAINTENANCE: _, ...prodEnv } = devEnv;

const keys = (await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const encoded = (value: unknown): string =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

const accessToken = async (who: Record<string, string>): Promise<string> => {
  const claims = {
    iss: `https://${TEAM}`,
    aud: ["app"],
    exp: Math.floor(Date.now() / 1000) + 60,
    ...who,
  };
  const signed = `${encoded({ alg: "RS256", kid: "key" })}.${encoded(claims)}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${base64Url(new Uint8Array(signature))}`;
};

const post = async (env: unknown, path: string, token?: string, body?: unknown) => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ keys: [{ ...jwk, kid: "key", alg: "RS256", use: "sig" }] }),
  );
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      ...(body !== undefined && { body: JSON.stringify(body) }),
      headers: token === undefined ? {} : { "cf-access-jwt-assertion": token },
    }),
    env as Env,
  );
};

const count = (env: unknown, token?: string) => post(env, COUNT, token);

afterEach(() => {
  vi.restoreAllMocks();
});

const agent = () => accessToken({ sub: "", common_name: AGENT });

it("lets nobody but the agent token on dev count, find points, restore or check a large mail", async () => {
  const others = [
    [undefined, 401],
    [await accessToken({ sub: "person", email: "operator@remit.test" }), 401],
    [await accessToken({ sub: "", common_name: "another.access" }), 403],
  ] as const;
  for (const path of [COUNT, POINTS, RESTORE, LARGE_MAIL]) {
    for (const [token, status] of others) {
      expect((await post(devEnv, path, token, {})).status).toBe(status);
    }
    expect((await post(prodEnv, path, await agent(), {})).status).toBe(404);
  }
});

it("gives the points of the agent's own mail database, and puts it back only to a bookmark", async () => {
  const { inObject } = await personWith(AGENT);
  await inObject((_, state) => remember(state));
  const time = new Date().toISOString();
  const { now } = await (await post(devEnv, POINTS, await agent(), { time })).json<MailPoints>();
  await inObject((_, { storage }) => storage.kv.put("later", true));

  const restored = await post(devEnv, RESTORE, await agent(), { bookmark: now });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ bookmark: now, stoppedMails: 0 });
  expect(await inObject((_, { storage }) => storage.kv.get("later"))).toBeUndefined();

  for (const [path, body] of [
    [POINTS, {}],
    [POINTS, { time: "yesterday" }],
    [RESTORE, {}],
    [RESTORE, { bookmark: time }],
  ] as const) {
    expect((await post(devEnv, path, await agent(), body)).status).toBe(400);
  }
});

it("counts, and answers with the error of a mail database that it cannot read", async () => {
  const { inObject } = await personWith(AGENT);
  await env.DB.prepare(
    "INSERT INTO tenant_key (tenant_id, key_version, wrapped_key, iv) VALUES (?, 1, x'00', x'00')",
  )
    .bind(AGENT)
    .run();
  expect(await (await count(devEnv, await agent())).json()).toMatchObject({ missing: 1 });

  await env.DB.prepare(
    "INSERT INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)",
  )
    .bind(deriveAccountConfigId(AGENT), AGENT)
    .run();
  const counted = await count(devEnv, await agent());
  expect(counted.status).toBe(200);
  expect(await counted.json()).toMatchObject({ expected: 1, counted: 1, missing: 0 });

  await inObject((_, { storage }) => storage.sql.exec("DROP TABLE mailbox_flag"));
  const failed = await count(devEnv, await agent());
  expect(failed.status).toBe(500);
  expect(await failed.text()).toContain("no such table: mailbox_flag");
});

it("sends a large mail once and files one copy, in memory and on dev only", async () => {
  const { smtpPort, control } = inject("mailServers").devMaintenance;
  const person = await personWith(MAILER);
  const mailerEnv = { ...devEnv, AGENT_TENANT: MAILER };
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await person.api(method, path, body);
    if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);
    return response.json();
  };
  const { accountId } = await api<{ accountId: string }>("POST", "/accounts", {
    email: "agent@remit.test",
    username: "agent",
    password: "password",
    imapHost: "127.0.0.1",
    imapPort: smtpPort,
    imapTls: false,
    imapStartTls: false,
    smtpEnabled: true,
    smtpHost: "127.0.0.1",
    smtpPort,
    smtpTls: false,
    smtpStartTls: false,
  });
  const file = Buffer.alloc(300_000, "smoke\n");
  // Both were cut off in an earlier run: one of another run, and one that starts again.
  const cutOff = async (outboxAttachmentId: string): Promise<string> => {
    const { outboxMessageId } = await api<{ outboxMessageId: string }>("POST", "/outbox", {
      accountId,
      toAddresses: ["smoke@example.com"],
      subject: "Large mail",
      textBody: "Never sent.",
    });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const room = { maxTotalBytes: file.length, maxCount: 1, nowSeconds };
    await person.inObject(async ({ mail, storage }) => {
      const { accountConfigId } = person;
      const owner = { accountConfigId, accountId, outboxMessageId, outboxAttachmentId };
      await mail.outboxAttachment.reserve(
        {
          ...owner,
          filename: "large.txt",
          contentType: "text/plain",
          sizeBytes: file.length,
          storageKey: outboxAttachmentId,
          reservationExpiresAt: nowSeconds + 60,
        },
        room,
      );
      await storage.storeOutboxAttachment({ ...owner, content: file });
      await mail.outboxAttachment.markStored(
        accountConfigId,
        outboxAttachmentId,
        file.length,
        room,
      );
      await mail.outboxMessage.update(accountConfigId, outboxMessageId, {
        status: OutboxMessageStatus.sending,
      });
    });
    return outboxMessageId;
  };
  await cutOff("left");
  const outboxMessageId = await cutOff("again");
  const checked = async () =>
    post(mailerEnv, LARGE_MAIL, await accessToken({ sub: "", common_name: MAILER }), {
      outboxMessageId,
    });

  const refused = await checked();
  expect(refused.status).toBe(500);
  expect(await refused.text()).toContain("only dev checks a large mail");

  await person.inObject((stores) =>
    Object.assign((stores as unknown as { env: object }).env, { DEV_MAINTENANCE: "on" }),
  );
  const answer = await checked();
  if (!answer.ok) throw new Error(await answer.text());
  const { sent, filed } = await answer.json<{ sent: number[]; filed: number[] }>();
  expect(sent).toHaveLength(1);
  expect(filed).toEqual(sent);
  expect(sent[0]).toBeGreaterThan(file.length * (4 / 3));

  expect(await api("GET", "/outbox")).toMatchObject({ items: [] });
  expect((await env.MAIL.list()).objects.filter(({ size }) => size === file.length)).toEqual([]);
  expect(person.jobs.map(({ event }) => event.type)).toEqual(["SYNC_MAILBOXES"]);
  vi.restoreAllMocks();
  expect(await (await fetch(control)).json()).toMatchObject({ connections: 0 });
});
