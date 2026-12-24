import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { ContentEncoding, StorageType } from "@remit/domain-enums";
import {
  type BodyPartWithin,
  buildBodyPartKey,
  buildDeduplicatedKey,
  buildExportArchiveKey,
  buildMessageBodyKey,
  buildOutboxAttachmentKey,
  buildOutboxAttachmentPrefix,
  buildParsedBodyKey,
  buildStorageUri,
  computeChecksum,
  type ParsedBody,
  parseStorageUri,
  type StorageReference,
  type StorageService,
  UPLOAD_ROUTE_PREFIX,
} from "@remit/storage-service";
import { z } from "zod";
import { CONTENT_PREFIX } from "../content/route";

const STORAGE_URI_BUCKET_LABEL = "reader-cloudflare-mail";
const PART_BYTES = 8 * 1024 * 1024;
const FIRST_PART_BYTES = 64 * 1024;
const READ_BYTES = 64 * 1024;
const R2_DELETE_BATCH_SIZE = 1000;

// reader tells a missing object from any other storage failure by this name.
class NoSuchKeyError extends Error {
  constructor(key: string) {
    super(`object ${key} not found in ${STORAGE_URI_BUCKET_LABEL}`);
    this.name = "NoSuchKey";
  }
}

type StoredContent = Pick<StorageReference, "sizeBytes" | "checksumSha256">;

/** The storage as the server packages use it, and what their next version asks for. */
type R2Storage = StorageService & {
  retrieveStream: (uri: string) => Promise<Readable>;
  retrieveOutboxAttachmentStream: (
    ...file: Parameters<StorageService["retrieveOutboxAttachment"]>
  ) => Promise<Readable | null>;
};

type SizedStream = { stream: Readable; sizeBytes: number };

const parsedBodySchema = z.object({
  text: z.string().nullable(),
  html: z.string().nullable(),
  attachments: z.array(
    z.object({
      filename: z.string().nullable(),
      contentType: z.string(),
      contentDisposition: z.string().nullable(),
      contentId: z.string().nullable(),
      size: z.number(),
    }),
  ),
});

// R2 stores a stream only when its length is known up front, which that of a mail
// or a zip on its way is not. Up to one part is stored whole, anything larger as a
// multipart upload, which shows under the key only once all of it is there.
const storeStream = async (
  bucket: R2Bucket,
  key: string,
  body: Readable,
  options: R2MultipartOptions,
): Promise<StoredContent> => {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let part = new Uint8Array(FIRST_PART_BYTES);
  let filled = 0;
  let upload: R2MultipartUpload | undefined;
  const parts: R2UploadedPart[] = [];
  const uploadPart = async (): Promise<R2MultipartUpload> => {
    upload ??= await bucket.createMultipartUpload(key, options);
    parts.push(await upload.uploadPart(parts.length + 1, part.subarray(0, filled)));
    filled = 0;
    return upload;
  };
  try {
    for await (const chunk of body) {
      hash.update(chunk);
      sizeBytes += chunk.byteLength;
      for (let offset = 0; offset < chunk.byteLength; ) {
        if (filled === PART_BYTES) await uploadPart();
        if (filled === part.byteLength) {
          const larger = new Uint8Array(part.byteLength * 2);
          larger.set(part);
          part = larger;
        }
        const piece = chunk.subarray(offset, offset + part.byteLength - filled);
        part.set(piece, filled);
        filled += piece.byteLength;
        offset += piece.byteLength;
      }
    }
    if (upload) await (await uploadPart()).complete(parts);
    else await bucket.put(key, part.subarray(0, filled), options);
  } catch (error) {
    // What cannot be aborted now, the bucket's lifecycle rule aborts later.
    await upload?.abort().catch(() => undefined);
    throw error;
  }
  return { sizeBytes, checksumSha256: hash.digest("hex") };
};

// One put, because only that keeps a file that is there already. Nothing is stored
// when the stream fails, or ends at another length than it came with.
const storeSizedStream = async (
  bucket: R2Bucket,
  key: string,
  { stream, sizeBytes }: SizedStream,
  options: R2PutOptions,
): Promise<StoredContent> => {
  const hash = createHash("sha256");
  const { readable, writable } = new FixedLengthStream(sizeBytes);
  const writer = writable.getWriter();
  const write = async (): Promise<void> => {
    for await (const chunk of stream) {
      hash.update(chunk);
      await writer.write(chunk);
    }
    await writer.close();
  };
  // The put fails with the stream, so its answer is the only one to wait for.
  write().catch((error: unknown) => writer.abort(error).catch(() => undefined));
  await bucket.put(key, readable, options);
  return { sizeBytes, checksumSha256: hash.digest("hex") };
};

