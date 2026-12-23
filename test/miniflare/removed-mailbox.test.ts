import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import { cleanUpStatements, person } from "../fixtures/person";

const env = testEnv as unknown as Env;

/** In every value that is the removed mailbox's own, so one search finds what stayed. */
const SECRET = "removedsecret";

it("leaves nothing of a mailbox that is removed, and all of the one beside it", async () => {
  const owner = person("removes-one");
  const kept = await owner.addMailbox("kept");
  const before = await owner.leftOf(kept.accountId, kept.mailboxId, "kept");
  const removed = await owner.addMailbox(SECRET);

  expect(await owner.remove(removed.accountId)).toBe(200);
  const atOnce = (await owner.leftOf(SECRET)).filter((row) => row.startsWith("account "));
  expect(atOnce.join()).not.toMatch(/-password|-token|-smtp-password/);

  await owner.runQueue();

  expect(await owner.leftOf(SECRET, removed.accountId, removed.mailboxId)).toEqual([]);
  const after = await owner.leftOf(kept.accountId, kept.mailboxId, "kept");
  expect(after.length).toBeGreaterThan(10);
  // The person has one default sender, and it was the removed mailbox.
  expect(after).toEqual(before.filter((row) => !row.includes("DefaultInvitationSender")));
});

it("drops a job that was queued for a mailbox that is gone", async () => {
  const owner = person("late-jobs");
  const { accountId } = await owner.addMailbox(SECRET);
  await owner.remove(accountId);
  await owner.runQueue();
  const base = { eventId: "event", timestamp: 0, accountId };

  expect(await owner.deliver("sync", { ...base, type: "SYNC_MAILBOXES" })).toMatchObject({
    outcome: "Acked",
  });
  expect(
    await owner.deliver("smtp", { ...base, type: "SEND_MESSAGE", outboxMessageId: "gone" }),
  ).toMatchObject({ outcome: "Acked" });
});

it("clears what an earlier version left of a removed mailbox, and nothing else", async () => {
  const both = person("removed-one-earlier");
  const only = person("removed-the-only-one-earlier");
  const never = person("never-removed-one");
  for (const owner of [both, only, never]) await owner.beforeCleanUp();
  const kept = await both.addMailbox("keptbeside");
  const untouched = await never.addMailbox("untouched");
  const keptMarks = [kept.accountId, kept.mailboxId, "keptbeside"];
  const untouchedMarks = [untouched.accountId, untouched.mailboxId, "untouched"];
  const removed = [];
  for (const [owner, secret] of [
    [both, "earliersecret"],
    [only, "earlieronlysecret"],
  ] as const) {
    const mailbox = await owner.addMailbox(secret);
    await owner.removedEarlier(mailbox, secret);
    removed.push({ owner, secret, ...mailbox });
  }
  const keptBefore = await both.leftOf(...keptMarks);
  const untouchedBefore = await never.leftOf(...untouchedMarks);
  expect(keptBefore.length).toBeGreaterThan(10);

  await env.DB.batch(cleanUpStatements.app.map((statement) => env.DB.prepare(statement)));
  for (const owner of [both, only, never]) await owner.startOnThisRelease();

  for (const { owner, secret, accountId, mailboxId } of removed) {
    expect(await owner.leftOf(secret, mailboxId)).toEqual([]);
    // The bare row leads a clean-up that never finished to mail that is left.
    const [bare, ...others] = await owner.leftOf(accountId);
    expect(others).toEqual([]);
    expect(JSON.parse(bare?.replace(/^account /, "") ?? "")).toMatchObject({
      email: "",
      username: "",
      imap_host: "",
      password_hash: null,
      smtp_password_hash: null,
      oauth_refresh_token_hash: null,
      granted_scopes: "[]",
    });
  }
  expect(await both.leftOf(...keptMarks)).toEqual(keptBefore);
  expect(await never.leftOf(...untouchedMarks)).toEqual(untouchedBefore);
});
