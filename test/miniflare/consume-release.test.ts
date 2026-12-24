import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { commit } from "../../src/commit";
import {
  envelopeOf,
  type JobFamily,
  type QueueFamily,
  type ReaderEvent,
} from "../../src/queue/routing";

const deliver = (family: QueueFamily, event: Partial<ReaderEvent>, release: string) =>
  env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("consume-release")).consume(
    family,
    envelopeOf({ tenantId: "tenant", correlationId: "test" }, event as ReaderEvent),
    1,
    release,
  );

// Each event is on a queue that does not serve it, so a delivery that is let in
// fails as unserved and never reaches a mail server.
const unserved = { outcome: "Retried", error: expect.stringContaining("has no consumer for") };

it.each<JobFamily>(["sync", "body", "mutation"])(
  "refuses a %s job of another release",
  async (family) => {
    const event = { type: "AccountExport" } as const;

    expect(await deliver(family, event, "another release")).toMatchObject({
      outcome: "Retried",
      errorKind: "otherRelease",
    });
    expect(await deliver(family, event, commit)).toMatchObject(unserved);
  },
);

it.each<QueueFamily>(["fanout", "smtp"])("takes a %s job of another release", async (family) => {
  expect(await deliver(family, { type: "SYNC_MAILBOXES" }, "another release")).toMatchObject(
    unserved,
  );
});
