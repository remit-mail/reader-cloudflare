import { AsyncLocalStorage } from "node:async_hooks";

// This file and its callers go when reader stores a feed in parts.
const MAX_BYTES = 1_000_000;
const MAX_EVENTS = 2000;
const MAX_REPEATS = 200;

const TOO_LARGE = "this calendar is too large for now";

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

// Reader puts the code of a failed read in the reason it shows on the calendar.
const tooLarge = (): Error =>
  new Error(TOO_LARGE, { cause: Object.assign(new Error(TOO_LARGE), { code: TOO_LARGE }) });

// Reader stores a row for each date of a series, so a rule counts for about as many weekly ones.
const repeatsOf = (rule: string): number =>
  /FREQ=(?:DAILY|HOURLY|MINUTELY|SECONDLY)/i.test(rule) ? 10 : Math.min(10, rule.split(",").length);

/** Passes a feed on and fails as soon as it is over a limit. */
export const calendarFeedLimit = (turn?: Turn): TransformStream<Uint8Array, Uint8Array> => {
  const decoder = new TextDecoder("latin1");
  let bytes = 0;
  let events = 0;
  let repeats = 0;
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
      else if (inEvent) repeats += repeatsOf(line);
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) throw tooLarge();
      count(chunk);
      if (events > MAX_EVENTS || repeats > MAX_REPEATS) throw tooLarge();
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
