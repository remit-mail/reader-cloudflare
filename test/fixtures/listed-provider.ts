import { AccountService } from "@remit/domain-enums";
import type { ListedProvider } from "@remit/mail-oauth-service";
import { inject } from "vitest";
import { oauthCallbackPath } from "../../src/api/paths";
import { ORIGIN } from "./sign-in";

const { Mail, Calendar } = AccountService;
const plain = { host: "127.0.0.1", tls: false, startTls: false };

/** A provider that no plugin brings, with a client, for a test that needs any. */
export const listedProvider: ListedProvider = {
  client: {
    clientId: "example-client",
    clientSecret: "example-secret",
    redirectUri: `${ORIGIN}${oauthCallbackPath("example")}`,
    services: [Mail, Calendar],
  },
  provider: {
    key: "example",
    name: "Example",
    look: { logo: "<svg/>", description: "Mail.", pages: [] },
    outsideClassificationNeedsConsent: false,
    signIn: {
      authorizationUrl: ({ state }) => `https://example.test/authorize?state=${state}`,
      redeem: async (_code, services) => ({
        providerAccountId: "example-person",
        email: "person@example.test",
        refreshToken: "a-refresh-token",
        grantedScopes: [...services],
      }),
      servicesGranted: (scopes) => [Mail, Calendar].filter((service) => scopes.includes(service)),
      refresh: async () => ({
        accessToken: "an-access-token",
        expiresAt: Date.now() / 1000 + 3600,
        grantedScopes: [],
      }),
      sameMailbox: (a, b) => a === b,
    },
    mail: {
      imap: { ...plain, port: inject("imapPort") },
      // Nobody sends through this provider.
      smtp: { ...plain, port: 465 },
      savesSentCopy: false,
    },
  },
};
