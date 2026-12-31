import {
  type AccountPurgeContext,
  processAccountExportEvent,
  processAccountFanoutEvent,
  processAccountPurgeEvent,
} from "@remit/account-worker/process";
import { BODY_BATCH_SIZE } from "../api/host-limits";
import { refuseQuota } from "../error-kind";
import { log } from "../log";
import type { QueueEnvelope } from "../queue/routing";
import { UnservedEventError } from "./reported-job";
import { fillSearchIndex, type MailStore } from "./search-fill";

export const runFanoutJob = async (
  envelope: QueueEnvelope,
  purge: AccountPurgeContext,
  mail: MailStore,
  queue: Queue<QueueEnvelope>,
): Promise<void> => {
  const { client } = purge;
  const { event } = envelope;
  switch (event.type) {
    case "SearchFill":
    case "OrganizeJob":
    case "SenderCategoryBackApply":
      // The last two change the mail a search finds. Before the index is full they would skip older
      // mail and still report that they are complete, so they finish the fill first. Nothing of the
      // job itself has begun then, so it can go back to the queue as it is.
      if (!(await fillSearchIndex(mail, client.threadMessage, event.accountConfigId))) {
        await queue.send(envelope).catch(refuseQuota);
        log.info("job goes on in a next run", { event: "search.wait", type: event.type });
        return;
      }
      if (event.type === "SearchFill") return;
      return processAccountFanoutEvent(event, { client });
    case "SenderNeverSpamBackApply":
      return processAccountFanoutEvent(event, { client });
    case "AccountExport":
      return processAccountExportEvent(event, { client, bodyBatchSize: BODY_BATCH_SIZE });
    case "AccountDelete":
    case "FinalizeAccountDelete":
    case "AccountDataPurge":
    case "FinalizeAccountDataPurge":
      return processAccountPurgeEvent(event, purge);
    default:
      throw new UnservedEventError("fanout", event.type);
  }
};
