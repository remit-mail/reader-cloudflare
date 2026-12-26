import "typespec-electrodb-emitter";
import "@kattebak/typespec-drizzle-orm-generator";

using Drizzle;

namespace ReaderCloudflare;

enum SignInService {
  Calendar: "Calendar",
  Mail: "Mail",
}

@doc("The operator's own client at a sign-in provider, one row per provider; `clientSecretSealed` is the client secret sealed under the master key of `keyVersion` (AES-GCM).")
@entity("signInClient", "app")
@index(
  "SignInClient",
  {
    pk: [SignInClient.provider],
    sk: [],
  }
)
model SignInClient {
  provider: string;
  clientId: string;
  clientSecretSealed: bytes;
  iv: bytes;
  keyVersion: int32;
  services: SignInService[];
  version: int32;
  updatedAt: int64;
  updatedBy: string;
}
