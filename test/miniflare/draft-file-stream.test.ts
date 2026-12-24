import { env as testEnv } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { r2Storage } from "../../src/api/storage";
import type { Env } from "../../src/env";

const { MAIL } = testEnv as unknown as Env;
const PIECE_BYTES = 100_000;
const file = Buffer.alloc(12_000_000, "é<img>");
const storage = r2Storage(MAIL, "https://mail.example");

function* piecesOf(content: Buffer): Generator<Buffer> {
  for (let at = 0; at < content.byteLength; at += PIECE_BYTES) {
    yield content.subarray(at, at + PIECE_BYTES);
  }
}

const store = (outboxAttachmentId: string, content: Buffer | object) =>
  storage.storeOutboxAttachment({
    accountConfigId: "config",
    accountId: "account",
    outboxMessageId: "draft",
    outboxAttachmentId,
    // The installed server packages hand over a Buffer; their next version a stream too.
    content: content as Buffer,
  });

const open = (outboxAttachmentId: string) =>
  storage.retrieveOutboxAttachmentStream("config", "account", "draft", outboxAttachmentId);

const read = async (outboxAttachmentId: string): Promise<Buffer | null> => {
  const stream = await open(outboxAttachmentId);
  return stream && buffer(stream);
};

it("stores a stream of a known length as it stores the whole", async () => {
  const whole = await store("whole", file);

  const streamed = await store("streamed", {
    stream: Readable.from(piecesOf(file)),
    sizeBytes: file.byteLength,
  });

  expect({ ...streamed, uri: "", storageKey: "" }).toEqual({ ...whole, uri: "", storageKey: "" });
  expect((await read("streamed"))?.equals(file)).toBe(true);
});

it("keeps the file that is there already", async () => {
  const first = await store("twice", Buffer.from("the first"));
  const before = await MAIL.head(first.storageKey);

  await store("twice", { stream: Readable.from([Buffer.from("a second")]), sizeBytes: 8 });

  expect((await read("twice"))?.toString()).toBe("the first");
  expect((await MAIL.head(first.storageKey))?.uploaded).toEqual(before?.uploaded);
});

it.each([
  ["breaks off", "the rest did not come"],
  ["ends early", "FixedLengthStream did not see all expected bytes"],
])("stores nothing of a file that %s, and the next try ends right", async (how, reason) => {
  const cutOff = async function* () {
    yield file.subarray(0, 5_000_000);
    if (how === "breaks off") throw new Error("the rest did not come");
  };

  await expect(
    store(how, { stream: Readable.from(cutOff()), sizeBytes: file.byteLength }),
  ).rejects.toThrow(reason);
  expect(await open(how)).toBe(null);

  await store(how, { stream: Readable.from(piecesOf(file)), sizeBytes: file.byteLength });
  expect((await read(how))?.equals(file)).toBe(true);
});
