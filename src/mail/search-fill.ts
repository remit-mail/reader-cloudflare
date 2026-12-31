import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { SqliteStore } from "@remit/drizzle-service";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { refuseQuota } from "../error-kind";
import { log, withLogContext } from "../log";
import { envelopeOf, type QueueEnvelope } from "../queue/routing";
import type { TenantRepositories } from "./memory-mailbox-lock";
import { searchFillTable } from "./search-fill-table";

export type MailStore = SqliteStore<Record<string, unknown>>;

// One page is one transaction, which holds up every request of the person, and each mail in it
// brings up to 512 KB of text.
const MAILS_PER_PAGE = 50;

// So the length of a run depends on neither the distance nor the size of the mailbox.
const PAGES_PER_RUN = 100;

// The kept jobs and the place of the release before the table `search_fill`.
const WAITING_JOBS_KEY = "searchFillWaitingJobs";
const FORMER_PLACE_KEY = "searchFill";

/**
 * Sets the bell when a migration has emptied the index. It rings from an alarm, which Cloudflare
 * tries again when the queue refuses. An object that starts before the index is full rings once
 * more, so a job that got lost holds nothing up.
 */
export const setSearchBell = async (storage: DurableObjectStorage): Promise<void> => {
  // Without its place, the release before fills the index again after a revert.
  storage.kv.delete(FORMER_PLACE_KEY);
  const { state } = storage.sql.exec("SELECT state FROM search_fill").one();
  if (state === "Filled" && storage.kv.get(WAITING_JOBS_KEY) === undefined) return;
  if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now());
};

/** Puts one job on the queue that fills the index, and the jobs that the release before kept. */
export const ringSearchBell = async (
  { id, storage }: DurableObjectState,
  queue: Queue<QueueEnvelope>,
): Promise<void> => {
  const tenantId = id.name;
  if (tenantId === undefined) throw new Error("the search bell needs an object with a name");
  const eventId = crypto.randomUUID();
  const fill = envelopeOf(
    { tenantId, correlationId: eventId },
    {
      type: "SearchFill",
      eventId,
      timestamp: Date.now(),
      accountConfigId: deriveAccountConfigId(tenantId),
    },
  );
  const kept = storage.kv.get<readonly QueueEnvelope[]>(WAITING_JOBS_KEY) ?? [];
  await withLogContext({ tenantId, correlationId: eventId }, async () => {
    await queue.sendBatch([fill, ...kept].map((body) => ({ body }))).catch(refuseQuota);
    storage.kv.delete(WAITING_JOBS_KEY);
    log.info("asked to fill the search index", { event: "search.bell", kept: kept.length });
  });
};

const words = (ids: readonly string[]): string =>
  ids.map((id) => `"${id.replaceAll('"', '""')}"`).join(" OR ");

// Drizzle can't make an FTS5 table, so a migration of its own does.
const entryTable = sqliteTable("thread_message_fts", {
  rowid: integer("rowid"),
  threadMessageId: text("thread_message_id"),
  accountConfigId: text("account_config_id"),
  mailboxId: text("mailbox_id"),
  sentDate: integer("sent_date"),
  listId: text("list_id"),
  subject: text("subject"),
  sender: text("sender"),
  body: text("body"),
});

const entriesOf = (threadMessageIds: readonly string[]): SQL => sql`rowid IN (
  SELECT rowid FROM thread_message_fts
  WHERE thread_message_fts MATCH ${`thread_message_id : (${words(threadMessageIds)})`}
    AND thread_message_id IN ${threadMessageIds}
)`;

// The entry that reader's `SearchIndex` writes, read and written in one statement. Reader reads the
// mail in one call and writes its entry in the next. From outside the object a move or a new text
// can come between those two, and the entry would lose it.
//
// A rowid is the second the mail was sent in, and then a number that counts on within that second.
const entryOf = (threadMessageId: string): SQL => sql`
  SELECT
    first + coalesce(
      (SELECT max(rowid) + 1 - first FROM thread_message_fts WHERE rowid >= first AND rowid < first + 1048576),
      0
    ) % 1048576,
    thread_message_id, account_config_id, mailbox_id, sent_date, coalesce(list_id, ''),
    coalesce(subject, ''), coalesce(from_name, '') || ' ' || coalesce(from_email, ''), coalesce(text, '')
  FROM (
    SELECT thread_message.*, message_search_text.text,
      min(max(sent_date / 1000, 0), 8589934591) * 1048576 AS first
    FROM thread_message LEFT JOIN message_search_text USING (message_id)
    WHERE thread_message_id = ${threadMessageId}
  )`;

/**
 * Fills the search index from where it stopped, newest mail first, for at most one run. It answers
 * whether the index is full.
 *
 * The entries of a page and its place commit together. Two runs can work side by side: writing an
 * entry again changes nothing, and only the run that is at the saved place moves it on.
 */
export const fillSearchIndex = async (
  { db, batch }: MailStore,
  threadMessage: Pick<TenantRepositories["threadMessage"], "listByDate">,
  accountConfigId: string,
): Promise<boolean> => {
  const readPlace = () => db.select().from(searchFillTable);
  let [place] = await readPlace();
  // Reads the whole old index from disk, too long for a migration.
  if (place?.state === "Filling" && place.position === null) {
    await db.run(sql`DROP TABLE IF EXISTS replaced_thread_message_fts`);
  }
  for (let page = 0; place?.state === "Filling" && page < PAGES_PER_RUN; page += 1) {
    const { position } = place;
    const { items, continuationToken } = await threadMessage.listByDate(accountConfigId, {
      limit: MAILS_PER_PAGE,
      ...(position !== null && { continuationToken: position }),
    });
    const ids = items.map(({ threadMessageId }) => threadMessageId);
    const saved = db
      .update(searchFillTable)
      .set({
        state: continuationToken === undefined ? "Filled" : "Filling",
        position: continuationToken ?? null,
        indexed: sql`${searchFillTable.indexed} + ${ids.length}`,
      })
      .where(
        and(eq(searchFillTable.state, "Filling"), sql`${searchFillTable.position} IS ${position}`),
      );
    await batch([
      ...(ids.length > 0 ? [db.delete(entryTable).where(entriesOf(ids))] : []),
      ...ids.map((id) => db.insert(entryTable).select(entryOf(id))),
      saved,
    ]);
    [place] = await readPlace();
    if (place?.state === "Filled") {
      log.info("search index filled", { event: "search.fill", indexed: place.indexed });
    }
  }
  if (place === undefined) throw new Error("the search index has no place to fill from");
  return place.state === "Filled";
};
