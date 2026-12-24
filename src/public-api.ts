import { ACCOUNT_SETTINGS_ROUTE, verifyState } from "@remit/backend/oauth-state";
import {
  hashCalendarFeedToken,
  isCalendarFeedToken,
  readCalendarFeedToken,
  redactCalendarFeedPath,
} from "@remit/calendar-service";
import { type SignInClient, signInReturnUrl } from "@remit/mail-oauth-service";
import { apiConfig } from "./api/config";
import { API_ROOT, oauthCallbackPath } from "./api/paths";
import type { Env } from "./env";
import { tenantOfAccountConfig } from "./tenant-directory";

export type CallbackTenant =
  | { readonly ok: true; readonly tenantId: string }
  | { readonly ok: false; readonly oauthError: "invalid_state" };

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

const CALLBACK_PATH = new RegExp(`^${oauthCallbackPath("([^/]+)")}$`);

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
