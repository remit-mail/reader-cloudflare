import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { afterEach, expect, it, vi } from "vitest";
import { openAppDb } from "../../src/db/client";
import { tenantAccountConfigs, tenantKeys } from "../../src/db/schema";
import type { Env } from "../../src/env";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import { TenantMail } from "../../src/mail/tenant-mail";
import { tickEveryTenant } from "../../src/scheduler";

const env = testEnv as unknown as Env;

const NOW = Date.parse("2026-12-07T10:00:00Z");
const MINUTE_MS = 60 * 1000;
const SECRET = "private-stand-in";

const addressOf = (name: string) => `https://calendar.example/${name}/${SECRET}/basic.ics`;

const feed = (summary: string) =>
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

const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

const logged = () => spies.flatMap((spy) => spy.mock.calls.map(([line]) => String(line)));

afterEach(() => {
  for (const spy of spies) spy.mockClear();
});

const inMail = <T>(tenantId: string, run: (mail: TenantRepositories) => Promise<T>): Promise<T> =>
  runInDurableObject(env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)), (object) =>
    run((object as unknown as { mail: TenantRepositories }).mail),
  );

const person = async (tenantId: string): Promise<void> => {
  const db = openAppDb(env.DB);
  await db.insert(tenantKeys).values({
    tenantId,
    keyVersion: 1,
    wrappedKey: new Uint8Array(1),
    iv: new Uint8Array(1),
  });
  await db
    .insert(tenantAccountConfigs)
    .values({ accountConfigId: deriveAccountConfigId(tenantId), tenantId });
};

const subscribe = (tenantId: string, name: string) =>
  inMail(tenantId, ({ calendarCollection }) =>
    calendarCollection.create({
      accountConfigId: deriveAccountConfigId(tenantId),
      urlSegment: name,
      displayName: name,
      source: "Subscribed",
      subscriptionUrl: addressOf(name),
      subscriptionEnabled: true,
    }),
  );

const summariesOf = (tenantId: string, calendarId: string) =>
  inMail(tenantId, async ({ calendarObject }) =>
    (await calendarObject.listByCalendar(calendarId)).map(({ summary }) => summary),
  );

it("brings a changed feed in while another hangs, another fails and mail goes on", async () => {
  await person("subscriber");
  await person("neighbour");
  await person("without-subscription");
  const changing = await subscribe("subscriber", "changing");
  const hanging = await subscribe("subscriber", "hanging");
  const signedOut = await subscribe("neighbour", "signed-out");
  const failing = await subscribe("neighbour", "failing");
  const refreshed = vi.spyOn(TenantMail.prototype, "refreshCalendar");
  const ticked = vi.spyOn(TenantMail.prototype, "schedulerTick");

  let summary = "Ferry crossing";
  const hangs = Promise.withResolvers<Response>();
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (address: string) => {
    asked.push(address);
    if (address === addressOf("hanging")) return hangs.promise;
    if (address === addressOf("signed-out")) return new Response(`Moved ${address}`);
    if (address === addressOf("failing")) throw new TypeError(`cannot load ${address}`);
    return new Response(feed(summary));
  });

  const tick = tickEveryTenant(env, NOW);
  await vi.waitFor(async () => {
    expect(await summariesOf("subscriber", changing.calendarId)).toEqual(["Ferry crossing"]);
    expect(ticked).toHaveBeenCalledTimes(3);
    expect(logged().filter((line) => line.includes('"Unreadable"'))).toHaveLength(2);
  }, 20_000);
  hangs.reject(new DOMException("timed out", "TimeoutError"));
  await tick;

  expect(refreshed.mock.calls.map(([tenantId]) => tenantId).sort()).toEqual([
    "neighbour",
    "neighbour",
    "subscriber",
    "subscriber",
  ]);
  for (const { accountConfigId, calendarId } of [hanging, signedOut, failing]) {
    const stored = await inMail("subscriber", ({ calendarCollection }) =>
      calendarCollection.get(accountConfigId, calendarId),
    );
    expect(stored.subscriptionCheckedAt).toBe(NOW);
    expect(stored.subscriptionError).not.toBe("");
  }

  summary = "Ferry crossing, one hour later";
  asked.length = 0;
  await tickEveryTenant(env, NOW + 10 * MINUTE_MS);
  expect(asked).toEqual([]);
  await tickEveryTenant(env, NOW + 15 * MINUTE_MS);
  expect(await summariesOf("subscriber", changing.calendarId)).toEqual([summary]);

  expect(logged().filter((line) => line.includes('"calendar.refresh"'))).toHaveLength(8);
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
}, 30_000);
