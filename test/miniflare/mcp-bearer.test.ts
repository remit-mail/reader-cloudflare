import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { deviceLogin, MCP_OPERATOR_SCOPE, MCP_SCOPES } from "@remit/mcp-server/app";
import { describe, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import { mcpAuth } from "../../src/mcp/auth";
import { serveMcpMachine } from "../../src/mcp/route";
import { verifyMcpBearer } from "../../src/mcp/verify";
import { OperatorSettings } from "../../src/operator-settings";
import { tenantOfFeedToken } from "../../src/tenant-directory";
import { enrolTenant, tenantOfEmail } from "../../src/tenant-email";
import { toolCall } from "../fixtures/mcp-tool-call";
import { login } from "../fixtures/operator-worker";

const ORIGIN = "http://localhost";
const OWNER = "owner@remit.test";
const AGENT = "agent-tenant";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

const base64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const workerEnv = (): Env =>
  ({
    DB: (testEnv as unknown as { DB: D1Database }).DB,
    PUBLIC_ORIGIN: ORIGIN,
    ACCESS_DEV_IDENTITY: OWNER,
    AGENT_TENANT: AGENT,
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
    MCP_AUTH_SECRET: { get: async () => "mcp-bearer-test-secret-of-at-least-32-chars" },
    LOGIN_OPERATOR: {
      isDisabled: async (email: string) => email !== OWNER,
      isOperator: async () => false,
      writeAudit: async () => undefined,
    },
  }) as unknown as Env;

const json = async (response: Response): Promise<Record<string, unknown>> => {
  expect(response.status, await response.clone().text()).toBeLessThan(400);
  return response.json();
};

/** What a browser posts when a person ticks every box of the page's form and presses the button. */
const press = async (page: Response, label: string): Promise<URLSearchParams> => {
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

const issueBearer = async (env: Env, scopes: readonly string[] = MCP_SCOPES) => {
  const { auth, routes } = await mcpAuth(env);
  const browser = new Headers({ "x-dev-identity": OWNER });

  const client = await json(
    await routes.handle(
      new Request(`${ORIGIN}/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: [REDIRECT_URI],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
    ),
  );
  const clientId = String(client.client_id);

  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const authorize = await routes.handle(
    new Request(
      `${ORIGIN}/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        scope: scopes.join(" "),
        state: "state",
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`,
      { headers: browser },
    ),
  );
  const consentUrl = new URL(authorize.headers.get("location") ?? "", ORIGIN);
  expect(consentUrl.pathname, await authorize.text()).toBe("/consent");

  const consentPage = await worker.fetch(new Request(consentUrl, { headers: browser }), env);
  const allowed = await worker.fetch(
    new Request(consentUrl, {
      method: "POST",
      headers: { "x-dev-identity": OWNER, origin: ORIGIN },
      body: await press(consentPage, "Allow"),
    }),
    env,
  );
  expect(allowed.status, await allowed.text()).toBe(302);
  const code = new URL(allowed.headers.get("location") ?? "").searchParams.get("code") ?? "";

  const token = await json(
    await routes.handle(
      new Request(`${ORIGIN}/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: clientId,
          code_verifier: verifier,
        }),
      }),
    ),
  );

  return { auth, bearer: String(token.access_token), clientId };
};

