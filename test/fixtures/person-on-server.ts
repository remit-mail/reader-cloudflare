import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { ProcessContext } from "@remit/imap-worker/process";
import type { IImapConnection } from "@remit/mailbox-service";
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
export const personOn = async (
  tenantId: string,
  server: FakeImapServer,
  connect: () => IImapConnection = () => server.connection(),
) => {
  const person = await personWith(tenantId);
  // The first request makes the person's own row, which the folders hang off.
  expect((await person.api("GET", "/config")).status).toBe(200);
  const passwordHash = JSON.stringify(await tenantSecrets(secretEnv, tenantId).encrypt("secret"));
  const accountId = await person.inObject(async ({ mail }) => {
    const id = await accountIn(mail, person.accountConfigId);
    await mail.account.update(id, { passwordHash });
    return id;
  });
  await runInDurableObject(nearTenantSync(env, tenantId), async (object: TenantSync) => {
    const { process } = await (
      object as unknown as { compose(tenantId: string): Promise<{ process: ProcessContext }> }
    ).compose(tenantId);
    Object.assign((object as unknown as { env: object }).env, person.queues);
    Object.assign(process, {
      pool: {
        borrow: () => ({
          getConnection: async () => connect(),
          release: async () => {},
        }),
      },
    });
  });
  const jobOf = (type: QueueEnvelope["event"]["type"]) =>
    person.jobs.find(({ event }) => event.type === type) as QueueEnvelope;
  return { ...person, accountId, jobOf };
};
