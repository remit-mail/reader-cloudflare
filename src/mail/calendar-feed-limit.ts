import { AsyncLocalStorage } from "node:async_hooks";
import type { ICalendarStore } from "@remit/data-ports";

// Temporary: this file and its callers go when reader stores a feed in parts (remit-mail/reader#1851).
const MAX_BYTES = 500_000;
const MAX_EVENTS = 1000;
// The dates of 200 weekly series, for the two years of each that reader stores.
const MAX_DATES = 21_000;

const TOO_LARGE = "this calendar is too large for now";
// What reader makes of a read that fails with TOO_LARGE as its code.
const READER_REASON = `the feed could not be reached (${TOO_LARGE})`;

type Turn = () => Promise<void>;

const turns = new AsyncLocalStorage<Turn>();

/** Lets the feeds of one person be read side by side, and parsed and stored one after another. */
export class CalendarFeedTurns {
  private last: Promise<void> = Promise.resolve();

  /** Runs work that reads at most one feed. Its turn starts once the feed is in and ends with the work. */
  run<T>(work: () => Promise<T>): Promise<T> {
    let finish = (): void => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const turn: Turn = () => {
      const before = this.last;
      this.last = before.then(() => done);
      return before;
    };
    return turns.run(turn, work).finally(finish);
  }
}

const tooLarge = (): Error =>
  new Error(TOO_LARGE, { cause: Object.assign(new Error(TOO_LARGE), { code: TOO_LARGE }) });

/** The answer to a request, without the claim that a feed that is too large was not reached. */
export const withPlainRefusal = async (response: Response): Promise<Response> =>
  response.status === 400
    ? new Response((await response.text()).replace(READER_REASON, TOO_LARGE), response)
    : response;

/** The store a refresh writes to, with the same correction for the reason on a calendar. */
export const withPlainReason = (store: ICalendarStore): ICalendarStore => ({
  repos: store.repos,
  commit: (writes) =>
    store.commit(
      writes.map((write) =>
        write.kind === "UpdateCollection" && write.patch.subscriptionError === READER_REASON
          ? { ...write, patch: { ...write.patch, subscriptionError: TOO_LARGE } }
          : write,
      ),
    ),
});

const MAX_DATES_OF_ONE_SERIES = 1000;
const WEEKLY_DATES = 105;
const DATES = new Map([
  ["YEARLY", 2],
  ["MONTHLY", 24],
  ["WEEKLY", WEEKLY_DATES],
  ["DAILY", 730],
]);

// About how many dates reader stores for a rule, rounded up where the rule is not a common one.
const datesOf = (line: string): number => {
  const parts = new Map(
    line
      .trim()
      .toUpperCase()
      .replace(/^RRULE[^:]*:/, "")
      .split(";")
      .map((part) => part.split("=") as [string, string | undefined]),
  );
  const lists = [...parts.values()].reduce((all, list = "") => all * list.split(",").length, 1);
  const everyWeek = /(?:^|,)[A-Z]/.test(parts.get("BYDAY") ?? "") && !parts.has("BYSETPOS");
  const everyMonth = parts.has("BYMONTHDAY") && !parts.has("BYMONTH");
  const dates = Math.max(
    DATES.get(parts.get("FREQ") ?? "") ?? MAX_DATES_OF_ONE_SERIES,
    everyWeek ? WEEKLY_DATES : 0,
    everyMonth ? 24 : 0,
  );
  return Math.min(MAX_DATES_OF_ONE_SERIES, dates * lists);
};

/** Passes a feed on and fails as soon as it is over a limit. */
export const calendarFeedLimit = (turn?: Turn): TransformStream<Uint8Array, Uint8Array> => {
  const decoder = new TextDecoder("latin1");
  let bytes = 0;
  let events = 0;
  let dates = 0;
  let inEvent = false;
  let rest = "\n";
  const count = (chunk: Uint8Array): void => {
    const text = (rest + decoder.decode(chunk)).replace(/\r?\n[ \t]/g, "");
    // The next chunk can go on with the last line, even after its line break.
    const end = Math.max(0, text.lastIndexOf("\n", text.length - 2));
    rest = text.slice(end);
    // A time zone has rules too, and those store nothing.
    for (const [line] of text
      .slice(0, end)
      .matchAll(/\n(?:BEGIN:VEVENT|END:VEVENT|(?:RRULE|RDATE)[;:][^\n]*)/gi)) {
      if (/^\nBEGIN/i.test(line)) {
        events += 1;
        inEvent = true;
      } else if (/^\nEND/i.test(line)) inEvent = false;
      else if (inEvent) dates += /^\nRDATE/i.test(line) ? line.split(",").length : datesOf(line);
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) throw tooLarge();
      count(chunk);
      if (events > MAX_EVENTS || dates > MAX_DATES) throw tooLarge();
      controller.enqueue(chunk);
    },
    flush: () => turn?.(),
  });
};

// Reader reads a feed with the global fetch and takes no other one when a calendar is added. Only
// that read asks for a calendar.
const platformFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  if (!new Headers(init?.headers).get("accept")?.startsWith("text/calendar")) {
    return platformFetch(input, init);
  }
  const turn = turns.getStore();
  const response = await platformFetch(input, init);
  return response.ok && response.body
    ? new Response(response.body.pipeThrough(calendarFeedLimit(turn)), response)
    : response;
};
