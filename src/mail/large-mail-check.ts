import { Duplex } from "node:stream";
import { APPENDED_UID_NONE } from "@remit/data-ports";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { type ConnectionPool, type ProcessContext, processEvent } from "@remit/imap-worker/process";
import {
  type AppendSentMessageEvent,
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
 * Sends a draft twice and files its copy for Sent, as the queue jobs do. Both mail
 * servers are in memory, so nothing here can reach a real one. Filing removes the draft.
 * A run that was cut off can start again on the same draft, and removes the drafts with
 * the same subject that earlier runs left.
 */
export const checkLargeMail = async (
  context: { readonly process: ProcessContext; readonly send: SendMessageContext },
  accountConfigId: string,
  outboxMessageId: string,
): Promise<LargeMailCheck> => {
  const { client } = context.process;
  const { ports } = context.send;
  const { accountId, subject } = await ports.outboxMessage.get(accountConfigId, outboxMessageId);
  const { items } = await ports.outboxMessage.listByAccount(accountId);
  for (const left of items) {
    if (left.subject !== subject || left.outboxMessageId === outboxMessageId) continue;
    await client.outboxAttachment.discardAll(accountConfigId, accountId, left.outboxMessageId);
    await ports.outboxMessage.delete(accountConfigId, left.outboxMessageId);
  }
  await ports.outboxMessage.update(accountConfigId, outboxMessageId, {
    status: OutboxMessageStatus.queued,
    appendedUid: APPENDED_UID_NONE,
  });

  const { mails, getSocket } = mailServerInMemory();
  const copies: AppendSentMessageEvent[] = [];
  const send: SendMessageContext = {
    ...context.send,
    getSocket,
    messageManagement: replacing(context.send.messageManagement, {
      send: async ({ body }: { body: AppendSentMessageEvent }) => void copies.push(body),
    }),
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

  const filed: number[] = [];
  const pool = {
    borrow: () => ({
      getConnection: async () => ({
        append: async (_path: string, copy: Uint8Array) => {
          filed.push(copy.byteLength);
          return { uid: 1, uidValidity: 1 };
        },
      }),
      release: async () => {},
    }),
  } as unknown as ConnectionPool;
  const file: ProcessContext = {
    ...context.process,
    pool,
    client: replacing(client, {
      mailboxSpecialUse: replacing(client.mailboxSpecialUse, {
        findSentMailbox: async () => ({ fullPath: "Sent" }),
      }),
    }),
  };
  for (const copy of copies) await processEvent(copy, file, 1, async () => 1);
  return { sent: mails, filed };
};
