import { TIME_LOOKUP_PATH } from "../src/api/paths.ts";
import type { TimeLookupStep } from "../src/mail/time-lookup-step.ts";
import { accessHeaders, connect } from "./dev-api.ts";

// Measures on dev how far Cloudflare's lookup by time is off on a mail database, and
// whether an exact bookmark puts it back on its point (#335). It writes made-up rows in
// the agent's own mail database and removes them again. A number that disappoints is a
// result: only a step that fails makes this exit with an error.

const QUIET_MS = 150_000;
const WRITE_EVERY_MS = 1_000;
// Bookmarks are taken with the first half only. If taking one makes a point of its own,
// the second half has fewer points.
const WRITES_PER_HALF = 150;
const ASK_AT_ONCE_EVERY = 10;
const ASK_EVERY_MS = 4_000;
const TIMES_PER_CALL = 10;

interface Written {
  readonly row: number;
  readonly at: number;
  readonly bookmark: string;
}
interface Asked {
  readonly time: number;
  readonly bookmark: string;
}
interface Landed {
  readonly undoBookmark: string;
  readonly rows: number;
  readonly last: number | null;
}

const target = await connect();
const started = Date.now();

const step = async <T>(body: TimeLookupStep): Promise<T> => {
  const response = await fetch(new URL(TIME_LOOKUP_PATH, target.appUrl), {
    method: "POST",
    headers: { ...accessHeaders(target), "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`time lookup: step ${body.kind} answered ${response.status} ${text}`);
  }
  return JSON.parse(text) as T;
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const report = (line: string): void => console.log(`time lookup: ${line}`);
const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 23);
const seconds = (ms: number): number => Math.round(ms / 100) / 10;
// Without its last part, a checksum, a bookmark still sorts and is short enough to read.
const short = (bookmark: string): string => bookmark.split("-").slice(0, 3).join("-");

const write = () => step<Written>({ kind: "Write", bookmark: true });

const ask = async (times: readonly number[]): Promise<Asked[]> => {
  const asked: Asked[] = [];
  for (let from = 0; from < times.length; from += TIMES_PER_CALL) {
    const part = times.slice(from, from + TIMES_PER_CALL);
    const { bookmarks } = await step<{ bookmarks: string[] }>({ kind: "Lookup", times: part });
    asked.push(...part.map((time, index) => ({ time, bookmark: bookmarks[index] as string })));
  }
  return asked;
};

const lastIn = (writes: readonly Written[], bookmark: string): Written | undefined =>
  writes.findLast((written) => written.bookmark <= bookmark);

// How long after a change you must ask to get it. A minus means that a time from before
// the change gives it already, so a restore to that time lands too late.
const reportDelay = (what: string, writes: readonly Written[], sweep: readonly Asked[]): void => {
  const delays = writes.flatMap(({ at, bookmark }) => {
    const first = sweep.find((asked) => asked.bookmark >= bookmark);
    return first === undefined ? [] : [seconds(first.time - at)];
  });
  if (delays.length === 0) {
    report(`${what}: no lookup finds any of the ${writes.length} changes`);
    return;
  }
  delays.sort((left, right) => left - right);
  report(
    `${what}: ${writes.length} changes, ${writes.length - delays.length} never found; seconds until a lookup finds a change: least ${delays[0]}, middle ${delays[Math.floor(delays.length / 2)]}, most ${delays.at(-1)}`,
  );
};

const pointsBetween = (sweep: readonly Asked[], from: number, to: number): number =>
  new Set(sweep.filter(({ time }) => time >= from && time < to).map(({ bookmark }) => bookmark))
    .size;

const verdict = ({ rows, last }: Landed, expected: number): string =>
  `expected rows 1 to ${expected}, found ${rows} rows up to ${last}: ${rows === expected && last === expected ? "exact" : "NOT EXACT"}`;

const restore = async (bookmark: string, rowsBefore: number): Promise<Landed> => {
  const landed = await step<Landed>({ kind: "Restore", bookmark });
  // Without this, a restart that never came reads as a restore to the wrong point.
  if (landed.rows === rowsBefore) {
    throw new Error(
      `time lookup: the restore did not happen, there are still ${rowsBefore} rows. It is still armed: the next restart of this mail database brings made-up rows back, and the next run removes them`,
    );
  }
  return landed;
};

const tryRestore = async (
  what: string,
  bookmark: string,
  expected: number,
  all: number,
): Promise<void> => {
  const landed = await restore(bookmark, all);
  report(`restore to ${what}: ${verdict(landed, expected)}`);
  const undone = await restore(landed.undoBookmark, landed.rows);
  report(`undo of it: ${verdict(undone, all)}`);
};

const measure = async (): Promise<void> => {
  await step({ kind: "Start" });

  const quiet = await write();
  report(`one change at ${clock(quiet.at)}, then no request for ${seconds(QUIET_MS)} s`);
  await pause(QUIET_MS);

  report(`${2 * WRITES_PER_HALF} changes, one each ${seconds(WRITE_EVERY_MS)} s`);
  const busy: Written[] = [];
  const atOnce: Asked[] = [];
  for (let count = 1; count <= WRITES_PER_HALF; count++) {
    const next = Date.now() + WRITE_EVERY_MS;
    const written = await write();
    busy.push(written);
    if (count % ASK_AT_ONCE_EVERY === 0) atOnce.push(...(await ask([written.at])));
    await pause(next - Date.now());
  }
  const halfway = (busy.at(-1) as Written).at;
  for (let count = 1; count <= WRITES_PER_HALF; count++) {
    const next = Date.now() + WRITE_EVERY_MS;
    await step({ kind: "Write", bookmark: false });
    await pause(next - Date.now());
  }
  const last = await write();
  report(`last change at ${clock(last.at)}, then no request for ${seconds(QUIET_MS)} s`);
  await pause(QUIET_MS);

  const times: number[] = [];
  // From before the first change, so a lookup that lands too late shows as well.
  for (let time = quiet.at - 5 * ASK_EVERY_MS; time <= last.at + QUIET_MS; time += ASK_EVERY_MS)
    times.push(time);
  const askedFrom = Date.now();
  const sweep = await ask(times);
  report(`${times.length} lookups took ${seconds(Date.now() - askedFrom)} s`);

  const writes = [quiet, ...busy, last];
  for (const [index, { time, bookmark }] of sweep.entries()) {
    if (bookmark === sweep[index - 1]?.bookmark) continue;
    const landed = lastIn(writes, bookmark);
    report(
      `from ${clock(time)} on you get ${short(bookmark)}, ${landed === undefined ? "before the first change" : `with at least row ${landed.row} of ${clock(landed.at)}`}`,
    );
  }
  reportDelay("quiet, one change", [quiet], sweep);
  reportDelay("busy", busy, sweep);
  reportDelay("last change, then quiet", [last], sweep);
  report(
    `points while busy: ${pointsBetween(sweep, (busy[0] as Written).at, halfway)} with a bookmark after each change, ${pointsBetween(sweep, halfway, last.at)} without`,
  );
  const again = await ask(atOnce.map(({ time }) => time));
  const changed = atOnce.filter(({ bookmark }, index) => bookmark !== again[index]?.bookmark);
  report(
    `asked at the moment itself and again later: ${changed.length} of ${atOnce.length} answers changed`,
  );

  const middle = busy[Math.floor(busy.length / 2)] as Written;
  await tryRestore("an exact bookmark", middle.bookmark, middle.row, last.row);
  // Only a point from the busy part tells something about mail that keeps coming in. Each row of its
  // first half has a bookmark, so the rows after this restore also check the comparison above.
  const known = (busy.at(-1) as Written).row;
  const found = sweep.flatMap((asked) => {
    const row = lastIn(writes, asked.bookmark)?.row;
    return row === undefined || row === quiet.row || row >= known ? [] : [{ ...asked, row }];
  });
  const looked = found[Math.floor(found.length / 2)];
  if (looked === undefined)
    report("restore to a time: no lookup gave a point in the first busy half");
  else await tryRestore(`the time ${clock(looked.time)}`, looked.bookmark, looked.row, last.row);

  const after = await ask(times);
  const moved = sweep.filter(({ bookmark }, index) => bookmark !== after[index]?.bookmark);
  report(`the same lookups after the restores: ${moved.length} of ${times.length} answers changed`);
};

try {
  await measure();
} finally {
  await step({ kind: "Finish" });
  report(`the made-up rows are gone; it took ${seconds(Date.now() - started)} s`);
}
