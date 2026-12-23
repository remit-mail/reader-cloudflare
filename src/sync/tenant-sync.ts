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
import { landingCaller, type MailCall, mailCaller, newMailJob, runOverMail } from "./mail-call";
import { openMailStore } from "./mail-store";
import { sendOnce } from "./send-once";

interface Composed {
  readonly tenantId: string;
  readonly call: MailCall;
  readonly sendCall: MailCall;
  readonly jobs: MailJobContexts;
}

// Runs one tenant's mail jobs over one connection per account. The mail rows live in the
// tenant object, and its locks end with this instance. It stores one thing: the outcome of
// a send, until the tenant object has it.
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
      const { call, sendCall, jobs } = await this.compose(envelope.tenantId);
      await runOverMail(job, family === "smtp" ? sendCall : call, () =>
        runMailJob(family, envelope.event, jobs, attempt),
      );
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
    const sendCall = landingCaller(call);
    const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
    const sendMail = openMailStore(sendCall, CLOUDFLARE_SQLITE_LIMITS);
    const app = openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS);
    const storage = r2Storage(env.MAIL, env.PUBLIC_ORIGIN);
    const repositories: TenantRepositories = {
      ...composeSqliteRepositories({ app, mail, search: mail }, { storage }),
      mailboxLock: new MemoryMailboxLock(),
    };
    const sendRepositories: TenantRepositories = {
      ...composeSqliteRepositories({ app, mail: sendMail, search: sendMail }, { storage }),
      mailboxLock: repositories.mailboxLock,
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
      sendCall,
      jobs: {
        process: processContext(env, tenantId, client, pool),
        send: sendOnce(ctx.storage, sendContext(env, tenantId, sendRepositories, client)),
      },
    };
  }
}
