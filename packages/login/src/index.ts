import { WorkerEntrypoint, waitUntil } from "cloudflare:workers";
import { oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { isAPIError } from "better-auth/api";
import type {
  LoginOperatorService,
  OperatorAuditRecord,
  PersonEmail,
} from "../../../src/operator-audit-contract";
import { audit, purgeStatements } from "./audit";
import { ALLOWED_AUTH_PATHS, API_BASE_PATH, type Auth, createAuth } from "./auth";
import { bootstrapOperators } from "./bootstrap";
import { type CapturedMail, capturesMail, latestCapturedMail, mailerOf } from "./capture";
import { configOf, isOperator, type LoginConfig, normalizeEmail } from "./config";
import type { Env } from "./env";
import { json, notFound, text } from "./http";
import { log } from "./log";
import {
  disablePerson,
  enablePerson,
  invitePerson,
  type PersonAnswer,
  personEmail,
  resetFactors,
  revokeInvite,
} from "./people";
import { peopleAdmin } from "./people-admin";
import {
  type AdminContext,
  openAdminChallenge,
  renderAdmin,
  renderAudit,
  runAdminAction,
} from "./routes/admin";
import { accessLogoutUrl, lookupInvite, redeemInvite } from "./routes/app";
import { lookupResetLink, type MailDeps, requestFreshLink, requestReset } from "./routes/reset";

const SPA_PAGES: ReadonlySet<string> = new Set([
  "/sign-in",
  "/sign-in/second-step",
  "/invite",
  "/welcome/password",
  "/welcome/second-step",
  "/welcome/backup-codes",
  "/reset",
  "/reset/password",
  "/security",
]);

const STATIC_FILES: ReadonlySet<string> = new Set(["/login.css", "/admin.js", "/favicon.svg"]);

const ACCESS_HEADERS = [
  "cf-access-client-id",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
];

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=63072000",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const carriesAccessCredentials = (request: Request): boolean =>
  ACCESS_HEADERS.some((name) => request.headers.has(name)) ||
  (request.headers.get("cookie") ?? "")
    .split(";")
    .some((cookie) => cookie.trim().startsWith("CF_Authorization="));

const isSafeMethod = (method: string): boolean => method === "GET" || method === "HEAD";

const withSecurityHeaders = (response: Response): Response => {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) secured.headers.set(name, value);
  return secured;
};

const readJson = (request: Request): Promise<unknown> =>
  request.json().then(
    (body: unknown) => body,
    () => null,
  );

