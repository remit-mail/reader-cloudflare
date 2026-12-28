import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { ProcessContext } from "@remit/imap-worker/process";
import type { FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect } from "vitest";
import { tenantSecrets } from "../../src/crypto/envelope";
import type { SyncEnv } from "../../src/env";
import type { QueueEnvelope } from "../../src/queue/routing";
import { nearTenantSync } from "../../src/stubs";
import type { TenantSync } from "../../src/sync/tenant-sync";
import { personWith } from "./person";
import { accountIn } from "./tenant-mail";

const env = testEnv as unknown as SyncEnv;
// The test binds the plain text that the Secrets Store holds elsewhere.
const secretEnv = { ...env, MASTER_KEY: { get: async () => String(env.MASTER_KEY) } };

/** Someone with an account on `server`, whose mail jobs run against it. */
export const personOn = async (tenantId: string, server: FakeImapServer) => {
  const person = await personWith(tenantId);
  // The first request makes the person's own row, which the folders hang off.
  expect((await person.api("GET", "/config")).status).toBe(200);
  const passwordHash = JSON.stringify(await tenantSecrets(secretEnv, tenantId).encrypt("secret"));
  const accountId = await person.inObject(async ({ mail }) => {
    const id = await accountIn(mail, person.accountConfigId);
    await mail.account.update(id, { passwordHash });
    return id;
  });
  const queue = { send: async (job: QueueEnvelope) => void person.jobs.push(job) };
  /** Starts the object that runs the mail jobs, and gives what its jobs run with. */
  const startSync = async (): Promise<ProcessContext> => {
    const near = nearTenantSync(env, tenantId);
    return runInDurableObject(near, async (object: TenantSync) => {
      const { env: own, compose } = object as unknown as {
        env: object;
        compose(tenantId: string): Promise<{ process: ProcessContext }>;
      };
      Object.assign(own, { SYNC: queue, BODY_QUEUE: queue, MUTATION_QUEUE: queue });
      const { process } = await compose.call(object, tenantId);
      return Object.assign(process, {
        pool: {
          borrow: () => ({
            getConnection: async () => server.connection(),
            release: async () => {},
          }),
        },
      });
    });
  };
  const stopSync = () =>
    runInDurableObject(nearTenantSync(env, tenantId), (_, state) => state.abort()).catch(() => {});
  await startSync();
  const jobOf = (type: QueueEnvelope["event"]["type"]) =>
    person.jobs.find(({ event }) => event.type === type) as QueueEnvelope;
  return { ...person, accountId, jobOf, startSync, stopSync };
};
