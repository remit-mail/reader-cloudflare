import { APPENDED_UID_BY_SERVER, isSentCopyFiled } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { readSentMessage } from "@remit/imap-worker/process";
import type { AppendSentMessageEvent } from "@remit/smtp-worker/process";
import type { TenantRepositories } from "./memory-mailbox-lock";

const NEVER_FILED =
  "This message was sent, but remit couldn't store a copy in Sent. You don't need to send it again.";

/**
 * Shows a mail that went out when the queue gave up on its copy for Sent. It is at `sent` until
 * then, which the app shows nowhere. When the mail server files that copy itself, only the search
 * for it was given up, so nothing is missing.
 */
export const showUnfiled = async (
  outboxMessage: TenantRepositories["outboxMessage"],
  tenantId: string,
  event: AppendSentMessageEvent,
): Promise<void> => {
  const accountConfigId = deriveAccountConfigId(tenantId);
  const sent = await readSentMessage(outboxMessage, accountConfigId, event);
  if (sent === null || isSentCopyFiled(sent)) return;
  if (sent.appendedUid === APPENDED_UID_BY_SERVER) return;
  const shown = await outboxMessage.updateIfUnchanged(accountConfigId, sent, {
    status: OutboxMessageStatus.unfiled,
    lastError: NEVER_FILED,
  });
  // Over the mail port another write can come in between. The next try looks again.
  if (shown === null) throw new Error("the mail changed while its dead letter was settled");
};
