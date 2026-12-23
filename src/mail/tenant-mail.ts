import { DurableObject } from "cloudflare:workers";
import {
  type AccountPurgeContext,
  processAccountExportEvent,
  processAccountFanoutEvent,
  processAccountPurgeEvent,
} from "@remit/account-worker/process";
import { createClient } from "@remit/api-http-client/client/index.js";
import type { UpdateUserSettingsInput, UserSettingsResponse } from "@remit/api-openapi-types";
import type { RemitClient } from "@remit/backend/client";
import type { UserIdentity } from "@remit/backend/serve";
import {
  clearClassificationProviderFor,
  readUserSettings,
  type UserSettingsOutcome,
  updateUserSettingsFor,
  userSettingsDepsOf,
} from "@remit/backend/user-settings-operations";
import { type SpamPipeline, spamPipelineFromEnv } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
  composeSqliteRepositories,
  SearchIndex,
  type SqliteStores,
  syncStore,
} from "@remit/drizzle-service";
import type { SchedulerTickResult } from "@remit/imap-worker/scheduler-tick";
import { logger } from "@remit/logger";
import {
  type BodyReadMiss,
  type BodyReadMissInput,
  resolveBodyReadMiss,
} from "@remit/mailbox-service";
import {
  createMcpHandler,
  FOLDER_POLL_INTERVAL_MS,
  FOLDER_SETTLE_TIMEOUT_MS,
  type McpDeps,
  type McpPrincipal,
  mcpDepsOf,
} from "@remit/mcp-server/app";
import { handleSendMessage } from "@remit/smtp-worker/process";
import type { StorageService } from "@remit/storage-service";
import { type DrizzleSqliteDODatabase, drizzle } from "drizzle-orm/durable-sqlite";
import migrations from "../../migrations/mail/migrations";
import { apiConfig } from "../api/config";
import { CLOUDFLARE_SQLITE_LIMITS } from "../api/host-limits";
import { ANONYMOUS, personSettingsRoute, serveRequest, serveUserRequest } from "../api/serve";
import { r2Storage } from "../api/storage";
import { commit } from "../commit";
import { bootstrapTenant } from "../crypto/envelope";
import { d1Queries, openAppStore, withD1Meter } from "../db/client";
import { migrateDurableObject } from "../db/durable-migrate";
import type { Env } from "../env";
import { OtherReleaseError } from "../error-kind";
import { type ConsumeReport, log, noMailCalls, withLogContext } from "../log";
import { classificationDefaultStore } from "../operator-settings";
import type { QueueEnvelope, QueueFamily, ReaderEvent } from "../queue/routing";
import { purgeContext } from "./account-purge";
import { connectImap, loadWorkersTransport, type WorkersTransport } from "./imap-connect";
import { type MailJobContexts, reportedJob, runMailJob, UnservedEventError } from "./mail-jobs";
import { type MailUnit, type MailUnitResult, type OtherRelease, runMailUnits } from "./mail-sql";
import { MemoryMailboxLock, type TenantRepositories } from "./memory-mailbox-lock";
import { meteredPool, readingPool } from "./pool";
import { processContext, sendContext } from "./process-context";
import { tenantClient } from "./remit-client";
import { schedulerTick } from "./scheduler-tick";
import { resumeSearchFill, runSearchFill, waitsForSearchFill } from "./search-fill";

interface Composed {
  readonly tenantId: string;
  readonly client: RemitClient;
  readonly jobs: MailJobContexts;
  readonly purge: AccountPurgeContext;
}

const consumeFanout = (event: ReaderEvent, composed: Composed): Promise<void> => {
  switch (event.type) {
    case "OrganizeJob":
    case "SenderCategoryBackApply":
    case "SenderNeverSpamBackApply":
      return processAccountFanoutEvent(event, { client: composed.client });
    case "AccountExport":
      return processAccountExportEvent(event, { client: composed.client });
    case "AccountDelete":
    case "FinalizeAccountDelete":
    case "AccountDataPurge":
    case "FinalizeAccountDataPurge":
      return processAccountPurgeEvent(event, composed.purge);
    default:
      throw new UnservedEventError("fanout", event.type);
  }
};

