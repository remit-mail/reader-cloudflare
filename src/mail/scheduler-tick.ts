import type { RemitClient } from "@remit/backend/client";
import type { ProcessContext } from "@remit/imap-worker/process";
import {
  buildAttachmentSweep,
  createEmitEvent,
  redriveStrandedPlacements,
  runSchedulerTick,
  type SchedulerTickResult,
} from "@remit/imap-worker/scheduler-tick";

export const TICK_INTERVAL_MS = 5 * 60 * 1000;

/** How long after its last sync an account is due again while no app is open. */
const SYNC_INTERVAL_MS = 15 * 60 * 1000;

export const schedulerTick = (
  client: RemitClient,
  context: Pick<ProcessContext, "queues" | "metrics" | "log">,
  accountConfigId: string,
  now: number,
  keepsDraftFiles: boolean,
): Promise<SchedulerTickResult> => {
  const emit = createEmitEvent({
    queues: context.queues,
    mailboxLock: client.mailboxLock,
    metrics: context.metrics,
  });
  return runSchedulerTick({
    // Reader pages through the accounts of everybody. This object holds the mail of one
    // person, so to the sweep the draft files of anybody else would look abandoned.
    accountService: {
      listAllAccountsPage: async () => ({
        items: await client.account.listAllByAccountConfig(accountConfigId),
        cursor: null,
      }),
    },
    queue: context.queues.mailboxes,
    log: context.log,
    offlineIntervalMs: SYNC_INTERVAL_MS,
    tickIntervalMs: TICK_INTERVAL_MS,
    now,
    ...(!keepsDraftFiles && { sweepAttachments: buildAttachmentSweep(client, context.log) }),
    redriveStrandedPlacements: (account, tickNow) =>
      redriveStrandedPlacements({ client, emit, log: context.log }, account, tickNow),
  });
};
