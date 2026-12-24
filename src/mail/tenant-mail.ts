import { DurableObject } from "cloudflare:workers";
import { type AccountPurgeContext, processAccountFanoutEvent } from "@remit/account-worker/process";
import { createClient } from "@remit/api-http-client/client/index.js";
import type { UpdateUserSettingsInput, UserSettingsResponse } from "@remit/api-openapi-types";
import type { RemitClient } from "@remit/backend/client";
import { createRemitClient, type RemitClientDeps } from "@remit/backend/create-remit-client";
import type { AccessLine, UserIdentity } from "@remit/backend/serve";
import {
  clearClassificationProviderFor,
  readUserSettings,
  type UserSettingsOutcome,
  updateUserSettingsFor,
  userSettingsDepsOf,
} from "@remit/backend/user-settings-operations";
import {
  isSentCopyFiled,
  type QueueMessage,
  type SpamPipeline,
  spamPipelineFromEnv,
} from "@remit/data-ports";
import { isNotFoundError } from "@remit/data-ports/errors";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MailboxSyncStatus, OutboxMessageStatus } from "@remit/domain-enums";
import {
  composeSqliteRepositories,
  SearchIndex,
  type SqliteStores,
  syncStore,
} from "@remit/drizzle-service";
import { recordCreateOutcome } from "@remit/imap-worker/mailbox-management";
import type { ProcessContext } from "@remit/imap-worker/process";
import type { SchedulerTickResult } from "@remit/imap-worker/scheduler-tick";
import { logger } from "@remit/logger";
import {
  type BodyReadMiss,
  type BodyReadMissInput,
  type OutboxAttachmentService,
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
import {
  type AppendSentMessageEvent,
  handleDeadSendMessage,
  handleSendMessage,
  type SendMessageContext,
  type SendMessageEvent,
} from "@remit/smtp-worker/process";
import type { StorageService } from "@remit/storage-service";
import { type DrizzleSqliteDODatabase, drizzle } from "drizzle-orm/durable-sqlite";
import migrations from "../../migrations/mail/migrations";
import { apiConfig, COMMAND_LINE_ORIGIN, commandLineConfig } from "../api/config";
import {
  CALENDAR_FEED_MAX_BYTES,
  CALENDAR_READS_AT_ONCE,
  CLOUDFLARE_SQLITE_LIMITS,
} from "../api/host-limits";
import { API_ROOT } from "../api/paths";
import { ANONYMOUS, personSettingsRoute, serveRequest, serveUserRequest } from "../api/serve";
import { r2Storage } from "../api/storage";
import { mailContract } from "../commit";
import { bootstrapTenant } from "../crypto/envelope";
import { d1Queries, openAppStore, tally, withD1Meter } from "../db/client";
import { migrateDurableObject } from "../db/durable-migrate";
import type { Env } from "../env";
import { errorKindOf, messageOf, OtherReleaseError } from "../error-kind";
import { CONNECTING_IP_HEADER, tenantWorkOf, withTenantWork } from "../http";
import { type ConsumeReport, log, noMailCalls, withLogContext } from "../log";
import { linkedAttachments } from "../mcp/upload";
import { classificationDefaultStore } from "../operator-settings";
import type { LargeMailCheck, MailPoints } from "../operator-settings-contract";
import { queueProducer } from "../queue/producer";
import type {
  CalendarRefresh,
  EventOn,
  QueueEnvelope,
  QueueFamily,
  ReaderEvent,
} from "../queue/routing";
import { MAIL_QUERY } from "../removed-mailboxes/count";
import { type MailboxFolders, unlistedIn } from "../unlisted-mails";
import { waitingFlagChanges } from "../waiting-flag-changes";
import { purgeContext } from "./account-purge";
import { runFanoutJob } from "./fanout-jobs";
import { connectImap, loadWorkersTransport, type WorkersTransport } from "./imap-connect";
import { checkLargeMail } from "./large-mail-check";
import { reportedJob, runMailJob, UnservedEventError } from "./mail-jobs";
import { type MailAnswer, type MailCaller, type MailUnit, runMailUnits } from "./mail-sql";
import { MemoryMailboxLock, type TenantRepositories } from "./memory-mailbox-lock";
import { meteredPool, readingPool } from "./pool";
import { processContext, sendContext } from "./process-context";
import { clientDeps, clientQueues } from "./remit-client";
import {
  armRestore,
  checkRestore,
  keepingDraftFiles,
  lastRestoreOf,
  mailPoints,
  type PreparedRestore,
  type RestoreCheck,
  restoredOf,
  stopWaitingMails,
  undoableSince,
} from "./restore";
import { schedulerTick } from "./scheduler-tick";
import { resumeSearchFill, runSearchFill, waitsForSearchFill } from "./search-fill";

const NEVER_FILED =
  "Sent, but not filed: storing a copy in the Sent folder never completed. The message was delivered.";

interface Composed {
  readonly tenantId: string;
  readonly client: RemitClient;
  readonly process: ProcessContext;
  readonly send: SendMessageContext;
  readonly purge: AccountPurgeContext;
}

// The caller comes from a release with another contract, or the database went back since its
// first call. Nothing was done.
type Refusal = { readonly state: "OtherRelease" } | { readonly state: "PutBack" };

export type WipeAnswer = { readonly state: "Wiped" } | Refusal;

export type SearchWaitAnswer = { readonly state: "Kept" | "Free" } | Refusal;

const consumeSmtp = (
  event: ReaderEvent,
  context: SendMessageContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "SEND_MESSAGE":
      return handleSendMessage(event, context, attempts);
    default:
      throw new UnservedEventError("smtp", event.type);
  }
};

