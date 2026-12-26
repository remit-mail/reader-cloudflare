import { WorkerEntrypoint } from "cloudflare:workers";
import type { OperatorSettingsService } from "../../src/operator-settings-contract";

// Stands in for the app Worker the login Worker binds to, on a deployment
// where nobody has opened the app yet.
export class OperatorSettings
  extends WorkerEntrypoint
  implements
    Pick<
      OperatorSettingsService,
      "readClassification" | "readGoogleClient" | "listTenantEmails" | "revokePersonCredentials"
    >
{
  async readClassification() {
    return { state: "None" as const, presets: [] };
  }

  async readGoogleClient() {
    return { state: "None" as const };
  }

  async listTenantEmails() {
    return [];
  }

  async revokePersonCredentials() {}
}

export default { fetch: () => new Response(null, { status: 404 }) };
