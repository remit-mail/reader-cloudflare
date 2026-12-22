import type { RemitClient } from "@remit/backend/client";
import { createRemitClient } from "@remit/backend/create-remit-client";
import type { SpamPipeline } from "@remit/data-ports";
import type { ConnectionPool } from "@remit/imap-worker/process";
import type { StorageService } from "@remit/storage-service";
import { tenantSecrets } from "../crypto/envelope";
import type { MailEnv } from "../env";
import { classificationDefaultStore } from "../operator-settings";
import { queueProducer } from "../queue/producer";
import type { EventOn } from "../queue/routing";
import { pooledConnectionScope, type WorkersTransport } from "./imap-connect";
import type { TenantRepositories } from "./memory-mailbox-lock";
import { workersSmtpSocket } from "./smtp-connect";

export const tenantClient = (
  env: MailEnv,
  tenantId: string,
  repositories: TenantRepositories,
  storage: StorageService,
  transport: WorkersTransport,
  pool: ConnectionPool,
  spamPipeline: SpamPipeline,
): RemitClient =>
  createRemitClient({
    repositories,
    storage,
    secrets: tenantSecrets(env, tenantId),
    connectionScope: pooledConnectionScope(pool),
    mailTransports: { imap: transport, smtp: workersSmtpSocket },
    classificationDefault: classificationDefaultStore(env, tenantId),
    spamPipeline,
    queues: {
      sync: queueProducer<"Fifo", EventOn<"sync">>("Fifo", env, tenantId),
      accountFanout: queueProducer<"Standard", EventOn<"accountFanout">>("Standard", env, tenantId),
      messageManagement: queueProducer<"Standard", EventOn<"messageManagement">>(
        "Standard",
        env,
        tenantId,
      ),
      smtp: queueProducer<"Standard", EventOn<"smtp">>("Standard", env, tenantId),
      body: queueProducer<"Standard", EventOn<"body">>("Standard", env, tenantId),
    },
  });
