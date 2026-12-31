import { deriveAccountConfigId } from "@remit/data-ports/id";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
  outboxMessages,
  outboxSchedulingParts,
  threadMessages,
} from "@remit/drizzle-sqlite-schema";
import { buildOutboxAttachmentKey, type StorageService } from "@remit/storage-service";
import { and, eq, inArray, max, notInArray, or, sql } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { log } from "../log";
import type { MailPoint, MailPoints } from "../operator-settings-contract";

export interface PreparedRestore {
  readonly attempt: string;
  readonly undoBookmark: string;
}

export type RestoreCheck =
  | { readonly putBack: false }
  | {
      readonly putBack: true;
      readonly stoppedMails: number;
      readonly newestChange: number | null;
      readonly migrationsRunAgain: readonly string[];
    };

export interface Restored {
  readonly attempt: string;
  readonly at: number;
  readonly stoppedMails: number;
  readonly newestChange: number | null;
}

/** How long Cloudflare keeps the moments a database can go back to. */
export const HISTORY_MS = 30 * 24 * 60 * 60_000;

const ATTEMPT_KEY = "restoreAttempt";
const RESTORED_KEY = "restored";

const MAY_HAVE_BEEN_SENT =
  "This mailbox was put back to an earlier moment, when this message was waiting to go out. It may have been sent since. Look in your Sent folder before you send it again.";

// Reader sends none of these by itself. A restore stops a mail in any other state,
// also in one that a later version of reader brings: it may be waiting to go out.
// "failed" holds only for a mail that isn't about an event, and `waits` handles the rest.
const FINISHED_OR_WITH_THE_PERSON = [
  OutboxMessageStatus.draft,
  OutboxMessageStatus.failed,
  OutboxMessageStatus.sent,
  OutboxMessageStatus.unfiled,
];

// A database that went back forgets the restore, so its id is also kept outside
// it. Erasing the person deletes everything under this prefix.
const markerKeyOf = (tenantId: string): string =>
  `accounts/${deriveAccountConfigId(tenantId)}/mail-restore`;

/** The restore this database last went through. */
export const restoredOf = ({ kv }: DurableObjectStorage): Restored | undefined =>
  kv.get<Restored>(RESTORED_KEY);

/** Its id, stamped on every job that sends a mail. */
export const lastRestoreOf = (storage: DurableObjectStorage): string | undefined =>
  restoredOf(storage)?.attempt;

/**
 * Whether a send job is from before the last restore. Its mail may have gone out already, and the
 * database forgot it. Its last try or its dead letter would also fail a mail that the person sent
 * again since.
 */
export const isFromBeforeRestore = (
  stamped: string | undefined,
  lastRestore: string | undefined,
): boolean => {
  if (stamped === lastRestore) return false;
  log.info("send from before a restore dropped", { event: "mail.restore" });
  return true;
};

/**
 * When the last restore happened, as long as it can still be undone. Until then a
 * draft file from before it may belong to a draft that the undo brings back.
 */
export const undoableSince = (restored: Restored | undefined): number | undefined =>
  restored !== undefined && Date.now() < restored.at + HISTORY_MS ? restored.at : undefined;

/**
 * Keeps the files an undo needs when their draft is deleted, sent or loses a file.
 * The scheduler's sweep takes them once the restore can no longer be undone.
 */
export const keepingDraftFiles = (
  storage: StorageService,
  bucket: R2Bucket,
  since: () => number | undefined,
): StorageService => {
  const deleteOutboxAttachment: StorageService["deleteOutboxAttachment"] = async (...file) => {
    const restoredAt = since();
    if (restoredAt !== undefined) {
      const stored = await bucket.head(buildOutboxAttachmentKey(...file));
      if (stored !== null && stored.uploaded.getTime() < restoredAt) return;
    }
    await storage.deleteOutboxAttachment(...file);
  };
  return {
    ...storage,
    deleteOutboxAttachment,
    deleteOutboxAttachments: async (...draft) => {
      if (since() === undefined) return storage.deleteOutboxAttachments(...draft);
      for (const { outboxAttachmentId } of await storage.listOutboxAttachments(...draft)) {
        await deleteOutboxAttachment(...draft, outboxAttachmentId);
      }
    },
  };
};

const SECOND_MS = 1000;

/**
 * The points Cloudflare kept on both sides of a time. A lookup by time gives the
 * last point before that time, so a point's own time is the first one that gives it.
 */
