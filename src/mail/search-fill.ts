import { deriveAccountConfigId } from "@remit/data-ports/id";
import { SearchIndex, type SqliteStore } from "@remit/drizzle-service";
import { and, eq, sql } from "drizzle-orm";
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

/**
 * Fills the search index from where it stopped, newest mail first, for at most one run. It answers
 * whether the index is full.
 *
 * The place is saved after the entries of its page, so a run that is cut off writes that page again,
 * which changes nothing. Two runs can work side by side: only the one at the saved place moves it on.
 */
export const fillSearchIndex = async (
  mail: MailStore,
  threadMessage: Pick<TenantRepositories["threadMessage"], "listByDate">,
  accountConfigId: string,
): Promise<boolean> => {
  const { db } = mail;
  const index = new SearchIndex(db, mail);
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
    await index.sync(items.map(({ threadMessageId }) => threadMessageId));
    await db
      .update(searchFillTable)
      .set({
        state: continuationToken === undefined ? "Filled" : "Filling",
        position: continuationToken ?? null,
        indexed: sql`${searchFillTable.indexed} + ${items.length}`,
      })
      .where(
        and(eq(searchFillTable.state, "Filling"), sql`${searchFillTable.position} IS ${position}`),
      );
    [place] = await readPlace();
    if (place?.state === "Filled") {
      log.info("search index filled", { event: "search.fill", indexed: place.indexed });
    }
    // In the mail object nothing else lets a request in before the run ends.
    await scheduler.wait(0);
  }
  if (place === undefined) throw new Error("the search index has no place to fill from");
  return place.state === "Filled";
};
