import { requestCalendarSync, runCalendarRefresh } from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import { putChangeBack } from "@remit/imap-worker/send-calendar-change";
import { createLogger } from "@remit/logger";
import { CALENDAR_FEED_MAX_BYTES, CALENDAR_READS_AT_ONCE } from "../api/host-limits";
import { UnservedEventError } from "../mail/reported-job";
import type { CalendarJobEvent, QueuedEvent } from "../queue/routing";

export const CALENDAR_JOB_TRIES = 3;

const remitLog = createLogger();

export const runCalendarJob = (event: QueuedEvent, client: RemitClient): Promise<void> => {
  switch (event.type) {
    case "CalendarRefresh":
      return runCalendarRefresh(client, event, remitLog, {
        readsAtOnce: CALENDAR_READS_AT_ONCE,
        maxFeedBytes: CALENDAR_FEED_MAX_BYTES,
      });
    default:
      throw new UnservedEventError("calendar", event.type);
  }
};

/** Reads a connected calendar, or sends one change of a person to it. */
export const runConnectedCalendarJob = (
  event: CalendarJobEvent,
  context: ProcessContext,
  attempt: number,
): Promise<void> => processEvent(event, context, attempt);

/**
 * Puts the change of a job that gave up back, also when its last try was cut off before it could.
 * It does nothing when that try did. A newer edit of the event goes back too when it was made while
 * this job was sending. The change can have arrived, so a read follows. A read that gave up has
 * nothing to put back: it kept its old cursor, so the next one brings the same.
 */
export const settleGivenUpJob = async (
  event: CalendarJobEvent,
  { client }: ProcessContext,
): Promise<void> => {
  if (event.type !== "PUSH_CALENDAR_CHANGE") return;
  const calendarId = await putChangeBack(client, event);
  if (!calendarId) return;
  const { accountId, accountConfigId } = event;
  await requestCalendarSync(client.queues.calendar, {
    accountId,
    accountConfigId,
    calendarId,
    requestedAt: Date.now(),
  });
};
