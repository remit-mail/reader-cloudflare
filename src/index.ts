import { api } from "@remit/backend/api";
import { isApiDoorPath } from "@remit/mcp-server/app";
import {
  identityOf,
  isOperator,
  type Tenant,
  type VerifiedIdentity,
  verifyAccessIdentity,
} from "./access";
import { RATE_LIMIT_PERIOD_SECONDS } from "./api/host-limits";
import {
  API_ROOT,
  CALENDAR_FEED_ROOT,
  CLIENT_ERROR_PATH,
  LOGIN_MAIL_PATH,
  MAIL_POINTS_PATH,
  MAIL_RESTORE_PATH,
  REMOVED_MAILBOX_COUNT_PATH,
} from "./api/paths";
import { serveClientError } from "./client-error";
import { commit } from "./commit";
import { isContentPath, isExportPath, serveContent } from "./content/route";
import { isUploadPath, serveUpload } from "./content/upload";
import { d1Queries, withD1Meter } from "./db/client";
import { isDevMaintenancePath, serveDevMaintenance } from "./dev-maintenance";
import type { Env } from "./env";
import { errorKindOf, messageOf } from "./error-kind";
import {
  apiError,
  dropTenantWork,
  quotaExceeded,
  rateLimited,
  refusedApiBody,
  tenantWorkOf,
  unauthorized,
  withPartition,
} from "./http";
import { IMAGE_PROXY_PATH, serveImageProxy } from "./image-proxy";
import {
  annotateLog,
  currentCorrelationId,
  installRemitLogger,
  log,
  logQueueConsume,
  logQueueDeadLetter,
  withLogContext,
} from "./log";
import { serveLoginMail } from "./login-mail";
import {
  isMcpMachinePath,
  isMcpPagePath,
  MCP_API_PATH,
  serveMcpApi,
  serveMcpMachine,
  serveMcpPage,
} from "./mcp/route";
import { isMcpUploadPath, serveMcpUpload } from "./mcp/upload";
import {
  calendarFeedTokenHash,
  callbackProvider,
  callbackTenant,
  feedNotFound,
  feedRateLimited,
  loggedPath,
  oauthRefused,
} from "./public-api";
import { isPwaAssetPath, servePwaAsset } from "./pwa-assets";
import { parkDeadLetter } from "./queue/dead-letter";
import {
  FAMILY_OF,
  parseEnvelope,
  type QueueFamily,
  retryOptionsOf,
  roleOfQueue,
} from "./queue/routing";
import { tickEveryTenant } from "./scheduler";
import { serveShell } from "./shell";
import { tenantMail } from "./stubs";
import { tenantOfFeedToken } from "./tenant-directory";
import { enrolTenant, recordIdentity, tenantOf } from "./tenant-email";

export { TenantMail as TenantMailV3 } from "./mail/tenant-mail";
export { OperatorSettings } from "./operator-settings";

installRemitLogger();

const CORRELATION_HEADER = "x-correlation-id";
// An open tab whose own build differs from this one moves to the new release.
const BUILD_HEADER = "x-remit-build";
const INBOUND_CORRELATION = /^[A-Za-z0-9._:-]{1,128}$/;

const correlationIdOf = (request: Request): string => {
  const inbound = request.headers.get(CORRELATION_HEADER);
  if (inbound !== null && INBOUND_CORRELATION.test(inbound)) return inbound;
  return crypto.randomUUID();
};

class UnknownQueueError extends Error {
  readonly queue: string;

  constructor(queue: string) {
    super(`queue ${queue} has no consumer in this Worker`);
    this.name = "UnknownQueueError";
    this.queue = queue;
  }
}

const consumeEnveloped = async (
  env: Env,
  family: QueueFamily,
  message: Message<unknown>,
): Promise<void> => {
  const parsed = parseEnvelope(message.body);
  if (!parsed.ok) {
    message.retry();
    logQueueConsume({
      family,
      type: "Unreadable",
      attempt: message.attempts,
      durationMs: 0,
      outcome: "Retried",
      poolWaitMs: 0,
      d1Queries: 0,
      errorKind: "validation",
      error: parsed.reason,
    });
    return;
  }
  const { envelope } = parsed;
  const fields = { family, type: envelope.event.type, attempt: message.attempts };
  await withLogContext(
    { correlationId: envelope.correlationId, tenantId: envelope.tenantId },
    () => {
      const started = Date.now();
      return tenantMail(env, envelope.tenantId)
        .consume(family, envelope, message.attempts)
        .then(
          (report) => {
            logQueueConsume({ ...fields, durationMs: Date.now() - started, ...report });
            if (report.outcome === "Acked") {
              message.ack();
              return;
            }
            message.retry(retryOptionsOf(family, message.attempts));
          },
          (error: unknown) => {
            message.retry(retryOptionsOf(family, message.attempts));
            logQueueConsume({
              ...fields,
              durationMs: Date.now() - started,
              outcome: "Unreachable",
              errorKind: errorKindOf(error),
              error: messageOf(error),
            });
          },
        );
    },
  );
};

