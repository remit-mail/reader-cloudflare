import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { CalendarListResponse } from "@remit/api-openapi-types";
import { signReport } from "@remit/backend/calendar-watch";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { calendarReportPath } from "../../../src/api/paths";
import type { Env } from "../../../src/env";
import type { CalendarJobEvent, QueueEnvelope } from "../../../src/queue/routing";
import { ORIGIN, workerWith } from "../../fixtures/sign-in";
import { GOOGLE_CLIENT, madeUpGoogle, signedInWithGoogle } from "../google";

const env = testEnv as unknown as Env;

vi.setConfig({ testTimeout: 20_000 });

const consoleSpies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

/** What the log says of each run of a kind of job, in order. */
const logged = (kind: CalendarJobEvent["type"]) =>
  consoleSpies
    .flatMap(({ mock }) =>
      mock.calls.map(([line], at) => ({
        line: String(line),
        order: mock.invocationCallOrder[at] ?? 0,
      })),
    )
    .filter(({ line }) => line.includes(`"type":"${kind}"`))
    .sort((left, right) => left.order - right.order)
    .map(({ line }) => JSON.parse(line))
    .map(({ event, attempt, outcome, errorKind }) => [event, attempt, outcome ?? errorKind]);

// One for the whole file: a test that runs out of time keeps its own, and then the next can't start.
let jobs: WorkflowIntrospector;

beforeAll(async () => {
  jobs = await introspectWorkflow(env.CALENDAR_JOBS);
  // Without the waits between two tries, and before an earlier edit is looked for again.
  await jobs.modifyAll(async (change) => {
    await change.disableRetryDelays();
    await change.disableSleeps();
  });
});

afterAll(() => jobs.dispose());

/** Waits for what the jobs do. */
const soon = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000 });

let waitedFor = 0;

/** Waits for every job of the test, also for one that another job started. */
const jobsEnded = async () => {
  for (;;) {
    const started = (await jobs.get()).slice(waitedFor);
    if (started.length === 0) return;
    // Counted before it ends, so that a job that never does holds up no other test.
    waitedFor += started.length;
    // A job that failed has ended too.
    await Promise.allSettled(started.map((job) => job.waitForStatus("complete")));
  }
};

// A job that is cut off while it loads a module leaves that `import()` open for good, because all
// callers in the test runner share it. The next test would then wait for it without an end.
afterEach(async () => {
  try {
    await soon(jobsEnded);
  } finally {
    vi.unstubAllGlobals();
    for (const spy of consoleSpies) spy.mockClear();
  }
}, 15_000);

const FERRY = {
  summary: "Ferry",
  start: { dateTime: "2026-12-08T07:00:00Z", timeZone: "UTC" },
  end: { dateTime: "2026-12-08T08:00:00Z", timeZone: "UTC" },
};
const WEEK = "from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z";

const signedIn = async (email: string) => {
  const person = await signedInWithGoogle(email);
  const { accountConfigId, api, inObject } = person;
  const started: { id: string; params: QueueEnvelope<CalendarJobEvent> }[] = [];
  const startJobsWith = (create: (job: (typeof started)[number]) => Promise<unknown>) =>
    inObject((stores) => {
      Object.assign((stores as unknown as { env: object }).env, { CALENDAR_JOBS: { create } });
    });
  await startJobsWith(async (job) => {
    const instance = await env.CALENDAR_JOBS.create(job);
    started.push(job);
    return { id: instance.id };
  });

  const calendar = async () => {
    const { items } = await (await api("GET", "/calendars")).json<CalendarListResponse>();
    const connected = items.find(({ source }) => source === "Connected");
    if (connected === undefined) throw new Error("no calendar is connected yet");
    return connected;
  };
  const list = async <T>(path: string) =>
    (await (await api("GET", path)).json<{ items: T[] }>()).items;
  return {
    ...person,
    /** The jobs that this person's requests started since the sign-in. */
    started,
    startJobsWith,
    calendar,
    /** Waits for the end of a read, and expects it to have read all. */
    read: () =>
      soon(async () => {
        const read = await calendar();
        expect(read.subscriptionCheckedAt).toBeGreaterThan(0);
        expect(read.subscriptionError).toBe("");
        return read;
      }),
    summaries: async () =>
      (await list<{ summary: string }>(`/calendar-events?${WEEK}`)).map(({ summary }) => summary),
    /** Where each change stands that is on its way or was put back. */
    openChanges: async () => {
      const { results } = await env.DB.prepare(
        "SELECT state FROM calendar_change WHERE account_config_id = ?",
      )
        .bind(accountConfigId)
        .all<{ state: string }>();
      return results.map(({ state }) => state);
    },
  };
};

