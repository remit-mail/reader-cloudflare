import {
  meOperationsCreateExport,
  meOperationsGetExport,
  organizeJobDetailOperationsGetOrganizeJob,
  organizeOperationsCreateOrganizeJob,
} from "@remit/api-http-client";
import { MADE_UP_MAILS_PATH } from "../src/api/paths.ts";
import type { MadeUpMails } from "../src/operator-settings-contract.ts";
import { accessHeaders, must, type Outcome, type Target } from "./dev-api.ts";

const STEP = "jobs outside the mail object";
// A job that the mail object refuses because of another release waits 300 s for its next try. One
// that a release cuts off waits 10 s, and then 100 s twice.
const ENDS_WITHIN_MS = 10 * 60_000;
// A job can wait behind the one before it, which Cloudflare ends after 15 minutes.
const STARTS_WITHIN_MS = 16 * 60_000;
// Longer than the 100 s that a job waits for its third try. It must not hold up a release.
const EARLIER_ENDS_WITHIN_MS = 2 * 60_000;
const LOOK_EVERY_MS = 2_000;

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

// The last look: `done` holds for it, or the time is up, or nothing could be read.
const lookUntil = async <T>(
  read: () => Promise<Outcome<T>>,
  done: (job: T) => boolean,
  withinMs: number,
): Promise<Outcome<T>> => {
  const started = Date.now();
  for (;;) {
    const { data, error } = await read();
    if (data === undefined || done(data) || Date.now() - started > withinMs) {
      return { data, error };
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
};

const ended = async <T>(
  what: string,
  read: () => Promise<Outcome<T>>,
  done: (job: T) => boolean,
  withinMs = ENDS_WITHIN_MS,
): Promise<T> => {
  const started = Date.now();
  const { data, error } = await lookUntil(read, done, withinMs);
  if (data === undefined || !done(data)) {
    return fail(`${what} did not end, ${JSON.stringify(data ?? error)}`);
  }
  console.log(`${STEP}: ${what}: ok in ${Date.now() - started}ms`);
  return data;
};

/** A move of made-up mails that was asked for. */
export interface Move {
  readonly accountId: string;
  readonly organizeJobId: string;
  readonly mails: number;
}

const readMove = ({ accountId, organizeJobId }: Move) =>
  organizeJobDetailOperationsGetOrganizeJob({ path: { accountId, organizeJobId } });

type MoveJob = NonNullable<Awaited<ReturnType<typeof readMove>>["data"]>;

// A run that a release cuts off can say Complete with a failed mail, and the queue then runs the
// job again. So only a run without a failed mail is the last one.
const isOver = ({ state, failedCount }: MoveJob): boolean =>
  state === "Complete" && failedCount === 0;

const askForMove = async (target: Target, accountId: string): Promise<Move> => {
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
  return { accountId, organizeJobId, mails };
};

/** Asks for a move, and answers once it runs or is over. */
export const startMove = async (target: Target, accountId: string): Promise<Move> => {
  const move = await askForMove(target, accountId);
  await ended(
    "the start of a move",
    () => readMove(move),
    (job) => job.state === "Running" || isOver(job),
    STARTS_WITHIN_MS,
  );
  return move;
};

const describeMove = ({ mails }: Move, { data, error }: Outcome<MoveJob>): string => {
  if (data === undefined) return `can't be read, ${JSON.stringify(error)}`;
  // A run counts its mails at its end.
  if (data.state === "Pending" || data.state === "Running") return data.state;
  return `${data.state}, ${data.appliedCount} of ${mails} mails moved, ${data.failedCount} failed`;
};

// It started on the release before this one, which can be the broken one that this deploy repairs.
// So how it goes is said and stops nothing.
const sayMove = (when: string, move: Move, look: Outcome<MoveJob>): void =>
  console.log(`${STEP}: the move from before the release, ${when}: ${describeMove(move, look)}`);

/** Says that the move ran through the release only when it still does. */
export const lookAtEarlierMove = async (move: Move): Promise<void> => {
  const look = await readMove(move);
  sayMove("when the new release answered", move, look);
  if (look.data?.state === "Running") {
    console.log(`${STEP}: that move ran while the release replaced the Workers`);
  }
};

export const awaitEarlierMove = async (move: Move): Promise<void> =>
  sayMove(
    "at the last look",
    move,
    await lookUntil(() => readMove(move), isOver, EARLIER_ENDS_WITHIN_MS),
  );

/**
 * Moves and exports made-up mails of a mailbox, which the caller then removes. The place of each
 * run and the time of its calls are in the log: `npm run logs -- 30 "queue message consumed" dev`.
 */
export const checkJobs = async (target: Target, accountId: string): Promise<void> => {
  const move = await startMove(target, accountId);
  const { appliedCount } = await ended(
    `a move of ${move.mails} mails`,
    () => readMove(move),
    isOver,
  );
  if (appliedCount !== move.mails) fail(`moved ${appliedCount} of ${move.mails} mails`);

  const { exportId } = await must("ask for an export", meOperationsCreateExport());
  await ended(
    "an export",
    () => meOperationsGetExport({ path: { exportId } }),
    ({ state }) => state === "Ready",
  );
};
