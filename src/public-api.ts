import { readReport } from "@remit/backend/calendar-watch";
import { ACCOUNT_SETTINGS_ROUTE, verifyState } from "@remit/backend/oauth-state";
import {
  hashCalendarFeedToken,
  isCalendarFeedToken,
  readCalendarFeedToken,
  redactCalendarFeedPath,
} from "@remit/calendar-service";
import { type SignInClient, signInReturnUrl } from "@remit/mail-oauth-service";
import { apiConfig } from "./api/config";
import { API_ROOT, calendarReportPath, oauthCallbackPath } from "./api/paths";
import type { Env } from "./env";
import { tenantOfAccountConfig } from "./tenant-directory";

export type CallbackTenant =
  | { readonly ok: true; readonly tenantId: string }
  | { readonly ok: false; readonly oauthError: "invalid_state" };

type Report = NonNullable<ReturnType<typeof readReport>>;

/** A person, with only the reports about them. */
export interface ReportedPerson {
  readonly tenantId: string;
  readonly reports: readonly Report[];
}

export type ReportedPeople =
  /** Nobody when the provider only says that its reports have started, or when everybody is gone. */
  | { readonly state: "People"; readonly people: readonly ReportedPerson[] }
  /** The provider checks who is at this address, and wants its own text back. */
  | { readonly state: "AddressCheck"; readonly answer: string }
  | { readonly state: "Forged" };

export const calendarFeedTokenHash = (url: URL): string | undefined => {
  const token = readCalendarFeedToken(url.pathname.slice(API_ROOT.length));
  if (token === null || !isCalendarFeedToken(token)) return undefined;
  return hashCalendarFeedToken(token);
};

export const feedNotFound = (): Response =>
  new Response("no calendar feed at this address\n", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

export const feedRateLimited = (periodSeconds: number): Response =>
  new Response(
    `too many requests for this calendar feed; try again in ${periodSeconds} seconds\n`,
    {
      status: 429,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": String(periodSeconds),
      },
    },
  );

const REPORT_PATH = new RegExp(`^${calendarReportPath("([^/]+)")}$`);

/** Where only a provider calls, to report a change. */
export const isReportPath = (path: string): boolean => REPORT_PATH.test(path);

/** The provider that calls this path when a calendar changed. Without a client it was never asked to. */
export const reportingProvider = async (path: string) => {
  const key = REPORT_PATH.exec(path)?.[1];
  if (key === undefined) return undefined;
  const listed = (await apiConfig.providers()).find(({ provider }) => provider.key === key);
  const { calendar } = listed?.provider ?? {};
  return listed?.client && calendar && { client: listed.client, calendar };
};

/** Whose calendars a call reports about, from the texts that remit signed. */
export const reportedPeople = async (
  env: Env,
  request: Request,
  { client, calendar }: NonNullable<Awaited<ReturnType<typeof reportingProvider>>>,
): Promise<ReportedPeople> => {
  const call = calendar.readNotification({
    headers: request.headers,
    query: new URL(request.url).searchParams,
    body: await request.text(),
  });
  if (call.kind === "AddressCheck") return { state: "AddressCheck", answer: call.answer };
  if (call.signedTexts.length === 0) return { state: "People", people: [] };
  const reports = [...new Set(call.signedTexts)].flatMap((text) => readReport(text, client) ?? []);
  if (reports.length === 0) return { state: "Forged" };
  const people = await Promise.all(
    [...new Set(reports.map((report) => report.accountConfigId))].map(async (accountConfigId) => {
      const tenantId = await tenantOfAccountConfig(env.DB, accountConfigId);
      if (tenantId === undefined) return [];
      return [
        { tenantId, reports: reports.filter((one) => one.accountConfigId === accountConfigId) },
      ];
    }),
  );
  return { state: "People", people: people.flat() };
};

/** Anybody can ask for this, so no browser may take the text for a page. */
export const addressChecked = (answer: string): Response =>
  new Response(answer, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });

const CALLBACK_PATH = new RegExp(`^${oauthCallbackPath("([^/]+)")}$`);

/** Access lets these paths through for every key, also for one that isn't listed or has no client. */
export const isProviderPath = (path: string): boolean =>
  CALLBACK_PATH.test(path) || isReportPath(path);

export interface CallbackProvider {
  readonly key: string;
  readonly client: SignInClient;
}

/** The provider that sends the browser back to this path. Without a client nobody signs in there. */
export const callbackProvider = async (path: string): Promise<CallbackProvider | undefined> => {
  const key = CALLBACK_PATH.exec(path)?.[1];
  if (key === undefined) return undefined;
  const client = (await apiConfig.providers()).find(({ provider }) => provider.key === key)?.client;
  return client && { key, client };
};

export const callbackTenant = async (
  env: Env,
  url: URL,
  client: SignInClient,
): Promise<CallbackTenant> => {
  const state = await verifyState(url.searchParams.get("state") ?? "", client.clientSecret).then(
    (verified) => verified,
    () => undefined,
  );
  if (state === undefined) return { ok: false, oauthError: "invalid_state" };
  const tenantId = await tenantOfAccountConfig(env.DB, state.accountConfigId);
  if (tenantId === undefined) return { ok: false, oauthError: "invalid_state" };
  return { ok: true, tenantId };
};

export const oauthRefused = (env: Env, provider: string, code: string): Response =>
  Response.redirect(
    signInReturnUrl(`${env.PUBLIC_ORIGIN}${ACCOUNT_SETTINGS_ROUTE}`, provider, {
      kind: "Refused",
      code,
    }),
    302,
  );

export const loggedPath = (pathname: string): string =>
  pathname.startsWith(`${API_ROOT}/`)
    ? `${API_ROOT}${redactCalendarFeedPath(pathname.slice(API_ROOT.length))}`
    : pathname;
