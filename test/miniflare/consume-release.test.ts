import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { mailContract } from "../../src/commit";
import {
  envelopeOf,
  type JobFamily,
  type QueueFamily,
  type ReaderEvent,
} from "../../src/queue/routing";

const deliver = (family: QueueFamily, event: Partial<ReaderEvent>, contract: string) =>
  env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("consume-release")).consume(
    family,
    envelopeOf({ tenantId: "tenant", correlationId: "test" }, event as ReaderEvent),
    1,
    contract,
  );

// Each event is on a queue that does not serve it, so a delivery that is let in
// fails as unserved and never reaches a mail server.
const unserved = { outcome: "Retried", error: expect.stringContaining("has no consumer for") };

it.each<JobFamily>(["sync", "body", "mutation"])(
  "refuses a %s job of a release with another contract",
  async (family) => {
    const event = { type: "AccountExport" } as const;

    expect(await deliver(family, event, "another contract")).toMatchObject({
      outcome: "Retried",
      errorKind: "otherRelease",
    });
    expect(await deliver(family, event, mailContract)).toMatchObject(unserved);
  },
);

it.each<QueueFamily>(["fanout", "smtp"])(
  "takes a %s job of a release with another contract",
  async (family) => {
    expect(await deliver(family, { type: "SYNC_MAILBOXES" }, "another contract")).toMatchObject(
      unserved,
    );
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
