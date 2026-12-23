import { deriveAccountConfigId } from "@remit/data-ports/id";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { outboxMessages } from "@remit/drizzle-sqlite-schema";
import { inArray, sql } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";

export type RestorePoint =
  | { readonly kind: "Time"; readonly at: number }
  | { readonly kind: "Bookmark"; readonly bookmark: string };

export interface PreparedRestore {
  readonly attempt: string;
  readonly bookmark: string;
  readonly undoBookmark: string;
}

export type RestoreCheck =
  | { readonly putBack: false }
  | {
      readonly putBack: true;
      readonly stoppedMails: number;
      readonly migrationsRunAgain: readonly string[];
    };

interface Restored {
  readonly attempt: string;
  readonly at: number;
  readonly stoppedMails: number;
}

/** How long Cloudflare keeps the moments a database can go back to. */
export const HISTORY_MS = 30 * 24 * 60 * 60_000;

const ATTEMPT_KEY = "restoreAttempt";
const RESTORED_KEY = "restored";

const MAY_HAVE_BEEN_SENT =
  "This mailbox was put back to an earlier moment, when this message was waiting to go out. It may have been sent since. Look in your Sent folder before you send it again.";

// A database that went back forgets the restore, so its id is also kept outside
// it. Erasing the person deletes everything under this prefix.
const markerKeyOf = (tenantId: string): string =>
  `accounts/${deriveAccountConfigId(tenantId)}/mail-restore`;

const restoredOf = ({ kv }: DurableObjectStorage): Restored | undefined =>
  kv.get<Restored>(RESTORED_KEY);

/** The restore this database last went through, stamped on every job that sends a mail. */
export const lastRestoreOf = (storage: DurableObjectStorage): string | undefined =>
  restoredOf(storage)?.attempt;

/**
 * Whether the last restore can still be undone. Until then a draft file without a
 * row here may belong to a draft that the undo brings back.
 */
export const canUndoRestore = (storage: DurableObjectStorage): boolean => {
  const restored = restoredOf(storage);
  return restored !== undefined && Date.now() < restored.at + HISTORY_MS;
};

export const armRestore = async (
  storage: DurableObjectStorage,
  bucket: R2Bucket,
  tenantId: string,
  point: RestorePoint,
): Promise<PreparedRestore> => {
  const bookmark =
    point.kind === "Bookmark" ? point.bookmark : await storage.getBookmarkForTime(point.at);
  const attempt = crypto.randomUUID();
  // After the bookmark is found and before the restore is armed: the database
  // that comes back cannot hold this id, and the marker always does.
  storage.kv.put(ATTEMPT_KEY, attempt);
  await bucket.put(markerKeyOf(tenantId), attempt);
  return { attempt, bookmark, undoBookmark: await storage.onNextSessionRestoreBookmark(bookmark) };
};

/**
 * Stops every waiting mail of a database that went back, once. A mail that waited
 * at that moment may have gone out since, and nothing stored here can tell.
 */
export const stopWaitingMails = async (
  storage: DurableObjectStorage,
  db: DrizzleSqliteDODatabase,
  bucket: R2Bucket,
  tenantId: string,
): Promise<void> => {
  const marker = await (await bucket.get(markerKeyOf(tenantId)))?.text();
  if (marker === undefined) return;
  if (marker === storage.kv.get(ATTEMPT_KEY) || marker === lastRestoreOf(storage)) return;
  storage.transactionSync(() => {
    const stopped = db
      .update(outboxMessages)
      .set({
        status: OutboxMessageStatus.unfiled,
        lastError: MAY_HAVE_BEEN_SENT,
        sentAt: null,
        updatedAt: sql`max(${outboxMessages.updatedAt} + 1, ${Date.now()})`,
      })
      .where(
        inArray(outboxMessages.status, [OutboxMessageStatus.queued, OutboxMessageStatus.sending]),
      )
      .returning({ outboxMessageId: outboxMessages.outboxMessageId })
      .all();
    storage.kv.put<Restored>(RESTORED_KEY, {
      attempt: marker,
      at: Date.now(),
      stoppedMails: stopped.length,
    });
  });
};

export const checkRestore = async (
  storage: DurableObjectStorage,
  attempt: string,
  startedAt: number,
): Promise<RestoreCheck> => {
  // The alarm's time went back with the database, but the scheduler does not
  // follow it. An alarm without work does nothing.
  await storage.setAlarm(Date.now());
  const restored = restoredOf(storage);
  if (restored?.attempt !== attempt) return { putBack: false };
  const migrationsRunAgain = storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM __drizzle_migrations WHERE applied_at >= ? ORDER BY name",
      new Date(startedAt).toISOString(),
    )
    .toArray()
    .map(({ name }) => name);
  return { putBack: true, stoppedMails: restored.stoppedMails, migrationsRunAgain };
};
