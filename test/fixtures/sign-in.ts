import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { expect } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { personWith, SIGNING_SECRET } from "./person";

export const ORIGIN = "http://localhost";
const DEVICE_CODE = "urn:ietf:params:oauth:grant-type:device_code";

/** What a browser posts when a person ticks every box of the page's form and presses the button. */
export const press = async (page: Response, label: string): Promise<URLSearchParams> => {
  const fields: [string, string][] = [];
  const buttons: { field: [string, string]; text: string }[] = [];
  const fieldOf = (element: Element): [string, string] => [
    element.getAttribute("name") ?? "",
    (element.getAttribute("value") ?? "").replaceAll("&amp;", "&"),
  ];
  await new HTMLRewriter()
    .on('form[method="post"] input', { element: (input) => void fields.push(fieldOf(input)) })
    .on('form[method="post"] button[type="submit"]', {
      element: (button) => void buttons.push({ field: fieldOf(button), text: "" }),
      text: ({ text }) => {
        const button = buttons.at(-1);
        if (button) button.text += text;
      },
    })
    .transform(page)
    .arrayBuffer();
  const button = buttons.find(({ text }) => text === label);
  if (button === undefined) throw new Error(`the page has no ${label} button`);
  return new URLSearchParams([...fields, button.field].filter(([name]) => name !== ""));
};

/** The Worker as it runs in production, but with a rate limit that a test decides about. */
export const workerWith = (
  limit: RateLimit["limit"] = async () => ({ success: true }),
): ((request: Request) => Promise<Response>) => {
  const { DB, MAIL, TENANT_MAIL } = testEnv as unknown as Env;
  const env = {
    DB,
    MAIL,
    TENANT_MAIL,
    PUBLIC_ORIGIN: ORIGIN,
    ACCESS_DEV_IDENTITY: "nobody@remit.test",
    AGENT_TENANT: "agent",
    OPERATOR_EMAILS: "",
    TENANT_RATE_LIMIT: { limit },
    MCP_AUTH_SECRET: SIGNING_SECRET,
    LOGIN_OPERATOR: { isDisabled: async () => false, isOperator: async () => false },
  } as unknown as Env;
  return (request) => worker.fetch(request, env);
};

const send = workerWith();
let signIns = 0;

/** What the app sends for a person who is signed in to it. */
export const inApp = (email: string, method: string, path: string): Promise<Response> =>
  send(
    new Request(`${ORIGIN}/api${path}`, {
      method,
      headers: { "x-dev-identity": email, origin: ORIGIN },
    }),
  );

export interface SignIn {
  readonly token: string;
  readonly clientId: string;
  /** Takes the app off the person's connected apps. */
  disconnect(): Promise<void>;
}

/** Signs an app in with a code that the person approves, for the assistant's door or the command line's. */
export const signIn = async (
  email: string,
  door: "/mcp" | "/mcp/api",
  scopes: readonly string[],
): Promise<SignIn> => {
  // Registrations are limited per address.
  signIns += 1;
  const headers = { "cf-connecting-ip": `192.0.2.${signIns}` };
  const resource = `${ORIGIN}${door}`;
  const answered = async (response: Response): Promise<Record<string, string>> => {
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    return response.json();
  };
  const post = async (path: string, fields: Record<string, string>) =>
    answered(
      await send(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers,
          body: new URLSearchParams(fields),
        }),
      ),
    );
  const browse = (url: string, body?: URLSearchParams) =>
    send(
      new Request(url, {
        headers: { ...headers, "x-dev-identity": email, origin: ORIGIN },
        ...(body && { method: "POST", body }),
      }),
    );

  const { client_id = "" } = await answered(
    await send(
      new Request(`${ORIGIN}/auth/oauth2/register`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          client_name: `an app at ${door}`,
          grant_types: [DEVICE_CODE],
          token_endpoint_auth_method: "none",
          resources: [resource],
        }),
      }),
    ),
  );
  const scope = scopes.join(" ");
  const code = await post("/auth/device/code", { client_id, scope, resource });
  const page = await browse(code.verification_uri_complete ?? "");
  const approved = await browse(`${ORIGIN}/device`, await press(page, "Approve"));
  expect(approved.status, await approved.text()).toBe(200);
  const { access_token: token = "" } = await post("/auth/oauth2/token", {
    grant_type: DEVICE_CODE,
    device_code: code.device_code ?? "",
    client_id,
    resource,
  });
  return {
    token,
    clientId: client_id,
    disconnect: async () => {
      const gone = await inApp(email, "DELETE", `/connected-apps/${client_id}`);
      expect(gone.status, await gone.text()).toBe(204);
    },
  };
};

/** A person who can sign in, with the mail object that their sign-in leads to. */
export const personAt = async (email: string) => {
  const request = new Request(ORIGIN, { headers: { "x-dev-identity": email } });
  const verified = await verifyAccessIdentity(request, {
    ACCESS_DEV_IDENTITY: email,
    ACCESS_AUD: "",
    ACCESS_TEAM_DOMAIN: "",
  });
  if (!verified.ok) throw new Error(verified.reason);
  const person = await personWith(verified.identity.tenantId);
  // Connecting the first mailbox makes this row, which accounts, folders and copies hang off.
  await person.inObject(({ mail }) =>
    ensureAccountConfig(mail.accountConfig, person.accountConfigId),
  );
  return person;
};
