import { WorkerEntrypoint } from "cloudflare:workers";
import { openAppDb } from "./db/client";
import { personCredentialDeletes } from "./db/person-credentials";
import type { Env } from "./env";
import { findMailPoints, restoreMail } from "./mail-restore";
import type {
  MailPointsAnswer,
  MailRestore,
  OperatorSettingsService,
} from "./operator-settings-contract";
import { mailTenantOfPerson, tenantOfEmail } from "./tenant-email";

const noMail = (person: string) => ({ ok: false, message: `${person} has no mail.` }) as const;

export class OperatorSettings extends WorkerEntrypoint<Env> implements OperatorSettingsService {
  async revokePersonCredentials(email: string, disabled: boolean): Promise<void> {
    const tenantId = await tenantOfEmail(this.env.DB, email);
    if (tenantId === undefined) return;
    const db = openAppDb(this.env.DB);
    await db.batch(personCredentialDeletes(db, tenantId, { disabled }));
  }

  async mailPoints(person: string, time: string): Promise<MailPointsAnswer> {
    const tenantId = await mailTenantOfPerson(this.env.DB, person);
    if (tenantId === undefined) return noMail(person);
    return findMailPoints(this.env, tenantId, time);
  }

  async restoreMail(person: string, bookmark: string): Promise<MailRestore> {
    const tenantId = await mailTenantOfPerson(this.env.DB, person);
    if (tenantId === undefined) return { ...noMail(person), armed: false };
    return restoreMail(this.env, tenantId, bookmark);
  }
}
