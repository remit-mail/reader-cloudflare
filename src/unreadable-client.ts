export type UnreadableReason =
  | "this deployment has no Google client"
  | "GOOGLE_OAUTH_CLIENT_ID is not a Google client ID"
  | "GOOGLE_OAUTH_CLIENT_SECRET is not a Google client secret"
  | "the Secrets Store can't be read"
  | "the database can't be read"
  | "the stored client can't be decrypted";

/**
 * Why nobody can sign in with a provider. The log prints the own fields of an error and drops
 * its message, so `reason` gets there. It is a fixed text, because what a store or a decryption
 * throws may hold a value of the client.
 */
export class UnreadableClientError extends Error {
  readonly reason: UnreadableReason;

  constructor(reason: UnreadableReason) {
    super(reason);
    this.reason = reason;
  }
}

export const readOr = async <T>(reason: UnreadableReason, read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch {
    throw new UnreadableClientError(reason);
  }
};
