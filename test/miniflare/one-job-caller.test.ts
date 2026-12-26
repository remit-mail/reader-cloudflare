import { env as testEnv } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { mailContract } from "../../src/commit";
import type { Env } from "../../src/env";
import { OtherReleaseError, PutBackError } from "../../src/error-kind";
import { askObject, mailCaller, newMailJob, runOverMail } from "../../src/mail-port/mail-call";
import { openMailStore } from "../../src/mail-port/mail-store";
import { restoreMail } from "../../src/mail-restore";
import { personWith } from "../fixtures/person";
import { remember } from "../fixtures/point-in-time";
import { accountIn, folderIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

/** One job with a caller of its own. */
const jobOf = (tenantId: string, contract = mailContract) => {
  const { call, restored } = mailCaller({
    stub: () => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)),
    tenantId,
    contract,
  });
  const { db } = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
  return {
    restored,
    rename: (name: string) => db.run(sql`update mailbox set full_path = ${name}`),
    run: (handle: () => Promise<void>) => runOverMail(newMailJob(), call, handle),
  };
};

const personWithFolder = async (tenantId: string) => {
  const { accountConfigId, inObject } = await personWith(tenantId);
  const point = await inObject(async ({ mail }, state) => {
    await folderIn(mail, await accountIn(mail, accountConfigId), "INBOX");
    return remember(state);
  });
  return {
    putBack: async () =>
      expect(await restoreMail(env, tenantId, point)).toMatchObject({ ok: true }),
    folder: () =>
      inObject(
        (_, { storage }) => storage.sql.exec("SELECT full_path FROM mailbox").one().full_path,
      ),
  };
};

it("fails a job that the mail was put back under, although its handler hid the refusals", async () => {
  const { putBack, folder } = await personWithFolder("one-job-restore");
  const job = jobOf("one-job-restore");
  const hidden = vi.fn();

  const ended = job.run(async () => {
    await job.rename("before");
    await putBack();
    await job.rename("after").catch(hidden);
    await job.rename("after").catch(hidden);
  });

  await expect(ended).rejects.toBeInstanceOf(PutBackError);
  expect(hidden).toHaveBeenCalledTimes(2);
  expect(await folder()).toBe("INBOX");

  const next = jobOf("one-job-restore");
  await next.run(async () => void (await next.rename("next")));
  expect(await folder()).toBe("next");
  expect(next.restored()).toBeDefined();
});

it("never starts a job whose release has another contract than the mail database", async () => {
  const { folder } = await personWithFolder("one-job-contract");
  const job = jobOf("one-job-contract", "another contract");
  const handle = vi.fn(async () => void (await job.rename("changed")));

  await expect(job.run(handle)).rejects.toBeInstanceOf(OtherReleaseError);

  expect(handle).not.toHaveBeenCalled();
  expect(await folder()).toBe("INBOX");
});

it("never empties a mail database that was put back, or for a job of another release", async () => {
  const tenantId = "one-job-wipe";
  const { putBack, folder } = await personWithFolder(tenantId);
  await putBack();
  const wipe = (caller: { contract: string; restore: string | null }) =>
    askObject(newMailJob(), () =>
      env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)).wipe({ tenantId, ...caller }),
    );

  await expect(wipe({ contract: mailContract, restore: null })).rejects.toThrow(PutBackError);
  await expect(wipe({ contract: "another contract", restore: null })).rejects.toThrow(
    OtherReleaseError,
  );

  expect(await folder()).toBe("INBOX");
});
