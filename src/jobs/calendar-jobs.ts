import { runCalendarRefresh } from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import { createLogger } from "@remit/logger";
import { CALENDAR_FEED_MAX_BYTES, CALENDAR_READS_AT_ONCE } from "../api/host-limits";
import { UnservedEventError } from "../mail/reported-job";
import type { ReaderEvent } from "../queue/routing";

const remitLog = createLogger();

export const runCalendarJob = (event: ReaderEvent, client: RemitClient): Promise<void> => {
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
