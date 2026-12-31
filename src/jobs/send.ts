import { handleSendMessage, type SendMessageContext } from "@remit/smtp-worker/process";
import { UnservedEventError } from "../mail/reported-job";
import { isFromBeforeRestore } from "../mail/restore";
import type { QueueEnvelope } from "../queue/routing";

/**
 * Sends a mail on the first delivery of its job, and only ends it on a later one. The claim in the
 * row of the mail decides who sends, also when the mail object got the same job.
 */
export const runSend = async (
  { event, restore }: QueueEnvelope,
  attempt: number,
  context: SendMessageContext,
  lastRestore: string | undefined,
): Promise<void> => {
  if (event.type !== "SEND_MESSAGE") throw new UnservedEventError("smtp", event.type);
  if (isFromBeforeRestore(restore, lastRestore)) return;
  await handleSendMessage(event, context, attempt);
};