describe("MCP connector token", () => {
  it("accepts an issued token and explains refusal when the account is disabled", async () => {
    const env = workerEnv();
    const { auth, bearer } = await issueBearer(env);
    const verified = await verifyMcpBearer(bearer, auth, env);
    expect(verified).toMatchObject({ ok: true });

    env.LOGIN_OPERATOR.isDisabled = async () => true;
    const response = await serveMcpMachine(
      new Request(`${ORIGIN}/mcp`, {
        headers: { authorization: `Bearer ${bearer}` },
      }),
      env,
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: "invalid_token",
      error_description: "The account is disabled",
    });
    expect(response.headers.get("www-authenticate")).toContain(
      'error_description="The account is disabled"',
    );
  });

  it("purges a person's credentials when they sign in again after losing their tenant_email row", async () => {
    const env = workerEnv();
    const { auth, bearer, clientId } = await issueBearer(env);
    const verified = await verifyMcpBearer(bearer, auth, env);
    if (!verified.ok) throw new Error(verified.reason);
    const { tenantId, accountConfigId } = verified.tenant;
    const db = env.DB;

    for (const [subject, feed] of [
      [tenantId, "owner-feed"],
      [AGENT, "agent-feed"],
    ] as const) {
      const account = deriveAccountConfigId(subject);
      await db.batch([
        db
          .prepare("INSERT INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)")
          .bind(account, subject),
        db
          .prepare(
            "INSERT INTO calendar_feed_token (feed_token_id, account_config_id, calendar_id, token_hash, created_at, updated_at) VALUES (?, ?, 'calendar', ?, 0, 0)",
          )
          .bind(feed, account, feed),
      ]);
    }
    // The browser flow issues a JWT. Seed the opaque access token stored by the device flow.
    await db.batch([
      db
        .prepare(
          "INSERT INTO mcp_oauth_access_token (id, token, client_id, user_id, scopes) VALUES ('access', 'opaque-token', ?, ?, '[]')",
        )
        .bind(clientId, tenantId),
      db
        .prepare(
          "INSERT INTO mcp_device_code (id, device_code, user_code, user_id, expires_at, status) VALUES ('device', 'device-code', 'user-code', ?, ?, 'approved')",
        )
        .bind(tenantId, Date.now() + 60_000),
    ]);
    await db.prepare("DELETE FROM tenant_email WHERE tenant_id = ?").bind(tenantId).run();

    expect(await tenantOfFeedToken(db, "owner-feed", env.AGENT_TENANT)).toBeUndefined();
    expect(await tenantOfFeedToken(db, "agent-feed", env.AGENT_TENANT)).toBe(AGENT);

    const countStatements = [
      ...[
        "mcp_oauth_access_token",
        "mcp_oauth_refresh_token",
        "mcp_session",
        "mcp_oauth_consent",
        "mcp_device_code",
      ].map((table) =>
        db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ?`).bind(tenantId),
      ),
      db
        .prepare("SELECT COUNT(*) AS count FROM calendar_feed_token WHERE account_config_id = ?")
        .bind(accountConfigId),
    ];
    const credentialCounts = async () =>
      (await db.batch<{ count: number }>(countStatements)).map(({ results }) => results[0]?.count);

    await new OperatorSettings(createExecutionContext(), env).revokePersonCredentials(OWNER, false);
    expect((await verifyMcpBearer(bearer, auth, env)).ok).toBe(false);
    for (const count of await credentialCounts()) expect(count).toBeGreaterThan(0);

    const signedIn = await verifyAccessIdentity(
      new Request(ORIGIN, { headers: { "x-dev-identity": OWNER } }),
      env,
    );
    if (!signedIn.ok) throw new Error(signedIn.reason);
    expect(await enrolTenant(db, signedIn.identity)).toMatchObject({ tenantId });

    expect(await tenantOfEmail(db, OWNER)).toBe(tenantId);
    expect((await verifyMcpBearer(bearer, auth, env)).ok).toBe(false);
    expect(await credentialCounts()).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await tenantOfFeedToken(db, "agent-feed", env.AGENT_TENANT)).toBe(AGENT);
  });
});

describe("MCP tools that call the API", () => {
  it("reach it from the calendar tools and the operator tools", async () => {
    const { TENANT_MAIL } = testEnv as unknown as Env;
    const env: Env = { ...workerEnv(), TENANT_MAIL };
    env.LOGIN_OPERATOR.isOperator = async () => true;
    const { auth, bearer } = await issueBearer(env, [...MCP_SCOPES, MCP_OPERATOR_SCOPE]);
    const verified = await verifyMcpBearer(bearer, auth, env);
    if (!verified.ok) throw new Error(verified.reason);
    const { tenantId, accountConfigId } = verified.tenant;
    await runInDurableObject(TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)), async (object) => {
      const { mail } = object as unknown as { mail: TenantRepositories };
      // Connecting the first mailbox creates this row, which person settings need.
      await ensureAccountConfig(mail.accountConfig, accountConfigId);
    });

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const { result } = (await json(
        await worker.fetch(toolCall(name, args, { authorization: `Bearer ${bearer}` }), env),
      )) as { result: { isError?: boolean; content: { text: string }[] } };
      const text = result.content[0]?.text ?? "";
      expect(result.isError, `${name}: ${text}`).toBeFalsy();
      return JSON.parse(text);
    };

    const { calendarId } = await callTool("create_calendar", {
      displayName: "Work",
      urlSegment: "work",
    });
    expect((await callTool("list_calendars")).items).toContainEqual(
      expect.objectContaining({ calendarId, displayName: "Work" }),
    );
    expect(await callTool("get_classification_default")).toMatchObject({ source: "Config" });
    expect(
      await callTool("get_tenant_settings", { userId: "login-id-of-the-owner" }),
    ).toHaveProperty("classification");
  });

  it("record an operator's write under the address Cloudflare gave", async () => {
    const { TENANT_MAIL } = testEnv as unknown as Env;
    const writeAudit = vi.spyOn(login, "writeAudit");
    await TENANT_MAIL.get(TENANT_MAIL.idFromName("operator")).mcp(
      toolCall(
        "clear_classification_default",
        {},
        {
          "cf-connecting-ip": "192.0.2.1",
          "x-remit-client-ip": "198.51.100.1",
        },
      ),
      { userId: "operator", scopes: [MCP_OPERATOR_SCOPE] },
      "operator@remit.test",
      true,
      "operator-write",
    );
    expect(writeAudit.mock.calls).toEqual([
      [expect.objectContaining({ event: "ClassificationCleared", address: "192.0.2.1" })],
    ]);
  });
});

describe("MCP device login", () => {
  it("gives a working token to the person Access names, once they approve the code from this origin", async () => {
    const env = workerEnv();
    // Registrations are limited per address, and the other tests here have none.
    const send = (request: Request) => {
      request.headers.set("cf-connecting-ip", "192.0.2.2");
      return worker.fetch(request, env);
    };
    const page = (path: string, init: RequestInit = {}) =>
      send(
        new Request(new URL(path, ORIGIN), {
          ...init,
          headers: { "x-dev-identity": OWNER, ...init.headers },
        }),
      );
    let link = "";
    const login = await deviceLogin(ORIGIN, {
      fetch: (input, init) => send(new Request(input, init)),
      print: (line) => {
        link = /go straight to (\S+)/.exec(line)?.[1] ?? link;
      },
      // The command line waits here before it asks for the token; the person approves now.
      sleep: async () => {
        const body = await press(await page(link), "Approve");
        const userCode = new URL(link).searchParams.get("user_code") ?? "";
        const foreign = await page("/auth/device/approve", {
          method: "POST",
          headers: {
            cookie: "CF_Authorization=access-session",
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ userCode }),
        });
        expect(foreign.status).toBe(403);
        const approved = await page("/device", {
          method: "POST",
          headers: { origin: ORIGIN },
          body,
        });
        expect(approved.status, await approved.text()).toBe(200);
      },
    });
    if (!login.ok) throw new Error(`${login.error} ${login.description}`);

    const { auth } = await mcpAuth(env);
    expect(await verifyMcpBearer(login.accessToken, auth, env)).toMatchObject({
      ok: true,
      tenant: { email: OWNER },
    });
  });
});

describe("MCP page form posts", () => {
  it("disconnects an app only on a post from this origin or with no Origin", async () => {
    const env = workerEnv();
    const db = env.DB;
    // The page lists every connected app, and the other tests here leave theirs.
    await db.prepare("DELETE FROM mcp_oauth_consent").run();
    const { clientId } = await issueBearer(env);
    const grant = await db
      .prepare("SELECT * FROM mcp_oauth_consent WHERE client_id = ?")
      .bind(clientId)
      .first<Record<string, unknown>>();
    if (grant === null) throw new Error("consent was not recorded");
    const columns = Object.keys(grant);
    const reconnect = () =>
      db
        .prepare(
          `INSERT INTO mcp_oauth_consent (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        )
        .bind(...Object.values(grant))
        .run();
    const apps = await worker.fetch(
      new Request(`${ORIGIN}/apps`, { headers: { "x-dev-identity": OWNER } }),
      env,
    );
    const body = await press(apps, "Disconnect");
    const disconnect = async (headers: Record<string, string>) => {
      const response = await worker.fetch(
        new Request(`${ORIGIN}/apps`, {
          method: "POST",
          headers: { "x-dev-identity": OWNER, ...headers },
          body,
        }),
        env,
      );
      const consents = await db
        .prepare("SELECT COUNT(*) AS count FROM mcp_oauth_consent WHERE client_id = ?")
        .bind(clientId)
        .first<{ count: number }>();
      return { status: response.status, consents: consents?.count };
    };

    for (const headers of [
      { origin: "https://attacker.example", "sec-fetch-site": "cross-site" },
      { origin: "null", "sec-fetch-site": "cross-site" },
      { origin: "null", "sec-fetch-site": "none" },
      { origin: "null" },
    ]) {
      expect(await disconnect(headers)).toEqual({ status: 403, consents: 1 });
    }
    for (const headers of [
      { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      { origin: "null", "sec-fetch-site": "same-origin" },
      {},
    ]) {
      expect(await disconnect(headers)).toEqual({ status: 200, consents: 0 });
      await reconnect();
    }
  });
});

describe("MCP auth form posts", () => {
  it("keeps Better Auth refusing a cookie-bearing post from another origin", async () => {
    const env = workerEnv();
    const { clientId } = await issueBearer(env);
    const consents = async () =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS count FROM mcp_oauth_consent WHERE client_id = ?")
          .bind(clientId)
          .first<{ count: number }>()
      )?.count;
    const revoke = (origin: string) =>
      worker.fetch(
        new Request(`${ORIGIN}/auth/mcp/revoke-client`, {
          method: "POST",
          headers: {
            "x-dev-identity": OWNER,
            cookie: "CF_Authorization=access-session",
            "content-type": "application/json",
            origin,
          },
          body: JSON.stringify({ client_id: clientId }),
        }),
        env,
      );

    expect((await revoke("https://evil.example")).status).toBe(403);
    expect(await consents()).toBe(1);

    expect((await revoke(ORIGIN)).status).toBe(200);
    expect(await consents()).toBe(0);
  });
});
