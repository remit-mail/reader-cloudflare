import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Duplex } from "node:stream";
import { composeSqliteRepositories, messageObjectsInMemory } from "@remit/drizzle-service";
import type { SendMessageContext } from "@remit/smtp-worker/process";
import { expect, it, vi } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { commit } from "../../src/commit";
import { openAppStore } from "../../src/db/client";
import type { Env } from "../../src/env";
import {
  landingCaller,
  type MailCall,
  mailCaller,
  newMailJob,
  runOverMail,
} from "../../src/sync/mail-call";
import { openMailStore } from "../../src/sync/mail-store";
import { sendOnce } from "../../src/sync/send-once";

const { DB, TENANT_MAIL } = env as unknown as Env;
const { TENANTS } = env as unknown as { TENANTS: DurableObjectNamespace };

const accountConfigId = "config";
const accountId = "account";

// Says yes to everything, and counts the mails it took.
const mailServer = ({ dropsAfterMail = false } = {}) => {
  const server = { mails: 0 };
  const getSocket: SendMessageContext["getSocket"] = (_options, connected) => {
    let inMail = false;
    let line = "";
    const connection = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        line += chunk.toString();
        if (inMail && line.endsWith("\r\n.\r\n")) {
          server.mails += 1;
          inMail = false;
          line = "";
          if (dropsAfterMail) setTimeout(() => connection.destroy());
          else connection.push("250 taken\r\n");
        } else if (!inMail && line.endsWith("\r\n")) {
          inMail = line.startsWith("DATA");
          const answers: Record<string, string> = { DATA: "354 go on", AUTH: "235 welcome" };
          connection.push(`${answers[line.slice(0, 4)] ?? "250 AUTH PLAIN"}\r\n`);
          line = "";
        }
        done();
      },
    });
    const socket = Object.assign(connection, {
      setTimeout: () => socket,
      setKeepAlive: () => socket,
    });
    connected(null, { connection: socket, secured: true });
    connection.push("220 ready\r\n");
  };
  return Object.assign(server, { getSocket });
};

const account = {
  accountId,
  accountConfigId,
  username: "user",
  authType: "Password",
  connectionState: "connected",
  smtpEnabled: true,
  smtpHost: "mail.test",
  smtpPort: 465,
  smtpTls: true,
  passwordHash: JSON.stringify({ encryptedDek: "", encryptedData: "", iv: "", authTag: "" }),
};

const repositoriesOver = (call: MailCall) => {
  const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
  return composeSqliteRepositories(
    { app: openAppStore(DB, CLOUDFLARE_SQLITE_LIMITS), mail, search: mail },
    { storage: messageObjectsInMemory() },
  );
};

const marksSent = (units: Parameters<MailCall>[0]) =>
  units.some(({ statements }) =>
    statements.some(({ sql, params }) => sql.includes("outbox_message") && params.includes("sent")),
  );

const settlesUnfiled = (units: Parameters<MailCall>[0]) =>
  units.some(({ statements }) => statements.some(({ params }) => params.includes("unfiled")));

type Break = "BeforeWrite" | "AfterWrite";

// One mail in the outbox of a real tenant object, sent from a real object's storage. The
// calls that `breaks` picks fail in the given order; the queue tries a failed job again.
const send = async (
  name: string,
  server: ReturnType<typeof mailServer>,
  breaks: { readonly of: typeof marksSent; readonly how: Break[] },
  retrying: (call: MailCall) => MailCall,
) => {
  const copiesQueued = vi.fn(async () => {});
  const { status, tries } = await runInDurableObject(
    TENANTS.get(TENANTS.idFromName(name)),
    async (_object, { storage }) => {
      const reliable = mailCaller(
        storage,
        () => TENANT_MAIL.get(TENANT_MAIL.idFromName(name)),
        commit,
      );
      const how = [...breaks.how];
      const call = retrying(async (units) => {
        const broken = breaks.of(units) ? how.shift() : undefined;
        if (broken === "BeforeWrite") throw new Error("the tenant object is out of reach");
        const answer = await reliable(units);
        if (broken === "AfterWrite") throw new Error("the answer was lost");
        return answer;
      });
      const { outboxMessage } = repositoriesOver(reliable);
      const { outboxMessageId } = await outboxMessage.create({
        accountId,
        accountConfigId,
        fromAddress: "from@remit.test",
        toAddresses: ["to@remit.test"],
        subject: "subject",
        messageIdValue: "<id@remit.test>",
        textBody: "text",
        status: "queued",
      });
      const repositories = repositoriesOver(call);
      const run = sendOnce(storage, {
        ports: {
          ...repositories,
          account: { get: async () => account },
          outboxAttachment: { listByOutboxMessage: async () => [] },
        },
        secrets: { decrypt: async () => "password" },
        messageManagement: { send: copiesQueued },
        getSocket: server.getSocket,
        maxAttempts: 3,
        recordSmtpFailure: () => {},
      } as unknown as SendMessageContext);
      let tries = 0;
      let acked = false;
      while (!acked && tries < 3) {
        tries += 1;
        const attempt = tries;
        acked = await runOverMail(newMailJob(), call, () =>
          run(
            { type: "SEND_MESSAGE", eventId: "event", timestamp: 1, accountId, outboxMessageId },
            attempt,
          ),
        ).then(
          () => true,
          () => false,
        );
      }
      expect([...storage.kv.list({ prefix: "sendOutcome:" })]).toEqual([]);
      const { status } = await outboxMessage.get(accountConfigId, outboxMessageId);
      return { status, tries };
    },
  );
  return { mails: server.mails, status, tries, copiesQueued: copiesQueued.mock.calls.length };
};

const once = (call: MailCall): MailCall => call;

it.each<[string, Break[]]>([
  ["nothing breaks", []],
  ["the call that marks it sent breaks", ["BeforeWrite"]],
  ["that call breaks twice", ["BeforeWrite", "BeforeWrite"]],
  ["only the answer of that call is lost", ["AfterWrite"]],
])("sends a mail once and queues its copy in one try when %s", async (name, how) => {
  const sent = await send(name, mailServer(), { of: marksSent, how }, landingCaller);

  expect(sent).toEqual({ mails: 1, status: "sent", tries: 1, copiesQueued: 1 });
});

// The queue's next try finds the note that this object made.
it.each<[string, Break[], number]>([
  ["is out of reach for one try", ["BeforeWrite"], 2],
  ["is out of reach for two tries", ["BeforeWrite", "BeforeWrite"], 3],
  ["took the mark and its answer was lost", ["AfterWrite"], 2],
])("never sends again when the tenant object %s", async (name, how, tries) => {
  const sent = await send(name, mailServer(), { of: marksSent, how }, once);

  expect(sent).toEqual({ mails: 1, status: "sent", tries, copiesQueued: 1 });
});

it("never sends again a mail that may have arrived", async () => {
  const sent = await send(
    "dropped",
    mailServer({ dropsAfterMail: true }),
    { of: settlesUnfiled, how: ["BeforeWrite"] },
    once,
  );

  expect(sent).toEqual({ mails: 1, status: "unfiled", tries: 2, copiesQueued: 0 });
});
