import { Duplex } from "node:stream";
import type { SendMessageContext } from "@remit/smtp-worker/process";

const REPLIES: Readonly<Record<string, string>> = {
  EHLO: "250-dev.invalid\r\n250 AUTH PLAIN",
  AUTH: "235 signed in",
  MAIL: "250 sender",
  RCPT: "250 recipient",
  DATA: "354 go on",
  QUIT: "221 bye",
};
const END_OF_MAIL = "\r\n.\r\n";
const latin1 = new TextDecoder("latin1");

/**
 * The mail server of a stage without real mailboxes. It takes a whole mail in, keeps nothing of it,
 * and refuses it with the number of bytes it got. Nothing leaves this Worker.
 */
export const refusingMailServer: SendMessageContext["getSocket"] = (_options, callback) => {
  let inMail = false;
  let bytes = 0;
  let end = "";
  const socket = new Duplex({
    read() {},
    write(chunk: Uint8Array, _encoding, done) {
      if (inMail) {
        bytes += chunk.byteLength;
        end = (end + latin1.decode(chunk.subarray(-END_OF_MAIL.length))).slice(-END_OF_MAIL.length);
        if (end === END_OF_MAIL) {
          inMail = false;
          socket.push(`554 no mail leaves this stage, got ${bytes} bytes\r\n`);
        }
      } else {
        const verb = latin1.decode(chunk.subarray(0, 4)).toUpperCase();
        inMail = verb === "DATA";
        socket.push(`${REPLIES[verb] ?? "500 unknown"}\r\n`);
      }
      setImmediate(done);
    },
  });
  socket.push("220 dev.invalid\r\n");
  // What the send asks of a network socket beside the stream.
  const connection = Object.assign(socket, { setTimeout: () => socket });
  callback(null, { connection: connection as never, secured: true });
};
