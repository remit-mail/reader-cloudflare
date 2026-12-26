import { env as testEnv } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { r2Storage } from "../../src/api/storage";
import type { Env } from "../../src/env";

const { MAIL } = testEnv as unknown as Env;
const PIECE_BYTES = 64 * 1024;
const PIECES = 200;
const PART = ["config", "account", "message", "1"] as const;

it("streams a stored part, and says when there is none", async () => {
  const [accountConfigId, accountId, messageId, partPath] = PART;
  const storage = r2Storage(MAIL, "https://mail.example");
  const content = Buffer.alloc(3_000_000, "é<img>");
  await storage.storeBodyPart({ accountConfigId, accountId, messageId, partPath, content });

  const stream = await storage.retrieveBodyPartStream(...PART);
  if (stream === null) throw new Error("the part is stored");
  let pieces = 0;
  const read = await buffer(
    (async function* () {
      for await (const piece of stream) {
        expect(Buffer.isBuffer(piece)).toBe(true);
        pieces += 1;
        yield piece;
      }
    })(),
  );

  expect(read.equals(content)).toBe(true);
  expect(pieces).toBeGreaterThan(1);
  expect(pieces).toBeLessThanOrEqual(Math.ceil(content.byteLength / PIECE_BYTES));
  expect(await storage.retrieveBodyPartStream(accountConfigId, accountId, messageId, "2")).toBe(
    null,
  );
});

it("reads no further than its caller, and closes the object when the caller stops", async () => {
  let given = 0;
  let closed = false;
  const body = new ReadableStream({
    type: "bytes",
    pull: (controller) => {
      given += 1;
      if (given === PIECES) return controller.close();
      controller.enqueue(new Uint8Array(PIECE_BYTES));
    },
    cancel: () => {
      closed = true;
    },
  });
  const bucket = { get: async () => ({ body }) } as unknown as R2Bucket;

  const stream = await r2Storage(bucket, "https://mail.example").retrieveBodyPartStream(...PART);
  if (stream === null) throw new Error("the part is stored");
  for await (const _piece of stream) break;

  await expect.poll(() => closed).toBe(true);
  expect(given).toBeLessThan(10);
});
