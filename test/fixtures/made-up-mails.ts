import { deriveAccountConfigId } from "@remit/data-ports/id";
import { buildMessageBodyKey } from "@remit/storage-service";
import { mailContract } from "../../src/commit";
import type { MailEnv } from "../../src/env";
import { mailCaller } from "../../src/mail-port/mail-call";
import { openRepositories } from "../../src/mail-port/repositories";
import { tenantMail } from "../../src/stubs";

/** Gives a mailbox a folder of mail and an empty one. */
export const addMadeUpMails = async (
  env: MailEnv,
  tenantId: string,
  accountId: string,
  mails: number,
) => {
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
      uidNext: mails + 1,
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
  const folderId = await folder("Made-up");
  const emptyFolderId = await folder("Made-up, moved");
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
  await Promise.all(Array.from({ length: mails }, (_, index) => makeUp(index + 1)));
  return { mails, subject, emptyFolderId };
};
