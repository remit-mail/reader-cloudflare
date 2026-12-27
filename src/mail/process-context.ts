import type { RemitClient } from "@remit/backend/client";
import type { RemitClientCore } from "@remit/backend/create-remit-client";
import {
  type AccountObjectStore,
  type ConnectionPool,
  defaultImapWorkerConfig,
  type ImapEvent,
  type ImapWorkerConfig,
  type ImapWorkerQueueName,
  type ProcessContext,
  RUN_LATER_AFTER_SECONDS,
  type TriedBefore,
  type WorkerEvent,
  type WorkerMetrics,
  type WorkerQueues,
} from "@remit/imap-worker/process";
import { logger } from "@remit/logger";
import type {
  AppendSentMessageEvent,
  SendMessageContext,
  SmtpDataPorts,
} from "@remit/smtp-worker/process";
import { accessTokens, apiConfig } from "../api/config";
import {
  BODY_BATCH_SIZE,
  BODY_PROCESS_BYTES_IN_FLIGHT,
  BODY_PROCESS_CONCURRENCY,
} from "../api/host-limits";
import { commit } from "../commit";
import type { MailEnv } from "../env";
import { log } from "../log";
import { queueProducer } from "../queue/producer";
import { attemptsOn } from "../queue/routing";
import type { TenantRepositories } from "./memory-mailbox-lock";
import { workersSmtpSocket } from "./smtp-connect";

const mutationAttempts = attemptsOn("mutation");

const config: ImapWorkerConfig = {
  ...defaultImapWorkerConfig,
  attempts: {
    body: attemptsOn("body"),
    placementMove: mutationAttempts,
    flagPush: mutationAttempts,
    appendSent: mutationAttempts,
    messageMove: mutationAttempts,
    messageDelete: mutationAttempts,
  },
  bodyBatchSize: BODY_BATCH_SIZE,
  bodyProcessConcurrency: BODY_PROCESS_CONCURRENCY,
  bodyProcessBytesInFlight: BODY_PROCESS_BYTES_IN_FLIGHT,
  workerVersion: commit,
};

const metrics: WorkerMetrics = {
  imapFailure: (operation, kind, count) =>
    log.warn("imap failure", { event: "imap.failure", operation, failureKind: kind, count }),
};

const r2AccountObjects = (bucket: R2Bucket): AccountObjectStore => ({
  list: async (prefix, continuationToken) => {
    const page = await bucket.list(
      continuationToken === undefined ? { prefix } : { prefix, cursor: continuationToken },
    );
    return {
      keys: page.objects.map((object) => object.key),
      nextContinuationToken: page.truncated ? page.cursor : undefined,
    };
  },
  delete: (keys) => bucket.delete(keys),
});

const held = { delaySeconds: RUN_LATER_AFTER_SECONDS };

const workerQueues = (env: MailEnv, tenantId: string): WorkerQueues => ({
  mailboxes: queueProducer<"Fifo", ImapEvent>("Fifo", env, tenantId),
  messages: queueProducer<"Fifo", ImapEvent>("Fifo", env, tenantId),
  body: queueProducer<"Standard", ImapEvent>("Standard", env, tenantId),
  mailboxManagement: queueProducer<"Standard", ImapEvent>("Standard", env, tenantId),
  messageManagement: queueProducer<"Standard", WorkerEvent>("Standard", env, tenantId),
  bodyLater: queueProducer<"Standard", WorkerEvent & TriedBefore>("Standard", env, tenantId, held),
  messageManagementLater: queueProducer<"Standard", WorkerEvent & TriedBefore>(
    "Standard",
    env,
    tenantId,
    held,
  ),
});

/** What queues jobs for the mail server, for the five-minute tick and for a mail job alike. */
export const queueingContext = (
  env: MailEnv,
  tenantId: string,
): Pick<ProcessContext, "queues" | "metrics" | "log"> => ({
  queues: workerQueues(env, tenantId),
  metrics,
  log: logger,
});

export const processContext = (
  env: MailEnv,
  tenantId: string,
  client: RemitClient<ImapWorkerQueueName>,
  pool: ConnectionPool,
): ProcessContext => ({
  ...queueingContext(env, tenantId),
  client,
  pool,
  config,
  oauth: accessTokens,
  accountObjects: r2AccountObjects(env.MAIL),
});

const smtpPorts = (mail: TenantRepositories): SmtpDataPorts => ({
  account: mail.account,
  outboxMessage: mail.outboxMessage,
  outboxSchedulingPart: mail.outboxSchedulingPart,
  outboxAttachment: mail.outboxAttachment,
  address: mail.address,
  message: mail.message,
  envelope: mail.envelope,
});

const recordSmtpFailure: SendMessageContext["recordSmtpFailure"] = (kind) =>
  log.warn("smtp failure", { event: "smtp.failure", failureKind: kind });

export const sendContext = (
  env: MailEnv,
  tenantId: string,
  mail: TenantRepositories,
  client: Pick<RemitClientCore, "secrets" | "storage">,
): SendMessageContext => ({
  ports: smtpPorts(mail),
  secrets: client.secrets,
  storage: client.storage,
  messageManagement: queueProducer<"Standard", AppendSentMessageEvent>("Standard", env, tenantId),
  tokenService: accessTokens,
  providers: apiConfig.providers,
  getSocket: workersSmtpSocket,
  maxAttempts: attemptsOn("smtp"),
  turns: new Map(),
  recordSmtpFailure,
});
