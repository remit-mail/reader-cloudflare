import {
  type AccountPurgeContext,
  processAccountExportEvent,
  processAccountFanoutEvent,
  processAccountPurgeEvent,
} from "@remit/account-worker/process";
import { BODY_BATCH_SIZE } from "../api/host-limits";
import type { ReaderEvent } from "../queue/routing";
import { UnservedEventError } from "./reported-job";

export const runFanoutJob = (event: ReaderEvent, purge: AccountPurgeContext): Promise<void> => {
  const { client } = purge;
  switch (event.type) {
    case "OrganizeJob":
    case "SenderCategoryBackApply":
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
