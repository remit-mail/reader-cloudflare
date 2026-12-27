import type { AccountFinalizeEvent } from "@remit/account-worker/process";
import type { RemitClientDeps } from "@remit/backend/create-remit-client";
import type { WorkerEvent } from "@remit/imap-worker/process";
import { z } from "zod";

type ClientQueues = RemitClientDeps["queues"];

export type QueueName = keyof ClientQueues;

export type EventOn<Q extends QueueName> = Parameters<ClientQueues[Q]["send"]>[0]["body"];

export type ReaderEvent = EventOn<QueueName> | WorkerEvent | AccountFinalizeEvent;

/**
 * A job of a connected calendar. It goes on no queue: a long one would hold up everybody behind it,
 * so the Workflow of the jobs Worker runs each by itself.
 */
export type CalendarJobEvent = EventOn<"calendar">;

export type QueuedEvent = Exclude<ReaderEvent, CalendarJobEvent>;

export type QueueFamily = "sync" | "body" | "mutation" | "smtp" | "fanout" | "calendar";

// Only the jobs Worker consumes this queue, on every stage. No job on it touches the mail rows.
export const CALENDAR_FAMILY = "calendar";

// The families that work on the mailbox. The sync Worker runs them.
export type JobFamily = "sync" | "body" | "mutation";

export const isJobFamily = (family: QueueFamily): family is JobFamily =>
  family === "sync" || family === "body" || family === "mutation";

export const FAMILY_OF = {
  SYNC_MAILBOXES: "sync",
  SYNC_MESSAGES: "sync",
  SYNC_MESSAGE_BODY: "body",
  FLAG_PUSH: "mutation",
  PLACEMENT_MOVE_PUSH: "mutation",
  MAILBOX_CREATE: "mutation",
  MAILBOX_RENAME: "mutation",
  MAILBOX_DELETE: "mutation",
  MESSAGE_MOVE: "mutation",
  MESSAGE_DELETE: "mutation",
  MESSAGE_COPY: "mutation",
  EMPTY_TRASH: "mutation",
  APPEND_SENT_MESSAGE: "mutation",
  DELETE_ACCOUNT_OBJECTS: "mutation",
  SEND_MESSAGE: "smtp",
  AccountDelete: "fanout",
  AccountDataPurge: "fanout",
  FinalizeAccountDataPurge: "fanout",
  FinalizeAccountDelete: "fanout",
  AccountExport: "fanout",
  OrganizeJob: "fanout",
  SenderCategoryBackApply: "fanout",
  SenderNeverSpamBackApply: "fanout",
  CalendarRefresh: "calendar",
} as const satisfies Record<QueuedEvent["type"], QueueFamily>;

export const isQueued = (event: { readonly type: string }): event is QueuedEvent =>
  Object.hasOwn(FAMILY_OF, event.type);

export const MAX_RETRIES = {
  sync: 3,
  body: 3,
  mutation: 3,
  smtp: 2,
  fanout: 3,
  calendar: 2,
} as const satisfies Record<QueueFamily, number>;

export const attemptsOn = (family: QueueFamily): number => MAX_RETRIES[family] + 1;

// How long Cloudflare keeps a job on the mutation queue: the retention period of the queue, which
// infra/main.tf leaves at the default of four days.
export const MUTATION_JOB_KEPT_MS = 345_600 * 1000;

// As long as a running object may keep its old code. A refusal uses up a try, so when such
// releases follow each other closely, a job is refused once for each: a mutation and a fanout job
// have a try more for that.
const OTHER_RELEASE_DELAY_SECONDS = 300;

// Reader finishes a half-done folder delete on redelivery, folder sync reads
// stored bodies, and a clean-up can run before its mailbox is marked as removed,
// so what they wait for needs time before the tries run out: 10 s, then 100 s,
// then 1000 s for sync and 100 s again for a mutation or a fanout job, whose failure a person
// waits for.
export const retryDelaySeconds = (
  family: QueueFamily,
  attempt: number,
  errorKind: string,
): number =>
  errorKind === "otherRelease"
    ? OTHER_RELEASE_DELAY_SECONDS
    : 10 ** (family === "sync" ? attempt : Math.min(attempt, 2));

export const retryOptionsOf = (
  family: QueueFamily,
  attempt: number,
  errorKind: string,
): { delaySeconds: number } | undefined =>
  errorKind !== "otherRelease" && (family === "body" || family === "smtp")
    ? undefined
    : { delaySeconds: retryDelaySeconds(family, attempt, errorKind) };

export const DEAD_LETTER_SUFFIX = "dlq";

export const queueFamilyOf = (queue: string): string => queue.slice(queue.lastIndexOf("-") + 1);

const isQueueFamily = (suffix: string): suffix is QueueFamily => Object.hasOwn(MAX_RETRIES, suffix);

export type QueueRole =
  | { readonly kind: "consumed"; readonly family: QueueFamily }
  | { readonly kind: "deadLetter" }
  | { readonly kind: "unknown" };

export const roleOfQueue = (queue: string): QueueRole => {
  const suffix = queueFamilyOf(queue);
  if (isQueueFamily(suffix)) return { kind: "consumed", family: suffix };
  if (suffix === DEAD_LETTER_SUFFIX) return { kind: "deadLetter" };
  return { kind: "unknown" };
};

export interface QueueEnvelope<Event extends ReaderEvent = QueuedEvent> {
  readonly v: 1;
  readonly tenantId: string;
  readonly correlationId: string;
  /** On a job that sends a mail: the restore the mail database last went through. */
  readonly restore?: string | undefined;
  readonly event: Event;
}

export type QueueStamp = Pick<QueueEnvelope, "tenantId" | "correlationId" | "restore">;

export const envelopeOf = <Event extends ReaderEvent>(
  stamp: QueueStamp,
  event: Event,
): QueueEnvelope<Event> => ({
  v: 1,
  tenantId: stamp.tenantId,
  correlationId: stamp.correlationId,
  restore: stamp.restore,
  event,
});

const envelopeSchema = z.object({
  v: z.literal(1),
  tenantId: z.string().min(1),
  correlationId: z.string().min(1),
  restore: z.string().optional(),
  event: z.looseObject({ type: z.string() }),
});

export type ParsedEnvelope =
  | { readonly ok: true; readonly envelope: QueueEnvelope }
  | { readonly ok: false; readonly reason: string };

export const parseEnvelope = (body: unknown): ParsedEnvelope => {
  const parsed = envelopeSchema.safeParse(body);
  if (!parsed.success) return { ok: false, reason: parsed.error.message };
  const { event } = parsed.data;
  if (!isQueued(event)) return { ok: false, reason: `unknown event type ${event.type}` };
  return { ok: true, envelope: { ...parsed.data, event } };
};
