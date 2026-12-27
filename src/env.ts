import type { LoginMailReader } from "./login-mail";
import type { TenantMail } from "./mail/tenant-mail";
import type { LoginOperatorService } from "./operator-audit-contract";
import type { CalendarJobEvent, QueueEnvelope } from "./queue/routing";
import type { TenantSync } from "./sync/tenant-sync";

// What all three Workers bind.
export interface MailEnv {
  readonly DB: D1Database;
  readonly MAIL: R2Bucket;
  readonly SYNC: Queue<QueueEnvelope>;
  readonly MUTATION_QUEUE: Queue<QueueEnvelope>;
  readonly SMTP_QUEUE: Queue<QueueEnvelope>;
  readonly FANOUT_QUEUE: Queue<QueueEnvelope>;
  readonly BODY_QUEUE: Queue<QueueEnvelope>;
  readonly CALENDAR_QUEUE: Queue<QueueEnvelope>;
  readonly CALENDAR_JOBS: Workflow<QueueEnvelope<CalendarJobEvent>>;
  readonly MASTER_KEY: SecretsStoreSecret;
  readonly TENANT_MAIL: DurableObjectNamespace<TenantMail>;
  readonly PUBLIC_ORIGIN: string;
  readonly PLAINTEXT_MAIL_HOSTS?: string;
  readonly MSOAUTH_CLIENT_ID?: string;
  readonly MSOAUTH_CLIENT_SECRET?: SecretsStoreSecret;
  readonly MSOAUTH_OVERRIDES?: string;
  /** `Calendar` or `Calendar,Mail`. Without it nobody can sign in at Google. */
  readonly GOOGLE_OAUTH_SERVICES?: string;
  readonly GOOGLE_OAUTH_CLIENT_ID?: SecretsStoreSecret;
  readonly GOOGLE_OAUTH_CLIENT_SECRET?: SecretsStoreSecret;
  readonly CLASSIFICATION_DEFAULT_PRESET?: string;
  readonly CLASSIFICATION_DEFAULT_MODEL?: string;
  readonly CLASSIFICATION_DEFAULT_BASE_URL?: string;
  readonly CLASSIFICATION_DEFAULT_API_KEY?: SecretsStoreSecret;
  readonly SPAM_PIPELINE?: string;
}

export interface SyncEnv extends MailEnv {
  readonly TENANT_SYNC: DurableObjectNamespace<TenantSync>;
}

export interface JobsEnv extends MailEnv {
  readonly SELF: Fetcher;
}

export interface Env extends MailEnv {
  readonly ASSETS: Fetcher;
  readonly MCP_AUTH_SECRET: SecretsStoreSecret;
  readonly TENANT_RATE_LIMIT: RateLimit;
  readonly CALENDAR_FEED_RATE_LIMIT: RateLimit;
  readonly ACCESS_TEAM_DOMAIN: string;
  readonly ACCESS_AUD: string;
  readonly LOGIN_ORIGIN: string;
  readonly OPERATOR_EMAILS: string;
  readonly ACCESS_DEV_IDENTITY?: string;
  readonly LOGIN_MAIL?: LoginMailReader;
  readonly DEV_MAINTENANCE?: string;
  readonly AGENT_TENANT: string;
  readonly LOGIN_OPERATOR: LoginOperatorService;
}

type WorkerEnv = Env;

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}