export const mailPoints = async (
  storage: DurableObjectStorage,
  time: number,
): Promise<MailPoints> => {
  await storage.sync();
  const now = await storage.getCurrentBookmark();
  const asked = Date.now();
  // Cloudflare refuses a time from before the database existed. That is no point.
  const lookup = (at: number) => storage.getBookmarkForTime(at).catch(() => undefined);
  const bookmark = await lookup(time);

  // A lookup that failed for another reason would give a point the wrong time, or hide it.
  const twoAnswers = () => new Error("Cloudflare gave two answers for one time. Ask again.");

  // Halves the way from the time to another one, down to the second where the answer changes.
  const changeTowards = async (limit: number): Promise<{ same: number; other: number }> => {
    let same = time;
    let other = limit;
    while (Math.abs(other - same) > SECOND_MS) {
      const middle = Math.round((same + other) / 2);
      if ((await lookup(middle)) === bookmark) same = middle;
      else other = middle;
    }
    if (other !== limit && (await lookup(other)) === bookmark) throw twoAnswers();
    return { same, other };
  };

  const pointBefore = async (): Promise<MailPoint | undefined> =>
    bookmark === undefined
      ? undefined
      : { bookmark, at: (await changeTowards(asked - HISTORY_MS)).same };
  const pointAfter = async (): Promise<MailPoint | undefined> => {
    if ((await storage.getBookmarkForTime(asked)) === bookmark) return undefined;
    const { same, other: at } = await changeTowards(asked);
    if ((await lookup(same)) !== bookmark) throw twoAnswers();
    return { bookmark: await storage.getBookmarkForTime(at), at };
  };
  const [before, after] = await Promise.all([pointBefore(), pointAfter()]);
  return { now, ...(before && { before }), ...(after && { after }) };
};

export const armRestore = async (
  storage: DurableObjectStorage,
  bucket: R2Bucket,
  tenantId: string,
  bookmark: string,
): Promise<PreparedRestore> => {
  const attempt = crypto.randomUUID();
  // Before the restore is armed: the database that comes back cannot hold this id,
  // and the marker always does.
  storage.kv.put(ATTEMPT_KEY, attempt);
  await bucket.put(markerKeyOf(tenantId), attempt);
  return { attempt, undoBookmark: await storage.onNextSessionRestoreBookmark(bookmark) };
};

const newestChangeIn = (db: DrizzleSqliteDODatabase): number | null => {
  const times = [threadMessages, outboxMessages].flatMap(
    (table) =>
      db
        .select({ at: max(table.updatedAt) })
        .from(table)
        .get()?.at ?? [],
  );
  return times.length === 0 ? null : Math.max(...times);
};

// The mail to a guest says `failed` until it is on the queue, and saving or deleting the event
// again sends it. So a restore stops that one too.
const waits = (db: DrizzleSqliteDODatabase) =>
  or(
    notInArray(outboxMessages.status, FINISHED_OR_WITH_THE_PERSON),
    and(
      eq(outboxMessages.status, OutboxMessageStatus.failed),
      inArray(
        outboxMessages.outboxMessageId,
        db.select({ id: outboxSchedulingParts.outboxMessageId }).from(outboxSchedulingParts),
      ),
    ),
  );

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
  // The alarm's time went back with the database, but the scheduler does not
  // follow it. An alarm without work does nothing.
  await storage.setAlarm(Date.now());
  storage.transactionSync(() => {
    const newestChange = newestChangeIn(db);
    const stopped = db
      .update(outboxMessages)
      .set({
        status: OutboxMessageStatus.unfiled,
        lastError: MAY_HAVE_BEEN_SENT,
        sentAt: null,
        // Ends the send, so a job from before the restore can't write its result here.
        claimedAt: null,
        updatedAt: sql`max(${outboxMessages.updatedAt} + 1, ${Date.now()})`,
      })
      .where(waits(db))
      .returning({ outboxMessageId: outboxMessages.outboxMessageId })
      .all();
    // Drafts too: nothing here tells what the person sent after that moment.
    db.update(outboxMessages)
      .set({
        mayHaveArrivedAt: sql`coalesce(${outboxMessages.mayHaveArrivedAt}, ${outboxMessages.createdAt})`,
      })
      .run();
    storage.kv.put<Restored>(RESTORED_KEY, {
      attempt: marker,
      at: Date.now(),
      stoppedMails: stopped.length,
      newestChange,
    });
  });
};

export const checkRestore = (
  storage: DurableObjectStorage,
  attempt: string,
  startedAt: number,
): RestoreCheck => {
  const restored = restoredOf(storage);
  if (restored?.attempt !== attempt) return { putBack: false };
  const migrationsRunAgain = storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM __drizzle_migrations WHERE applied_at >= ? ORDER BY name",
      new Date(startedAt).toISOString(),
    )
    .toArray()
    .map(({ name }) => name);
  const { stoppedMails, newestChange } = restored;
  return { putBack: true, stoppedMails, newestChange, migrationsRunAgain };
};
