import {
  type APIRequest,
  type APIRequestContext,
  type APIResponse,
  expect,
} from "@playwright/test";
import { Authenticator } from "../authenticator";
import { loginStore, rowsIn } from "./local-store";

const LOGIN_OPERATOR = "operator@remit.test";
const LOGIN_CRON = "0 * * * *";

export interface LoginOperator {
  act(action: "Invite" | "Disable", targetEmail: string): Promise<string>;
  adminPage(): Promise<string>;
}

export const inviteTokenOf = (email: string): string => {
  const [mail] = rowsIn(
    loginStore(),
    "select body from captured_mail where recipient = ? order by captured_at desc",
    email,
  );
  const token = /\/invite#(\S+)/.exec(String(mail?.body))?.[1];
  if (token === undefined) throw new Error("the login Worker mailed no invite link");
  return token;
};

const answered = async (response: APIResponse): Promise<Record<string, unknown>> => {
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

const enrol = async (login: APIRequestContext): Promise<Authenticator> => {
  const cron = await login.get("/cdn-cgi/handler/scheduled", { params: { cron: LOGIN_CRON } });
  expect(cron.status(), await cron.text()).toBe(200);
  const post = async (path: string, data: unknown = {}) =>
    answered(await login.post(path, { data }));
  await post("/app/invite/redeem", { token: inviteTokenOf(LOGIN_OPERATOR) });
  await post("/app/welcome/password", { password: `e2e-operator-${Date.now()}` });
  const { totpURI } = await post("/app/second-step/app");
  const secret = new URL(String(totpURI)).searchParams.get("secret");
  if (secret === null) throw new Error("the enrolment named no authenticator secret");
  const authenticator = new Authenticator(secret);
  await post("/api/auth/two-factor/verify-totp", { code: await authenticator.code() });
  return authenticator;
};

export const signInLoginOperator = async (request: APIRequest): Promise<LoginOperator> => {
  const baseURL = process.env.E2E_LOGIN_BASE_URL;
  if (baseURL === undefined) throw new Error("E2E_LOGIN_BASE_URL is not set; run `npm run e2e`");
  const login = await request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL } });
  const authenticator = await enrol(login);
  return {
    act: async (action, targetEmail) => {
      const totpCode = await authenticator.currentStepCode();
      const { adminChallengeId } = await answered(
        await login.post("/app/admin/challenge", { data: { action, targetEmail } }),
      );
      const { message } = await answered(
        await login.post("/app/admin/action", {
          data: { adminChallengeId, action, targetEmail, totpCode },
        }),
      );
      return String(message);
    },
    adminPage: async () => {
      const page = await login.get("/admin");
      expect(page.status()).toBe(200);
      return page.text();
    },
  };
};
