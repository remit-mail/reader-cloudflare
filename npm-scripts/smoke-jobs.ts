import {
  meOperationsCreateExport,
  meOperationsGetExport,
  organizeJobDetailOperationsGetOrganizeJob,
  organizeOperationsCreateOrganizeJob,
} from "@remit/api-http-client";
import { MADE_UP_MAILS_PATH } from "../src/api/paths.ts";
import type { MadeUpMails } from "../src/operator-settings-contract.ts";
import { accessHeaders, must, type Target } from "./dev-api.ts";

const STEP = "jobs outside the mail object";
// A job that the mail object refuses because of another release waits 300 s for its next try. One
// that a release cuts off waits 10 s, and then 100 s twice.
const ENDS_WITHIN_MS = 10 * 60_000;
const LOOK_EVERY_MS = 2_000;

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

const ended = async <T>(
  what: string,
  done: (job: T) => boolean,
  read: () => Promise<{ readonly data?: T; readonly error?: unknown }>,
): Promise<T> => {
  const started = Date.now();
  for (;;) {
    const { data, error } = await read();
    if (data !== undefined && done(data)) {
      console.log(`${STEP}: ${what}: ok in ${Date.now() - started}ms`);
      return data;
    }
    if (data === undefined || Date.now() - started > ENDS_WITHIN_MS) {
      return fail(`${what} did not end, ${JSON.stringify(data ?? error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
};

/**
 * Moves and exports made-up mails of a mailbox, which the caller then removes. The place of each
 * run and the time of its calls are in the log: `npm run logs -- 30 "queue message consumed" dev`.
 */
export const checkJobs = async (target: Target, accountId: string): Promise<void> => {
  const response = await fetch(new URL(MADE_UP_MAILS_PATH, target.appUrl), {
    method: "POST",
    headers: { ...accessHeaders(target), "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify({ accountId }),
  });
  const text = await response.text();
  if (response.status !== 200) return fail(`the mails answered ${response.status} ${text}`);
  const { mails, subject, emptyFolderId } = JSON.parse(text) as MadeUpMails;

  const { organizeJobId } = await must(
    "ask for a move",
    organizeOperationsCreateOrganizeJob({
      path: { accountId },
      body: {
        matchOperator: "And",
        literalClauses: [{ field: "Subject", value: subject }],
        actionLabelId: "None",
        actionMailboxId: emptyFolderId,
      },
    }),
  );
  // A run that was cut off can say Complete with a failed mail, and the queue then runs the job
  // again. So only a run without a failed mail is the last one.
  const move = await ended(
    `a move of ${mails} mails`,
    ({ state, failedCount }) => state === "Complete" && failedCount === 0,
    () => organizeJobDetailOperationsGetOrganizeJob({ path: { accountId, organizeJobId } }),
  );
  if (move.appliedCount !== mails) fail(`moved ${move.appliedCount} of ${mails} mails`);

  const { exportId } = await must("ask for an export", meOperationsCreateExport());
  await ended(
    "an export",
    ({ state }) => state === "Ready",
    () => meOperationsGetExport({ path: { exportId } }),
  );
};
