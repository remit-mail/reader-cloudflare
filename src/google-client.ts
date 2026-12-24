import { eq, sql } from "drizzle-orm";
import { type SealedSecret, sealSecret } from "./crypto/envelope";
import { openAppDb } from "./db/client";
import { signInClients } from "./db/schema";
import type { Env } from "./env";
import { messageOf } from "./error-kind";
import {
  GOOGLE_CLIENT_ID_PATTERN,
  type GoogleClientInput,
  type GoogleClientView,
  type GoogleClientWrite,
  type GoogleServices,
} from "./operator-settings-contract";

const GOOGLE = "google";
const CLIENT_ID = new RegExp(`^${GOOGLE_CLIENT_ID_PATTERN}$`);

type SignInClientRow = typeof signInClients.$inferSelect;

const rowOf = async (env: Env): Promise<SignInClientRow | undefined> => {
  const [row] = await openAppDb(env.DB)
    .select()
    .from(signInClients)
    .where(eq(signInClients.provider, GOOGLE));
  return row;
};

export const readGoogleClient = async (env: Env): Promise<GoogleClientView> => {
  const row = await rowOf(env);
  if (row === undefined) return { state: "None" };
  return {
    state: "Configured",
    clientId: row.clientId,
    services: row.services as GoogleServices,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  };
};

const refused = (message: string): GoogleClientWrite => ({ ok: false, message });

export const writeGoogleClient = async (
  env: Env,
  { clientId, clientSecret, services }: GoogleClientInput,
  operatorEmail: string,
): Promise<GoogleClientWrite> => {
  // Also keeps a secret that was pasted in the wrong field from being stored and shown.
  if (!CLIENT_ID.test(clientId)) {
    return refused("This is not a Google client ID: those end in .apps.googleusercontent.com.");
  }
  let secret: SealedSecret;
  if (clientSecret !== "") {
    secret = await sealSecret(env, "sign_in_client:google", clientSecret);
  } else {
    const stored = await rowOf(env);
    if (stored === undefined) return refused("Enter the client secret.");
    if (stored.clientId !== clientId) {
      return refused("Enter the client secret too: the client ID changed.");
    }
    secret = {
      sealed: stored.clientSecretSealed,
      iv: stored.iv,
      keyVersion: stored.keyVersion,
    };
  }
  const settings = {
    clientId,
    clientSecretSealed: secret.sealed,
    iv: secret.iv,
    keyVersion: secret.keyVersion,
    services,
    updatedAt: Date.now(),
    updatedBy: operatorEmail,
  };
  await openAppDb(env.DB)
    .insert(signInClients)
    .values({ provider: GOOGLE, version: 1, ...settings })
    .onConflictDoUpdate({
      target: signInClients.provider,
      set: { ...settings, version: sql`${signInClients.version} + 1` },
    })
    .catch((error: unknown) => {
      // Drizzle's own error lists the values, and an uncaught error goes to the log.
      throw new Error(messageOf(error));
    });
  return { ok: true };
};

export const clearGoogleClient = async (env: Env): Promise<void> => {
  await openAppDb(env.DB).delete(signInClients).where(eq(signInClients.provider, GOOGLE));
};
