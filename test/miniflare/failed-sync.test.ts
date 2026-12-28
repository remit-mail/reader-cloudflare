import { eml, FakeImapServer, imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import { describe, expect, it } from "vitest";
import { envelopeOf } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";

const mailOf = (name: string) => eml({ "Message-ID": `<${name}@remit.test>` });

/** Someone whose first mail is in, and who has just got a second one. */
const personWithNewMail = async (tenantId: string) => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  server.deliver("INBOX", mailOf("old"));
  const { accountId, deliver, inObject, jobs, retries } = await personOn(tenantId, server);

  /** One regular round, each job of it delivered once. The texts of the mails are left out. */
  const round = async () => {
    jobs.push(
      envelopeOf(
        { tenantId, correlationId: "test" },
        {
          type: "SYNC_MAILBOXES",
          eventId: crypto.randomUUID(),
          timestamp: Date.now(),
          accountId,
          explicitRequest: true,
        },
      ),
    );
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      if (job.event.type !== "SYNC_MESSAGE_BODY") expect(await deliver(job)).toBe("Acked");
    }
  };
  const uids = () =>
    inObject(async ({ mail }) => {
      const [inbox] = await mail.mailbox.listAllByAccount(accountId);
      const listed = await mail.message.listAllByMailbox(inbox?.mailboxId ?? "");
      return listed.map(({ uid }) => uid).sort();
    });
  await round();
  expect(await uids()).toEqual([1]);
  server.deliver("INBOX", mailOf("new"));
  server.log.length = 0;
  return { server, round, uids, retries };
};

// What a round asks for: the folders, the counts of each, and then the new mail of the inbox.
describe.each([/^LIST /, /^STATUS INBOX$/, /^EXAMINE INBOX$/, /^FETCH INBOX /])(
  "a round at %s",
  (step) => {
    const asked = ({ log }: FakeImapServer) => log.filter((line) => step.test(line)).length;

    /** Lets the next commands of this step fail. */
    const failAt = (server: FakeImapServer, times: number, fail: () => Error) => {
      const { run } = server;
      let left = times;
      server.run = (verb, detail) => {
        run.call(server, verb, detail);
        if (!step.test(`${verb} ${detail}`) || left === 0) return;
        left -= 1;
        throw fail();
      };
    };
    const dropped = (server: FakeImapServer) => () => {
      server.drops += 1;
      return new Error("Connection not available");
    };

    it("brings the new mail in the same delivery when the connection drops once", async () => {
      const { server, round, uids, retries } = await personWithNewMail(`drops-once-${step}`);
      failAt(server, 1, dropped(server));

      await round();

      expect(server.drops).toBe(1);
      expect(await uids()).toEqual([1, 2]);
      expect(retries).toEqual([]);
    });

    it("is over when the new connection drops too, and the next round brings the new mail", async () => {
      const { server, round, uids, retries } = await personWithNewMail(`drops-twice-${step}`);
      failAt(server, 2, dropped(server));

      await round();
      expect(asked(server)).toBe(2);
      expect(await uids()).toEqual([1]);
      expect(retries).toEqual([]);

      await round();
      expect(await uids()).toEqual([1, 2]);
    });

    it("is over when the mail server refuses it, and the next round brings the new mail", async () => {
      const { server, round, uids, retries } = await personWithNewMail(`refused-${step}`);
      failAt(server, 1, () => imapError("SERVERBUG", "not now"));

      await round();
      expect(asked(server)).toBe(1);
      expect(await uids()).toEqual([1]);
      expect(retries).toEqual([]);

      await round();
      expect(await uids()).toEqual([1, 2]);
    });
  },
);
