# RFC: cloud-native reader

## Summary

This build runs remit reader on Cloudflare. The repo wires reader's published packages to Cloudflare's services. It also holds the infrastructure. Reader's packages bring the web client, the API contract, the handlers, the repositories and the body sync. Cloudflare Access signs the user in. Settings live in one shared database. Each user gets their own mail database, which also holds the search index. A second Worker runs the jobs that sync and change a mailbox, so the app never waits for them. A third Worker takes over the other background work. The same wiring targets AWS and Scaleway next.

Each decision below carries a number. Disagree by number.

Moving the background work out of the mail object is decided, but only part of it is live. Decisions 3, 9, 11, 17 and 21 say what is decided. Where production still works another way, a paragraph that starts with **Today** says how. The move of sending is designed, and it waits for the owner's yes.

## Platform and tenants

1. The build runs on Cloudflare: Workers, D1, Durable Objects, R2, Queues, Secrets Store and Access. The repo carries no UI, no API handlers and no database layer for the shared parts (decision 16).
2. Cloudflare Access is the only sign-in. The Access JWT, from the cookie or a bearer header, is the identity. The provider is the login Worker in `packages/login`, an OIDC identity provider that admits invited people only; switching or adding a provider is a Tofu change.

## Storage

3. One shared D1 database holds reader's app schema set, all 11 tables, for every tenant. It adds one Cloudflare-only table, `tenant_key`. A tenant owns the account config whose id is reader's `deriveAccountConfigId` of the Access subject. Every other app row hangs off that config, as in reader.

   For all background work, the mail object (decision 4) is only a database, one per person. No job code belongs in it: whatever a queue, a timer or an already answered request starts runs in another Worker (decision 9). Four things stay, because no other code can do them. It runs the SQL, and with it the one write that decides who sends a mail. It applies its own migrations. It restores and wipes its own storage. And it queues one job when a migration has emptied its search index. Requests are not background work. They run in the mail object (decision 14), and whether they leave it too is a separate question that is still open.

   The **mail port** is the one door through which another Worker reaches the mail rows. Inside the mail object, `composeSqliteRepositories({ app: D1, mail, search })` composes every repository. A job in another Worker composes the same repositories, with the mail object as its store. There drizzle's `sqlite-proxy` driver hands over finished SQL, and the mail object's one method for it, `mailSql`, runs that SQL next to the rows. Statements asked for at the same moment travel in one call. A batch is one unit that commits or rolls back alone. When a person's mail is put back to an earlier point during a job, the next call is refused and the job starts again. Every call carries the caller's mail contract, a hash of what the two Workers must agree on: the mail migrations, the form of the SQL calls, the event types on the queues and the Worker that runs the mail jobs. The mail object does nothing for a caller with another contract. A release that changes none of these keeps nobody's mail waiting, also when a mail object still runs the old code.

   **Today** only the sync object uses the mail port. The mail object still runs bulk changes, exports, removals, calendar refreshes, the five-minute tick and the filling of the search index. It also sends mail and settles what a queue gave up on.

4. Each tenant gets one mail Durable Object on SQLite. It runs reader's mail repositories and `SearchIndex` from `@remit/drizzle-service` over its own SQLite handle, with `syncBatch` as the write port. The FTS5 table sits in the same database, because reader's index reads the mail rows directly. It tokenizes with unicode61, as reader does. The same database holds reader's search-text table and the index on normalized email. A Durable Object starts on first use, so a new tenant needs no deploy.
5. Message bodies and attachments live in R2, outside the mail database.
6. No code uses an interactive transaction. A write is an atomic batch or an idempotent step that is safe to repeat. A queue can deliver a message twice. Two tabs can start the same sync.
7. Every schema is Drizzle sqlite-core. Reader's mail schema set generates the mail database's migrations. Reader's FTS5 DDL adds custom migrations. A small TypeSpec here generates the Cloudflare-only table. It uses reader's emitter and entity vocabulary.

## Credentials

8. Credentials use envelope encryption. One master key lives in Secrets Store. Each tenant gets a random data key, wrapped by the master key. That key provider backs reader's secrets service, so a password lives sealed on reader's account row as `passwordHash`. The repo has no credential table. Every wrapped key carries a key version, so a key can rotate. Where a provider supports OAuth, it takes priority over an app password.

## Sync and schema updates