// Asked for no size, the runtime hands over 4 KB at a time: thousands of pieces for one file.
const inLargerPieces = (body: ReadableStream): ReadableStream<Uint8Array> => {
  const reader = body.getReader({ mode: "byob" });
  return new ReadableStream(
    {
      pull: async (controller) => {
        const { done, value } = await reader.readAtLeast(READ_BYTES, new Uint8Array(READ_BYTES));
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
};

const listKeys = async (bucket: R2Bucket, prefix: string): Promise<R2Object[]> => {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return objects;
};

const listFolders = async (bucket: R2Bucket, prefix: string): Promise<string[]> => {
  const folders: string[] = [];
  let cursor: string | undefined;
  do {
    const options = { prefix, delimiter: "/" };
    const page = await bucket.list(cursor === undefined ? options : { ...options, cursor });
    folders.push(...page.delimitedPrefixes);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return folders;
};

export const r2Storage = (bucket: R2Bucket, origin: string): R2Storage => {
  const referenceOf = (key: string, stored: StoredContent): StorageReference => ({
    uri: buildStorageUri(StorageType.S3, STORAGE_URI_BUCKET_LABEL, key),
    storageType: StorageType.S3,
    storageLocation: STORAGE_URI_BUCKET_LABEL,
    storageKey: key,
    contentEncoding: ContentEncoding.None,
    ...stored,
  });

  const put = async (
    key: string,
    content: Buffer,
    options: R2PutOptions = {},
  ): Promise<StorageReference> => {
    await bucket.put(key, content, options);
    return referenceOf(key, {
      sizeBytes: content.byteLength,
      checksumSha256: computeChecksum(content),
    });
  };

  const putMail = async (
    key: string,
    content: Buffer | Readable,
    options: R2MultipartOptions = {},
  ): Promise<StorageReference> =>
    content instanceof Uint8Array
      ? put(key, content, options)
      : referenceOf(key, await storeStream(bucket, key, content, options));

  const putFile = async (
    key: string,
    content: Buffer | SizedStream,
    options: R2PutOptions,
  ): Promise<StorageReference> =>
    content instanceof Uint8Array
      ? put(key, content, options)
      : referenceOf(key, await storeSizedStream(bucket, key, content, options));

  const readWithin = async (key: string, maxBytes: number): Promise<BodyPartWithin> => {
    const object = await bucket.get(key);
    if (object === null) return { state: "Missing" };
    if (object.size > maxBytes) {
      await object.body.cancel();
      return { state: "TooLarge" };
    }
    return { state: "Stored", content: Buffer.from(await object.arrayBuffer()) };
  };

  const read = async (key: string): Promise<Buffer | null> => {
    const stored = await readWithin(key, Number.POSITIVE_INFINITY);
    return stored.state === "Stored" ? stored.content : null;
  };

  // Reads as fast as the caller takes it, and closes the object when the caller stops.
  const readStream = async (key: string): Promise<Readable | null> => {
    const object = await bucket.get(key);
    return object === null ? null : Readable.fromWeb(inLargerPieces(object.body));
  };

  const readExisting = async (key: string): Promise<Buffer> => {
    const content = await read(key);
    if (content === null) throw new NoSuchKeyError(key);
    return content;
  };

  const deletePrefix = async (keyPrefix: string): Promise<void> => {
    let cursor: string | undefined;
    do {
      const page = await bucket.list(
        cursor === undefined ? { prefix: keyPrefix } : { prefix: keyPrefix, cursor },
      );
      if (page.objects.length > 0) await bucket.delete(page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
  };

  const deleteKeys = async (keys: readonly string[]): Promise<void> => {
    for (let start = 0; start < keys.length; start += R2_DELETE_BATCH_SIZE) {
      await bucket.delete(keys.slice(start, start + R2_DELETE_BATCH_SIZE));
    }
  };

  return {
    storeMessageBody: ({ accountConfigId, accountId, messageId, content }) =>
      putMail(buildMessageBodyKey(accountConfigId, accountId, messageId), content),
    storeBodyPart: ({ accountConfigId, accountId, messageId, partPath, content, contentType }) =>
      putMail(
        buildBodyPartKey(accountConfigId, accountId, messageId, partPath),
        content,
        contentType === undefined ? {} : { httpMetadata: { contentType } },
      ),
    bodyPartExists: async (accountConfigId, accountId, messageId, partPath) =>
      (await bucket.head(buildBodyPartKey(accountConfigId, accountId, messageId, partPath))) !==
      null,
    retrieveBodyPart: (accountConfigId, accountId, messageId, partPath) =>
      read(buildBodyPartKey(accountConfigId, accountId, messageId, partPath)),
    retrieveBodyPartWithin: (accountConfigId, accountId, messageId, partPath, maxBytes) =>
      readWithin(buildBodyPartKey(accountConfigId, accountId, messageId, partPath), maxBytes),
    retrieveBodyPartStream: (accountConfigId, accountId, messageId, partPath) =>
      readStream(buildBodyPartKey(accountConfigId, accountId, messageId, partPath)),
    // A file copied from a mail has the same id each time. The first one stays, with the
    // time it was stored, because an undo of a restore may need a file from before it.
    storeOutboxAttachment: ({
      accountConfigId,
      accountId,
      outboxMessageId,
      outboxAttachmentId,
      content,
    }) =>
      putFile(
        buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId),
        content,
        { onlyIf: new Headers({ "if-none-match": "*" }) },
      ),
    listOutboxAttachments: async (accountConfigId, accountId, outboxMessageId) => {
      const prefix = buildOutboxAttachmentPrefix(accountConfigId, accountId, outboxMessageId);
      return (await listKeys(bucket, prefix)).map((object) => ({
        outboxAttachmentId: object.key.slice(prefix.length),
        key: object.key,
        sizeBytes: object.size,
      }));
    },
    deleteOutboxAttachments: (accountConfigId, accountId, outboxMessageId) =>
      deletePrefix(buildOutboxAttachmentPrefix(accountConfigId, accountId, outboxMessageId)),
    deletePrefix,
    deleteKeys,
    listOutboxDraftsWithAttachments: async (accountConfigId, accountId) => {
      const prefix = `accounts/${accountConfigId}/${accountId}/outbox/`;
      return (await listFolders(bucket, prefix)).map((folder) =>
        folder.slice(prefix.length).replace(/\/$/, ""),
      );
    },
    deleteOutboxAttachment: (accountConfigId, accountId, outboxMessageId, outboxAttachmentId) =>
      bucket.delete(
        buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId),
      ),
    statOutboxAttachment: async (
      accountConfigId,
      accountId,
      outboxMessageId,
      outboxAttachmentId,
    ) => {
      const head = await bucket.head(
        buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId),
      );
      return head === null ? null : { sizeBytes: head.size };
    },
    retrieveOutboxAttachment: (accountConfigId, accountId, outboxMessageId, outboxAttachmentId) =>
      read(
        buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId),
      ),
    retrieveOutboxAttachmentStream: (
      accountConfigId,
      accountId,
      outboxMessageId,
      outboxAttachmentId,
    ) =>
      readStream(
        buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId),
      ),
    createOutboxAttachmentUploadUrl: async ({
      accountConfigId,
      accountId,
      outboxMessageId,
      outboxAttachmentId,
    }) => ({
      uploadUrl: `${origin}${UPLOAD_ROUTE_PREFIX}${buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId)}`,
    }),
    storeDeduplicated: ({ accountConfigId, accountId, content }) =>
      put(buildDeduplicatedKey(accountConfigId, accountId, computeChecksum(content)), content),
    storeParsedBody: ({ accountConfigId, accountId, messageId, parsed }) =>
      put(
        buildParsedBodyKey(accountConfigId, accountId, messageId),
        Buffer.from(JSON.stringify(parsed), "utf8"),
      ),
    retrieveParsedBody: async (
      accountConfigId,
      accountId,
      messageId,
    ): Promise<ParsedBody | null> => {
      const content = await read(buildParsedBodyKey(accountConfigId, accountId, messageId));
      if (content === null) return null;
      return parsedBodySchema.parse(JSON.parse(content.toString("utf8")));
    },
    retrieveMessageBody: (accountConfigId, accountId, messageId) =>
      read(buildMessageBodyKey(accountConfigId, accountId, messageId)),
    retrieveMessageBodyStream: (accountConfigId, accountId, messageId) =>
      readStream(buildMessageBodyKey(accountConfigId, accountId, messageId)),
    retrieve: (uri) => readExisting(parseStorageUri(uri).storageKey),
    retrieveStream: async (uri) => {
      const key = parseStorageUri(uri).storageKey;
      const stream = await readStream(key);
      if (stream === null) throw new NoSuchKeyError(key);
      return stream;
    },
    exists: async (uri) => (await bucket.head(parseStorageUri(uri).storageKey)) !== null,
    delete: (uri) => bucket.delete(parseStorageUri(uri).storageKey),
    storeExportArchiveStream: async (accountConfigId, archiveId, body) => {
      const key = buildExportArchiveKey(accountConfigId, archiveId);
      await storeStream(bucket, key, body, { httpMetadata: { contentType: "application/zip" } });
      return key;
    },
    deleteExportArchive: (accountConfigId, archiveId) =>
      bucket.delete(buildExportArchiveKey(accountConfigId, archiveId)),
    getPresignedDownloadUrl: async (key) =>
      `${origin}${key.startsWith("exports/") ? "/" : CONTENT_PREFIX}${key}`,
  };
};
