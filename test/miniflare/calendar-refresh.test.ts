import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { CalendarListResponse, CalendarResponse } from "@remit/api-openapi-types";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantMail } from "../../src/mail/tenant-mail";
import type { QueueEnvelope } from "../../src/queue/routing";

const ORIGIN = "http://localhost";
const SECRET = "private-stand-in";
const WEEK = "from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z";

const bindings = testEnv as unknown as Env;

const addressOf = (feed: string) => `https://calendar.example/${feed}/${SECRET}/basic.ics`;

const calendar = (summary: string) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Example//Published Calendar//EN",
    "BEGIN:VEVENT",
    "UID:ferry@calendar.example",
    "DTSTAMP:20261201T000000Z",
    "DTSTART:20261208T070000Z",
    "DTEND:20261208T080000Z",
    `SUMMARY:${summary}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

const consoleSpies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

const logged = () =>
  consoleSpies.flatMap((spy) => spy.mock.calls.map((line) => JSON.stringify(line)));

afterEach(() => vi.unstubAllGlobals());

/** A signed-in person, with what the Worker puts on the queue for them. */
const person = async (email: string) => {
  const queued: QueueEnvelope[] = [];
  let mailObject: DurableObjectStub<TenantMail> | undefined;
  const env = {
    ...bindings,
    ACCESS_DEV_IDENTITY: email,
    OPERATOR_EMAILS: "",
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
    TENANT_MAIL: {
      idFromName: (name: string) => bindings.TENANT_MAIL.idFromName(name),
      get: (id: DurableObjectId) => {
        mailObject = bindings.TENANT_MAIL.get(id);
        return mailObject;
      },
    },
  } as unknown as Env;
  const call = async (method: string, path: string, body?: object): Promise<Response> => {
    const sent = body === undefined ? undefined : JSON.stringify(body);
    return worker.fetch(
      new Request(`${ORIGIN}/api${path}`, {
        method,
        ...(sent !== undefined && {
          headers: { "content-type": "application/json", "content-length": String(sent.length) },
          body: sent,
        }),
      }),
      env,
    );
  };
  await call("GET", "/calendars");
  if (mailObject === undefined) throw new Error("no mail object was opened");
  await runInDurableObject(mailObject, (object: TenantMail) => {
    const own = (object as unknown as { env: Env }).env;
    Object.assign(own, {
      FANOUT_QUEUE: { send: async (envelope: QueueEnvelope) => void queued.push(envelope) },
    });
  });
  return {
    env,
    queued,
    subscribe: async (feed: string): Promise<CalendarResponse> => {
      const response = await call("POST", "/calendars", {
        displayName: feed,
        urlSegment: feed,
        subscriptionUrl: addressOf(feed),
      });
      expect(response.status).toBe(200);
      return response.json();
    },
    refresh: async (): Promise<number> => {
      const response = await call("POST", "/calendars/refresh");
      expect(response.status).toBe(202);
      return (await response.json<{ requestedAt: number }>()).requestedAt;
    },
    calendars: async () =>
      (await (await call("GET", "/calendars")).json<CalendarListResponse>()).items,
    summaries: async () =>
      (
        await (
          await call("GET", `/calendar-events?${WEEK}`)
        ).json<{
          items: { summary: string }[];
        }>()
      ).items.map(({ summary }) => summary),
  };
};

const deliver = async (env: Env, envelopes: readonly QueueEnvelope[]) => {
  const batch = createMessageBatch(
    "test-fanout",
    envelopes.map((body, index) => ({
      id: String(index),
      timestamp: new Date(),
      attempts: 1,
      body,
    })),
  );
  await worker.queue(batch, env);
  return getQueueResult(batch, createExecutionContext());
};

it("shows a changed feed after one call while another hangs and a third fails", async () => {
  const reader = await person("subscriber@remit.test");
  const neighbour = await person("neighbour@remit.test");
  let summary = "Ferry crossing";
  let isDown = false;
  const hanging = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (address: string) => {
    if (isDown && address === addressOf("hanging")) return hanging.promise;
    if (isDown && address === addressOf("failing")) throw new TypeError(`cannot load ${address}`);
    return new Response(calendar(summary));
  });
  for (const feed of ["hanging", "failing", "changing"]) await reader.subscribe(feed);
  await neighbour.subscribe("neighbour");
  isDown = true;
  summary = "Ferry crossing, one hour later";

  const requestedAt = await reader.refresh();
  await neighbour.refresh();
  expect(await reader.summaries()).not.toContain(summary);
  const delivered = deliver(reader.env, [...reader.queued, ...neighbour.queued]);

  await vi.waitFor(async () => {
    expect(await reader.summaries()).toContain(summary);
    expect(await neighbour.summaries()).toEqual([summary]);
  }, 10_000);
  hanging.reject(new DOMException(`cut off at ${addressOf("hanging")}`, "TimeoutError"));
  expect((await delivered).explicitAcks).toEqual(["0", "1"]);
  for (const {
    source,
    subscriptionCheckedAt,
    urlSegment,
    subscriptionError,
  } of await reader.calendars()) {
    if (source !== "Subscribed") continue;
    expect(subscriptionCheckedAt).toBeGreaterThanOrEqual(requestedAt);
    expect(subscriptionError === "").toBe(urlSegment === "changing");
    expect(subscriptionError).not.toContain(SECRET);
  }
  expect(JSON.stringify([...reader.queued, ...neighbour.queued])).not.toContain(SECRET);
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
}, 30_000);

it("reads a feed once for looks that pile up", async () => {
  const { env, queued, subscribe, refresh } = await person("two-screens@remit.test");
  const read = vi.fn(async () => new Response(calendar("Ferry crossing")));
  vi.stubGlobal("fetch", read);
  await subscribe("shared");
  read.mockClear();

  await refresh();
  await refresh();
  await deliver(env, queued);

  expect(queued).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(1);
});

it("queues nothing for a person without a subscription", async () => {
  const { refresh, queued } = await person("no-subscription@remit.test");

  await refresh();

  expect(queued).toEqual([]);
});
