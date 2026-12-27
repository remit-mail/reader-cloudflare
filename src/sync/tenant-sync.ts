import { DurableObject } from "cloudflare:workers";
import { type SpamPipeline, spamPipelineFromEnv } from "@remit/data-ports";
import type { ProcessContext } from "@remit/imap-worker/process";
import { MailboxCursorPausedError } from "@remit/mailbox-service";
import { mailContract } from "../commit";
import type { SyncEnv } from "../env";
import { OtherReleaseError } from "../error-kind";
import type { ConsumeReport } from "../log";
import { connectImap, loadWorkersTransport, type WorkersTransport } from "../mail/imap-connect";
import { meteredPool } from "../mail/pool";
import { processContext } from "../mail/process-context";
import { clientDeps, mailQueues, syncClient } from "../mail/remit-client";
import { reportedJob } from "../mail/reported-job";
import {
  type MailCall,
  mailCaller,
  newMailJob,
  readPastCache,
  runOverMail,
} from "../mail-port/mail-call";
import { openRepositories } from "../mail-port/repositories";
import type { JobFamily, QueueEnvelope } from "../queue/routing";
import { nearTenantSync, tenantMail } from "../stubs";
import { runMailJob } from "./mail-jobs";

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
    const { repositories, storage } = openRepositories(env, call, restored);
    // Only reader's search for mail that left its folder calls this. An empty answer leaves the
    // search out: its jobs end and every row stays. Remove this with reader's repair of the search.
    repositories.message.listUids = async () => [];
    // The search also takes in rows without a number, and reads those without that list.
    repositories.message.listActivePlacements = async () => [];
    // The search for the one mail of a move or delete doesn't need that list. It notes its start
    // first, and this answer ends it: the row stays, and the app is told. Remove all three together.
    const { mailboxLock } = repositories;
    const tryAcquireLock = mailboxLock.tryAcquireLock.bind(mailboxLock);
    mailboxLock.tryAcquireLock = async (mailboxId, eventName, ...rest) => {
      if (eventName === "DEPARTED_MAIL_SEARCH") throw new MailboxCursorPausedError("rebuilding");
      return tryAcquireLock(mailboxId, eventName, ...rest);
    };
    const pool = meteredPool({ size: 1, overflow: "Wait" }, connectImap(transport));
    const client = syncClient(
      clientDeps(env, tenantId, repositories, storage, transport, pool, this.spamPipeline),
      mailQueues(env, tenantId),
    );
    return { tenantId, call, process: processContext(env, tenantId, client, pool) };
  }
}
