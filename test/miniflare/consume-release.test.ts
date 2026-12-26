import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { mailContract } from "../../src/commit";
import {
  envelopeOf,
  type JobFamily,
  type ReaderEvent,
  retryOptionsOf,
} from "../../src/queue/routing";
import { nearTenantSync, tenantSync } from "../../src/stubs";

// Each event is on a queue that does not serve it, so a delivery that is let in
// fails as unserved and never reaches a mail server.
const unserved = { outcome: "Retried", error: expect.stringContaining("has no consumer for") };

// During a release that brings the old mail job code back, this object can still run the code of now.
// Another refusal would send a body job to the dead letters within a second.
it.each<JobFamily>(["sync", "body", "mutation"])(
  "sends a %s job of an app Worker of another release back until it runs that release too",
  async (family) => {
    const report = await env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("consume-release")).consume(
      family,
      envelopeOf({ tenantId: "tenant", correlationId: "test" }, {
        type: "AccountExport",
      } as ReaderEvent),
      1,
    );

    expect(report).toMatchObject({ outcome: "Retried", errorKind: "otherRelease" });
    expect(retryOptionsOf(family, 1, "otherRelease")).toEqual({ delaySeconds: 300 });
  },
);

it("the sync object refuses a job of a Worker with another contract", async () => {
  const run = (contract: string) =>
    env.TENANT_SYNC.get(env.TENANT_SYNC.idFromName("consume-release")).run(
      "sync",
      envelopeOf({ tenantId: "tenant", correlationId: "test" }, {
        type: "AccountExport",
      } as ReaderEvent),
      1,
      contract,
    );

  expect(await run("another contract")).toMatchObject({
    outcome: "Retried",
    errorKind: "otherRelease",
    mailCalls: 0,
  });
  expect(await run(mailContract)).toMatchObject(unserved);
});

it("the first sync object hands a job on and does no mail work itself", async () => {
  const composed = (stub: ReturnType<typeof tenantSync>) =>
    runInDurableObject(stub, (object) => Reflect.get(object, "composed") !== null);
  const event = { type: "AccountExport" } as ReaderEvent;
  const job = envelopeOf({ tenantId: "door", correlationId: "test" }, event);

  expect(await tenantSync(env, "door").run("sync", job, 1, mailContract)).toMatchObject(unserved);

  expect(await composed(nearTenantSync(env, "door"))).toBe(true);
  expect(await composed(tenantSync(env, "door"))).toBe(false);
});
