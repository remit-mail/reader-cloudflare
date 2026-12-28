import type { ProviderPlugin } from "@remit/mail-oauth-service";
import { googlePlugin } from "@remit/provider-google";
import { microsoftPlugin } from "@remit/provider-microsoft";

/** Who people can sign in with here, in the order of the app. The deploy scripts read it too. */
export const providerPlugins: readonly ProviderPlugin[] = [microsoftPlugin, googlePlugin];
