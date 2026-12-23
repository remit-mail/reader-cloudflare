import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { UserIdentity } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { Env } from "../../src/env";
import type { TenantMail } from "../../src/mail/tenant-mail";
import type { QueueEnvelope } from "../../src/queue/routing";
import { storesOf, type TenantStores } from "./tenant-mail";

const env = testEnv as unknown as Env;

/** A signed-in person whose queued jobs are kept here until a test runs them. */
export const personWith = async (tenantId: string) => {
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  const accountConfigId = deriveAccountConfigId(tenantId);
  const identity: UserIdentity = {
    kind: "user",
    accountConfigId,
    sub: tenantId,
    email: `${tenantId}@remit.test`,
  };
  const jobs: QueueEnvelope[] = [];
  const queue = {
    send: async (job: QueueEnvelope) => void jobs.push(job),
    sendBatch: async (batch: { body: QueueEnvelope }[]) =>
      void jobs.push(...batch.map(({ body }) => body)),
  };

  const inObject = <T>(
    run: (stores: TenantStores, state: DurableObjectState) => Promise<T>,
  ): Promise<T> =>
    runInDurableObject(stub, (object: TenantMail, state) => run(storesOf(object), state));

  await runInDurableObject(stub, (object: TenantMail) => {
    Object.assign((object as unknown as { env: object }).env, {
      SYNC: queue,
      BODY_QUEUE: queue,
      MUTATION_QUEUE: queue,
      SMTP_QUEUE: queue,
      FANOUT_QUEUE: queue,
    });
  });

  return {
    accountConfigId,
    jobs,
    inObject,
    api: (method: string, path: string, body?: unknown): Promise<Response> =>
      stub.api(
        new Request(`http://localhost/api${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        identity,
        false,
        tenantId,
        "test",
        "Host",
      ),
  };
};
