import { DurableObject } from "cloudflare:workers";
import { type SpamPipeline, spamPipelineFromEnv } from "@remit/data-ports";
import { composeSqliteRepositories } from "@remit/drizzle-service";
import type { ProcessContext } from "@remit/imap-worker/process";
import { CLOUDFLARE_SQLITE_LIMITS } from "../api/host-limits";
import { r2Storage } from "../api/storage";
import { mailContract } from "../commit";
import { openAppStore } from "../db/client";
import type { SyncEnv } from "../env";
import { OtherReleaseError } from "../error-kind";
import type { ConsumeReport } from "../log";
import { connectImap, loadWorkersTransport, type WorkersTransport } from "../mail/imap-connect";
import { reportedJob, runMailJob } from "../mail/mail-jobs";
import { MemoryMailboxLock, type TenantRepositories } from "../mail/memory-mailbox-lock";
import { meteredPool } from "../mail/pool";
import { processContext } from "../mail/process-context";
import { clientDeps, mailQueues, syncClient } from "../mail/remit-client";
import { keepingDraftFiles, undoableSince } from "../mail/restore";
import {
  type MailCall,
  mailCaller,
  newMailJob,
  readPastCache,
  runOverMail,
} from "../mail-port/mail-call";
import { openMailStore } from "../mail-port/mail-store";
import type { JobFamily, QueueEnvelope } from "../queue/routing";
import { nearTenantSync, tenantMail } from "../stubs";

interface Composed {
  readonly tenantId: string;
  readonly call: MailCall;
  readonly process: ProcessContext;
}

// Runs one tenant's mail jobs over one connection per account. The mail rows live in the
// tenant object, and its locks end with this instance. It stores nothing.
//
// A tenant has two: every job enters through the first, which only hands it on to the one near
// the mail. That order keeps one object at work while a release replaces the first, which
// used to run the jobs itself.
export class TenantSync extends DurableObject<SyncEnv> {
  private readonly spamPipeline: SpamPipeline;
  private composed: Composed | null = null;

  constructor(ctx: DurableObjectState, env: SyncEnv) {
    super(ctx, env);
    this.spamPipeline = spamPipelineFromEnv(env);
  }

  async run(
    family: JobFamily,
    envelope: QueueEnvelope,
    attempt: number,
    contract: string,
  ): Promise<ConsumeReport> {
    const near = nearTenantSync(this.env, envelope.tenantId);
    if (!this.ctx.id.equals(near.id)) {
      await readPastCache(this.ctx.storage);
      return near.run(family, envelope, attempt, contract);
    }
    const job = newMailJob();
    return reportedJob(family, envelope, attempt, job, async () => {
      if (contract !== mailContract) throw new OtherReleaseError();
      const { call, process } = await this.compose(envelope.tenantId);
      await runOverMail(job, call, () => runMailJob(family, envelope.event, process, attempt));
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
    const { call, restored } = mailCaller({
      storage: ctx.storage,
      stub: () => tenantMail(env, tenantId),
      tenantId,
      contract: mailContract,
      stop: () => ctx.abort("the mail database was put back"),
    });
    const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
    const app = openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS);
    // The job that files a sent mail deletes its draft files, which an undo may still need.
    const storage = keepingDraftFiles(r2Storage(env.MAIL, env.PUBLIC_ORIGIN), env.MAIL, () =>
      undoableSince(restored()),
    );
    const repositories: TenantRepositories = {
      ...composeSqliteRepositories({ app, mail, search: mail }, { storage }),
      mailboxLock: new MemoryMailboxLock(),
    };
    const pool = meteredPool({ size: 1, overflow: "Wait" }, connectImap(transport));
    const client = syncClient(
      clientDeps(env, tenantId, repositories, storage, transport, pool, this.spamPipeline),
      mailQueues(env, tenantId),
    );
    return { tenantId, call, process: processContext(env, tenantId, client, pool) };
  }
}
