import { mailContract } from "../commit";
import type { SyncEnv } from "../env";
import { installRemitLogger } from "../log";
import { consumeBatch, refuseQueue } from "../queue/consume";
import { isJobFamily, roleOfQueue } from "../queue/routing";
import { tenantSync } from "../stubs";

export { TenantSync } from "./tenant-sync";

installRemitLogger();

export default {
  async queue(batch: MessageBatch<unknown>, env: SyncEnv): Promise<void> {
    const role = roleOfQueue(batch.queue);
    if (role.kind !== "consumed" || !isJobFamily(role.family)) return refuseQueue(batch);
    const { family } = role;
    await consumeBatch(batch, env, family, (envelope, attempt) =>
      tenantSync(env, envelope.tenantId).run(family, envelope, attempt, mailContract),
    );
  },
} satisfies ExportedHandler<SyncEnv, unknown>;
