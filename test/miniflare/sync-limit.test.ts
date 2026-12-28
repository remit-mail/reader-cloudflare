import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { personOn } from "../fixtures/person-on-server";

it("reads only newer mail when an account has a limit, and the rest once it takes all mail", async () => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  const deliver = (name: string, internalDate: Date) =>
    server.deliver("INBOX", eml({ "Message-ID": `<${name}@remit.test>` }), { internalDate });
  const older = deliver("older", new Date("2024-12-07T10:00:00Z"));
  const newer = deliver("newer", new Date());
  const { accountId, api, deliver: run, inObject, jobs } = await personOn("sync-limit", server);
  const choose = async (syncFrom: string) => {
    const answer = await api("PATCH", `/accounts/${accountId}`, { syncFrom });
    expect(await answer.json()).toMatchObject({ syncFrom });
    for (let job = jobs.shift(); job; job = jobs.shift()) expect(await run(job)).toBe("Acked");
  };
  const mails = () =>
    inObject(async ({ mail }) => {
      const [inbox] = await mail.mailbox.listAllByAccount(accountId);
      const listed = await mail.message.listAllByMailbox(inbox?.mailboxId ?? "");
      return listed.map(({ uid, bodyStorageKey }) => ({ uid, hasText: Boolean(bodyStorageKey) }));
    });

  await choose("2025-06-01T00:00:00+02:00");
  expect(await mails()).toEqual([{ uid: newer, hasText: true }]);

  await choose("");
  expect((await mails()).sort((a, b) => a.uid - b.uid)).toEqual([
    { uid: older, hasText: true },
    { uid: newer, hasText: true },
  ]);
});
