import { once } from "node:events";
import { createServer as createControl } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import type { ProvidedContext } from "vitest";
import type { TestProject } from "vitest/node";

interface MailServer {
  readonly smtpPort: number;
  readonly control: string;
}

// One for each test file, because files run side by side and share no count.
const MAIL_SERVERS = [
  "sendOnce",
  "brokenSend",
  "overtakenSend",
  "refusedSend",
  "mailRestore",
  "forwardFiles",
] as const;

declare module "vitest" {
  interface ProvidedContext {
    mailServers: Record<(typeof MAIL_SERVERS)[number], MailServer>;
    imapPort: number;
  }
}

const REPLIES: Record<string, string> = {
  EHLO: "250-mail.remit.test\r\n250 AUTH PLAIN",
  AUTH: "235 signed in",
  MAIL: "250 sender",
  RCPT: "250 recipient",
  DATA: "354 go on",
  QUIT: "221 bye",
};

const END_OF_MAIL = "\r\n.\r\n";

const run = () => ({
  connections: 0,
  mails: 0,
  lastMail: "",
  refuses: false,
  answer: Promise.withResolvers<void>(),
});

const portOf = async (server: Pick<Server, "listen" | "address" | "once">): Promise<number> => {
  server.listen(0, "127.0.0.1");
  await once(server as Server, "listening");
  return (server.address() as AddressInfo).port;
};

/**
 * A mail server that counts the connections and the whole mails it took. It holds
 * back its answer to a mail until `POST /answer`, and refuses every sender for now
 * after `POST /refuse`; `POST /reset` starts a new count, and `GET /mail` gives the
 * last mail it took.
 */
const startMailServer = async (): Promise<MailServer & { close: () => void }> => {
  let current = run();

  const smtp = createServer((socket) => {
    const mine = current;
    let received = "";
    let inMail = false;
    mine.connections += 1;
    // An object that is stopped in the middle of a send resets its connection.
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      const end = received.indexOf(inMail ? END_OF_MAIL : "\r\n");
      if (end === -1) return;
      const verb = received.slice(0, 4).toUpperCase();
      if (inMail) mine.lastMail = received.slice(0, end);
      received = "";
      if (inMail) {
        inMail = false;
        mine.mails += 1;
        void mine.answer.promise.then(() => socket.write("250 taken\r\n"));
        return;
      }
      if (verb === "MAIL" && mine.refuses) {
        socket.write("451 try again later\r\n");
        return;
      }
      inMail = verb === "DATA";
      socket.write(`${REPLIES[verb] ?? "500 unknown"}\r\n`);
    });
    socket.write("220 mail.remit.test\r\n");
  });

  const control = createControl((request, response) => {
    if (request.url === "/reset") current = run();
    if (request.url === "/refuse") current.refuses = true;
    if (request.url === "/answer") current.answer.resolve();
    const { connections, mails, lastMail } = current;
    if (request.url === "/mail") return void response.end(lastMail);
    response.end(JSON.stringify({ connections, mails }));
  });

  return {
    smtpPort: await portOf(smtp),
    control: `http://127.0.0.1:${await portOf(control)}`,
    close: () => {
      smtp.close();
      control.close();
    },
  };
};

/** An IMAP server that lets everybody in. */
const imapServer = createServer((socket) => {
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    for (const line of chunk.toString("latin1").trim().split("\r\n")) {
      socket.write(`${line.split(" ")[0]} OK done\r\n`);
    }
  });
  socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR] ready\r\n");
});

export default async ({ provide }: TestProject): Promise<() => void> => {
  const started = await Promise.all(
    MAIL_SERVERS.map(async (name) => [name, await startMailServer()] as const),
  );
  const mailServers = Object.fromEntries(
    started.map(([name, { smtpPort, control }]) => [name, { smtpPort, control }]),
  );
  provide("mailServers", mailServers as ProvidedContext["mailServers"]);
  provide("imapPort", await portOf(imapServer));
  return () => {
    for (const [, { close }] of started) close();
    imapServer.close();
  };
};
