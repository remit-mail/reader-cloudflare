import { expect, it } from "vitest";
import {
  type Break,
  type Broken,
  CALLS,
  each,
  MAY_BE_SENT,
  NOT_SENT,
  outcomesOf,
  SENT,
  senderOn,
} from "../fixtures/send-in-jobs-worker";

const lost = () => Promise.reject(new Error("Network connection lost."));
const answerLost = async (call: () => Promise<unknown>) => {
  await call();
  return lost();
};

// The claim is call 5 and the last line of the mail goes out after call 6. So a break before that
// leaves nothing on the mail server, and one after it can't hide that the mail went out.
const cases: readonly (readonly [string, (broken: Broken) => Break, readonly string[]])[] = [
  [
    "the call never arrives",
    ({ at }) =>
      (n, call) =>
        n === at ? lost() : call(),
    [...each(6, NOT_SENT), ...each(2, SENT)],
  ],
  [
    "the call arrives late",
    ({ at, beside }) =>
      (n, call) => {
        if (n !== at) return call();
        beside.push(new Promise((resolve) => setTimeout(resolve, 30)).then(call));
        return lost();
      },
    [...each(6, NOT_SENT), ...each(2, SENT)],
  ],
  [
    "the answer gets lost",
    ({ at }) =>
      (n, call) =>
        n === at ? answerLost(call) : call(),
    [...each(4, NOT_SENT), MAY_BE_SENT, NOT_SENT, ...each(2, SENT)],
  ],
  [
    "no call arrives any more",
    ({ at }) =>
      (n, call) =>
        n >= at ? lost() : call(),
    [...each(5, NOT_SENT), MAY_BE_SENT, ...each(2, SENT)],
  ],
  [
    "no answer arrives any more",
    ({ at }) =>
      (n, call) =>
        n >= at ? answerLost(call) : call(),
    [...each(4, NOT_SENT), MAY_BE_SENT, NOT_SENT, ...each(2, SENT)],
  ],
  [
    // Refused at its first call, the job has done nothing, so it goes back on the queue.
    "the object runs another contract from there",
    ({ at }) =>
      async (n, call) =>
        n >= at ? { state: "OtherRelease" } : call(),
    [SENT, ...each(4, NOT_SENT), MAY_BE_SENT, ...each(2, SENT)],
  ],
  [
    "the run dies before the call",
    ({ at, die }) =>
      (n, call) =>
        n === at ? die() : call(),
    [...each(5, NOT_SENT), MAY_BE_SENT, ...each(2, SENT)],
  ],
  [
    "the run dies after the call",
    ({ at, die }) =>
      async (n, call) => {
        const answer = await call();
        return n === at ? die() : answer;
      },
    [...each(4, NOT_SENT), ...each(2, MAY_BE_SENT), ...each(2, SENT)],
  ],
];

it.each(cases)(
  "sends at most one mail and never says the wrong thing: %s",
  async (name, breaks, outcomes) => {
    expect(await outcomesOf("brokenSend", name, breaks)).toEqual(outcomes);
  },
  60_000,
);

it("sends a mail in eight calls to the mail database", async () => {
  const mail = await senderOn("brokenSend", "unbroken");
  await mail.api("POST", `${mail.path}/send`);
  let calls = 0;

  const answer = await mail.deliverThrough((n, call) => {
    calls = n;
    return call();
  });

  expect(answer).toBe("Acked");
  expect(calls).toBe(CALLS);
  expect(await mail.outcome()).toBe(SENT);
});
