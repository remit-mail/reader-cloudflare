import { REMOVED_MAILBOX_COUNT_PATH } from "../src/api/paths.ts";
import type { RemovedMailboxCount } from "../src/operator-settings-contract.ts";
import { accessHeaders, type Target } from "./dev-api.ts";

const STEP = "count of removed mailboxes";

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

/** Runs the count of /admin over every mail database of dev. It prints counts only. */
export const checkRemovedMailboxCount = async (target: Target): Promise<void> => {
  const response = await fetch(new URL(REMOVED_MAILBOX_COUNT_PATH, target.appUrl), {
    method: "POST",
    headers: accessHeaders(target),
    redirect: "manual",
  });
  const text = await response.text();
  if (response.status !== 200) {
    return fail(`POST ${REMOVED_MAILBOX_COUNT_PATH} answered ${response.status} ${text}`);
  }
  const { expected, missing } = JSON.parse(text) as RemovedMailboxCount;
  if (missing > 0) {
    return fail(`${missing} of ${expected} people have a tenant_key and no tenant_account_config`);
  }
  console.log(`${STEP}: ok ${text}`);
};