type Person = Awaited<ReturnType<typeof signedIn>>;

const newEvent = ({ calendarId }: { calendarId: string }) => ({
  calendarId,
  eventId: crypto.randomUUID().replaceAll("-", ""),
  summary: "Made in Remit",
  start: "2026-12-09T07:00:00Z",
  end: "2026-12-09T08:00:00Z",
});

it("sends a change while a first read runs and the provider of somebody else hangs", async () => {
  const google = madeUpGoogle();
  const answers = Promise.withResolvers<void>();
  google.slow.by = async ({ person, what }) => {
    if (person === "hangs@remit.test" || what === "GET events") await answers.promise;
  };
  google.put("sends@remit.test", "ferry", FERRY);
  await signedIn("hangs@remit.test");
  const person = await signedIn("sends@remit.test");
  await soon(() =>
    expect(google.calls).toContainEqual({ person: "sends@remit.test", what: "GET events" }),
  );

  const made = await person.api("POST", "/calendar-events", newEvent(await person.calendar()));

  expect(made.status, await made.text()).toBe(200);
  await soon(() => expect(google.eventsOf("sends@remit.test").size).toBe(2));
  expect(await person.summaries()).toEqual(["Made in Remit"]);
  answers.resolve();
  await soon(async () =>
    expect((await person.summaries()).sort()).toEqual(["Ferry", "Made in Remit"]),
  );
  expect(google.eventsOf("sends@remit.test").size).toBe(2);
  expect(await person.openChanges()).toEqual([]);
});

it("answers 500 to a change whose job can't start, and takes it back", async () => {
  madeUpGoogle();
  const person = await signedIn("no-job@remit.test");
  const event = newEvent(await person.read());
  await person.startJobsWith(() => Promise.reject(new Error("Too Many Requests")));

  expect((await person.api("POST", "/calendar-events", event)).status).toBe(500);
  expect(consoleSpies.flatMap((spy) => spy.mock.calls).join()).toContain("Too Many Requests");
  expect(await person.summaries()).toEqual([]);
  expect(await person.openChanges()).toEqual([]);
});

it("lets an edit wait for the earlier one, and uses up no try", async () => {
  const google = madeUpGoogle();
  const person = await signedIn("edits@remit.test");
  const event = newEvent(await person.read());
  const answers = Promise.withResolvers<void>();
  google.slow.by = async ({ what }) => {
    if (what === "POST events") await answers.promise;
  };
  const made = await person.api("POST", "/calendar-events", event);
  const { calendarObjectId } = await made.json<{ calendarObjectId: string }>();
  await soon(() => expect(google.calls.at(-1)?.what).toBe("POST events"));

  const path = `/calendar-events/${calendarObjectId}?calendarId=${event.calendarId}`;
  expect((await person.api("PATCH", path, { summary: "Edited" })).status).toBe(200);
  const waits = () =>
    logged("PUSH_CALENDAR_CHANGE").filter(([, , outcome]) => outcome === "Retried");
  await soon(() => expect(waits().length).toBeGreaterThan(3));
  answers.resolve();

  await soon(async () => expect(await person.openChanges()).toEqual([]));
  expect(google.eventsOf("edits@remit.test").get(event.eventId)?.event).toMatchObject({
    summary: "Edited",
  });
  expect(await person.summaries()).toEqual(["Edited"]);
});

