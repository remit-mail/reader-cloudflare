import { Duplex } from "node:stream";
import type { RemitClient } from "@remit/backend/client";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
  handleSendMessage,
  type SendMessageContext,
  type SendMessageEvent,
} from "@remit/smtp-worker/process";
import type { LargeMailCheck } from "../operator-settings-contract";
import type { SmtpGetSocket } from "./smtp-connect";

const REPLIES: Record<string, string> = {
  EHLO: "250-mail.invalid\r\n250 AUTH PLAIN",
  AUTH: "235 signed in",
  MAIL: "250 sender",
  RCPT: "250 recipient",
  DATA: "354 go on",
  QUIT: "221 bye",
};

const END_OF_MAIL = "\r\n.\r\n";

const latin1 = new TextDecoder("latin1");

/** A mail server without a network. `mails` holds the size of each mail it took in whole. */
const mailServerInMemory = () => {
  const mails: number[] = [];
  const getSocket: SmtpGetSocket = (_request, callback) => {
    let inMail = false;
    let size = 0;
    let tail = "";
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        if (inMail) {
          size += chunk.byteLength;
          tail = (tail + latin1.decode(chunk.subarray(-END_OF_MAIL.length))).slice(
            -END_OF_MAIL.length,
          );
          if (tail === END_OF_MAIL) {
            inMail = false;
            mails.push(size - ".\r\n".length);
            socket.push("250 taken\r\n");
          }
        } else {
          const verb = latin1.decode(chunk.subarray(0, 4)).toUpperCase();
          inMail = verb === "DATA";
          socket.push(`${REPLIES[verb] ?? "500 unknown"}\r\n`);
        }
        setImmediate(done);
      },
    });
    socket.push("220 mail.invalid\r\n");
    const connection = Object.assign(socket, { setTimeout: () => socket });
    callback(null, { connection: connection as never, secured: true });
  };
  return { mails, getSocket };
};

const replacing = <T extends object>(target: T, part: { [K in keyof T]?: unknown }): T =>
  Object.assign(Object.create(target), part);

/**
 * Sends a draft twice, as the queue job does, and then removes it. The mail server is in
 * memory, so nothing here can reach a real one, and no copy for Sent is queued.
 */
export const checkLargeMail = async (
  client: Pick<RemitClient, "outboxAttachment">,
  context: SendMessageContext,
  accountConfigId: string,
  outboxMessageId: string,
): Promise<LargeMailCheck> => {
  const { ports } = context;
  const { accountId } = await ports.outboxMessage.get(accountConfigId, outboxMessageId);
  await ports.outboxMessage.update(accountConfigId, outboxMessageId, {
    status: OutboxMessageStatus.queued,
  });

  const { mails, getSocket } = mailServerInMemory();
  const send: SendMessageContext = {
    ...context,
    getSocket,
    messageManagement: replacing(context.messageManagement, { send: async () => {} }),
    ports: {
      ...ports,
      // The account of the draft doesn't send, so it borrows the server in memory.
      account: replacing(ports.account, {
        get: async (ids: string[]) =>
          (await ports.account.get(ids)).map((account) => ({
            ...account,
            smtpEnabled: true,
            smtpHost: "mail.invalid",
            smtpTls: true,
          })),
      }),
    },
  };
  const job: SendMessageEvent = {
    type: "SEND_MESSAGE",
    eventId: crypto.randomUUID(),
    timestamp: Date.now(),
    accountId,
    outboxMessageId,
  };
  await handleSendMessage(job, send, 1);
  await handleSendMessage(job, send, 1);

  // The files first: once the draft is gone, nothing points at them.
  await client.outboxAttachment.discardAll(accountConfigId, accountId, outboxMessageId);
  await ports.outboxMessage.delete(accountConfigId, outboxMessageId);
  return { sent: mails };
};
