import type { MailEnv, SyncEnv } from "./env";

export const tenantMail = (env: MailEnv, tenantId: string) =>
  env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));

export const tenantSync = (env: SyncEnv, tenantId: string) =>
  env.TENANT_SYNC.get(env.TENANT_SYNC.idFromName(tenantId));

// Cloudflare creates an object near its first caller and never moves it. Queue consumers run in
// the western US, so the hint puts the object that works next to the mail and the app database.
export const nearTenantSync = (env: SyncEnv, tenantId: string) =>
  env.TENANT_SYNC.get(env.TENANT_SYNC.idFromName(`near-mail:${tenantId}`), {
    locationHint: "weur",
  });
