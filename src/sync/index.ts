import { mailContract } from "../commit";
import type { SyncEnv } from "../env";
import { installRemitLogger } from "../log";
import { consumeBatch, refuseQueue } from "../queue/consume";
import {
  isJobFamily,
  mailJobId,
  parseEnvelope,
  type QueueEnvelope,
  roleOfQueue,
} from "../queue/routing";
import { tenantSync } from "../stubs";

export { TenantSync } from "./tenant-sync";

installRemitLogger();

/** The next job in the batch for the same person. */
const behind = ({ messages }: MessageBatch<unknown>, job: QueueEnvelope): string | undefined => {
  const ids = messages.flatMap(({ body }) => {
    const parsed = parseEnvelope(body);
    return parsed.ok && parsed.envelope.tenantId === job.tenantId
      ? [mailJobId(parsed.envelope.event)]
      : [];
  });
  return ids[ids.indexOf(mailJobId(job.event)) + 1];
};

export default {
  async queue(batch: MessageBatch<unknown>, env: SyncEnv): Promise<void> {
    const role = roleOfQueue(batch.queue);
    if (role.kind !== "consumed" || !isJobFamily(role.family)) return refuseQueue(batch);
    const { family } = role;
    await consumeBatch(batch, env, family, (envelope, attempt) =>
      tenantSync(env, envelope.tenantId).run(
        family,
        envelope,
        attempt,
        mailContract,
        behind(batch, envelope),
      ),
    );
  },
} satisfies ExportedHandler<SyncEnv, unknown>;
