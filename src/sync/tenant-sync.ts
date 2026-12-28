import { DurableObject } from "cloudflare:workers";
import { type SpamPipeline, spamPipelineFromEnv } from "@remit/data-ports";
import type { ProcessContext } from "@remit/imap-worker/process";
import { mailContract } from "../commit";
import type { SyncEnv } from "../env";
import { OtherReleaseError } from "../error-kind";
import type { ConsumeReport } from "../log";
import { connectImap, loadWorkersTransport, type WorkersTransport } from "../mail/imap-connect";
import { type RestingPool, restingPool } from "../mail/pool";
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
import { watchMailQueues } from "../queue/producer";
import { type JobFamily, mailJobId, type QueueEnvelope } from "../queue/routing";
import { nearTenantSync, tenantMail } from "../stubs";
import { runMailJob } from "./mail-jobs";

interface Composed {
  readonly tenantId: string;
  readonly call: MailCall;
  readonly process: ProcessContext;
  readonly pool: RestingPool;
}

// Runs one tenant's mail jobs over one connection per account. The mail rows live in the
// tenant object, and its locks end with this instance. It stores nothing.
//
// The connections close when the last job ends that it knows of. Besides the jobs at work it
// knows the ones they queued and, as `next`, the one behind a job in its batch. A queue
// delivers each of them, and one that got lost only leaves the connection open.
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
    next?: string,
  ): Promise<ConsumeReport> {
    const near = nearTenantSync(this.env, envelope.tenantId);
    if (!this.ctx.id.equals(near.id)) {
      await readPastCache(this.ctx.storage);
      return near.run(family, envelope, attempt, contract, next);
    }
    const job = newMailJob();
    return reportedJob(family, envelope, attempt, job, async () => {
      if (contract !== mailContract) throw new OtherReleaseError();
      const { call, process, pool } = await this.compose(envelope.tenantId);
      const id = mailJobId(envelope.event);
      pool.hold(id);
      if (next !== undefined) pool.hold(next);
      await runOverMail(job, call, () =>
        runMailJob(family, envelope.event, process, attempt),
      ).finally(() => pool.letGo(id));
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
    const { ctx } = this;
    const pool = restingPool({ size: 1, overflow: "Wait" }, connectImap(transport));
    const env = watchMailQueues(this.env, ({ event }) => pool.hold(mailJobId(event)));
    const { call, restored } = mailCaller({
      storage: ctx.storage,
      stub: () => tenantMail(env, tenantId),
      tenantId,
      contract: mailContract,
      stop: () => ctx.abort("the mail database was put back"),
    });
    const { repositories, storage } = openRepositories(env, call, restored);
    const client = syncClient(
      clientDeps(env, tenantId, repositories, storage, transport, pool, this.spamPipeline),
      mailQueues(env, tenantId),
    );
    return { tenantId, call, process: processContext(env, tenantId, client, pool), pool };
  }
}
