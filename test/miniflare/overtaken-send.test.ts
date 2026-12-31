import { expect, it } from "vitest";
import {
  type Break,
  type Broken,
  each,
  MAY_BE_SENT,
  NOT_SENT,
  outcomesOf,
  SENT,
  senderOn,
} from "../fixtures/send-in-jobs-worker";

const before =
  (happens: (broken: Broken) => Promise<unknown>) =>
  (broken: Broken): Break =>
  async (n, call) => {
    if (n === broken.at) await happens(broken);
    return call();
  };
const after =
  (happens: (broken: Broken) => Promise<unknown>) =>
  (broken: Broken): Break =>
  async (n, call) => {
    const answer = await call();
    if (n === broken.at) await happens(broken);
    return answer;
  };

const restored = ({ mail, queued }: Broken) => mail.restore(queued);
const restoredToDraft = ({ mail, draft }: Broken) => mail.restore(draft);
const inObject = ({ mail, job }: Broken) => mail.deliverToObject(job);
const secondDelivery = ({ mail, job }: Broken) => mail.deliver(2, job);
const deadLetter = ({ mail, job }: Broken) => mail.deadLetter(job);

const DRAFT = "draft, may have arrived";

// The claim is call 5, and the last line of the mail goes out after call 6.
const cases: readonly (readonly [string, (broken: Broken) => Break, readonly string[]])[] = [
  [
    "a restore before the call",
    before(restored),
    [...each(6, MAY_BE_SENT), ...each(2, "1 unfiled")],
  ],
  ["a restore after the call", after(restored), [...each(5, MAY_BE_SENT), ...each(3, "1 unfiled")]],
  [
    "a restore to a draft",
    before(restoredToDraft),
    [...each(6, `0 ${DRAFT}`), ...each(2, `1 ${DRAFT}`)],
  ],
  ["the same job in the mail object before the call", before(inObject), each(8, SENT)],
  ["the same job in the mail object after the call", after(inObject), each(8, SENT)],
  [
    "the same job in the mail object at once",
    (broken) => (n, call) => {
      if (n === broken.at) broken.beside.push(inObject(broken));
      return call();
    },
    each(8, SENT),
  ],
  [
    "a second delivery before the call",
    before(secondDelivery),
    [...each(5, NOT_SENT), ...each(3, SENT)],
  ],
  [
    "a second delivery after the call",
    after(secondDelivery),
    [...each(4, NOT_SENT), ...each(4, SENT)],
  ],
  ["the dead letter before the call", before(deadLetter), [...each(5, NOT_SENT), ...each(3, SENT)]],
  ["the dead letter after the call", after(deadLetter), [...each(4, NOT_SENT), ...each(4, SENT)]],
  [
    "the dead letter in the mail object after the call",
    after(({ mail, job }) => mail.deadLetter(job, "AppWorker")),
    [...each(4, NOT_SENT), ...each(4, SENT)],
  ],
];

it.each(cases)(
  "sends at most one mail beside %s",
  async (name, breaks, outcomes) => {
    expect(await outcomesOf("overtakenSend", name, breaks)).toEqual(outcomes);
  },
  60_000,
);

// The second delivery has written "May have been sent" by then, and the first run didn't look at its
// claim yet.
it.each([
  ["sends it again", SENT],
  ["changes it", "0 draft, may have arrived"],
] as const)("stops a send before its last line when the person %s", async (what, outcome) => {
  const mail = await senderOn("overtakenSend", `person-${what.replaceAll(" ", "-")}`);
  await mail.api("POST", `${mail.path}/send`);
  const job = mail.lastSend();

  await mail.deliverThrough(async (n, call) => {
    if (n === 6) {
      await mail.deliver(2, job);
      await (what === "changes it"
        ? mail.api("PATCH", mail.path, { subject: "Changed" })
        : mail.api("POST", `${mail.path}/send?mayHaveArrived=true`));
    }
    return call();
  });
  if (mail.lastSend() !== job) await mail.deliver();

  expect(await mail.outcome()).toBe(outcome);
});
