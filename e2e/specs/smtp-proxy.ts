import { z } from "zod";
import { tenantRequest } from "./tenant";

const requiredPort = (name: string): number => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set; run \`npm run e2e\``);
  return Number(value);
};

export const proxied = { host: "127.0.0.1", port: requiredPort("E2E_FAULT_SMTP_PORT") };
const control = `http://127.0.0.1:${requiredPort("E2E_FAULT_SMTP_CONTROL_PORT")}`;

const proxyStateSchema = z.object({
  connections: z.number(),
  cuts: z.number(),
  dataEnds: z.number(),
  armed: z.boolean(),
  held: z.boolean(),
});
type ProxyState = z.infer<typeof proxyStateSchema>;

export const proxy = async (method: string, path: string): Promise<ProxyState> => {
  const response = await fetch(`${control}${path}`, { method });
  if (!response.ok) throw new Error(`${method} ${path} failed: ${response.status}`);
  return proxyStateSchema.parse(await response.json());
};

const outboxRowSchema = z.object({ status: z.string(), lastError: z.string().optional() });

interface Outcome {
  readonly status: string;
  readonly lastError?: string;
}

export const outcomeOf = async (identity: string, outboxMessageId: string): Promise<Outcome> => {
  const response = await tenantRequest(identity)("GET", `/outbox/${outboxMessageId}`);
  if (response.status === 404) return { status: "filed" };
  if (!response.ok) {
    throw new Error(`GET /outbox/${outboxMessageId} failed: ${response.status}`);
  }
  return outboxRowSchema.parse(await response.json());
};

export const IN_FLIGHT = new Set(["queued", "sending", "sent"]);
