import { REMOVED_MAILBOX_COUNT_PATH } from "../src/api/paths.ts";
import type { RemovedMailboxCount } from "../src/operator-settings-contract.ts";
import { accessHeaders, type Target } from "./dev-api.ts";

const STEP = "count of removed mailboxes";
const WAY_OUT =
  "The count changes nothing. To let releases through, take checkRemovedMailboxCount out of npm-scripts/smoke-dev.ts.";

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}\n${WAY_OUT}`);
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
  const { stoppedBy, ...count } = JSON.parse(text) as RemovedMailboxCount & { stoppedBy?: string };
  console.log(`${STEP}: ${JSON.stringify(count)}`);
  if (stoppedBy !== undefined) {
    return fail(`stopped after ${count.counted} of ${count.expected} people: ${stoppedBy}`);
  }
  if (count.missing > 0) {
    return fail(
      `${count.missing} of ${count.expected} people have a tenant_key and no tenant_account_config`,
    );
  }
  if (count.expected === 0) return fail("nobody has a tenant_key, not even the agent");
  console.log(`${STEP}: ok`);
};
