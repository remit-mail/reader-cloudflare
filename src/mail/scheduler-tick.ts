import type { RemitClient } from "@remit/backend/client";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
  buildAttachmentSweep,
  endLostChangesOf,
  runSchedulerTick,
  type SchedulerTickResult,
} from "@remit/imap-worker/scheduler-tick";
import type { MailEnv } from "../env";
import { queueingContext } from "./process-context";
import { type Restored, undoableSince } from "./restore";

export const TICK_INTERVAL_MS = 5 * 60 * 1000;

/** How long after its last sync an account is due again while no app is open. */
const SYNC_INTERVAL_MS = 15 * 60 * 1000;

export const schedulerTick = (
  client: RemitClient,
  env: MailEnv,
  tenantId: string,
  now: number,
  restored: Restored | undefined,
): Promise<SchedulerTickResult> => {
  const { queues, log } = queueingContext(env, tenantId);
  // The sweep would report the files that an undo needs as deleted, on every tick.
  const keepsDraftFiles = undoableSince(restored) !== undefined;
  return runSchedulerTick({
    // Reader pages through the accounts of everybody. This object holds the mail of one
    // person, so to the sweep the draft files of anybody else would look abandoned.
    accountService: {
      listAllAccountsPage: async () => ({
        items: await client.account.listAllByAccountConfig(deriveAccountConfigId(tenantId)),
        cursor: null,
      }),
    },
    mailboxService: client.mailbox,
    queue: queues.mailboxes,
    log,
    offlineIntervalMs: SYNC_INTERVAL_MS,
    tickIntervalMs: TICK_INTERVAL_MS,
    now,
    ...(!keepsDraftFiles && { sweepAttachments: buildAttachmentSweep(client, log) }),
    endLostChanges: (account, tickNow) => endLostChangesOf(client, account, tickNow),
  });
};