const mcpDeps = (
  client: RemitClient,
  apiClient: (userId: string, operator: boolean) => ReturnType<typeof createClient>,
): McpDeps =>
  mcpDepsOf(client, {
    apiConfig,
    calendarClient: (userId) => apiClient(userId, false),
    logger,
    operatorClient: (userId) => apiClient(userId, true),
    settle: {
      settleTimeoutMs: FOLDER_SETTLE_TIMEOUT_MS,
      pollIntervalMs: FOLDER_POLL_INTERVAL_MS,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  });

const served = (serve: () => Promise<Response>): Promise<Response> =>
  withD1Meter(async () => {
    const started = Date.now();
    const response = await serve();
    log.info("tenant api served", {
      event: "tenant.api",
      status: response.status,
      durationMs: Date.now() - started,
      d1Queries: d1Queries(),
    });
    return response;
  });

export class TenantMail extends DurableObject<Env> {
  private readonly mail: TenantRepositories;
  private readonly stores: SqliteStores;
  private readonly searchIndex: SearchIndex;
  private readonly storage: StorageService;
  private readonly db: DrizzleSqliteDODatabase;
  private readonly spamPipeline: SpamPipeline;
  private composed: Composed | null = null;
  private bootstrapped: Promise<void> | null = null;
  private workersTransport: Promise<WorkersTransport> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.spamPipeline = spamPipelineFromEnv(env);
    const db = drizzle(ctx.storage);
    this.db = db;
    const mail = syncStore(db, CLOUDFLARE_SQLITE_LIMITS, (work) =>
      ctx.storage.transactionSync(work),
    );
    this.stores = { app: openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS), mail, search: mail };
    this.searchIndex = new SearchIndex(mail.db, mail);
    this.storage = r2Storage(env.MAIL, env.PUBLIC_ORIGIN);
    this.mail = {
      ...composeSqliteRepositories(this.stores, { storage: this.storage }),
      mailboxLock: new MemoryMailboxLock(),
    };
    void ctx.blockConcurrencyWhile(() => this.prepare());
  }

  private async prepare(): Promise<void> {
    await migrateDurableObject(this.db, migrations);
    await resumeSearchFill(this.ctx.storage);
  }

  override alarm(): Promise<void> {
    return runSearchFill(
      this.ctx,
      this.env.FANOUT_QUEUE,
      this.searchIndex,
      this.mail.threadMessage,
    );
  }

  async api(
    request: Request,
    identity: UserIdentity,
    operator: boolean,
    mailTenantId: string,
    correlationId: string,
  ): Promise<Response> {
    return withLogContext({ correlationId, tenantId: identity.sub }, () =>
      served(async () => {
        const route = await personSettingsRoute(
          request,
          identity,
          operator,
          this.env.DB,
          this.env.LOGIN_OPERATOR,
        );
        if (route.kind === "NotFound") {
          return Response.json({ code: "not_found", message: "Person not found" }, { status: 404 });
        }
        if (route.kind === "Own") {
          return this.serveTenant(
            request,
            identity,
            operator,
            mailTenantId,
            correlationId,
            identity.email,
          );
        }
        if (route.tenantId === mailTenantId) {
          return this.serveTenant(
            route.request,
            identity,
            operator,
            mailTenantId,
            correlationId,
            route.email,
          );
        }
        return this.env.TENANT_MAIL.get(this.env.TENANT_MAIL.idFromName(route.tenantId)).personApi(
          route.request,
          identity,
          operator,
          route.tenantId,
          correlationId,
          route.email,
        );
      }),
    );
  }

  async personApi(
    request: Request,
    identity: UserIdentity,
    operator: boolean,
    mailTenantId: string,
    correlationId: string,
    personEmail: string,
  ): Promise<Response> {
    return withLogContext({ correlationId, tenantId: identity.sub }, () =>
      served(() =>
        this.serveTenant(request, identity, operator, mailTenantId, correlationId, personEmail),
      ),
    );
  }

  private async serveTenant(
    request: Request,
    identity: UserIdentity,
    operator: boolean,
    mailTenantId: string,
    correlationId: string,
    targetEmail: string,
  ): Promise<Response> {
    await this.bootstrap(mailTenantId);
    return serveUserRequest(
      request,
      identity,
      operator,
      this.clientFor((await this.compose(mailTenantId)).client, identity.email),
      correlationId,
      { login: this.env.LOGIN_OPERATOR, targetEmail },
      deriveAccountConfigId(mailTenantId),
    );
  }

  async readUserSettings(tenantId: string): Promise<UserSettingsResponse> {
    await this.bootstrap(tenantId);
    const { client } = await this.compose(tenantId);
    return readUserSettings(userSettingsDepsOf(client), deriveAccountConfigId(tenantId));
  }

  async updateUserSettings(
    tenantId: string,
    input: UpdateUserSettingsInput,
  ): Promise<UserSettingsOutcome> {
    await this.bootstrap(tenantId);
    const { client } = await this.compose(tenantId);
    return updateUserSettingsFor(
      userSettingsDepsOf(client),
      deriveAccountConfigId(tenantId),
      input,
    );
  }

  async clearClassificationProvider(tenantId: string): Promise<UserSettingsResponse> {
    await this.bootstrap(tenantId);
    const { client } = await this.compose(tenantId);
    return clearClassificationProviderFor(
      userSettingsDepsOf(client),
      deriveAccountConfigId(tenantId),
    );
  }

  async mcp(
    request: Request,
    principal: McpPrincipal,
    email: string,
    operator: boolean,
    correlationId: string,
  ): Promise<Response> {
    const tenantId = principal.userId;
    return withLogContext({ correlationId, tenantId }, () =>
      served(async () => {
        await this.bootstrap(tenantId);
        const { client } = await this.compose(tenantId);
        return createMcpHandler(
          principal,
          mcpDeps(client, (userId, granted) =>
            this.apiClient(userId, email, granted, correlationId),
          ),
          operator,
        )(request);
      }),
    );
  }

  // A tenant comes into being on its first signed-in request: its data key and
  // the account config row the public routes find it by are written together.
  private bootstrap(tenantId: string): Promise<void> {
    if (this.bootstrapped === null) {
      this.bootstrapped = bootstrapTenant(this.env, tenantId).catch((error: unknown) => {
        this.bootstrapped = null;
        throw error;
      });
    }
    return this.bootstrapped;
  }

  async publicApi(request: Request, tenantId: string, correlationId: string): Promise<Response> {
    return withLogContext({ correlationId, tenantId }, () =>
      served(async () =>
        serveRequest(
          request,
          ANONYMOUS,
          false,
          (await this.compose(tenantId)).client,
          correlationId,
        ),
      ),
    );
  }

  async consume(
    family: QueueFamily,
    envelope: QueueEnvelope,
    attempts: number,
    release: string,
  ): Promise<ConsumeReport> {
    return reportedJob(family, envelope, attempts, noMailCalls(), () =>
      this.dispatch(family, envelope, attempts, release),
    );
  }

  mailSql(units: MailUnit[], release: string): MailUnitResult[] | OtherRelease {
    if (release !== commit) return { state: "OtherRelease" };
    return runMailUnits(this.ctx.storage, units);
  }

  async bodyReadMiss(tenantId: string, input: BodyReadMissInput): Promise<BodyReadMiss> {
    return resolveBodyReadMiss((await this.compose(tenantId)).client, input);
  }

  async schedulerTick(
    tenantId: string,
    now: number,
    correlationId: string,
  ): Promise<SchedulerTickResult> {
    return withLogContext({ correlationId, tenantId }, async () => {
      const composed = await this.compose(tenantId);
      return schedulerTick(composed.client, composed.jobs.process, now);
    });
  }

  private async dispatch(
    family: QueueFamily,
    envelope: QueueEnvelope,
    attempts: number,
    release: string,
  ): Promise<void> {
    const { tenantId, event } = envelope;
    if (family === "fanout") {
      const composed = await this.compose(tenantId);
      if (waitsForSearchFill(this.ctx.storage, envelope)) return;
      return consumeFanout(event, composed);
    }
    if (release !== commit) throw new OtherReleaseError();
    return runMailJob(family, event, (await this.compose(tenantId)).jobs, attempts);
  }

  private wipe(): Promise<void> {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAll();
      await this.prepare();
    });
  }

  private imapTransport(): Promise<WorkersTransport> {
    if (this.workersTransport === null) {
      this.workersTransport = loadWorkersTransport().catch((error: unknown) => {
        this.workersTransport = null;
        throw error;
      });
    }
    return this.workersTransport;
  }

  private async compose(tenantId: string): Promise<Composed> {
    const transport = await this.imapTransport();
    if (this.composed !== null) {
      if (this.composed.tenantId !== tenantId) {
        throw new Error(`mail object of ${this.composed.tenantId} refused tenant ${tenantId}`);
      }
      return this.composed;
    }
    const connect = connectImap(transport);
    const jobPool = meteredPool({ size: 1, overflow: "Wait" }, connect);
    // Opening an email whose body is missing reads it here, so it waits for no job.
    const readPool = readingPool(connect);
    const client = tenantClient(
      this.env,
      tenantId,
      this.mail,
      this.storage,
      transport,
      readPool,
      this.spamPipeline,
    );
    const send = sendContext(this.env, tenantId, this.mail, client);
    this.composed = {
      tenantId,
      client,
      jobs: {
        process: processContext(this.env, tenantId, client, jobPool),
        send: (event, attempts) => handleSendMessage(event, send, attempts),
      },
      purge: purgeContext(this.env, tenantId, client, this.stores, () => this.wipe()),
    };
    return this.composed;
  }

  private clientFor(client: RemitClient, operatorEmail: string): RemitClient {
    return {
      ...client,
      classificationDefault: classificationDefaultStore(this.env, operatorEmail),
    };
  }

  private apiClient(
    userId: string,
    email: string,
    operator: boolean,
    correlationId: string,
  ): ReturnType<typeof createClient> {
    const identity: UserIdentity = {
      kind: "user",
      accountConfigId: deriveAccountConfigId(userId),
      sub: userId,
      email,
    };
    return createClient({
      baseUrl: this.env.PUBLIC_ORIGIN,
      fetch: (request, init) =>
        this.api(
          request instanceof Request ? request : new Request(request, init),
          identity,
          operator,
          userId,
          correlationId,
        ),
    });
  }
}
