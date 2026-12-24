import { LARGE_MAIL_CHECK_PATH } from "../src/api/paths.ts";
import type { LargeMailCheck } from "../src/operator-settings-contract.ts";
import { accessHeaders, type Target } from "./dev-api.ts";

const STEP = "send the largest mail";
const TRIES = 3;

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

/** Has the mail object send a draft to a mail server in its own memory. That removes the draft. */
export const checkLargeMail = async (
  target: Target,
  outboxMessageId: string,
  fileBytes: number,
): Promise<void> => {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(new URL(LARGE_MAIL_CHECK_PATH, target.appUrl), {
      method: "POST",
      headers: { ...accessHeaders(target), "content-type": "application/json" },
      redirect: "manual",
      body: JSON.stringify({ outboxMessageId }),
    });
    const text = await response.text();
    if (response.status === 200) {
      const { sent, filed } = JSON.parse(text) as LargeMailCheck;
      const [size = 0] = sent;
      if (sent.length !== 1 || filed.length !== 1 || filed[0] !== size || size < fileBytes) {
        fail(`expected one mail and one copy of the same size, with the file in it, found ${text}`);
      }
      console.log(`${STEP}: ok ${text}`);
      return;
    }
    // Cloudflare can restart the object at any moment, and then the check starts again. It
    // does not when the mail itself took too much memory, because that is what it looks for.
    const what = `try ${attempt} answered ${response.status} ${text}`;
    if (attempt === TRIES || /memory/i.test(text)) fail(what);
    console.log(`${STEP}: ${what}`);
  }
};
