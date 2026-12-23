import { env as testEnv } from "cloudflare:workers";
import { Readable } from "node:stream";
import { buildExportArchiveKey } from "@remit/storage-service";
import { expect, it } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import { r2Storage, removingOwnArchive } from "../../src/api/storage";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const ORIGIN = "http://localhost";
const env = {
  ...(testEnv as unknown as Env),
  ACCESS_DEV_IDENTITY: "export@remit.test",
  OPERATOR_EMAILS: "",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const exportOf = async (exportId: string) => {
  const verified = await verifyAccessIdentity(new Request(ORIGIN), env);
  if (!verified.ok) throw new Error(verified.reason);
  const { accountConfigId } = verified.identity;
  return {
    /** One delivery of the job, with the storage it gets. */
    delivery: () => {
      const storage = removingOwnArchive(r2Storage(env.MAIL, ORIGIN));
      return {
        store: (archive: Readable) =>
          storage.storeExportArchiveStream(accountConfigId, exportId, archive),
        remove: () => storage.deleteExportArchive(accountConfigId, exportId),
      };
    },
    download: async () => {
      const key = buildExportArchiveKey(accountConfigId, exportId);
      const response = await worker.fetch(new Request(`${ORIGIN}/${key}`), env);
      const body = Buffer.from(await response.arrayBuffer()).toString();
      return { status: response.status, body };
    },
  };
};

it("keeps a finished copy when the upload of a second delivery breaks off", async () => {
  const copy = await exportOf("delivered-twice");
  await copy.delivery().store(Readable.from([Buffer.from("finished copy")]));

  const second = copy.delivery();
  const broken = Readable.from(
    (async function* () {
      yield Buffer.from("half a copy");
      throw new Error("a mail cannot be read");
    })(),
  );
  await expect(second.store(broken)).rejects.toThrow("a mail cannot be read");
  await second.remove();

  expect(await copy.download()).toEqual({ status: 200, body: "finished copy" });
});

it("removes a copy that was finished while its account was erased", async () => {
  const copy = await exportOf("erased-meanwhile");
  const only = copy.delivery();
  await only.store(Readable.from([Buffer.from("finished copy")]));
  expect(await copy.download()).toMatchObject({ status: 200 });

  await only.remove();

  expect(await copy.download()).toMatchObject({ status: 404 });
});