const signInLinkNotValid = (reason: string): Response =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign-in link not valid</title><link rel="stylesheet" href="/login.css"></head><body><main class="page"><section class="card"><h1>Sign-in link not valid</h1><p>${reason}</p></section></main></body></html>`,
    { status: 400, headers: { "content-type": "text/html; charset=utf-8" } },
  );

const authorizeTargetProblem = async (
  db: D1Database,
  config: LoginConfig,
  url: URL,
): Promise<string | null> => {
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (clientId === null) return "The client_id parameter is missing.";
  if (clientId !== config.clientId)
    return "The client_id parameter does not identify this deployment's client.";
  if (redirectUri === null) return "The redirect_uri parameter is missing.";
  const row = await db
    .prepare("SELECT redirect_uris FROM oauth_client WHERE client_id = ?")
    .bind(clientId)
    .first<{ redirect_uris: string }>();
  if (row === null) return "The sign-in client has not been registered on this deployment.";
  const registered: unknown = JSON.parse(row.redirect_uris);
  return Array.isArray(registered) && registered.includes(redirectUri)
    ? null
    : "The redirect_uri parameter is not registered for this client.";
};

const serveAuth = async (
  auth: Auth,
  env: Env,
  config: LoginConfig,
  request: Request,
  url: URL,
): Promise<Response> => {
  const path = url.pathname.slice(API_BASE_PATH.length);
  if (!ALLOWED_AUTH_PATHS.has(path)) return notFound();
  if (path === "/.well-known/openid-configuration") {
    return isSafeMethod(request.method)
      ? oauthProviderOpenIdConfigMetadata(auth)(request)
      : notFound();
  }
  if (path === "/oauth2/authorize") {
    const problem = await authorizeTargetProblem(env.DB, config, url);
    if (problem !== null) return signInLinkNotValid(problem);
  }
  return auth.handler(request);
};

const answered = (pending: Promise<Response>): Promise<Response> =>
  pending.catch((error: unknown) => {
    if (!isAPIError(error)) throw error;
    return json(error.statusCode, error.body ?? { message: error.message });
  });

const signOut = async (auth: Auth, config: LoginConfig, request: Request): Promise<Response> => {
  const { headers } = await auth.api.appSignOut({ headers: request.headers, returnHeaders: true });
  headers.set("location", accessLogoutUrl(config));
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers });
};

const serveApp = async (
  auth: Auth,
  env: Env,
  config: LoginConfig,
  request: Request,
  path: string,
): Promise<Response> => {
  const admin: AdminContext = {
    auth,
    config,
    db: env.DB,
    people: peopleAdmin(env),
    settings: env.OPERATOR_SETTINGS,
  };
  if (request.method === "GET" && path === "/app/config") {
    return Response.json({ readerOrigin: config.readerOrigin, passkeys: true });
  }
  if (request.method !== "POST") return notFound();
  const headers = request.headers;
  const mail: MailDeps = { db: env.DB, config, email: mailerOf(env), waitUntil };
  switch (path) {
    case "/app/invite/lookup":
      return lookupInvite(env.DB, request, await readJson(request));
    case "/app/invite/redeem":
      return redeemInvite(env.DB, config, request, await readJson(request));
    case "/app/reset/request":
      return requestReset(mail, request, await readJson(request));
    case "/app/reset/lookup":
      return lookupResetLink(env.DB, request, await readJson(request));
    case "/app/reset/password":
      return answered(
        auth.api.resetPassword({
          body: (await readJson(request)) as { token: string; password: string },
          headers,
          asResponse: true,
        }),
      );
    case "/app/link/fresh":
      return requestFreshLink(mail, request, await readJson(request));
    case "/app/second-step/app":
      return answered(auth.api.appEnroll({ headers, asResponse: true }));
    case "/app/welcome/password":
      return answered(
        auth.api.welcomePassword({
          body: (await readJson(request)) as { password: string },
          headers,
          asResponse: true,
        }),
      );
    case "/app/security/disable-app":
      return answered(auth.api.disableApp({ headers, asResponse: true }));
    case "/app/security/backup-codes":
      return answered(auth.api.regenerateBackupCodes({ headers, asResponse: true }));
    case "/app/sign-out-everywhere":
      return answered(auth.api.appSignOutEverywhere({ headers, asResponse: true }));
    case "/app/admin/challenge":
      return openAdminChallenge(admin, request, await readJson(request));
    case "/app/admin/action":
      return runAdminAction(admin, request, await readJson(request));
    default:
      return notFound();
  }
};

const route = async (request: Request, env: Env): Promise<Response> => {
  if (carriesAccessCredentials(request)) {
    return text(403, "Access credentials are not accepted on the login site.");
  }
  const config = configOf(env);
  const url = new URL(request.url);
  const path = url.pathname;
  if (
    !isSafeMethod(request.method) &&
    path !== `${API_BASE_PATH}/oauth2/token` &&
    request.headers.get("origin") !== config.loginOrigin
  ) {
    return text(403, "This request came from a page the login site does not serve.");
  }
  if (isSafeMethod(request.method) && (SPA_PAGES.has(path) || path === "/")) {
    if (path === "/") return Response.redirect(`${config.loginOrigin}/sign-in`, 302);
    return env.ASSETS.fetch(new Request(new URL("/index.html", url), { method: request.method }));
  }
  if (isSafeMethod(request.method) && (STATIC_FILES.has(path) || path.startsWith("/assets/"))) {
    return env.ASSETS.fetch(request);
  }
  const auth = await createAuth(env, waitUntil);
  if (path.startsWith(`${API_BASE_PATH}/`)) return serveAuth(auth, env, config, request, url);
  const admin: AdminContext = {
    auth,
    config,
    db: env.DB,
    people: peopleAdmin(env),
    settings: env.OPERATOR_SETTINGS,
  };
  if (request.method === "GET" && path === "/sign-out") return signOut(auth, config, request);
  if (request.method === "GET" && path === "/admin") return renderAdmin(admin, request);
  if (request.method === "GET" && path === "/admin/audit") return renderAudit(admin, request);
  if (path.startsWith("/app/")) return serveApp(auth, env, config, request, path);
  return notFound();
};

export class CapturedMailReader extends WorkerEntrypoint<Env> {
  latest(): Promise<CapturedMail[]> {
    if (!capturesMail(this.env)) throw new Error("this login Worker does not capture mail");
    return latestCapturedMail(this.env.DB, Date.now());
  }
}

export class LoginOperator extends WorkerEntrypoint<Env> implements LoginOperatorService {
  private banOf(email: string): Promise<{ banned: number | null } | null> {
    return this.env.DB.prepare("SELECT banned FROM user WHERE email = ?")
      .bind(normalizeEmail(email))
      .first<{ banned: number | null }>();
  }

  async isOperator(email: string): Promise<boolean> {
    return (await this.banOf(email)) !== null && isOperator(configOf(this.env), email);
  }

  async isDisabled(email: string): Promise<boolean> {
    const row = await this.banOf(email);
    return row === null || Boolean(row.banned);
  }

  personEmail(callerEmail: string, userId: string): Promise<PersonEmail> {
    return personEmail(this.env, callerEmail, userId);
  }

  async writeAudit(record: OperatorAuditRecord): Promise<void> {
    const [actor, target] = await Promise.all([
      this.banOf(record.actorEmail),
      this.banOf(record.targetEmail),
    ]);
    if (actor === null || target === null) throw new Error("Operator audit user does not exist");
    const { actorEmail, targetEmail, ...entry } = record;
    await audit(this.env.DB, {
      ...entry,
      actor: normalizeEmail(actorEmail),
      email: normalizeEmail(targetEmail),
    });
  }

  // The rest is for `npm run operator`. Neither Worker calls it.
  invitePerson(email: string): Promise<PersonAnswer> {
    return invitePerson(this.env, email);
  }

  revokeInvite(email: string): Promise<PersonAnswer> {
    return revokeInvite(this.env, email);
  }

  disablePerson(email: string): Promise<PersonAnswer> {
    return disablePerson(this.env, email);
  }

  enablePerson(email: string): Promise<PersonAnswer> {
    return enablePerson(this.env, email);
  }

  resetFactors(email: string): Promise<PersonAnswer> {
    return resetFactors(this.env, email);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const started = Date.now();
    const response = await route(request, env);
    if (response.status >= 500) {
      log.error("request failed", { status: response.status, durationMs: Date.now() - started });
    }
    return withSecurityHeaders(response);
  },
  async scheduled(_controller, env): Promise<void> {
    const now = Date.now();
    const issued = await bootstrapOperators(env.DB, mailerOf(env), configOf(env), now);
    await env.DB.batch(purgeStatements(env.DB, now));
    log.info("login cron", { event: "cron", count: issued });
  },
} satisfies ExportedHandler<Env>;
