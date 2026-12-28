import { env as testEnv } from "cloudflare:workers";
import { AccountService } from "@remit/domain-enums";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { afterEach, expect, it, vi } from "vitest";
import { apiConfig } from "../../src/api/config";
import type { Env } from "../../src/env";
import { envelopeOf, type QueueEnvelope } from "../../src/queue/routing";
import { listedProvider } from "../fixtures/listed-provider";
import { addMadeUpMails } from "../fixtures/made-up-mails";
import { personOn } from "../fixtures/person-on-server";

const env = testEnv as unknown as Env;
const { Mail, Calendar } = AccountService;
const MAILS = 2_000;
const FOLDER = "Made-up";

afterEach(() => vi.restoreAllMocks());

/** Someone with 2,000 mails that are read and stored, and one that just came in. */
const personWithMail = async (tenantId: string) => {
  vi.spyOn(apiConfig, "providers").mockResolvedValue([listedProvider]);
  const server = new FakeImapServer();
  for (const path of ["INBOX", FOLDER]) server.addFolder(path, { uidValidity: 1 });
  for (let n = 0; n <= MAILS; n++) {
    server.deliver(FOLDER, eml({ "Message-ID": `<${n}@remit.test>` }));
  }
  // The first round that asks for the headers of mail waits here.
  const reading = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  const person = await personOn(tenantId, server, () => {
    const connection = server.connection();
    const { fetchMessages } = connection;
    connection.fetchMessages = async (uids) => {
      reading.resolve();
      await goOn.promise;
      return fetchMessages(uids);
    };
    return connection;
  });
  const { accountId, api, deliver, inObject, jobs } = person;
  await inObject(({ mail }) =>
    mail.account.update(accountId, {
      provider: listedProvider.provider.key,
      grantedScopes: [Mail, Calendar],
      syncedServices: [Mail, Calendar],
    }),
  );
  await addMadeUpMails(env, tenantId, accountId, MAILS);
  const folder = () =>
    inObject(async ({ mail }) => {
      const folders = await mail.mailbox.listAllByAccount(accountId);
      return folders.find(({ fullPath }) => fullPath === FOLDER) ?? expect.fail("no folder");
    });
  const { mailboxId } = await folder();
  // As a round leaves it that has read all but the last mail.
  await inObject(({ mail }) =>
    mail.mailbox.update(accountId, mailboxId, {
      highWaterMarkUid: MAILS,
      lastSyncUid: 1,
      lastMessageSyncAt: Date.now(),
    }),
  );
  return {
    ...person,
    server,
    reading: reading.promise,
    goOn: goOn.resolve,
    folder,
    switchMail: async (syncedServices: string[]) => {
      const answer = await api("PATCH", `/accounts/${accountId}`, { syncedServices });
      expect(await answer.json()).toMatchObject({ syncedServices });
    },
    tick: () =>
      env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)).schedulerTick(
        tenantId,
        Date.now(),
        "tick",
      ),
    readFolder: () =>
      envelopeOf(
        { tenantId, correlationId: "test" },
        {
          type: "SYNC_MESSAGES",
          eventId: crypto.randomUUID(),
          timestamp: Date.now(),
          accountId,
          mailboxId,
        },
      ) as QueueEnvelope,
    /** How many mails the folder has, and how many files are stored. */
    kept: () =>
      inObject(async ({ mail }) => ({
        mails: (await mail.message.listAllByMailbox(mailboxId)).length,
        files: await storedFiles(person.accountConfigId),
      })),
    runAll: async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        expect(await deliver(job)).toBe("Acked");
      }
    },
  };
};

const storedFiles = async (accountConfigId: string): Promise<number> => {
  let files = 0;
  let cursor: string | undefined;
  do {
    const page = await env.MAIL.list({
      prefix: `accounts/${accountConfigId}/`,
      ...(cursor && { cursor }),
    });
    files += page.objects.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return files;
};

it("lets go of 2,000 mails once mail goes off, also beside a round, and reads them again", async () => {
  const person = await personWithMail("mail-off");
  const { deliver, folder, goOn, jobs, kept, readFolder, reading, runAll, server } = person;
  const { switchMail, tick } = person;
  expect(await kept()).toEqual({ mails: MAILS, files: MAILS });

  // The round holds the folder, so the job that empties it does nothing yet.
  const round = deliver(readFolder());
  await reading;
  server.log.length = 0;
  await switchMail([Calendar]);
  await runAll();
  goOn();
  expect(await round).toBe("Acked");
  expect(await kept()).toEqual({ mails: MAILS, files: MAILS });
  expect(await folder()).toMatchObject({ highWaterMarkUid: 0 });

  // The next tick goes on, and of two jobs that run beside each other one lets go.
  expect(await tick()).toMatchObject({ emptying: 1 });
  expect(await deliver(jobs.shift() as QueueEnvelope)).toBe("Acked");
  const emptying = jobs.splice(0);
  expect(await Promise.all([...emptying, readFolder()].map((job) => deliver(job)))).toEqual([
    "Acked",
    "Acked",
  ]);
  expect(await kept()).toEqual({ mails: MAILS / 2, files: MAILS / 2 });
  await runAll();
  expect(await kept()).toEqual({ mails: 0, files: 0 });
  expect(await tick()).toMatchObject({ emptying: 0 });
  expect(jobs).toEqual([]);
  expect(server.uids(FOLDER)).toHaveLength(MAILS + 1);
  expect(server.log.filter((command) => !/^(STATUS|FETCH) /.test(command))).toEqual([]);

  await switchMail([Mail, Calendar]);
  await deliver(jobs.shift() as QueueEnvelope);
  await deliver(readFolder());
  expect((await kept()).mails).toBe(200);
}, 60_000);
