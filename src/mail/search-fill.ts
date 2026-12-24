import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { SearchIndex } from "@remit/drizzle-service";
import { refuseQuota } from "../error-kind";
import { log, withLogContext } from "../log";
import type { QueueEnvelope } from "../queue/routing";
import type { TenantRepositories } from "./memory-mailbox-lock";

// Names the columns and row numbers of the search index. A migration that empties
// the index changes this name in the same release, and every object fills it again.
export const SEARCH_LAYOUT = "date-ordered";

export const SEARCH_FILL_KEY = "searchFill";

const WAITING_JOBS_KEY = "searchFillWaitingJobs";

type SearchFill = { readonly layout: string } & (
  | {
      readonly state: "Filling";
      readonly startedAt: number;
      readonly indexed: number;
      readonly continuationToken?: string;
    }
  | { readonly state: "Filled" }
);

const readFill = ({ kv }: DurableObjectStorage): SearchFill | undefined =>
  kv.get<SearchFill>(SEARCH_FILL_KEY);

const waitingJobs = ({ kv }: DurableObjectStorage): readonly QueueEnvelope[] =>
  kv.get<readonly QueueEnvelope[]>(WAITING_JOBS_KEY) ?? [];

// One page holds up every other request of the tenant, and each message in it
// brings up to 512 KB of text.
const MESSAGES_PER_PAGE = 50;

export const changesWhatSearchFinds = ({ event: { type } }: QueueEnvelope): boolean =>
  type === "OrganizeJob" || type === "SenderCategoryBackApply";

// These jobs change the mail a search finds. Before the fill is done they would
// skip older mail and still report that they are complete, so the object keeps
// them until then. The check and the write are one step, so the end of the fill
// cannot come between them.
export const waitsForSearchFill = (
  storage: DurableObjectStorage,
  envelope: QueueEnvelope,
): boolean => {
  const { type } = envelope.event;
  if (!changesWhatSearchFinds(envelope)) return false;
  const fill = readFill(storage);
  if (fill?.state === "Filled") return false;
  storage.kv.put(WAITING_JOBS_KEY, [...waitingJobs(storage), envelope]);
  log.info("job waits for the search index", {
    event: "search.wait",
    type,
    indexed: fill?.indexed,
  });
  return true;
};

const handBackJobs = async (
  storage: DurableObjectStorage,
  queue: Queue<QueueEnvelope>,
): Promise<void> => {
  for (;;) {
    const [job, ...others] = waitingJobs(storage);
    if (job === undefined) return;
    await queue.send(job).catch(refuseQuota);
    storage.kv.put(WAITING_JOBS_KEY, others);
  }
};

// Cloudflare drops an alarm that failed six times in a row, so an object that
// starts with work left and no alarm sets it again.
export const resumeSearchFill = async (storage: DurableObjectStorage): Promise<void> => {
  const fill = readFill(storage);
  if (fill?.layout !== SEARCH_LAYOUT) {
    const startedAt = Date.now();
    storage.kv.put<SearchFill>(SEARCH_FILL_KEY, {
      layout: SEARCH_LAYOUT,
      state: "Filling",
      startedAt,
      indexed: 0,
    });
    await storage.setAlarm(startedAt);
    return;
  }
  if (fill.state === "Filled" && waitingJobs(storage).length === 0) return;
  if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now());
};

const fillPage = async (
  storage: DurableObjectStorage,
  queue: Queue<QueueEnvelope>,
  fill: Extract<SearchFill, { state: "Filling" }>,
  index: SearchIndex,
  threadMessage: TenantRepositories["threadMessage"],
  accountConfigId: string,
): Promise<void> => {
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
    storage.kv.put<SearchFill>(SEARCH_FILL_KEY, { layout: SEARCH_LAYOUT, state: "Filled" });
    log.info("search index filled", {
      event: "search.fill",
      indexed,
      durationMs: Date.now() - fill.startedAt,
    });
    return handBackJobs(storage, queue);
  }
  // Nothing is awaited between the position and the alarm, so they commit together.
  storage.kv.put<SearchFill>(SEARCH_FILL_KEY, { ...fill, indexed, continuationToken });
  await storage.setAlarm(Date.now());
};

// One page of the tenant's mail, newest first, for each alarm, so other requests
// run in between. A page that runs twice replaces its own documents. When handing
// the waiting jobs back fails, the retried alarm finds the fill done and goes on.
export const runSearchFill = async (
  { id, storage }: DurableObjectState,
  queue: Queue<QueueEnvelope>,
  index: SearchIndex,
  threadMessage: TenantRepositories["threadMessage"],
): Promise<void> => {
  const tenantId = id.name;
  if (tenantId === undefined) throw new Error("the search fill needs an object with a name");
  const fill = readFill(storage);
  if (fill === undefined) return;
  return withLogContext({ tenantId }, () =>
    fill.state === "Filled"
      ? handBackJobs(storage, queue)
      : fillPage(storage, queue, fill, index, threadMessage, deriveAccountConfigId(tenantId)),
  );
};
