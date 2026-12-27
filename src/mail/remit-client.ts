import type { RemitClient } from "@remit/backend/client";
import {
  composeReadPathServices,
  composeSyncServices,
  createRemitCore,
  type RemitClientDeps,
} from "@remit/backend/create-remit-client";
import type { SpamPipeline } from "@remit/data-ports";
import type { ConnectionPool, ImapWorkerQueueName } from "@remit/imap-worker/process";
import type { StorageService } from "@remit/storage-service";
import { apiConfig } from "../api/config";
import { MAX_MAIL_TEXT_BYTES } from "../api/host-limits";
import { tenantSecrets } from "../crypto/envelope";
import type { MailEnv } from "../env";
import { classificationDefaultStore } from "../operator-settings";
import { queueProducer } from "../queue/producer";
import type { EventOn } from "../queue/routing";
import { pooledConnectionScope, type WorkersTransport } from "./imap-connect";
import type { TenantRepositories } from "./memory-mailbox-lock";
import { workersSmtpSocket } from "./smtp-connect";

type CoreDeps = Omit<RemitClientDeps, "queues">;

export const clientDeps = (
  env: MailEnv,
  tenantId: string,
  repositories: TenantRepositories,
  storage: StorageService,
  transport: WorkersTransport,
  pool: ConnectionPool,
  spamPipeline: SpamPipeline,
): CoreDeps => ({
  repositories,
  storage,
  secrets: tenantSecrets(env, tenantId),
  connectionScope: pooledConnectionScope(pool),
  mailTransports: { imap: transport, smtp: workersSmtpSocket },
  classificationDefault: classificationDefaultStore(env, tenantId),
  spamPipeline,
  providers: apiConfig.providers,
  maxMailTextBytes: MAX_MAIL_TEXT_BYTES,
});

export const mailQueues = (env: MailEnv, tenantId: string) => ({
  sync: queueProducer<"Fifo", EventOn<"sync">>("Fifo", env, tenantId),
  messageManagement: queueProducer<"Standard", EventOn<"messageManagement">>(
    "Standard",
    env,
    tenantId,
  ),
  calendar: queueProducer<"Standard", EventOn<"calendar">>("Standard", env, tenantId),
});

/** Every queue of reader's client. */
export const clientQueues = (
  env: MailEnv,
  tenantId: string,
  restoreOf: () => string | undefined,
) => ({
  ...mailQueues(env, tenantId),
  smtp: queueProducer<"Standard", EventOn<"smtp">>("Standard", env, tenantId, restoreOf),
  body: queueProducer<"Standard", EventOn<"body">>("Standard", env, tenantId),
  accountFanout: queueProducer<"Standard", EventOn<"accountFanout">>("Standard", env, tenantId),
});

/** The part of reader's client that a mail job uses. */
export const syncClient = (
  deps: CoreDeps,
  queues: ReturnType<typeof mailQueues>,
): RemitClient<ImapWorkerQueueName> => {
  const core = createRemitCore(deps);
  const sync = composeSyncServices(core, queues);
  return { ...core, ...sync, ...composeReadPathServices(core, queues, sync), queues };
};
