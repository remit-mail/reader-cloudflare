import { RUN_LATER_AFTER_SECONDS } from "@remit/imap-worker/process";
import { RefusedForNowError } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { attemptsOn, envelopeOf, type QueueEnvelope } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

/** Someone with one unread mail, on a mail server that can refuse every login for now. */
const personWithMail = async (tenantId: string) => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  const uid = server.deliver("INBOX", eml({ Subject: "one", "Message-ID": "<one@remit.test>" }));
  const state = { refuses: false };
  const person = await personOn(tenantId, server, () => {
    if (state.refuses) throw new RefusedForNowError("used too much");
    return server.connection();
  });
  const { accountConfigId, accountId, inObject } = person;
  const mailboxId = await inObject(async (stores) => {
    const id = await folderIn(stores.mail, accountId, "INBOX");
    await syncFolder(stores, server, id, accountId, accountConfigId);
    return id;
  });
  const row = () =>
    inObject(async ({ mail }) => {
      const [message] = await mail.message.listAllByMailbox(mailboxId);
      if (message === undefined) throw new Error("the mail has no row");
      return message;
    });
  const { messageId } = await row();
  return { ...person, server, state, mailboxId, row, messageId, uid };
};

type Person = Awaited<ReturnType<typeof personWithMail>>;

const changes = {
  mutation: {
    queued: async ({ api, messageId, jobOf }: Person) => {
      expect((await api("PATCH", `/messages/${messageId}/flags`, { isRead: true })).ok).toBe(true);
      return jobOf("FLAG_PUSH");
    },
    isMade: async ({ server, uid }: Person) => server.flagsOf("INBOX", uid).includes("\\Seen"),
  },
  body: {
    queued: async ({ tenantId, accountId, mailboxId, messageId, uid }: Person) =>
      envelopeOf(
        { tenantId, correlationId: "test" },
        {
          type: "SYNC_MESSAGE_BODY",
          eventId: "text",
          timestamp: Date.now(),
          accountId,
          mailboxId,
          messageIds: [messageId],
          messages: [{ messageId, uid }],
        },
      ),
    isMade: async ({ row }: Person) => (await row()).bodyStorageKey !== undefined,
  },
} satisfies Record<
  string,
  { queued: (p: Person) => Promise<QueueEnvelope>; isMade: (p: Person) => Promise<boolean> }
>;

it.each(["mutation", "body"] as const)(
  "holds back a %s job that the server refuses for now, and then it has all its tries",
  async (family) => {
    const { queued, isMade } = changes[family];
    const person = await personWithMail(`refused-${family}`);
    const { jobs, delays, deliver, state } = person;
    const job = await queued(person);

    state.refuses = true;
    jobs.length = 0;
    delays.length = 0;
    expect(await deliver(job, attemptsOn(family))).toBe("Acked");

    const [later] = jobs;
    expect(jobs).toEqual([{ ...job, event: { ...job.event, triedBefore: true } }]);
    expect(delays).toEqual([RUN_LATER_AFTER_SECONDS]);
    expect(await isMade(person)).toBe(false);

    state.refuses = false;
    expect(await deliver(later as QueueEnvelope)).toBe("Acked");
    expect(await isMade(person)).toBe(true);
    expect(jobs).toHaveLength(1);
  },
);