const deadLetter = async (env: Env, message: Message<unknown>): Promise<void> => {
  const parsed = parseEnvelope(message.body);
  const seen = { id: message.id, attempt: message.attempts };
  logQueueDeadLetter(
    parsed.ok
      ? {
          ...seen,
          family: FAMILY_OF[parsed.envelope.event.type],
          type: parsed.envelope.event.type,
          tenantId: parsed.envelope.tenantId,
          correlationId: parsed.envelope.correlationId,
        }
      : { ...seen, type: "Unreadable", reason: parsed.reason },
  );
  if (parsed.ok) {
    const { envelope } = parsed;
    const { tenantId, event } = envelope;
    // The last delivery of a folder create, a send or a copy for Sent can die before it
    // writes its outcome, and nothing after the dead letter would settle the folder or the
    // mail. One store being down must not keep the other from its write.
    const results = await Promise.allSettled([
      event.type === "MAILBOX_CREATE" &&
        tenantMail(env, tenantId).failFolderCreate(event.accountId, event.mailboxId),
      event.type === "SEND_MESSAGE" &&
        tenantMail(env, tenantId).settleDeadSend(
          tenantId,
          event,
          envelope.correlationId,
          envelope.restore,
        ),
      event.type === "APPEND_SENT_MESSAGE" &&
        tenantMail(env, tenantId).settleDeadFiling(tenantId, event, envelope.correlationId),
      parkDeadLetter(env.DB, message.id, message.attempts, envelope),
    ]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure !== undefined) {
      log.error("dead letter failed", {
        ...seen,
        event: "queue.dlq.failed",
        type: event.type,
        tenantId,
        correlationId: envelope.correlationId,
        errorKind: errorKindOf(failure.reason),
        error: messageOf(failure.reason),
      });
      // Nothing is behind this queue, so its four tries span about 19 minutes.
      message.retry({ delaySeconds: 10 ** message.attempts });
      return;
    }
  }
  message.ack();
};

