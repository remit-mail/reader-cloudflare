import { WorkerEntrypoint } from "cloudflare:workers";
import { parseClassificationDefault } from "@remit/backend/classification-default";
import type { ClassificationDefaultStore } from "@remit/backend/create-remit-client";
import type { ClassificationDeploymentDefault } from "@remit/data-ports/classification-presets";
import { eq, sql } from "drizzle-orm";
import {
  classificationDefaultFromDeployment,
  type LastKnownSnapshot,
  lastKnownSnapshot,
} from "./classification-default";
import { type ClassificationInput, isHttpsUrl, keyChoiceOf } from "./classification-key";
import { openSecret, type SealedSecret, sealSecret } from "./crypto/envelope";
import { openAppDb } from "./db/client";
import { personCredentialDeletes } from "./db/person-credentials";
import { classificationDefaults } from "./db/schema";
import type { Env, MailEnv } from "./env";
import { clearGoogleClient, readGoogleClient, writeGoogleClient } from "./google-client";
import { findMailPoints, restoreMail } from "./mail-restore";
import type {
  GoogleClientInput,
  GoogleClientView,
  GoogleClientWrite,
  MailPointsAnswer,
  MailRestore,
  OperatorSettingsService,
  RemovedMailboxCount,
} from "./operator-settings-contract";
import { countRemovedMailboxes } from "./removed-mailboxes/count";
import {
  mailTenantEmails,
  mailTenantOfEmail,
  mailTenantOfPerson,
  tenantOfEmail,
} from "./tenant-email";

const DEPLOYMENT = "Deployment";
const CLASSIFICATION = "classification_default";

type ClassificationRow = typeof classificationDefaults.$inferSelect;
type ClassificationWrite = { readonly ok: true } | { readonly ok: false; readonly message: string };
type ClassificationSetting = Awaited<ReturnType<ClassificationDefaultStore["get"]>>;

const defaultSnapshots = new WeakMap<MailEnv, LastKnownSnapshot<ClassificationSetting>>();

const rowOf = async (env: MailEnv): Promise<ClassificationRow | undefined> => {
  const [row] = await openAppDb(env.DB)
    .select()
    .from(classificationDefaults)
    .where(eq(classificationDefaults.classificationDefaultId, DEPLOYMENT));
  return row;
};

const secretOf = (row: ClassificationRow): SealedSecret => ({
  sealed: row.apiKeySealed,
  iv: row.iv,
  keyVersion: row.keyVersion,
});

export const classificationDefaultOf = async (
  env: MailEnv,
): Promise<ClassificationDeploymentDefault | undefined> => {
  const row = await rowOf(env);
  if (row === undefined) return undefined;
  const parsed = parseClassificationDefault({
    presetId: row.presetId,
    model: row.model,
    baseUrl: row.baseUrl,
    apiKey: await openSecret(env, CLASSIFICATION, secretOf(row)),
    enabled: row.enabled,
    dailyLimit: row.dailyLimit,
  });
  if (!parsed.ok) throw new Error(`the stored classifier default is invalid: ${parsed.message}`);
  return parsed.value;
};

const refused = (message: string): ClassificationWrite => ({ ok: false, message });

const noMail = (person: string) => ({ ok: false, message: `${person} has no mail.` }) as const;

export const writeClassification = async (
  env: MailEnv,
  input: ClassificationInput,
  operatorEmail: string,
): Promise<ClassificationWrite> => {
  const choice = keyChoiceOf(await rowOf(env), input);
  if (choice.kind === "Refused") return refused(choice.message);
  const kept = choice.kind === "Keep" ? secretOf(choice.stored) : null;
  const apiKey = kept === null ? input.apiKey : await openSecret(env, CLASSIFICATION, kept);
  const parsed = parseClassificationDefault({ ...input, apiKey });
  if (!parsed.ok) return refused(parsed.message);
  if (parsed.value.state !== "Configured") return refused("The classifier default is not set.");
  const value = parsed.value;
  if (!isHttpsUrl(value.baseUrl)) return refused(`baseUrl=${value.baseUrl} must be an https URL.`);
  const secret = kept ?? (await sealSecret(env, CLASSIFICATION, apiKey));
  const settings = {
    presetId: value.presetId,
    model: value.model,
    baseUrl: value.baseUrl,
    apiKeySealed: secret.sealed,
    iv: secret.iv,
    keyVersion: secret.keyVersion,
    dailyLimit: value.dailyLimit,
    enabled: value.enabled,
    updatedAt: Date.now(),
    updatedBy: operatorEmail,
  };
  await openAppDb(env.DB)
    .insert(classificationDefaults)
    .values({ classificationDefaultId: DEPLOYMENT, version: 1, ...settings })
    .onConflictDoUpdate({
      target: classificationDefaults.classificationDefaultId,
      set: { ...settings, version: sql`${classificationDefaults.version} + 1` },
    });
  return { ok: true };
};

export const clearClassification = async (env: MailEnv): Promise<void> => {
  await openAppDb(env.DB)
    .delete(classificationDefaults)
    .where(eq(classificationDefaults.classificationDefaultId, DEPLOYMENT));
};

export const classificationDefaultStore = (
  env: MailEnv,
  operatorEmail: string,
): ClassificationDefaultStore => {
  let snapshot = defaultSnapshots.get(env);
  if (snapshot === undefined) {
    snapshot = lastKnownSnapshot(async () => {
      const override = await classificationDefaultOf(env);
      return override === undefined
        ? { value: await classificationDefaultFromDeployment(env), source: "Config" }
        : { value: override, source: "Operator" };
    });
    defaultSnapshots.set(env, snapshot);
  }
  return {
    get: snapshot.get,
    put: async (value) => {
      const written = await writeClassification(env, value, operatorEmail);
      if (!written.ok) throw new Error(written.message);
      snapshot.invalidate();
    },
    delete: async () => {
      await clearClassification(env);
      snapshot.invalidate();
    },
  };
};

export class OperatorSettings extends WorkerEntrypoint<Env> implements OperatorSettingsService {
  listTenantEmails(): Promise<readonly string[]> {
    return mailTenantEmails(this.env.DB);
  }

  async hasTenant(email: string): Promise<boolean> {
    return (await mailTenantOfEmail(this.env.DB, email)) !== undefined;
  }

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

  countRemovedMailboxes(): Promise<RemovedMailboxCount> {
    return countRemovedMailboxes(this.env);
  }

  readGoogleClient(): Promise<GoogleClientView> {
    return readGoogleClient(this.env);
  }

  writeGoogleClient(input: GoogleClientInput, operatorEmail: string): Promise<GoogleClientWrite> {
    return writeGoogleClient(this.env, input, operatorEmail);
  }

  clearGoogleClient(): Promise<void> {
    return clearGoogleClient(this.env);
  }
}
