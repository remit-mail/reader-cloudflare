import { logger } from "@remit/logger";
import { connectProvider, createAccessTokenService } from "@remit/mail-oauth-service";
import { googlePlugin } from "@remit/provider-google";
import { expect, vi } from "vitest";
import { accessTokens, apiConfig } from "../../src/api/config";
import { oauthCallbackPath } from "../../src/api/paths";
import { ORIGIN, personAt, workerWith } from "../fixtures/sign-in";

const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events",
];

export const GOOGLE_CLIENT = {
  clientId: "example.apps.googleusercontent.com",
  clientSecret: "a-made-up-client-secret",
  // Google reports only to an https address.
  redirectUri: `https://remit.test${oauthCallbackPath("google")}`,
  services: ["Calendar" as const],
};

export interface GoogleCall {
  readonly person: string;
  /** Such as `GET events`, with what follows the id of the calendar. */
  readonly what: string;
}

interface Stored {
  readonly revision: number;
  readonly event: object;
}

const json = (body: object, status = 200) => Response.json(body, { status });

/**
 * Lets people sign in with Google and stands in for its servers, behind reader's own provider. Each
 * person has one calendar, called by their address.
 */
export const madeUpGoogle = (eventsPerPage = 250) => {
  const calendars = new Map<string, Map<string, Stored>>();
  const calls: GoogleCall[] = [];
  /** The signed text of each calendar that remit asked to hear about. */
  const watched = new Map<string, string>();
  let revision = 0;
  /** What Google waits for before it answers. */
  const slow = { by: async (_call: GoogleCall): Promise<void> => {} };

  const eventsOf = (person: string) => {
    const events = calendars.get(person) ?? new Map<string, Stored>();
    calendars.set(person, events);
    return events;
  };
  const put = (person: string, id: string, fields: object) => {
    revision += 1;
    const event = {
      id,
      iCalUID: `${id}@google.com`,
      status: "confirmed",
      etag: `"${revision}"`,
      updated: new Date().toISOString(),
      ...fields,
    };
    eventsOf(person).set(id, { revision, event });
    return event;
  };

  const tokenFor = (grant: URLSearchParams) => {
    const person = grant.get("code") ?? grant.get("refresh_token") ?? "";
    const claims = { sub: `id-of-${person}`, email: person, email_verified: true };
    return json({
      access_token: person,
      refresh_token: person,
      expires_in: 3599,
      token_type: "Bearer",
      scope: CALENDAR_SCOPES.join(" "),
      id_token: `e30.${btoa(JSON.stringify(claims)).replaceAll("=", "")}.x`,
    });
  };

  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.hostname === "cloudflare.com") return new Response("colo=AMS\n");
    if (url.hostname === "oauth2.googleapis.com") {
      return tokenFor(new URLSearchParams(await request.text()));
    }
    const person = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const [root, , ...rest] = url.pathname.replace("/calendar/v3/", "").split("/");
    // A look at one event asks for a list of one, to see that the calendar is there.
    const isRead = !url.searchParams.has("maxResults");
    const target = root === "users" ? "calendars" : isRead ? rest.join("/") : "calendar";
    const what = `${request.method} ${target}`;
    const call = { person, what };
    calls.push(call);
    await slow.by(call);
    if (root === "users") {
      return json({
        items: [
          { id: person, summary: person, timeZone: "UTC", accessRole: "owner", selected: true },
        ],
      });
    }
    if (what === "POST events/watch") {
      watched.set(person, (await request.json<{ token: string }>()).token);
      return json({ expiration: String(Date.now() + 30 * 24 * 60 * 60 * 1000) });
    }
    if (what === "POST events") {
      const { id, ...fields } = await request.json<{ id: string }>();
      return json(put(person, id, fields));
    }
    if (what === "GET calendar") return json({ timeZone: "UTC", items: [] });
    if (what === "GET events") {
      const since = Number(url.searchParams.get("syncToken") ?? 0);
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      const changed = [...eventsOf(person).values()].filter((one) => one.revision > since);
      const to = from + eventsPerPage;
      return json({
        timeZone: "UTC",
        items: changed.slice(from, to).map(({ event }) => event),
        ...(to < changed.length
          ? { nextPageToken: String(to) }
          : { nextSyncToken: String(revision) }),
      });
    }
    const id = rest[1] ?? "";
    const stored = eventsOf(person).get(id);
    if (stored && request.method === "PATCH") {
      return json(put(person, id, { ...stored.event, ...(await request.json<object>()) }));
    }
    return stored ? json(stored.event) : json({ error: { errors: [{ reason: "notFound" }] } }, 404);
  };

  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const gone = new Promise<never>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
    return Promise.race([answer(request), gone]);
  });
  const providers = async () => [connectProvider(googlePlugin, GOOGLE_CLIENT)];
  vi.spyOn(apiConfig, "providers").mockImplementation(providers);
  vi.spyOn(accessTokens, "getAccessToken").mockImplementation(
    createAccessTokenService(providers, logger).getAccessToken,
  );

  return { calls, watched, slow, put, eventsOf };
};

const send = workerWith();

/** Someone who has just signed in with Google, which starts the job that reads their calendars. */
export const signedInWithGoogle = async (email: string) => {
  const person = await personAt(email);
  const body = JSON.stringify({ services: GOOGLE_CLIENT.services });
  const started = await send(
    new Request(`${ORIGIN}/api/accounts/oauth/google/start`, {
      method: "POST",
      headers: {
        "x-dev-identity": email,
        origin: ORIGIN,
        "content-type": "application/json",
        "content-length": String(body.length),
      },
      body,
    }),
  );
  expect(started.status, await started.clone().text()).toBe(200);
  const { authorizationUrl } = await started.json<{ authorizationUrl: string }>();
  const query = new URLSearchParams({
    code: email,
    state: new URL(authorizationUrl).searchParams.get("state") ?? "",
  });
  const [cookie = ""] = (started.headers.get("set-cookie") ?? "").split(";");
  const back = await send(
    new Request(`${ORIGIN}${oauthCallbackPath("google")}?${query}`, { headers: { cookie } }),
  );
  expect(back.headers.get("location"), await back.text()).toContain("connected=");
  return person;
};