const failed =
  (method: string, path: string) =>
  (error: unknown): Response => {
    const kind = errorKindOf(error);
    const response =
      kind === "quota"
        ? quotaExceeded(messageOf(error))
        : apiError(500, "InternalServerError", messageOf(error));
    annotateLog({ errorKind: kind });
    log.error("request failed", {
      event: "http.error",
      method,
      path,
      status: response.status,
      error: messageOf(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return response;
  };

type Serve<Caller> = (request: Request, env: Env, caller: Caller) => Promise<Response>;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Access sends its cookie on cross-site requests, so a browser write must come
// from this origin. A request without Origin goes on to authentication. An MCP
// page opened before its referrer policy became same-origin posts Origin: null; only
// Sec-Fetch-Site, which no page can set, tells that from an opaque cross-site origin.
const crossOriginWrite = (request: Request): boolean => {
  if (SAFE_METHODS.has(request.method)) return false;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  if (origin === "null") return request.headers.get("sec-fetch-site") !== "same-origin";
  return origin !== new URL(request.url).origin;
};

const serveApi: Serve<Tenant> = async (request, env, tenant) => {
  const refused = refusedApiBody(request);
  if (refused !== undefined) return refused;
  return tenantMail(env, tenant.tenantId).api(
    request,
    identityOf(tenant),
    isOperator(tenant, env),
    tenant.tenantId,
    currentCorrelationId(),
    "Host",
  );
};

const admitted = async (
  request: Request,
  env: Env,
  path: string,
  answer: (identity: VerifiedIdentity) => Promise<Response>,
): Promise<Response> => {
  if (crossOriginWrite(request)) {
    log.warn("cross-origin write refused", { path });
    return apiError(403, "CrossOriginRefused", "Writes must come from this origin");
  }
  const result = await verifyAccessIdentity(request, env);
  if (!result.ok) {
    log.warn("access denied", { path, reason: result.reason });
    return unauthorized(result.reason);
  }
  return answer(result.identity);
};

const limited = async <Caller extends VerifiedIdentity | Tenant>(
  request: Request,
  env: Env,
  path: string,
  caller: Caller,
  serve: Serve<Caller>,
): Promise<Response> => {
  const { tenantId } = caller;
  // A client error beacon logs no identity, so its lines carry no tenant.
  if (path !== CLIENT_ERROR_PATH) annotateLog({ tenantId });
  const { success } = await env.TENANT_RATE_LIMIT.limit({ key: tenantId });
  if (!success) return rateLimited(RATE_LIMIT_PERIOD_SECONDS);
  return serve(request, env, caller);
};

const authenticated = (
  request: Request,
  env: Env,
  path: string,
  serve: Serve<Tenant>,
): Promise<Response> =>
  admitted(request, env, path, async (identity) =>
    limited(request, env, path, await enrolTenant(env.DB, identity), serve),
  );

// Records who asks beside the read and answers when both are done. A write would
// stay done when the record fails, so the work awaits `recorded` before it makes one.
const authenticatedRead = (
  request: Request,
  env: Env,
  path: string,
  serveBeside: (recorded: Promise<void>) => Serve<Tenant>,
): Promise<Response> =>
  admitted(request, env, path, async (identity) => {
    const recorded = recordIdentity(env.DB, identity);
    const answered = limited(request, env, path, tenantOf(identity), serveBeside(recorded));
    await Promise.allSettled([recorded, answered]);
    await recorded;
    return answered;
  });

// For a route that touches no storage: it does not record who asks, and its
// handler gets no Tenant to open a mail object with.
const verifiedOnly = (
  request: Request,
  env: Env,
  path: string,
  serve: Serve<VerifiedIdentity>,
): Promise<Response> =>
  admitted(request, env, path, (identity) => limited(request, env, path, identity, serve));

const contentBeside =
  (recorded?: Promise<void>): Serve<Tenant> =>
  async (request, env, tenant) =>
    withPartition(await serveContent(request, env, tenant, recorded), tenant.accountConfigId);

const servePublic = (request: Request, env: Env, tenantId: string): Promise<Response> => {
  annotateLog({ tenantId });
  return tenantMail(env, tenantId).publicApi(request, tenantId, currentCorrelationId());
};

const route = async (request: Request, env: Env, url: URL): Promise<Response> => {
  if (isPwaAssetPath(url.pathname)) return servePwaAsset(request, env);
  // Unknown icons stay behind Access and must not reach Assets' SPA fallback.
  if (url.pathname.startsWith("/icons/")) return new Response(null, { status: 404 });
  if (url.pathname.startsWith(CALENDAR_FEED_ROOT)) {
    const tokenHash = calendarFeedTokenHash(url);
    if (tokenHash === undefined) return feedNotFound();
    const { success } = await env.CALENDAR_FEED_RATE_LIMIT.limit({ key: tokenHash });
    if (!success) return feedRateLimited(RATE_LIMIT_PERIOD_SECONDS);
    const tenantId = await tenantOfFeedToken(env.DB, tokenHash, env.AGENT_TENANT);
    if (tenantId === undefined) return feedNotFound();
    return servePublic(request, env, tenantId);
  }
  const listed = await callbackProvider(url.pathname);
  if (listed !== undefined) {
    const callback = await callbackTenant(env, url, listed);
    if (!callback.ok) {
      log.warn("oauth callback refused", {
        provider: listed.provider.key,
        oauthError: callback.oauthError,
      });
      return oauthRefused(env, callback.oauthError);
    }
    return servePublic(request, env, callback.tenantId);
  }
  // Access bypasses /signout and every path under it; only the exact path answers.
  if (url.pathname.startsWith("/signout/")) return new Response(null, { status: 404 });
  if (url.pathname === "/signout") {
    if (request.method !== "POST" || request.headers.get("origin") !== url.origin) {
      return new Response(null, { status: 403 });
    }
    return new Response(null, {
      status: 303,
      headers: {
        location: `${env.LOGIN_ORIGIN}/sign-out`,
        // Keep the login cookie so the login Worker can revoke the session.
        "clear-site-data": '"cache", "storage"',
        "cache-control": "no-store",
      },
    });
  }
  if (url.pathname === LOGIN_MAIL_PATH) return serveLoginMail(request, env);
  if (isDevMaintenancePath(url.pathname)) return serveDevMaintenance(request, env, url.pathname);
  if (url.pathname === MCP_API_PATH) return serveMcpApi(request, env);
  if (isMcpUploadPath(url.pathname)) return serveMcpUpload(request, env);
  if (isMcpMachinePath(url.pathname)) return serveMcpMachine(request, env);
  if (isMcpPagePath(url.pathname)) {
    return authenticated(request, env, url.pathname, serveMcpPage);
  }
  if (url.pathname === "/api/session") {
    const response = await verifiedOnly(
      request,
      env,
      url.pathname,
      async (_request, _env, identity) => {
        if (request.method !== "GET") {
          return apiError(405, "MethodNotAllowed", "Read the session with GET", {
            Allow: "GET",
          });
        }
        return withPartition(
          Response.json({
            partitionKey: identity.accountConfigId,
            expiresAt: identity.expiresAt,
          }),
          identity.accountConfigId,
        );
      },
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (url.pathname === IMAGE_PROXY_PATH) {
    return verifiedOnly(request, env, url.pathname, async (request, _env, identity) =>
      serveImageProxy(request, identity.accountConfigId),
    );
  }
  if (url.pathname === CLIENT_ERROR_PATH) {
    return verifiedOnly(request, env, url.pathname, serveClientError);
  }
  if (url.pathname.startsWith("/api/")) {
    return authenticated(request, env, url.pathname, serveApi);
  }
  if (isContentPath(url.pathname)) {
    return request.method === "GET"
      ? authenticatedRead(request, env, url.pathname, contentBeside)
      : authenticated(request, env, url.pathname, contentBeside());
  }
  if (isExportPath(url.pathname)) {
    return authenticated(request, env, url.pathname, serveContent);
  }
  if (isUploadPath(url.pathname)) {
    return authenticated(request, env, url.pathname, serveUpload);
  }
  return serveShell(request, env);
};

const operationOf = (method: string, url: URL): string => {
  const operation = api.matchOperation({
    method,
    path: url.pathname.slice(API_ROOT.length),
    headers: {},
  });
  return operation?.operationId ?? "unmatched";
};

const routeOf = (method: string, url: URL): Promise<string> => {
  if (url.pathname === IMAGE_PROXY_PATH) return Promise.resolve("image-proxy");
  if (url.pathname === "/api/session") return Promise.resolve("session");
  if (url.pathname === CLIENT_ERROR_PATH) return Promise.resolve("client-error");
  if (url.pathname === "/signout" || url.pathname.startsWith("/signout/")) {
    return Promise.resolve("sign-out");
  }
  if (url.pathname === LOGIN_MAIL_PATH) return Promise.resolve("login-mail");
  if (url.pathname === MAIL_POINTS_PATH) return Promise.resolve("mail-points");
  if (url.pathname === MAIL_RESTORE_PATH) return Promise.resolve("mail-restore");
  if (url.pathname === REMOVED_MAILBOX_COUNT_PATH) return Promise.resolve("removed-mailbox-count");
  if (url.pathname === MCP_API_PATH) return Promise.resolve("mcp-api");
  if (isMcpUploadPath(url.pathname)) return Promise.resolve("mcp-upload");
  if (isApiDoorPath(url.pathname)) return Promise.resolve("command-line");
  if (isMcpMachinePath(url.pathname)) return Promise.resolve("mcp");
  if (isMcpPagePath(url.pathname)) return Promise.resolve("mcp-page");
  if (url.pathname.startsWith("/api/")) return Promise.resolve(operationOf(method, url));
  if (isContentPath(url.pathname)) return Promise.resolve("content");
  if (isExportPath(url.pathname)) return Promise.resolve("export");
  if (isUploadPath(url.pathname)) return Promise.resolve("upload");
  return Promise.resolve("assets");
};

const statusClassOf = (status: number): string => `${Math.floor(status / 100)}xx`;

const tagged = (response: Response, correlationId: string): Response => {
  const copy = new Response(response.body, response);
  copy.headers.set(CORRELATION_HEADER, correlationId);
  copy.headers.set(BUILD_HEADER, commit);
  dropTenantWork(copy.headers);
  return copy;
};

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const correlationId = correlationIdOf(request);
    return withLogContext({ correlationId }, () =>
      withD1Meter(async () => {
        const url = new URL(request.url);
        const path = loggedPath(url.pathname);
        annotateLog({ route: await routeOf(request.method, url) });
        const started = Date.now();
        const response = await Promise.resolve()
          .then(() => route(request, env, url))
          .catch(failed(request.method, path));
        log.info("response", {
          event: "http.response",
          method: request.method,
          path,
          status: response.status,
          statusClass: statusClassOf(response.status),
          durationMs: Date.now() - started,
          d1Queries: d1Queries(),
          ...tenantWorkOf(response),
        });
        return tagged(response, correlationId);
      }),
    );
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    const { queue } = batch;
    const role = roleOfQueue(queue);
    if (role.kind === "consumed") {
      for (const message of batch.messages) await consumeEnveloped(env, role.family, message);
      return;
    }
    if (role.kind === "deadLetter") {
      for (const message of batch.messages) await deadLetter(env, message);
      return;
    }
    log.error("queue refused", { queue, size: batch.messages.length });
    throw new UnknownQueueError(queue);
  },

  scheduled(controller: ScheduledController, env: Env): Promise<void> {
    return tickEveryTenant(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env, unknown>;
