import { LARGE_MAIL_CHECK_PATH } from "../src/api/paths.ts";
import type { LargeMailCheck } from "../src/operator-settings-contract.ts";
import { accessHeaders, type Target } from "./dev-api.ts";

const STEP = "send the largest mail";

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

/**
 * Has the mail object send a draft to a mail server in its own memory. That removes the
 * draft. It has one try, so a failure always shows.
 */
export const checkLargeMail = async (
  target: Target,
  outboxMessageId: string,
  fileBytes: number,
): Promise<void> => {
  const response = await fetch(new URL(LARGE_MAIL_CHECK_PATH, target.appUrl), {
    method: "POST",
    headers: { ...accessHeaders(target), "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify({ outboxMessageId }),
  });
  const text = await response.text();
  if (response.status !== 200) fail(`answered ${response.status} ${text}`);
  const { sent, filed } = JSON.parse(text) as LargeMailCheck;
  const [size = 0] = sent;
  if (sent.length !== 1 || filed.length !== 1 || filed[0] !== size || size < fileBytes) {
    fail(`expected one mail and one copy of the same size, with the file in it, found ${text}`);
  }
  console.log(`${STEP}: ok ${text}`);
};
