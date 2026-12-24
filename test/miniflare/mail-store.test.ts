import { env } from "cloudflare:workers";
import {
  composeSqliteRepositories,
  messageObjectsInMemory,
  SearchIndex,
} from "@remit/drizzle-service";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { mailContract } from "../../src/commit";
import { openAppStore } from "../../src/db/client";
import { mailCaller } from "../../src/mail-port/mail-call";
import { openMailStore } from "../../src/mail-port/mail-store";

const open = (tenant: string) => {
  const calls = { made: 0 };
  const { call } = mailCaller({
    storage: { get: async () => undefined },
    stub: () => {
      calls.made += 1;
      return env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenant));
    },
    tenantId: tenant,
    contract: mailContract,
    stop: () => {},
  });
  const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
  const app = openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS);
  const repositories = composeSqliteRepositories(
    { app, mail, search: mail },
    messageObjectsInMemory(),
  );
  return { calls, mail, ...repositories };
};

const message = (messageId: string, uid: number) => ({
  messageId,
  mailboxId: "mailbox",
  uid,
  sequenceNumber: uid,
  rfc822Size: 1,
  internalDate: 1,
});

it("reads back JSON, boolean and empty columns", async () => {
  const { message: messages } = open("columns");
  const classifierScores = [{ label: "Newsletter" as const, confidence: 0.5, confident: true }];

  await messages.create({ ...message("a", 1), hasListUnsubscribe: true, classifierScores });

  const stored = await messages.get("a");
  expect(stored).toMatchObject({
    classifierScores,
    spamVerdict: { state: "NotChecked" },
    hasListUnsubscribe: true,
    movedByRemit: false,
  });
  expect(stored.providerSpam ?? null).toBeNull();
  expect(stored.bodyStorageKey ?? null).toBeNull();
});

it("leaves nothing behind when a batch fails", async () => {
  const { mail, message: messages } = open("batch");
  await messages.create(message("a", 1));

  await expect(
    mail.batch([
      mail.db.run(sql`delete from message`),
      mail.db.run(sql`insert into message default values`),
    ]),
  ).rejects.toThrow("NOT NULL constraint failed");

  expect(await messages.get("a")).toMatchObject({ messageId: "a" });
});

it("sends ten reads started together in one call", async () => {
  const { calls, message: messages } = open("reads");
  const ids = Array.from({ length: 10 }, (_, index) => `m${index}`);
  await Promise.all(ids.map((id, index) => messages.create(message(id, index + 1))));
  calls.made = 0;

  const read = await Promise.all(ids.map((id) => messages.get(id)));

  expect(read.map((row) => row.messageId)).toEqual(ids);
  expect(calls.made).toBe(1);
});

// Reader keeps up to 524,288 characters of a message for search, and a call carries two
// bytes for each once one of them is outside Latin-1. Four writers that read and write ten
// such texts at the same moment ask for more than one call may carry, both ways.
it("splits the calls of writers whose texts together exceed one call", async () => {
  const { mail } = open("longest-texts");
  const ids = Array.from({ length: 40 }, (_, i) => String(i));
  for (const id of ids) {
    await mail.db.run(sql`
      insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, created_at, updated_at)
      values (${id}, 'config', ${id}, ${id}, 'inbox', ${Number(id)}, 0, 0, 0, 1, 0, 'none', 0, 0, 'uncategorized', 0, 0)`);
    await mail.db.run(sql`
      insert into message_search_text (message_id, text, created_at, updated_at) values (${id}, replace(hex(zeroblob(131072)), '0', 'я '), 0, 0)`);
  }

  const index = new SearchIndex(mail.db, mail);
  await Promise.all([0, 10, 20, 30].map((from) => index.sync(ids.slice(from, from + 10))));

  expect(
    await mail.db.get(
      sql`select count(*) as indexed, min(length(body)) as shortest from thread_message_fts`,
    ),
  ).toEqual({ indexed: ids.length, shortest: 524_288 });
}, 60_000);

it("reads more rows at once than one call may carry", async () => {
  const { mail } = open("large-read");
  await mail.db.run(sql`
    with recursive n(i) as (select 0 union all select i + 1 from n where i < 79)
    insert into message_search_text (message_id, text, created_at, updated_at)
    select i, replace(hex(zeroblob(131072)), '0', 'я '), 0, 0 from n`);

  const rows = await mail.db.all<{ id: string; text: string }>(
    sql`select message_id as id, text from message_search_text order by cast(message_id as integer)`,
  );

  expect(rows.map(({ id }) => id)).toEqual(Array.from({ length: 80 }, (_, i) => String(i)));
  expect(new Set(rows.map(({ text }) => text.length))).toEqual(new Set([524_288]));
}, 60_000);
