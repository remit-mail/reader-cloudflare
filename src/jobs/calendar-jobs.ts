import { runCalendarRefresh } from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import { createLogger } from "@remit/logger";
import { CALENDAR_FEED_MAX_BYTES } from "../api/host-limits";
import { errorKindOf, messageOf } from "../error-kind";
import { log } from "../log";
import { UnservedEventError } from "../mail/mail-jobs";
import type { ReaderEvent } from "../queue/routing";

const remitLog = createLogger();

// The kind of the cause and not its text: a parser quotes the feed, and a feed can hold its own address.
const logFaults = (error: unknown): never => {
  for (const fault of error instanceof AggregateError ? error.errors : []) {
    log.error("calendar refresh failed", {
      event: "calendar.refresh",
      errorKind: errorKindOf(fault instanceof Error ? (fault.cause ?? fault) : fault),
      error: messageOf(fault),
    });
  }
  throw error;
};

export const runCalendarJob = (event: ReaderEvent, client: RemitClient): Promise<void> => {
  switch (event.type) {
    // Reader reads the feeds of a person side by side, so one that hangs holds up no other.
    case "CalendarRefresh":
      return runCalendarRefresh(client, event, remitLog, {
        maxFeedBytes: CALENDAR_FEED_MAX_BYTES,
      }).catch(logFaults);
    default:
      throw new UnservedEventError("calendar", event.type);
  }
};
