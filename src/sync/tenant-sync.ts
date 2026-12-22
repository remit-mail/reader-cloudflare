import { DurableObject } from "cloudflare:workers";
import { type SpamPipeline, spamPipelineFromEnv } from "@remit/data-ports";
import { composeSqliteRepositories } from "@remit/drizzle-service";
import { CLOUDFLARE_SQLITE_LIMITS } from "../api/host-limits";
import { r2Storage } from "../api/storage";
import { commit } from "../commit";
import { openAppStore } from "../db/client";
import type { SyncEnv } from "../env";
import type { ConsumeReport } from "../log";
import { connectImap, loadWorkersTransport, type WorkersTransport } from "../mail/imap-connect";
import { type MailJobContexts, reportedJob, runMailJob } from "../mail/mail-jobs";
import { MemoryMailboxLock, type TenantRepositories } from "../mail/memory-mailbox-lock";
import { meteredPool } from "../mail/pool";
import { processContext, sendContext } from "../mail/process-context";
import { tenantClient } from "../mail/remit-client";
import type { JobFamily, QueueEnvelope } from "../queue/routing";
import { tenantMail } from "../stubs";
import { type MailCall, mailCaller, newMailJob, runOverMail } from "./mail-call";
import { openMailStore } from "./mail-store";

interface Composed {
  readonly tenantId: string;
  readonly call: MailCall;
  readonly jobs: MailJobContexts;
}

// Runs one tenant's mail jobs over one connection per account. It stores nothing:
// the mail rows live in the tenant object, and its locks end with this instance.
export class TenantSync extends DurableObject<SyncEnv> {
  private readonly spamPipeline: SpamPipeline;
  private composed: Composed | null = null;

  constructor(ctx: DurableObjectState, env: SyncEnv) {
    super(ctx, env);
    this.spamPipeline = spamPipelineFromEnv(env);
  }

  async run(family: JobFamily, envelope: QueueEnvelope, attempt: number): Promise<ConsumeReport> {
    const job = newMailJob();
    return reportedJob(family, envelope, attempt, job, async () => {
      const { call, jobs } = await this.compose(envelope.tenantId);
      await runOverMail(job, call, () => runMailJob(family, envelope.event, jobs, attempt));
    });
  }

  private async compose(tenantId: string): Promise<Composed> {
    const transport = await loadWorkersTransport();
    this.composed ??= this.composeFor(tenantId, transport);
    if (this.composed.tenantId !== tenantId) {
      throw new Error(`sync object of ${this.composed.tenantId} refused tenant ${tenantId}`);
    }
    return this.composed;
  }

  private composeFor(tenantId: string, transport: WorkersTransport): Composed {
    const { ctx, env } = this;
    const call = mailCaller(ctx.storage, () => tenantMail(env, tenantId), commit);
    const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
    const app = openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS);
    const storage = r2Storage(env.MAIL, env.PUBLIC_ORIGIN);
    const repositories: TenantRepositories = {
      ...composeSqliteRepositories({ app, mail, search: mail }, { storage }),
      mailboxLock: new MemoryMailboxLock(),
    };
    const pool = meteredPool({ size: 1, overflow: "Wait" }, connectImap(transport));
    const client = tenantClient(
      env,
      tenantId,
      repositories,
      storage,
      transport,
      pool,
      this.spamPipeline,
    );
    return {
      tenantId,
      call,
      jobs: {
        process: processContext(env, tenantId, client, pool),
        send: sendContext(env, tenantId, repositories, client),
      },
    };
  }
}
