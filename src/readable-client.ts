import { readableClient as clientOrLog } from "@remit/backend/providers-from-env";
import type { SignInClient } from "@remit/mail-oauth-service";
import { messageOf } from "./error-kind";

/**
 * Reader logs the error itself, and the log prints only the own fields of an error, so the
 * message goes along as one. A `read` may never put a value of the client in what it throws.
 */
export const readableClient = (
  provider: string,
  read: () => Promise<SignInClient>,
): Promise<SignInClient | undefined> =>
  clientOrLog(provider, () =>
    read().catch((error: unknown) => {
      const reason = messageOf(error);
      throw Object.assign(new Error(reason), { reason });
    }),
  );
