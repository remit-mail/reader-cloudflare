// `wrangler dev` puts a proxy that knows no queues in front of a Worker with assets.
// Under a name of its own the queue handler answers e2e/durable-queues.ts directly.
import app from "../src/index";

export * from "../src/index";
export default app;
export const QueueConsumer = app;