9. Two Workers run the background work, the sync Worker and the jobs Worker. Each has its own bundle and its own config, and neither has a public route. They are apart because runs in one Worker can share one memory, and the sync Worker needs its own for mail bodies. The app Worker calls neither of them, so the app works when they are down, and the jobs wait in their queues. Decision 21 lists the Worker of each queue.

   **The sync Worker** is live. It consumes `sync`, `body` and `mutation`, and its config is `wrangler.sync.jsonc`. Its Durable Object `TenantSync` runs the jobs and holds no mail. A plain consumer cannot do this, because Cloudflare may run several copies of it at once, each with its own connection. A tenant has two of these objects. Every job enters through the first, which Cloudflare created near the queue consumers in the western US. It only hands the job on to the second, which works in Western Europe, near the mail and the app database. The sync object holds reader's IMAP connection pool, built by `createConnectionPool({ size: 1, overflow: "Wait" })` over the Workers socket transport. Each account gets one pooled connection. A second borrow waits for the first to release it, so all changes to one account's mailbox run one after another. A folder lock in that object's memory keeps two jobs out of the same folder. It has no end time and disappears with the object, so a stopped job leaves nothing locked. Before every call to the mail object, the sync object reads its own storage. That read fails in an object Cloudflare has replaced, so an old job cannot write next to a new one. The mail object holds a second pool of one connection, only for reading: when `describeMessage` backfills a body the batch has not stored yet, it waits for no job. No other Worker holds the code of these jobs. The setting `mailJobs` in `npm-scripts/stages.mjs` is `SyncWorker` on a stage with real mailboxes and `None` on one without. The mutation consumer runs reader's `processEvent` over the sync object's pool. Each attempt budget equals its queue's `max_retries + 1`, and `npm run ci` fails when the two disagree. The sync consumer runs reader's `syncMailboxes`, `syncMessages` and `syncMessageBody` through `processEvent` over the same pool. Reader's `getConfig`, `createAccount` and `triggerSync` put `SYNC_MAILBOXES` on the sync queue; a sync not asked for by name skips mailboxes synced in the last 60 seconds. Body sync fetches from IMAP in batches of 25 and stores each body in R2 through reader's storage port. Sync status lives on reader's account row.

   **The jobs Worker** is decided and not built yet. It takes the `fanout` and `calendar` queues, the dead-letter queue and the five-minute timer. It is a plain Worker without a Durable Object, because each of its jobs can run twice without harm. A job that is cut off runs again from its queue. The work happens in Western Europe. Cloudflare can place only a Worker's `fetch`, and neither a queue consumer nor a timer, so the consumer and the timer hand each job to their own Worker with one `fetch`. Dev has to prove this placement before production uses it. A job reaches the mail rows only through the mail port (decision 3). A calendar refresh works on D1 alone and never calls the mail object. The request queues it, and answers with an error when that fails. Filling the search index is a job on the `fanout` queue that keeps its place in the mail database. A bulk change that searches for its mail finishes the fill first.

   **Today** the app Worker consumes `fanout` and the dead-letter queue and has the timer, and it hands the work to the mail object. A calendar refresh uses no queue: the mail object reads the feeds after it has answered. The mail object fills the search index from its own alarm.

   **Sending today** stays in the mail object. On production the app Worker always consumes the `smtp` queue, so two Workers never send. That consumer runs reader's `handleSendMessage` with nodemailer over the Workers socket, and files the Sent copy through `APPEND_SENT_MESSAGE` on the mutation queue. Reader claims the row right before the mail goes out, and never sends a row again that was already claimed. OAuth accounts mint their access tokens through reader's Microsoft token service, so they sync and send like password accounts.

   **Sending in the jobs Worker** is designed and waits for the owner's yes. It takes two releases, and each needs that yes: first reader's new send code, still in the mail object, and then the move of the `smtp` queue. In that design one write claims the mail, and only when nobody changed its row since it was read. So of two deliveries, also in two Workers, one sends and the other never reaches the mail server. The job that files the copy in Sent carries the result, so a mail that the server accepted ends as sent even when the mail object can't be reached at that moment. As today, a mail goes out at most once, and "May have been sent" stays the answer when nobody can know.

10. Each mail object applies its own schema migrations when it starts. It skips them when the newest one is already applied. No data migration runs on the request path or at object start.

## Delivery

