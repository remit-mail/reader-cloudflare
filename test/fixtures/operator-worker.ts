import type { Env, JobsEnv, SyncEnv } from "../../src/env";
import jobsWorker from "../../src/jobs/index";
import { TenantMail as ProductionTenantMail } from "../../src/mail/tenant-mail";
import { serveMcpMachine } from "../../src/mcp/route";
import { TenantSync as ProductionTenantSync } from "../../src/sync/tenant-sync";
import { withPointInTime } from "./point-in-time";

interface TestEnv {
  readonly DB: D1Database;
  readonly MASTER_KEY: string;
}

const workerEnv = (env: TestEnv): Env =>
  ({
    DB: env.DB,
    MASTER_KEY: { get: async () => env.MASTER_KEY },
  }) as Env;

const mcpEnvs = new WeakMap<TestEnv, Env>();

const mcpEnv = (env: TestEnv): Env => {
  const known = mcpEnvs.get(env);
  if (known !== undefined) return known;
  const created = {
    DB: env.DB,
    PUBLIC_ORIGIN: "http://example.test",
    MCP_AUTH_SECRET: { get: async () => "mcp-metadata-test-secret-of-at-least-32-chars" },
  } as unknown as Env;
  mcpEnvs.set(env, created);
  return created;
};

export { CalendarJob } from "../../src/jobs/index";

/** The production object, on the bindings a local Worker cannot declare. */
export class TenantMail extends ProductionTenantMail {
  constructor(ctx: DurableObjectState, env: TestEnv) {
    withPointInTime(ctx);
    super(ctx, {
      ...env,
      ...workerEnv(env),
      PUBLIC_ORIGIN: "http://localhost",
    } as unknown as Env);
  }
}

/** The production sync object, on the same bindings. */
export class TenantSync extends ProductionTenantSync {
  constructor(ctx: DurableObjectState, env: TestEnv) {
    super(ctx, {
      ...env,
      ...workerEnv(env),
      PUBLIC_ORIGIN: "http://localhost",
    } as unknown as SyncEnv);
  }
}

export default {
  fetch(request: Request, env: TestEnv, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).hostname === "jobs.internal") {
      return jobsWorker.fetch(request, { ...env, ...workerEnv(env) } as unknown as JobsEnv, ctx);
    }
    return serveMcpMachine(request, mcpEnv(env));
  },
} satisfies ExportedHandler<TestEnv>;
