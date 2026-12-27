import { readableClient } from "@remit/backend/providers-from-env";
import type { SignInClient } from "@remit/mail-oauth-service";
import { eq } from "drizzle-orm";
import { openSecret } from "./crypto/envelope";
import { openAppDb } from "./db/client";
import { signInClients } from "./db/schema";
import type { MailEnv } from "./env";
import { readOr, UnreadableClientError } from "./unreadable-client";

type Client = Pick<SignInClient, "clientId" | "clientSecret">;

const CLIENT_ID = /^[0-9a-z-]+\.apps\.googleusercontent\.com$/;

const clientInStore = async (
  id: SecretsStoreSecret,
  secret: SecretsStoreSecret,
): Promise<Client> => {
  const values = await readOr("the Secrets Store can't be read", () =>
    Promise.all([id.get(), secret.get()]),
  );
  const clientId = values[0].trim();
  const clientSecret = values[1].trim();
  // Never says the value: it can be the secret, pasted in the wrong field, and this goes to the log.
  if (!CLIENT_ID.test(clientId)) {
    throw new UnreadableClientError("GOOGLE_OAUTH_CLIENT_ID is not a Google client ID");
  }
  if (clientSecret === "" || CLIENT_ID.test(clientSecret)) {
    throw new UnreadableClientError("GOOGLE_OAUTH_CLIENT_SECRET is not a Google client secret");
  }
  return { clientId, clientSecret };
};

const clientInDatabase = async (env: MailEnv): Promise<Client | undefined> => {
  const [row] = await readOr("the database can't be read", async () =>
    openAppDb(env.DB).select().from(signInClients).where(eq(signInClients.provider, "google")),
  );
  if (row === undefined) return undefined;
  const clientSecret = await readOr("the stored client can't be decrypted", () =>
    openSecret(env, "sign_in_client:google", {
      sealed: row.clientSecretSealed,
      iv: row.iv,
      keyVersion: row.keyVersion,
    }),
  );
  return { clientId: row.clientId, clientSecret };
};

/** Reads at most once a minute, and keeps the last value when a read fails. */
const lastKnown = <T>(read: () => Promise<T>): (() => Promise<T>) => {
  let known: { readonly value: T } | undefined;
  let expiresAt = 0;
  return async () => {
    const at = Date.now();
    if (known !== undefined && at < expiresAt) return known.value;
    try {
      known = { value: await read() };
    } catch (error) {
      if (known === undefined) throw error;
    }
    expiresAt = at + 60_000;
    return known.value;
  };
};

/** The operator's client at Google. None on a stage whose deploy config doesn't switch it on. */
export const googleClient = (
  env: MailEnv,
  redirectUri: string,
): (() => Promise<SignInClient | undefined>) => {
  const stored = lastKnown(() => clientInDatabase(env));
  return async () => {
    const { GOOGLE_OAUTH_CLIENT_ID: id, GOOGLE_OAUTH_CLIENT_SECRET: secret } = env;
    if (env.GOOGLE_OAUTH_SERVICES === undefined) return undefined;
    const services = env.GOOGLE_OAUTH_SERVICES.split(",") as unknown as SignInClient["services"];
    return readableClient("google", async () => {
      const client = id && secret ? await clientInStore(id, secret) : await stored();
      if (client === undefined)
        throw new UnreadableClientError("this deployment has no Google client");
      return { ...client, redirectUri, services };
    });
  };
};
