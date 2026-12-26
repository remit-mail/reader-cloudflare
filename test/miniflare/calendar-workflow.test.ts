import { introspectWorkflowInstance } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { QueueEnvelope, ReaderEvent } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";

const { CALENDAR_JOBS } = testEnv as unknown as { CALENDAR_JOBS: Workflow<QueueEnvelope> };

const consoleSpies = (["info", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

const logged = () =>
  consoleSpies
    .flatMap((spy) => spy.mock.calls.map(([line]) => JSON.parse(String(line))))
    .filter(({ event }) => event === "queue.consume" || event === "calendar.givenUp");

const serveFeed = (read: () => Promise<Response>) =>
  vi.stubGlobal("fetch", async (address: string) =>
    address.startsWith("https://calendar.example/") ? read() : new Response("colo=AMS\n"),
  );

afterEach(() => {
  vi.unstubAllGlobals();
  for (const spy of consoleSpies) spy.mockClear();
});

/** Runs a made-up job to its end, without the waits between two tries. */
const run = async (id: string, event: ReaderEvent, ends: "complete" | "errored") => {
  await using instance = await introspectWorkflowInstance(CALENDAR_JOBS, id);
  await instance.modify((change) => change.disableRetryDelays());
  await CALENDAR_JOBS.create({
    id,
    params: { v: 1, tenantId: id, correlationId: id, event },
  });
  await instance.waitForStatus(ends);

  // The Workflow keeps the wait it chose after each try, also when the test skips it.
  using failures = await (await CALENDAR_JOBS.get(id)).subscribe({
    filter: ["attempt_errored", "workflow_completed", "workflow_errored"],
  });
  const waits: (number | undefined)[] = [];
  const kept: string[] = [];
  for (;;) {
    const { value } = await failures.next();
    if (value?.type !== "attempt_errored") return { waits, kept };
    waits.push(value.retryDelayMs);
    kept.push(value.error.message);
  }
};

const refreshOf = (accountConfigId: string): ReaderEvent => ({
  type: "CalendarRefresh",
  accountConfigId,
  requestedAt: Date.now(),
});

const FEED = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Example//EN\r\nEND:VCALENDAR\r\n";

const subscriberOf = async (tenantId: string) => {
  serveFeed(async () => new Response(FEED));
  const { accountConfigId, api } = await personWith(tenantId);
  const subscribed = await api("POST", "/calendars", {
    displayName: "Ferry",
    urlSegment: "ferry",
    subscriptionUrl: "https://calendar.example/ferry.ics",
  });
  expect(subscribed.status).toBe(200);
  return accountConfigId;
};

it("ends after a try that worked", async () => {
  const accountConfigId = await subscriberOf("workflow-works");

  const { waits } = await run("works", refreshOf(accountConfigId), "complete");

  expect(waits).toEqual([]);
  expect(logged()).toEqual([
    expect.objectContaining({ event: "queue.consume", attempt: 1, outcome: "Acked", place: "AMS" }),
  ]);
});

it("tries a job three times, waits 10 and 100 seconds, and then does what is left", async () => {
  // The jobs Worker serves no such event from a Workflow.
  const event: ReaderEvent = { type: "AccountDelete", accountConfigId: "nobody" } as ReaderEvent;

  const { waits, kept } = await run("fails", event, "errored");

  expect(waits).toEqual([10_000, 100_000, undefined]);
  // Only the log says what went wrong.
  expect(kept).toEqual(["unknown", "unknown", "unknown"]);
  expect(logged()).toEqual([
    ...[1, 2, 3].map((attempt) =>
      expect.objectContaining({
        event: "queue.consume",
        attempt,
        outcome: "Retried",
        error: expect.stringContaining("no consumer for AccountDelete"),
      }),
    ),
    expect.objectContaining({ event: "calendar.givenUp", errorKind: "unknown" }),
  ]);
});

it("stops a run after 15 minutes, also the third, and only then goes on", async () => {
  const accountConfigId = await subscriberOf("workflow-hangs");
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    timeout(ms === 15 * 60 * 1000 ? 500 : ms),
  );
  const beats: string[] = [];
  let runs = 0;
  serveFeed(async () => {
    const beat = `run ${++runs}`;
    for (;;) {
      beats.push(beat);
      await scheduler.wait(5);
    }
  });
  consoleSpies[1]?.mockImplementation((line) => {
    if (JSON.parse(String(line)).event === "calendar.givenUp") beats.push("what is left");
  });

  const { kept } = await run("hangs", refreshOf(accountConfigId), "errored");
  await scheduler.wait(100);

  expect(kept).toEqual(["interrupted", "interrupted", "interrupted"]);
  // A run that went on would beat again after the next one began.
  expect(beats.filter((beat, at) => beat !== beats[at - 1])).toEqual([
    "run 1",
    "run 2",
    "run 3",
    "what is left",
  ]);
}, 30_000);
