import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
  composeSqliteRepositories,
  messageObjectsInMemory,
  syncStore,
} from "@remit/drizzle-service";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect, it, vi } from "vitest";
import dateOrdered from "../../migrations/mail/20261222192045_date_ordered_search/migration.sql";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { openAppStore } from "../../src/db/client";
import type { Env } from "../../src/env";
import { SEARCH_FILL_KEY, SEARCH_LAYOUT, waitsForSearchFill } from "../../src/mail/search-fill";
import type { TenantMail } from "../../src/mail/tenant-mail";
import type { QueueEnvelope, ReaderEvent } from "../../src/queue/routing";

const { DB, TENANT_MAIL } = env as unknown as Env;

const MESSAGES = 130;

const HOUR_MS = 60 * 60 * 1000;

const tenant = (name: string) => {
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName(name));
  const accountConfigId = deriveAccountConfigId(name);
  const inObject = <T>(
    run: (state: DurableObjectState, object: TenantMail) => T | Promise<T>,
  ): Promise<T> => runInDurableObject(stub, (object: TenantMail, state) => run(state, object));

  const fill = () => inObject(({ storage }) => storage.get<{ state: string }>(SEARCH_FILL_KEY));

  return {
    inObject,
    fill,
    restart: () => evictDurableObject(stub),
    filled: () =>
      vi.waitFor(async () => expect(await fill()).toMatchObject({ state: "Filled" }), 20_000),
    // The object as the release with the date-ordered index left it, with mail and
    // a permanent delete that waits for the worker.
    beforeRelease: () =>
      inObject(async ({ storage }) => {
        await storage.deleteAlarm();
        await storage.delete(SEARCH_FILL_KEY);
        storage.sql.exec("DROP TABLE IF EXISTS replaced_thread_message_fts");
        storage.sql.exec(dateOrdered);
        storage.sql.exec(
          "DELETE FROM __drizzle_migrations WHERE name = '20261222202012_undated_search'",
        );
        drizzle(storage).run(sql`
          with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MESSAGES})
          insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, subject, created_at, updated_at)
          select 'row' || i, ${accountConfigId}, 'thread' || i, 'message' || i, 'inbox', i, 0, i, (i / 3) * 1000, 1, 0, 'none', 0, 0, 'uncategorized', 'edition ' || i, 0, 0 from n`);
        storage.sql.exec(
          "INSERT INTO thread_message_fts (rowid, thread_message_id, account_config_id, subject) SELECT uid, thread_message_id, account_config_id, subject FROM thread_message",
        );
        storage.sql.exec("UPDATE thread_message SET is_deleted = 1 WHERE message_id = 'message7'");
        storage.sql.exec(
          "INSERT INTO message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date, envelope_id, root_body_part_id, status, sync_status, abandoned_mutation, created_at, updated_at) VALUES ('message7', 'inbox', 7, 7, 1, 7, '', '', 'deleting', 'pending', 'delete', 0, 0)",
        );
      }),
    tables: () =>
      inObject(({ storage }) =>
        storage.sql
          .exec("SELECT name FROM sqlite_master")
          .toArray()
          .map(({ name }) => name),
      ),
    found: () =>
      inObject(async ({ storage }) => {
        const mail = syncStore(drizzle(storage), CLOUDFLARE_SQLITE_LIMITS, (work) =>
          storage.transactionSync(work),
        );
        const { threadMessage } = composeSqliteRepositories(
          { app: openAppStore(DB, CLOUDFLARE_SQLITE_LIMITS), mail, search: mail },
          messageObjectsInMemory(),
        );
        const { items } = await threadMessage.searchByDate(
          accountConfigId,
          { query: "e" },
          { limit: 200 },
        );
        return items.map((item) => item.uid).sort((a, b) => a - b);
      }),
  };
};

const everyUid = Array.from({ length: MESSAGES }, (_, index) => index + 1);

it("fills the index again and gives a waiting delete back after going back", async () => {
  const mail = tenant("newer-release");
  await mail.beforeRelease();

  await mail.restart();
  await mail.filled();

  expect(await mail.found()).toEqual(everyUid);
  expect(await mail.tables()).not.toContain("replaced_thread_message_fts");
  expect(
    await mail.inObject(({ storage }) =>
      storage.sql.exec("SELECT status, sync_status, abandoned_mutation FROM message").toArray(),
    ),
  ).toEqual([{ status: "active", sync_status: "abandoned", abandoned_mutation: "delete" }]);
});

it("finishes a fill that was cut off after a page and lost its alarm", async () => {
  const mail = tenant("cut-off");
  await mail.beforeRelease();
  await mail.restart();
  await mail.filled();
  await mail.inObject(async ({ storage }, object) => {
    storage.sql.exec("DELETE FROM thread_message_fts");
    await storage.put(SEARCH_FILL_KEY, { layout: SEARCH_LAYOUT, state: "Filling", indexed: 0 });
    await object.alarm();
    await storage.deleteAlarm();
  });
  expect(await mail.fill()).toMatchObject({ state: "Filling", indexed: 50 });
  expect(await mail.found()).toEqual(everyUid.slice(-50));

  await mail.restart();
  await mail.filled();

  expect(await mail.found()).toEqual(everyUid);
});

it("sends a job that changes the mail it finds back until the index is filled", async () => {
  const mail = tenant("waiting-job");
  const sent: unknown[] = [];
  const queue = {
    send: async (...message: unknown[]) => void sent.push(message),
  } as unknown as Queue<QueueEnvelope>;
  const organize = { type: "OrganizeJob", organizeJobId: "job" } as ReaderEvent;
  const waits = (event: ReaderEvent) =>
    mail.inObject(({ storage }) => waitsForSearchFill(storage, queue, event, "tenant"));
  await mail.inObject(async ({ storage }) => {
    await storage.put(SEARCH_FILL_KEY, { layout: SEARCH_LAYOUT, state: "Filling", indexed: 50 });
    await storage.setAlarm(Date.now() + HOUR_MS);
  });

  expect(await waits(organize)).toBe(true);
  expect(sent).toEqual([
    [expect.objectContaining({ tenantId: "tenant", event: organize }), { delaySeconds: 60 }],
  ]);
  expect(await waits({ type: "AccountExport" } as ReaderEvent)).toBe(false);

  await mail.inObject(({ storage }) => storage.setAlarm(Date.now()));
  await mail.filled();

  expect(await waits(organize)).toBe(false);
});
