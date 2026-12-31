import { env as testEnv } from "cloudflare:workers";
import { signReport } from "@remit/backend/calendar-watch";
import { AccountService } from "@remit/domain-enums";
import { connectProvider } from "@remit/mail-oauth-service";
import { microsoftPlugin } from "@remit/provider-microsoft";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiConfig } from "../../../src/api/config";
import { calendarReportPath, oauthCallbackPath } from "../../../src/api/paths";
import type { Env } from "../../../src/env";
import type { CalendarJobEvent, QueueEnvelope } from "../../../src/queue/routing";
import { inApp, ORIGIN, personAt, workerWith } from "../../fixtures/sign-in";
import { accountIn } from "../../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

const CLIENT = {
  clientId: "a-made-up-client",
  clientSecret: "a-made-up-client-secret",
  redirectUri: `https://remit.test${oauthCallbackPath("microsoft")}`,
  services: [AccountService.Calendar],
};

beforeEach(() => {
  vi.spyOn(apiConfig, "providers").mockResolvedValue([connectProvider(microsoftPlugin, CLIENT)]);
});
afterEach(() => vi.restoreAllMocks());

const send = workerWith();

const call = (query: string, body: string) =>
  send(
    new Request(`${ORIGIN}${calendarReportPath("microsoft")}${query}`, { method: "POST", body }),
  );

const post = async (...value: object[]) => (await call("", JSON.stringify({ value }))).status;

const report = (...signedTexts: string[]) =>
  post(...signedTexts.map((clientState) => ({ clientState })));

it("gives Microsoft's check of the address its own text back, never as a page", async () => {
  const answer = await call(`?validationToken=${encodeURIComponent("<b>checked</b>")}`, "");

  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("<b>checked</b>");
  expect(answer.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
});

/** The jobs that the reports start, each with the person whose object started it. */
let jobs: [string, CalendarJobEvent][] = [];
/** The same jobs, as the person and the account, like `read` of someone `connected`. */
const started = () => jobs.map(([tenantId, { accountId }]) => [tenantId, accountId]);
/** The person whose object can't start a job. */
let failing: string | undefined;
beforeEach(() => {
  jobs = [];
  failing = undefined;
});

const CALENDAR_JOBS = {
  create: async ({ id, params }: { id: string; params: QueueEnvelope<CalendarJobEvent> }) => {
    if (params.tenantId === failing) throw new Error("no job starts");
    jobs.push([params.tenantId, params.event]);
    return { id };
  },
};

/** Someone with a calendar at Microsoft, and the text that Microsoft sends along about it. */
const connected = async (email: string) => {
  const person = await personAt(email);
  const { accountConfigId, tenantId } = person;
  // The first request makes the row that a report finds a person by.
  expect((await person.api("GET", "/config")).status).toBe(200);
  const accountId = await person.inObject(async (stores) => {
    Object.assign((stores as unknown as { env: object }).env, { CALENDAR_JOBS });
    return accountIn(stores.mail, accountConfigId);
  });
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE account SET provider = 'microsoft', synced_services = '["Calendar"]',
        oauth_refresh_token_hash = 'token' WHERE account_id = ?`,
    ).bind(accountId),
    env.DB.prepare(
      `INSERT INTO calendar (calendar_id, account_config_id, account_id, source, url_segment,
        display_name, subscription_enabled, created_at, updated_at)
        VALUES (?1, ?2, ?3, 'Connected', ?1, 'Work', 1, 1, 1)`,
    ).bind(crypto.randomUUID(), accountConfigId, accountId),
  ]);
  return {
    tenantId,
    read: [tenantId, accountId],
    signed: signReport({ accountConfigId, id: accountId }, CLIENT),
  };
};

const NOBODY = signReport({ accountConfigId: "nobody", id: "account" }, CLIENT);

it("reads the calendars of each person in a call once, each in their own object", async () => {
  const one = await connected("one-report@remit.test");
  const other = await connected("other-report@remit.test");

  expect(await report(one.signed, other.signed, one.signed)).toBe(204);

  expect(started().sort()).toEqual([one.read, other.read].sort());
});

it("reads what is signed and leaves out an unsigned text and an unknown person", async () => {
  const person = await connected("beside-report@remit.test");

  expect(await report("not signed", NOBODY, person.signed)).toBe(204);

  expect(started()).toEqual([person.read]);
});

it("opens nobody's object for a call without a signed text or about an unknown person", async () => {
  const opened = vi.spyOn(env.TENANT_MAIL, "get");

  expect(await report("not signed", "")).toBe(401);
  expect((await call("", "no JSON")).status).toBe(401);
  expect(await report(NOBODY)).toBe(204);

  expect(opened).not.toHaveBeenCalled();
});

/** Microsoft's word that the reports of this request end soon. */
const warning = (clientState: string, subscriptionId: string) => ({
  clientState,
  subscriptionId,
  lifecycleEvent: "reauthorizationRequired",
});

const renewalOf = ({ read: [, accountId] }: { read: string[] }, watchId: string) =>
  expect.objectContaining({ type: "SYNC_CALENDAR", accountId, watchId, onlyRenews: true });

it("starts one job after a warning, in that person's object, and it only renews", async () => {
  const person = await connected("warned-report@remit.test");
  await connected("not-warned-report@remit.test");
  const warned = warning(person.signed, "a-request");

  expect(await post(warned, warned)).toBe(204);

  expect(jobs).toEqual([[person.tenantId, renewalOf(person, "a-request")]]);
});

it("renews for one person and reads for another in the same call", async () => {
  const warned = await connected("renews-report@remit.test");
  const changed = await connected("changed-report@remit.test");

  expect(
    await post(warning(warned.signed, "one-request"), {
      clientState: changed.signed,
      subscriptionId: "other-request",
    }),
  ).toBe(204);

  expect(jobs).toHaveLength(2);
  expect(jobs).toContainEqual([warned.tenantId, renewalOf(warned, "one-request")]);
  const [, read] = jobs.find(([tenantId]) => tenantId === changed.tenantId) ?? [];
  expect(read).toMatchObject({ accountId: changed.read[1], watchId: "other-request" });
  expect(read).not.toHaveProperty("onlyRenews");
});

it("answers 500 when one person's object fails, so that Microsoft sends the call again", async () => {
  const one = await connected("fails-report@remit.test");
  const other = await connected("works-report@remit.test");
  failing = one.tenantId;

  expect(await report(one.signed, other.signed)).toBe(500);
  await vi.waitFor(() => expect(started()).toEqual([other.read]));

  failing = undefined;
  expect(await report(one.signed, other.signed)).toBe(204);
  expect(started()).toContainEqual(one.read);
});

it("answers 500 when Cloudflare is too busy, so that Microsoft sends the call again", async () => {
  const person = await connected("busy-report@remit.test");
  const busy = () => {
    throw new Error("D1 DB is overloaded");
  };

  vi.spyOn(env.DB, "prepare").mockImplementationOnce(busy);
  expect(await report(person.signed)).toBe(500);
  vi.spyOn(env.TENANT_MAIL, "get").mockImplementationOnce(busy);
  expect(await report(person.signed)).toBe(500);
  expect(started()).toEqual([]);

  expect(await report(person.signed)).toBe(204);
  expect(started()).toEqual([person.read]);

  // The app still hears that it has to wait.
  vi.spyOn(env.DB, "prepare").mockImplementationOnce(busy);
  expect((await inApp("busy-report@remit.test", "GET", "/config")).status).toBe(429);
});

it("refuses a report that is too large to be one", async () => {
  expect((await call("", "x".repeat(1024 * 1024 + 1))).status).toBe(413);
});
