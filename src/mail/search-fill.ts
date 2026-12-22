import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { SearchIndex } from "@remit/drizzle-service";
import { errorKindOf, messageOf, refuseQuota } from "../error-kind";
import { currentCorrelationId, log, withLogContext } from "../log";
import { envelopeOf, type QueueEnvelope, type ReaderEvent } from "../queue/routing";
import type { TenantRepositories } from "./memory-mailbox-lock";

// Names the columns and row numbers of the search index. A migration that empties
// the index changes this name in the same release, and every object fills it again.
export const SEARCH_LAYOUT = "unindexed-ids";

export const SEARCH_FILL_KEY = "searchFill";

type SearchFill = { readonly layout: string } & (
  | {
      readonly state: "Filling";
      readonly startedAt: number;
      readonly indexed: number;
      readonly continuationToken?: string;
    }
  | { readonly state: "Filled" }
);

const readFill = (storage: DurableObjectStorage): Promise<SearchFill | undefined> =>
  storage.get<SearchFill>(SEARCH_FILL_KEY);

// One page holds up every other request of the tenant, and each message in it
// brings up to 512 KB of text.
const MESSAGES_PER_PAGE = 50;

const WAIT_SECONDS = 60;

// These jobs change the mail a search finds. Before the fill is done they would
// skip older mail and still report that they are complete. The job goes back as a
// new message, because a retry would use up its tries.
export const waitsForSearchFill = async (
  storage: DurableObjectStorage,
  queue: Queue<QueueEnvelope>,
  event: ReaderEvent,
  tenantId: string,
): Promise<boolean> => {
  if (event.type !== "OrganizeJob" && event.type !== "SenderCategoryBackApply") return false;
  const fill = await readFill(storage);
  if (fill?.state === "Filled") return false;
  await queue
    .send(envelopeOf({ tenantId, correlationId: currentCorrelationId() }, event), {
      delaySeconds: WAIT_SECONDS,
    })
    .catch(refuseQuota);
  log.info("job waits for the search index", {
    event: "search.wait",
    type: event.type,
    indexed: fill?.indexed,
  });
  return true;
};

// Cloudflare drops an alarm that failed six times in a row, so whoever finds a
// fill without an alarm sets it again.
export const resumeSearchFill = async (storage: DurableObjectStorage): Promise<void> => {
  const fill = await readFill(storage);
  if (fill?.layout !== SEARCH_LAYOUT) {
    const startedAt = Date.now();
    await storage.put<SearchFill>(SEARCH_FILL_KEY, {
      layout: SEARCH_LAYOUT,
      state: "Filling",
      startedAt,
      indexed: 0,
    });
    await storage.setAlarm(startedAt);
    return;
  }
  if (fill.state === "Filled" || (await storage.getAlarm()) !== null) return;
  await storage.setAlarm(Date.now());
};

const fillPage = async (
  storage: DurableObjectStorage,
  index: SearchIndex,
  threadMessage: TenantRepositories["threadMessage"],
  accountConfigId: string,
): Promise<void> => {
  const fill = await readFill(storage);
  if (fill?.state !== "Filling") return;
  const { startedAt } = fill;

  // Reads the whole old index from disk, too long for a migration.
  const replaced = storage.sql.exec(
    "SELECT 1 FROM sqlite_master WHERE name = 'replaced_thread_message_fts'",
  );
  if (replaced.toArray().length > 0) {
    storage.sql.exec("DROP TABLE replaced_thread_message_fts");
    log.info("replaced search index dropped", { event: "search.fill" });
    await storage.setAlarm(Date.now());
    return;
  }

  const { items, continuationToken } = await threadMessage.listByDate(accountConfigId, {
    limit: MESSAGES_PER_PAGE,
    ...(fill.continuationToken !== undefined && { continuationToken: fill.continuationToken }),
  });
  await index.sync(items.map((item) => item.threadMessageId));
  const indexed = fill.indexed + items.length;
  if (continuationToken === undefined) {
    await storage.put<SearchFill>(SEARCH_FILL_KEY, { layout: SEARCH_LAYOUT, state: "Filled" });
    log.info("search index filled", {
      event: "search.fill",
      indexed,
      durationMs: Date.now() - startedAt,
    });
    return;
  }
  await storage.put<SearchFill>(SEARCH_FILL_KEY, { ...fill, indexed, continuationToken });
  await storage.setAlarm(Date.now());
};

// One page of the tenant's mail, newest first, for each alarm, so other requests
// run in between. A page that runs twice replaces its own documents.
export const runSearchFill = (
  { id, storage }: DurableObjectState,
  index: SearchIndex,
  threadMessage: TenantRepositories["threadMessage"],
): Promise<void> => {
  const tenantId = id.name;
  if (tenantId === undefined) throw new Error("the search fill needs an object with a name");
  return withLogContext({ tenantId }, () =>
    fillPage(storage, index, threadMessage, deriveAccountConfigId(tenantId)).catch(
      (error: unknown) => {
        log.error("search index fill failed", {
          event: "search.fill",
          errorKind: errorKindOf(error),
          error: messageOf(error),
        });
        throw error;
      },
    ),
  );
};
