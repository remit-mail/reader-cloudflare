import type { MailEnv, SyncEnv } from "./env";

export const tenantMail = (env: MailEnv, tenantId: string) =>
  env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));

export const tenantSync = (env: SyncEnv, tenantId: string) =>
  env.TENANT_SYNC.get(env.TENANT_SYNC.idFromName(tenantId));