11. OpenTofu in `infra/` manages the account resources, named from the deployment config, which lives outside the repo. `wrangler.jsonc` and `wrangler.sync.jsonc` carry the portable settings of the two Workers, and the deploy renders the bindings from the Tofu outputs. Workers Builds deploys every push to main.

    The deploy compares its mail contract (decision 3) with that of the live app. When they are the same and no queue is paused, it deploys the sync Worker and then the app Worker, and mail keeps running. Otherwise it first pauses the smtp queue at a moment when no send is under way, because a mail whose send is cut off is not sent again and stays at "May have been sent". When a send is still under way after about five minutes, the build fails before it touches a Worker. Then the deploy pauses the other mail queues, removes a consumer that belongs to the other Worker, deploys the app Worker and then the sync Worker, waits until the API answers with the new commit, and resumes the queues. Every step can be repeated. Such a deploy that stops halfway leaves the queues paused until the next deploy finishes. The sync Worker takes new code at once (`immediate`), because a mail job that is cut off runs again. On prod the mail object keeps Cloudflare's `deferred`: it may run its old code for up to 300 seconds, so that a request in flight can finish and a program that lost its answer does not repeat a send. A merge waits until the previous production build has finished, so the two Workers never come from two builds at once.

    The jobs Worker is decided and joins this deploy. It goes out right after the sync Worker: both before the app Worker when the mail contract stays the same, and both after it when the contract changes. In the second case `fanout` and the dead-letter queue pause together with the mail queues. The `calendar` queue never pauses. One list per stage says which queues the jobs Worker consumes, and a queue that is not on it stays with the app Worker. Only `calendar` always belongs to the jobs Worker. To move a queue back, take it off the list and merge. A queue takes one consumer, so the deploy first removes the one on the wrong Worker, and the jobs wait until the new one is there. The list is not part of the mail contract, so moving one queue doesn't pause the mail. A new queue is an infra change, and it goes out before the code that needs it.

    **Today** the deploy knows two Workers and no such list. It waits for a send that is under way, and that stays so until sending has moved. The wait can go after that, once dev has shown that Cloudflare lets a running job finish on the code it started with.

12. Until a real end-to-end user test works, the prototype pushes straight to main with no PRs. CI runs lint and typecheck only. `npm run e2e` runs reader's flows against the Worker under `wrangler dev`. Workers Logs and `wrangler tail` cover the deployed Worker.

## Shared code

13. The repo owns the Access identity to tenant mapping and the port adapters that plug D1, Durable Objects, R2, Secrets Store and the queue into reader's ports. It also owns the socket plumbing: imapflow over a `cloudflare:sockets` transport, and nodemailer over a `getSocket` on `node:tls` and `node:net`.
14. The web client is `@remit/web-client`, mounted with an Access auth provider. The Worker is the Access boundary only. It verifies the JWT, derives the caller's identity and forwards `/api` to the tenant's mail object. That object serves reader's `handlers` and `publicHandlers` through `serveApi` and `handleFetch` from `@remit/backend/serve`, less an explicit list of operations this host does not serve, which answer 501. Two routes skip Access: the calendar feed and the Microsoft OAuth callback, each behind a Tofu bypass application scoped to its path. The Worker finds their tenant through the `tenant_account_config` table, written in the same batch as the tenant's data key, which the mail object creates on the tenant's first signed-in request: by the account config id on the feed token row, or by the one in the OAuth state once the Worker has verified its signature. `ApiConfig` runs in `GatewayAuthorizer` mode. The client is reader's full `createRemitClient` composition over reader's repositories, an R2 storage adapter, the Secrets Store key provider, a `connectionScope` that leases the mail object's read connection (decision 9), and the queue producers of decision 21. `/content` serves the body parts reader stores in R2 behind Access with no URL signature, scoped to the caller's account config.
15. Handlers come from `@remit/backend`, and repositories and schema sets from `@remit/drizzle-service`. `@remit/mailbox-service` runs the body sync. `@remit/data-ports` and `@remit/domain-enums` supply the ports and enums. `@remit/logger` defines the logger, and the repo injects its Workers adapter. Every reader package sits at its `pkgs-v0.3.0` release. The web package keeps looser TypeScript settings until `@remit/web-client` and `@remit/data-ports` publish compiled output.

## Composition and operations