const mcpDeps = (
  client: RemitClient,
  apiClient: (userId: string, operator: boolean) => ReturnType<typeof createClient>,
): McpDeps =>
  mcpDepsOf(client, {
    apiConfig,
    apiClient: (userId) => apiClient(userId, false),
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
    return withTenantWork(response, {
      tenantMs: Date.now() - started,
      tenantD1Queries: d1Queries(),
    });
  });

export class TenantMail extends DurableObject<Env> {
  private readonly mail: TenantRepositories;
  private readonly stores: SqliteStores;
  private readonly searchIndex: SearchIndex;
  private readonly storage: StorageService;
  private readonly db: DrizzleSqliteDODatabase;
  private readonly spamPipeline: SpamPipeline;
  private readonly linkedAttachments: OutboxAttachmentService;
  private readonly commandLineStorage: StorageService;
  private composed: Composed | null = null;
  private calendarRefresh: Promise<void> = Promise.resolve();
  private bootstrapped: Promise<void> | null = null;
  private restoreSettled: Promise<void> | null = null;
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
    this.storage = keepingDraftFiles(r2Storage(env.MAIL, env.PUBLIC_ORIGIN), env.MAIL, () =>
      undoableSince(restoredOf(ctx.storage)),
    );
    this.mail = {
      ...composeSqliteRepositories(this.stores, { storage: this.storage }),
      mailboxLock: new MemoryMailboxLock(),
    };
    this.linkedAttachments = linkedAttachments(env, this.mail, this.storage);
    this.commandLineStorage = r2Storage(env.MAIL, COMMAND_LINE_ORIGIN);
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
    accessLine: AccessLine,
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
            accessLine,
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
            accessLine,
          );
        }
        const person = this.env.TENANT_MAIL.get(this.env.TENANT_MAIL.idFromName(route.tenantId));
        const response = await person.personApi(
          route.request,
          identity,
          operator,
          route.tenantId,
          correlationId,
          route.email,
          accessLine,
        );
        tally(tenantWorkOf(response)?.tenantD1Queries ?? 0);
        return response;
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
    accessLine: AccessLine,
  ): Promise<Response> {
    return withLogContext({ correlationId, tenantId: identity.sub }, () =>
      served(() =>
        this.serveTenant(
          request,
          identity,
          operator,
          mailTenantId,
          correlationId,
          personEmail,
          accessLine,
        ),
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
    accessLine: AccessLine,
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
      accessLine,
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
          mcpDeps({ ...client, outboxAttachment: this.linkedAttachments }, (userId, granted) =>
            this.apiClient(
              userId,
              email,
              granted,
              correlationId,
              request.headers.get(CONNECTING_IP_HEADER),
            ),
          ),
          operator,
        )(request);
      }),
    );
  }

  /** Serves the command line, never as an operator. Every link in an answer opens without Access. */
  async commandLineApi(
    request: Request,
    identity: UserIdentity,
    correlationId: string,
  ): Promise<Response> {
    const tenantId = identity.sub;
    return withLogContext({ correlationId, tenantId }, () =>
      served(async () => {
        await this.bootstrap(tenantId);
        const { client } = await this.compose(tenantId);
        return serveRequest(
          request,
          identity,
          false,
          {
            ...client,
            storage: this.commandLineStorage,
            outboxAttachment: this.linkedAttachments,
          },
          correlationId,
          "Host",
          commandLineConfig,
        );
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
          "Host",
        ),
      ),
    );
  }

  async consume(
    family: Exclude<QueueFamily, "calendar">,
    envelope: QueueEnvelope,
    attempts: number,
    contract: string,
  ): Promise<ConsumeReport> {
    return reportedJob(family, envelope, attempts, noMailCalls(), () =>
      this.dispatch(family, envelope, attempts, contract),
    );
  }

  /** Runs SQL for the mail port, unless the caller has another contract or began before a restore. */
  async mailSql(units: MailUnit[], caller: MailCaller): Promise<MailAnswer> {
    const refusal = await this.refusalOf(caller);
    if (refusal !== undefined) return refusal;
    const { storage } = this.ctx;
    return { state: "Done", units: runMailUnits(storage, units), restored: restoredOf(storage) };
  }

  /** Empties this database, for the job that deletes a Remit account. */
  async wipe(caller: MailCaller): Promise<WipeAnswer> {
    const refusal = await this.refusalOf(caller);
    if (refusal !== undefined) return refusal;
    await this.erase();
    return { state: "Wiped" };
  }

  /** Keeps a job that needs a full search index until it is filled. Its caller then drops the job. */
  async keepUntilSearchable(
    envelope: QueueEnvelope,
    caller: MailCaller,
  ): Promise<SearchWaitAnswer> {
    const refusal = await this.refusalOf(caller);
    if (refusal !== undefined) return refusal;
    return { state: waitsForSearchFill(this.ctx.storage, envelope) ? "Kept" : "Free" };
  }

  private async refusalOf({
    contract,
    tenantId,
    restore,
  }: MailCaller): Promise<Refusal | undefined> {
    if (contract !== mailContract) return { state: "OtherRelease" };
    await this.settleRestore(tenantId);
    const last = lastRestoreOf(this.ctx.storage) ?? null;
    return restore === undefined || restore === last ? undefined : { state: "PutBack" };
  }

  failFolderCreate(accountId: string, mailboxId: string): Promise<void> {
    return recordCreateOutcome(
      this.mail.mailbox,
      accountId,
      mailboxId,
      MailboxSyncStatus.failed,
      "the create was cut off before its result was saved",
    );
  }

  /** Settles the mail of a send job the queue gave up on. It never sends. */
  async settleDeadSend(
    tenantId: string,
    event: SendMessageEvent,
    correlationId: string,
    // Last, because an object that still runs the release before this one ignores it.
    restore?: string,
  ): Promise<void> {
    return withLogContext({ correlationId, tenantId }, async () => {
      const { send } = await this.compose(tenantId);
      if (this.isFromBeforeRestore(restore)) return;
      return handleDeadSendMessage(event, send);
    });
  }

  /**
   * Shows a mail that went out when the queue gave up on its copy for Sent. It is at
   * `sent` until then, which the app shows nowhere.
   */
  async settleDeadFiling(
    tenantId: string,
    { outboxMessageId }: AppendSentMessageEvent,
    correlationId: string,
  ): Promise<void> {
    return withLogContext({ correlationId, tenantId }, async () => {
      await this.compose(tenantId);
      const { outboxMessage } = this.mail;
      const accountConfigId = deriveAccountConfigId(tenantId);
      const sent = await outboxMessage
        .get(accountConfigId, outboxMessageId)
        .catch((error: unknown) => {
          if (isNotFoundError(error)) return null;
          throw error;
        });
      if (sent?.status !== OutboxMessageStatus.sent || isSentCopyFiled(sent)) return;
      await outboxMessage.updateIfUnchanged(accountConfigId, sent, {
        status: OutboxMessageStatus.unfiled,
        lastError: NEVER_FILED,
      });
    });
  }

  /** Sends a draft to a mail server in memory, for `smoke:dev`. Only dev sets the var. */
  async checkLargeMail(tenantId: string, outboxMessageId: string): Promise<LargeMailCheck> {
    if (this.env.DEV_MAINTENANCE === undefined) throw new Error("only dev checks a large mail");
    const composed = await this.compose(tenantId);
    return checkLargeMail(composed, deriveAccountConfigId(tenantId), outboxMessageId);
  }

  async bodyReadMiss(tenantId: string, input: BodyReadMissInput): Promise<BodyReadMiss> {
    return resolveBodyReadMiss((await this.compose(tenantId)).client, input);
  }

  /** Whether a draft still waits for the file an upload link was made for. */
  awaitsUpload(accountConfigId: string, outboxAttachmentId: string): Promise<boolean> {
    return this.linkedAttachments.hasLiveReservation(accountConfigId, outboxAttachmentId);
  }

  async schedulerTick(
    tenantId: string,
    now: number,
    correlationId: string,
  ): Promise<SchedulerTickResult> {
    return withLogContext({ correlationId, tenantId }, async () => {
      const composed = await this.compose(tenantId);
      return schedulerTick(
        composed.client,
        composed.process,
        deriveAccountConfigId(tenantId),
        now,
        // The sweep would report the files that an undo needs as deleted, on every tick.
        undoableSince(restoredOf(this.ctx.storage)) !== undefined,
      );
    });
  }

  /** What the clean-up of removed mailboxes would delete here. Both arguments are JSON lists of ids. */
  countRemovedMailboxes(folderSettings: string, removed: string): Record<string, SqlStorageValue> {
    return this.ctx.storage.sql.exec(MAIL_QUERY, folderSettings, removed).one();
  }

  /** The folders of one mailbox that list fewer mails than the mail server holds. It changes nothing. */
  unlistedMails(accountId: string): MailboxFolders {
    return unlistedIn(this.ctx.storage.sql, accountId);
  }

  /** How many read and star changes wait here for the mail server. It changes nothing. */
  waitingFlagChanges(): ReturnType<typeof waitingFlagChanges> {
    return waitingFlagChanges(this.ctx.storage.sql, Date.now());
  }

  /** The points this database can go back to around a time. It changes nothing. */
  mailPoints(time: number): Promise<MailPoints> {
    return mailPoints(this.ctx.storage, time);
  }

  /** Arms a restore. It happens when this object next starts, also if nobody restarts it. */
  async armRestore(tenantId: string, bookmark: string): Promise<PreparedRestore> {
    // Arming replaces what tells that an earlier restore happened, so that one is settled first.
    await this.settleRestore(tenantId);
    return armRestore(this.ctx.storage, this.env.MAIL, tenantId, bookmark);
  }

  /** Breaks this very call and every other one that runs. */
  restart(): void {
    this.ctx.abort("restarted to put the mail database back");
  }

  async checkRestore(tenantId: string, attempt: string, startedAt: number): Promise<RestoreCheck> {
    await this.settleRestore(tenantId);
    return checkRestore(this.ctx.storage, attempt, startedAt);
  }

  // The database only goes back when this object starts, so one answer holds for
  // its whole life. Every request and every queue job waits for it in compose: a mail
  // recorded earlier would pass for one that waited, and would stop unsent.
  private settleRestore(tenantId: string): Promise<void> {
    if (this.restoreSettled === null) {
      this.restoreSettled = stopWaitingMails(
        this.ctx.storage,
        this.db,
        this.env.MAIL,
        tenantId,
      ).catch((error: unknown) => {
        this.restoreSettled = null;
        throw error;
      });
    }
    return this.restoreSettled;
  }

  // Everything that acts on a send job composes first and then asks this. The mail
  // of a job from before a restore may have gone out already, and the database forgot it.
  // Its last try or its dead letter would also fail a mail that the person sent again since.
  private isFromBeforeRestore(restore: string | undefined): boolean {
    if (restore === lastRestoreOf(this.ctx.storage)) return false;
    log.info("send from before a restore dropped", { event: "mail.restore" });
    return true;
  }

  private async dispatch(
    family: Exclude<QueueFamily, "calendar">,
    envelope: QueueEnvelope,
    attempts: number,
    contract: string,
  ): Promise<void> {
    const { tenantId, event } = envelope;
    if (family === "fanout") {
      const composed = await this.compose(tenantId);
      if (waitsForSearchFill(this.ctx.storage, envelope)) return;
      return runFanoutJob(event, composed.purge);
    }
    if (family === "smtp") {
      const { send } = await this.compose(tenantId);
      if (this.isFromBeforeRestore(envelope.restore)) return;
      return consumeSmtp(event, send, attempts);
    }
    if (contract !== mailContract) throw new OtherReleaseError();
    return runMailJob(family, event, (await this.compose(tenantId)).process, attempts);
  }

  private erase(): Promise<void> {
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
    await this.settleRestore(tenantId);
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
    const client = createRemitClient({
      ...clientDeps(
        this.env,
        tenantId,
        this.mail,
        this.storage,
        transport,
        readPool,
        this.spamPipeline,
      ),
      queues: {
        ...clientQueues(this.env, tenantId, () => lastRestoreOf(this.ctx.storage)),
        accountFanout: this.accountFanout(tenantId),
      },
    });
    this.composed = {
      tenantId,
      client,
      process: processContext(this.env, tenantId, client, jobPool),
      send: sendContext(this.env, tenantId, this.mail, client),
      purge: purgeContext(this.env, tenantId, client, this.stores, () => this.erase()),
    };
    return this.composed;
  }

  private accountFanout(tenantId: string): RemitClientDeps["queues"]["accountFanout"] {
    const queue = queueProducer<"Standard", Exclude<EventOn<"accountFanout">, CalendarRefresh>>(
      "Standard",
      this.env,
      tenantId,
    );
    const send = async ({ body }: QueueMessage<EventOn<"accountFanout">>): Promise<void> => {
      if (body.type === "CalendarRefresh") this.refreshCalendars(tenantId, body);
      else await queue.send({ body });
    };
    return {
      kind: "Standard",
      send,
      sendBatch: async (messages) => {
        for (const message of messages) await send(message);
        return { refused: new Set<number>() };
      },
    };
  }

  // A feed can hang for 30 s, and on a queue everybody behind it would wait. Reader skips a calendar
  // that was read since the person looked, so of looks that pile up only the first reads again.
  private refreshCalendars(tenantId: string, event: CalendarRefresh): void {
    this.calendarRefresh = this.calendarRefresh
      .then(async () => {
        const { client } = await this.compose(tenantId);
        await processAccountFanoutEvent(event, {
          client,
          calendarReadsAtOnce: CALENDAR_READS_AT_ONCE,
          calendarFeedMaxBytes: CALENDAR_FEED_MAX_BYTES,
        });
      })
      .catch((error: unknown) => {
        const faults: unknown[] = error instanceof AggregateError ? error.errors : [error];
        for (const fault of faults) {
          // The kind of the cause and not its text: a parser quotes the feed, and a feed can hold its own address.
          const cause = fault instanceof Error ? (fault.cause ?? fault) : fault;
          log.error("calendar refresh failed", {
            event: "calendar.refresh",
            errorKind: errorKindOf(cause),
            error: messageOf(fault),
          });
        }
      });
    this.ctx.waitUntil(this.calendarRefresh);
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
    connectingIp: string | null,
  ): ReturnType<typeof createClient> {
    const identity: UserIdentity = {
      kind: "user",
      accountConfigId: deriveAccountConfigId(userId),
      sub: userId,
      email,
    };
    return createClient({
      baseUrl: `${this.env.PUBLIC_ORIGIN}${API_ROOT}`,
      headers: { [CONNECTING_IP_HEADER]: connectingIp },
      fetch: (request, init) =>
        this.api(
          request instanceof Request ? request : new Request(request, init),
          identity,
          operator,
          userId,
          correlationId,
          "Backend",
        ),
    });
  }
}