it("tries a change three times, stops each try after 15 minutes, and then puts it back", async () => {
  const google = madeUpGoogle();
  const person = await signedIn("cut-off@remit.test");
  const event = newEvent(await person.read());
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const beats: string[] = [];
  let tries = 0;
  // The 15 minutes of each try are over once it has reached Google.
  const short = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 15 * 60 * 1000 || tries === 3) return timeout(ms);
    const before = tries;
    const over = new AbortController();
    void vi
      .waitUntil(() => tries > before, { timeout: 10_000, interval: 5 })
      .finally(() => over.abort(new DOMException("15 minutes are over", "TimeoutError")));
    return over.signal;
  });
  onTestFinished(() => short.mockRestore());
  google.slow.by = async ({ what }) => {
    // Only the first try sends the event. The others look whether it arrived.
    if (what !== (tries === 0 ? "POST events" : `GET events/${event.eventId}`)) return;
    const beat = `try ${++tries}`;
    for (;;) {
      beats.push(beat);
      await scheduler.wait(5);
    }
  };

  expect((await person.api("POST", "/calendar-events", event)).status).toBe(200);
  await soon(async () => expect(await person.openChanges()).toEqual(["PutBack"]));
  expect(await person.summaries()).toEqual([]);

  const last = beats.length;
  await scheduler.wait(100);
  // A try that went on would beat again, beside the next one or after the last.
  expect(beats.length).toBe(last);
  expect(beats.filter((beat, at) => beat !== beats[at - 1])).toEqual(["try 1", "try 2", "try 3"]);
  expect(google.calls.filter(({ what }) => what === "POST events")).toHaveLength(1);
  // The change can have arrived, so the calendar is read once more.
  await soon(() =>
    expect(google.calls.filter(({ what }) => what === "GET events")).toHaveLength(2),
  );
  await soon(() =>
    expect(logged("PUSH_CALENDAR_CHANGE")).toEqual([
      ["queue.consume", 1, "Unreachable"],
      ["queue.consume", 2, "Unreachable"],
      ["queue.consume", 3, "Unreachable"],
      ["calendar.givenUp", undefined, "interrupted"],
      ["queue.consume", 1, "Acked"],
    ]),
  );

  // The Workflow keeps the wait it chose after each try, also when the test skips it.
  using failures = await (await env.CALENDAR_JOBS.get(person.started[0]?.id ?? "")).subscribe({
    filter: ["attempt_errored", "workflow_completed", "workflow_errored"],
  });
  const waits: unknown[] = [];
  for (;;) {
    const { value } = await failures.next();
    if (value?.type !== "attempt_errored") break;
    waits.push([value.retryDelayMs, value.error.message]);
  }
  // Only the log says what went wrong.
  expect(waits).toEqual([
    [10_000, "interrupted"],
    [100_000, "interrupted"],
    [undefined, "interrupted"],
  ]);
});

it("ends a first read that the app asks for again while it runs", async () => {
  const google = madeUpGoogle(100);
  const email = "asks@remit.test";
  for (let at = 0; at < 300; at += 1) google.put(email, `event${at}`, FERRY);
  const signedInAt = Promise.withResolvers<Person>();
  let pages = 0;
  let asks = 0;
  let isAsking = false;
  google.slow.by = async ({ what }) => {
    if (what !== "GET events") return;
    const person = await signedInAt.promise;
    pages += 1;
    if (isAsking || asks === 3) return;
    // This page waits until the read that the app asks for has begun beside it.
    isAsking = true;
    asks += 1;
    const before = pages;
    expect((await person.api("POST", "/calendars/refresh")).status).toBe(202);
    await soon(() => expect(pages).toBeGreaterThan(before));
    isAsking = false;
  };
  const person = await signedIn(email);
  signedInAt.resolve(person);

  await person.read();

  expect(asks).toBeGreaterThan(1);
  expect(await person.summaries()).toHaveLength(300);
});

it("reads a calendar once after a report, and never after a report that remit didn't sign", async () => {
  const google = madeUpGoogle();
  const email = "reported@remit.test";
  const person = await signedIn(email);
  const { calendarId } = await person.read();
  const send = workerWith();
  const report = async (state: string, token: string) =>
    (
      await send(
        new Request(`${ORIGIN}${calendarReportPath("google")}`, {
          method: "POST",
          headers: { "x-goog-resource-state": state, "x-goog-channel-token": token },
        }),
      )
    ).status;
  const token = google.watched.get(email) ?? "";
  google.put(email, "ferry", FERRY);

  const nobody = signReport({ accountConfigId: "nobody", id: calendarId }, GOOGLE_CLIENT);
  expect(await report("sync", token)).toBe(204);
  expect(await report("exists", nobody)).toBe(204);
  expect(await report("exists", `${token}x`)).toBe(401);
  // Google sends a report again after a 500 and not after a 429.
  vi.spyOn(env.DB, "prepare").mockImplementationOnce(() => {
    throw new Error("D1 DB is overloaded");
  });
  expect(await report("exists", token)).toBe(500);
  expect(person.started).toEqual([]);

  expect(await report("exists", token)).toBe(204);
  await soon(async () => expect(await person.summaries()).toEqual(["Ferry"]));
  expect(person.started.map(({ params }) => params.event)).toEqual([
    expect.objectContaining({ type: "SYNC_CALENDAR", calendarId }),
  ]);
});

it("starts no job of a calendar in a scheduler tick", async () => {
  madeUpGoogle();
  const person = await signedIn("ticks@remit.test");
  await person.read();
  expect((await person.api("POST", "/calendars/refresh")).status).toBe(202);
  const [
    {
      params: { tenantId },
    } = { params: { tenantId: "" } },
  ] = person.started.splice(0);

  const object = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  expect(await object.schedulerTick(tenantId, Date.now(), "tick")).toMatchObject({
    lostChangesFailed: 0,
  });

  expect(person.started).toEqual([]);
});
