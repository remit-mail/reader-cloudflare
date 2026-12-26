import { env as testEnv } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { r2Storage } from "../../src/api/storage";
import type { Env } from "../../src/env";

const { MAIL } = testEnv as unknown as Env;
const MIB = 1024 * 1024;
const PIECE_BYTES = 100_000;
// The runtime gives no more random bytes at once.
const RANDOM_BYTES = 64 * 1024;
const mail = Buffer.concat(
  Array.from({ length: (17 * MIB) / RANDOM_BYTES }, () => randomBytes(RANDOM_BYTES)),
);

const storage = r2Storage(MAIL, "https://mail.example");

function* piecesOf(content: Buffer, until = content.byteLength): Generator<Buffer> {
  for (let at = 0; at < until; at += PIECE_BYTES) {
    yield content.subarray(at, Math.min(at + PIECE_BYTES, until));
  }
  if (until < content.byteLength) throw new Error("the rest did not come");
}

const store = (messageId: string, content: Buffer | Readable, into = storage) =>
  into.storeMessageBody({
    accountConfigId: "config",
    accountId: "account",
    messageId,
    content,
  });

it.each([
  ["nothing", 0],
  ["less than one part", 1_000_000],
  ["exactly one part", 8 * MIB],
  ["exactly two parts", 16 * MIB],
  ["more than two parts", 17 * MIB],
])("stores a stream of %s as it stores the whole", async (_name, size) => {
  const content = mail.subarray(0, size);
  const whole = await store("whole", content);

  const ref = await store("streamed", Readable.from(piecesOf(content)));

  expect({ ...ref, uri: "", storageKey: "" }).toEqual({ ...whole, uri: "", storageKey: "" });
  expect((await buffer(await storage.retrieveStream(ref.uri))).equals(content)).toBe(true);
});

it("keeps nothing of a mail that breaks off, and the next try ends right", async () => {
  const uploads: R2MultipartUpload[] = [];
  const bucket = new Proxy(MAIL, {
    get: (target, name) => {
      if (name === "createMultipartUpload") {
        return async (key: string) => {
          const upload = await target.createMultipartUpload(key);
          uploads.push(upload);
          return upload;
        };
      }
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const watched = r2Storage(bucket, "https://mail.example");
  const cutOff = Readable.from(piecesOf(mail, 12 * MIB));

  await expect(store("cut-off", cutOff, watched)).rejects.toThrow("the rest did not come");

  const [upload] = uploads;
  if (!upload) throw new Error("the first part went up");
  expect(await storage.retrieveMessageBody("config", "account", "cut-off")).toBe(null);
  await expect(
    MAIL.resumeMultipartUpload(upload.key, upload.uploadId).uploadPart(1, "x"),
  ).rejects.toThrow();

  const again = await store("cut-off", Readable.from(piecesOf(mail)), watched);
  expect((await storage.retrieve(again.uri)).equals(mail)).toBe(true);
  await storage.delete(again.uri);
  await expect(storage.retrieveStream(again.uri)).rejects.toMatchObject({ name: "NoSuchKey" });
});

it.each([
  ["in one go", 1_000_000],
  ["in parts", 17 * MIB],
])("stores the archive of an export %s, as a zip, and reads it back", async (name, size) => {
  const archive = mail.subarray(0, size);

  const key = await storage.storeExportArchiveStream(
    "config",
    name,
    Readable.from(piecesOf(archive)),
  );

  const stored = await MAIL.get(key);
  if (stored === null) throw new Error("the archive is stored");
  expect(stored.httpMetadata?.contentType).toBe("application/zip");
  await stored.body.cancel();
  const readBack = await storage.retrieveExportArchiveStream("config", name);
  expect((await buffer(readBack)).equals(archive)).toBe(true);

  await storage.deleteExportArchive("config", name);
  await expect(storage.retrieveExportArchiveStream("config", name)).rejects.toMatchObject({
    name: "NoSuchKey",
  });
});
