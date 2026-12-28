import { AccountService } from "@remit/domain-enums";
import type { ListedProvider } from "@remit/mail-oauth-service";
import { oauthCallbackPath } from "../../src/api/paths";
import { ORIGIN } from "./sign-in";

const { Mail, Calendar } = AccountService;
const server = { host: "mail.example.test", port: 993, tls: true, startTls: false };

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
      refresh: async () => {
        throw new Error("nothing here uses the token");
      },
      sameMailbox: (a, b) => a === b,
    },
    mail: { imap: server, smtp: { ...server, port: 465 }, savesSentCopy: false },
  },
};
