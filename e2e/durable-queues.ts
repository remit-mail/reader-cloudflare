// Miniflare keeps its queues in memory, so a restart of `wrangler dev` loses every
// message that waits. Cloudflare's queues lose none. In a run that asks for it, the
// Workers send the mail jobs here instead: each message is stored before the send
// answers, and goes to the Worker that consumes its queue in this run until that one acks it.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Fetcher as QueueConsumer } from "@cloudflare/workers-types/experimental";

interface Consumer {
  readonly worker: "AppWorker" | "SyncWorker" | "JobsWorker";
  readonly maxRetries: number;
}

interface QueuesEnv {
  readonly QUEUES: DurableObjectNamespace<DurableQueues>;
  readonly AppWorker: QueueConsumer;
  readonly SyncWorker: QueueConsumer;
  readonly JobsWorker: QueueConsumer;
  readonly DEAD_LETTERS: Queue<unknown>;
  readonly CONSUMERS: Readonly<Record<string, Consumer>>;
  readonly PAUSED_QUEUES_URL: string;
  readonly SILENT_QUEUE?: string;
}

interface Waiting extends Record<string, SqlStorageValue> {
  readonly id: number;
  readonly queue: string;
  readonly body: string;
  readonly sent_at: number;
  readonly attempts: number;
}

const LOOK_AGAIN_MS = 1_000;
const SILENT_MS = 3_600_000;

// The binding a Worker sends to, in the shape of a Queue.
export class DurableQueue extends WorkerEntrypoint<QueuesEnv, { readonly queue: string }> {
  send(body: unknown, options?: QueueSendOptions): Promise<void> {
    return this.sendBatch([{ body }], options);
  }

  async sendBatch(
    messages: { readonly body: unknown }[],
    { delaySeconds = 0 }: QueueSendOptions = {},
  ): Promise<void> {
    const { queue } = this.ctx.props;
    if (queue === this.env.SILENT_QUEUE) {
      console.log(`durable queue: ${queue} does not answer`);
      // The runtime cancels a call that waits for nothing, so this one waits for a timer.
      await scheduler.wait(SILENT_MS);
      throw new Error(`${queue} stayed silent for longer than any spec runs`);
    }
    const { QUEUES } = this.env;
    await QUEUES.get(QUEUES.idFromName("queues")).store(
      queue,
      messages.map(({ body }) => JSON.stringify(body)),
      delaySeconds * 1_000,
    );
  }
}

export class DurableQueues extends DurableObject<QueuesEnv> {
  private readonly delivering = new Set<string>();

  constructor(ctx: DurableObjectState, env: QueuesEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS message (id INTEGER PRIMARY KEY, queue TEXT, body TEXT, sent_at INTEGER, attempts INTEGER, due_at INTEGER)",
    );
  }

  async store(queue: string, bodies: string[], delayMs: number): Promise<void> {
    const now = Date.now();
    for (const body of bodies) {
      this.ctx.storage.sql.exec(
        "INSERT INTO message (queue, body, sent_at, attempts, due_at) VALUES (?, ?, ?, 0, ?)",
        queue,
        body,
        now,
        now + delayMs,
      );
    }
    await this.ctx.storage.setAlarm(now);
  }

  // The alarm outlives a restart, so a stored message always has a next look.
  override async alarm(): Promise<void> {
    const queues = this.ctx.storage.sql
      .exec<{ queue: string }>("SELECT DISTINCT queue FROM message")
      .toArray();
    if (queues.length === 0) return;
    await this.ctx.storage.setAlarm(Date.now() + LOOK_AGAIN_MS);
    for (const { queue } of queues) this.ctx.waitUntil(this.deliver(queue));
  }

  private async next(queue: string): Promise<Waiting | undefined> {
    const paused = await (await fetch(this.env.PAUSED_QUEUES_URL)).json<string[]>();
    if (paused.includes(queue)) return undefined;
    return this.ctx.storage.sql
      .exec<Waiting>(
        "SELECT * FROM message WHERE queue = ? AND due_at <= ? ORDER BY due_at, id LIMIT 1",
        queue,
        Date.now(),
      )
      .toArray()[0];
  }

  private async deliver(queue: string): Promise<void> {
    if (this.delivering.has(queue)) return;
    this.delivering.add(queue);
    for (
      let message = await this.next(queue);
      message !== undefined;
      message = await this.next(queue)
    ) {
      await this.deliverOne(message);
    }
    this.delivering.delete(queue);
  }

  private async deliverOne({ id, queue, body, sent_at, attempts }: Waiting): Promise<void> {
    const { sql } = this.ctx.storage;
    const consumer = this.env.CONSUMERS[queue];
    if (consumer === undefined) throw new Error(`no Worker consumes ${queue}`);
    const attempt = attempts + 1;
    sql.exec("UPDATE message SET attempts = ? WHERE id = ?", attempt, id);
    const content: unknown = JSON.parse(body);
    const result = await this.env[consumer.worker]
      .queue(queue, [
        { id: String(id), timestamp: new Date(sent_at), body: content, attempts: attempt },
      ])
      .catch((error: unknown) => {
        console.error("durable queue: delivery failed", queue, error);
        return undefined;
      });
    const retry = result?.retryMessages[0];
    if (result?.outcome === "ok" && retry === undefined && !result.retryBatch.retry) {
      sql.exec("DELETE FROM message WHERE id = ?", id);
      return;
    }
    if (attempt > consumer.maxRetries) {
      await this.env.DEAD_LETTERS.send(content);
      sql.exec("DELETE FROM message WHERE id = ?", id);
      return;
    }
    const dueAt = Date.now() + (retry?.delaySeconds ?? 0) * 1_000;
    sql.exec("UPDATE message SET due_at = ? WHERE id = ?", dueAt, id);
  }
}

export default {};
