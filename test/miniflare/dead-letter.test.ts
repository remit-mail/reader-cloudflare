import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { envelopeOf } from "../../src/queue/routing";

const env = testEnv as unknown as Env;

const deadLetter = async (attempts: number) => {
  const batch = createMessageBatch("test-dlq", [
    {
      id: "a-rename",
      timestamp: new Date(),
      attempts,
      body: envelopeOf(
        { tenantId: "tenant", correlationId: "dead-letter" },
        {
          type: "MAILBOX_RENAME",
          eventId: "event",
          timestamp: 0,
          accountId: "account",
          mailboxId: "mailbox",
        },
      ),
    },
  ]);
  const [message] = batch.messages;
  if (message === undefined) throw new Error("the batch is empty");
  // The queue result of the test pool leaves the delay out.
  const retry = vi.spyOn(message, "retry");
  await worker.queue(batch, env);
  const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
  return { acked: explicitAcks.length === 1, retries: retry.mock.calls };
};

const retriedAfter = (delaySeconds: number) => ({ acked: false, retries: [[{ delaySeconds }]] });

it("waits before the next try while no dead letter can be parked", async () => {
  await env.DB.exec(
    "CREATE TRIGGER no_parking BEFORE INSERT ON dead_letter BEGIN SELECT RAISE(ABORT, 'no parking'); END",
  );
  const park = () => env.DB.exec("DROP TRIGGER IF EXISTS no_parking");
  onTestFinished(async () => void (await park()));

  expect(await deadLetter(1)).toEqual(retriedAfter(10));
  expect(await deadLetter(3)).toEqual(retriedAfter(1000));
  await park();
  expect(await deadLetter(4)).toEqual({ acked: true, retries: [] });
});