16. The repo is a composition root over reader's published packages. It holds adapters and wiring and no copy of reader's code. AWS and Scaleway come next through the same seams, each on that cloud's native primitives.
17. There are two Durable Object classes, and the jobs Worker adds none. `TenantSync` lives in the sync Worker behind `TENANT_SYNC` and stores nothing, so it can be deleted and made again at any time. `TenantMailV3` lives in the app Worker behind the `TENANT_MAIL` binding and holds every mail row. The sync Worker binds it too, and so will the jobs Worker. For background work it is only a database, with two methods that another Worker's jobs call: `mailSql` (decision 3), and `wipe`, which empties one person's database and which only the job that deletes a Remit account calls.

    **Today** `wipe` is not a method for another Worker yet, and `TenantMailV3` has methods that run jobs: one for each delivery the app Worker hands it, one for the tick, and three that settle a dead letter.

    Migration v5 added the V2 classes. Migration v6 deleted the old classes and every object they held. That wiped each tenant's mail store on 2026-10-25, and a fresh IMAP sync filled reader's schema. The D1 app tables stayed. Migration v7 deleted `AccountSyncV2` and its `ACCOUNT_SYNC` binding once the sync ran on the queue. Reader derives the account config id from the Access subject, and every thread and address id embeds it, so re-keying the prototype account configs on 2026-10-26 meant a second wipe: migration v8 added `TenantMailV3`, and v9 deleted `TenantMailV2` with every object it held.

