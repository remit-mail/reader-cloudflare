import { deriveAccountConfigId } from "@remit/data-ports/id";
import { buildMessageBodyKey } from "@remit/storage-service";
import { mailContract } from "./commit";
import type { MailEnv } from "./env";
import { mailCaller } from "./mail-port/mail-call";
import { openRepositories } from "./mail-port/repositories";
import type { MadeUpMails } from "./operator-settings-contract";
import { tenantMail } from "./stubs";

const MAILS = 100;

/** Gives a mailbox of dev, which never syncs, a folder of mail and an empty one. */
export const addMadeUpMails = async (
  env: MailEnv,
  tenantId: string,
  accountId: string,
): Promise<MadeUpMails> => {
  const { call, restored } = mailCaller({
    stub: () => tenantMail(env, tenantId),
    tenantId,
    contract: mailContract,
  });
  const { mailbox, message, threadMessage } = openRepositories(env, call, restored).repositories;
  const folder = async (fullPath: string): Promise<string> => {
    const created = await mailbox.create({
      accountId,
      namespacePrefix: "",
      hierarchyDelimiter: "/",
      fullPath,
      uidValidity: 1,
      uidNext: MAILS + 1,
      highestModseq: "0",
      messageCount: 0,
      unseenCount: 0,
      deletedCount: 0,
      totalSize: 0,
      lastSyncUid: 0,
      highWaterMarkUid: 0,
      lastMessageSyncAt: 0,
      statusRefused: false,
    });
    if (created.outcome !== "Created") throw new Error(`the mailbox has a folder ${fullPath}`);
    return created.mailbox.mailboxId;
  };
  // A smoke test that broke off leaves its folders and mails, and the next one goes on beside them.
  const folderId = await folder(`Made-up ${Date.now()}`);
  const emptyFolderId = await folder(`Made-up, moved ${Date.now()}`);
  const subject = `Made-up mail ${folderId}`;

  const accountConfigId = deriveAccountConfigId(tenantId);
  const makeUp = async (uid: number): Promise<void> => {
    const messageId = `${folderId}-${uid}`;
    const placed = { messageId, mailboxId: folderId, uid, internalDate: uid };
    await env.MAIL.put(
      buildMessageBodyKey(accountConfigId, accountId, messageId),
      `Subject: ${subject} ${uid}\r\n\r\nNobody wrote this.\r\n`,
    );
    await message.create({ ...placed, sequenceNumber: uid, rfc822Size: 0 });
    await threadMessage.create({
      ...placed,
      accountConfigId,
      threadId: messageId,
      referenceOrder: 0,
      sentDate: uid,
      isRead: true,
      hasAttachment: false,
      hasStars: false,
      isDeleted: false,
      subject: `${subject} ${uid}`,
    });
  };
  await Promise.all(Array.from({ length: MAILS }, (_, index) => makeUp(index + 1)));
  return { mails: MAILS, subject, emptyFolderId };
};
