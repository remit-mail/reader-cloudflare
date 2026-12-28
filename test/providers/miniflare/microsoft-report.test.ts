import { env as testEnv } from "cloudflare:workers";
import { signReport } from "@remit/backend/calendar-watch";
import { AccountService } from "@remit/domain-enums";
import { connectProvider } from "@remit/mail-oauth-service";
import { microsoftPlugin } from "@remit/provider-microsoft";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiConfig } from "../../../src/api/config";
import { calendarReportPath, oauthCallbackPath } from "../../../src/api/paths";
import type { Env } from "../../../src/env";
import { ORIGIN, personAt, workerWith } from "../../fixtures/sign-in";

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

const report = async (...signedTexts: string[]) =>
  (await call("", JSON.stringify({ value: signedTexts.map((clientState) => ({ clientState })) })))
    .status;

const signedFor = ({ accountConfigId }: { accountConfigId: string }) =>
  signReport({ accountConfigId, id: "account" }, CLIENT);

it("gives Microsoft's check of the address its own text back, never as a page", async () => {
  const answer = await call(`?validationToken=${encodeURIComponent("<b>checked</b>")}`, "");

  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("<b>checked</b>");
  expect(answer.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
});

/** The first request makes the row that a report finds a person by. */
const enrolled = async (email: string) => {
  const person = await personAt(email);
  expect((await person.api("GET", "/config")).status).toBe(200);
  return person;
};

it("hands the reports about one person to their object, and drops those about several", async () => {
  const one = await enrolled("one-report@remit.test");
  const other = await enrolled("other-report@remit.test");
  const opened = vi.spyOn(env.TENANT_MAIL, "get");

  expect(await report("not signed", "")).toBe(401);
  expect((await call("", "no JSON")).status).toBe(401);
  expect(await report(signedFor(one), signedFor(other))).toBe(204);
  expect(opened).not.toHaveBeenCalled();

  // The object reads the body once more: without it, it would answer 401.
  expect(await report(signedFor(one), signedFor(one), "not signed")).toBe(204);
  expect(opened).toHaveBeenCalledOnce();
});

it("refuses a report that is too large to be one", async () => {
  expect((await call("", "x".repeat(1024 * 1024 + 1))).status).toBe(413);
});