18. A Cloudflare quota or limit error answers 429 with `errorKind` `quota`. Inside reader's handlers it becomes reader's `HostRefusedError`, which reader answers with 429 `request_refused`. Any other unhandled error answers 500.
19. Both Workers log one JSON object per line. Each line carries a correlation id, and the response returns it as `x-correlation-id`. Workers Observability is on for both. The saved queries come from `npm run dashboards` and read both Workers. The dashboard paths and alerts are listed in `doc/observability.md`.
20. The account runs on Workers Paid. On Free, the daily Durable Object row-write cap failed API reads (issue #5).
21. Six work queues carry reader's events, and all six share one dead-letter queue. A queue has one consumer.

    | Queue       | Carries                                                             | Decided                            | Today on production                                |
    | ----------- | ------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------- |
    | `sync`      | Reading folders and mail                                            | Sync Worker                        | Sync Worker                                        |
    | `body`      | Fetching bodies                                                     | Sync Worker                        | Sync Worker                                        |
    | `mutation`  | Changes to the mailbox, and the copy for Sent                       | Sync Worker                        | Sync Worker                                        |
    | `fanout`    | Bulk changes, exports, removals, and later filling the search index | Jobs Worker                        | App Worker, in the mail object                     |
    | `calendar`  | Refreshes of subscribed calendars                                   | Jobs Worker                        | Not in use: the mail object refreshes by itself    |
    | `smtp`      | Sends                                                               | Jobs Worker, after the owner's yes | App Worker, in the mail object                     |
    | dead-letter | Jobs that ran out of tries                                          | Jobs Worker                        | App Worker, which lets the mail object settle them |

    Dev has no real mailbox, so nothing consumes `sync`, `body`, `mutation` and `smtp` there.

    The object that queues an event wraps it in an envelope `{ v: 1, tenantId, correlationId, event }`. A send job also carries the id of the last restore, so a mail from before a restore is never sent. A typed table maps each reader `event.type` to its queue, because reader's `sync` port carries both IMAP reads and IMAP writes. Cloudflare Queues have no groups and no deduplication, so the producers drop both, and reader's handlers are idempotent.

    The sync Worker hands each delivery to the tenant's `TenantSync`, and the jobs Worker hands each delivery to its own `fetch` (decision 9). Both ack or retry it. A job that works on mail rows starts with an empty call to the mail object. When that object runs a release with another mail contract, the job goes back to its queue for 300 seconds before it has touched the mail server or a row. **Today** the app Worker hands each `smtp` and `fanout` delivery to the tenant's `TenantMail`. Those jobs need no such call, because they run in the object that holds the rows.

    The consumer of the dead-letter queue logs `queue.dlq`, keeps the ids of the job in the app database, and settles the folder or the mail that still waits for it. It never sends. In the jobs Worker it settles over the mail port. As long as sending runs in the mail object, it asks that object to settle a dead send, because that must wait for a send that is still running there.

## Open risks

A Worker has 128 MB of memory, so bodies stream to R2 and batches stay small. Gmail allows about 15 connections per account.

## FAQ

### Why not one D1 database per tenant?

D1 bindings are fixed at deploy time. Durable Objects start on demand, so new tenants arrive without a deploy (decision 4).

### Why keep search inside the mail object?

Reader's index selects from the mail tables when it writes and when it rebuilds, so it needs the same database (decision 4).

### How do queue consumers reach IMAP?

Through reader's connection pool in the tenant's sync object. A second job waits for that connection, so an account's IMAP writes run in order. The mail object opens one more connection per account, only to read a body that is not stored yet. Two connections per account stay well under Gmail's limit of about 15 (decision 9).

### Why do mail jobs have their own Worker?

A Durable Object has one thread. When the mail object also runs the jobs, opening an email waits while a job parses mail. With the jobs elsewhere, an open waits only for a few short database calls. The work that is still in the mail object today can hold it up too, and that is why it moves out (decisions 3 and 9).

### Which Worker runs which queue?

The sync Worker runs `sync`, `body` and `mutation`. The jobs Worker gets `fanout`, `calendar` and the dead-letter queue. Until it does, the app Worker consumes `fanout` and the dead letters, and nothing uses `calendar`. The app Worker consumes `smtp` until the owner says yes to the move of sending (decision 21).

### Is the mail object only a database?

For background work, that is the rule: no job code goes into it. It isn't true yet, because the jobs move out one by one. Requests run in it as well, and the rule doesn't cover them (decision 3).

### Why do the other jobs not go to the sync Worker?

Runs in one Worker can share one memory, and the sync Worker needs its own for mail bodies. The other jobs also need no object per tenant, because they open no connection to a mailbox and can run twice (decision 9).

### Why does sending move last?

A mail must go out at most once, and reader's send code still counts on one process per person. It keeps a list in memory of the mails it is sending. That list has to go before another Worker may send, and both releases wait for the owner's yes (decision 9).

### How do the mail jobs go back to the app Worker?

With a change of code: the app Worker no longer holds them. Bring the old job code back and set `mailJobs` of prod to `AppWorker`, in one pull request. `AGENTS.md` says which one to revert. The deploy pauses the queues, because the mail contract changes, and moves the three queues. The jobs that wait in them stay there. A mail object that still runs the code of before sends a mail job back for 300 seconds, so no job runs out of tries. Never revert the change that added the sync Worker: a deploy script that does not know about pausing can turn green and leave the queues paused. Rolling back one Worker alone does not work either, because the mail object refuses jobs with another mail contract (decisions 9 and 11).

### How does another queue go back to the app Worker?

Take it off the list of the jobs Worker and merge that. The jobs that wait stay in the queue. This works as long as the old code is still in the mail object, which is at least one working day after the move. After that, the way back is a repair. `calendar` is not on the list: its way back is a revert. This list comes with the jobs Worker and doesn't exist yet (decision 11).

### What happens to mail when a deploy stops halfway?

The build is red. When the release keeps the mail contract, mail keeps running. Otherwise the four mail queues stay paused until the next deploy finishes. Once the jobs Worker is live, `fanout` and the dead-letter queue pause with them. The app keeps working, and changes wait in the queues. The sync queue keeps a message for one day, and the scheduler replaces what it drops. The other three keep a message for four days, so finish a stopped deploy first (decision 11).

### Why not write the handlers here?

Reader's handlers already serve the same contract. A fix in reader reaches this build with the next package update (decisions 15 and 16).

### Why rename the mail and sync classes?

Deleting a class drops all its objects. New names kept the bindings live while the old stores went (decision 17).

### Why not migrate the old mail rows?

The store was wiped and synced again from IMAP. No data migration runs at request time or object start (decisions 10 and 17).

### Why no tests in CI yet?

The prototype relies on logs and the local e2e run until the user test passes (decision 12).

### Can it run on AWS?

Yes, that build comes next. It plugs AWS services into the same ports, and Scaleway follows (decision 16).

## Appendix

| Term        | Meaning                                                                   |
| ----------- | ------------------------------------------------------------------------- |
| Tenant      | One user, keyed by Access identity                                        |
| App DB      | The shared D1 database for app and Cloudflare-only tables                 |
| Mail DB     | Per-tenant Durable Object SQLite: IMAP state and FTS5                     |
| Mail job    | A job on the sync, body or mutation queue                                 |
| Mail object | The tenant's Durable Object `TenantMailV3`, also called the tenant object |
| Mail port   | The one door to the mail rows for another Worker: `mailSql`               |
| Port        | A reader interface that a platform adapter implements                     |
| Data key    | Random per-tenant key that encrypts credentials                           |
| Master key  | The Secrets Store key that wraps every data key                           |

Background: [remit-mail/reader#1420](https://github.com/remit-mail/reader/issues/1420) splits reader's single SQLite file the same way. Pull request reader#1425 implements that split.
