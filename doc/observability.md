# Observability

Account `<account-id>`. Three Workers log mail work: the app Worker `reader-cloudflare`, named after the default `project` in `deploy.config.json`, which also sends, the sync Worker `reader-cloudflare-sync`, which runs the jobs of the sync, body and mutation queues, and the jobs Worker `reader-cloudflare-jobs`, which runs the queues on its list. The same three on dev have `-dev` after the project name. Another deployment substitutes its own account id and project name. `AGENTS.md`, "Where mail jobs run, and how to go back", says which Worker runs those jobs, how to change that, and what to do when a stopped deploy leaves the queues paused.

## Dashboard paths

| What                                                                                                                             | Path                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Worker metrics: requests, errors, CPU time, wall time percentiles                                                                | Workers & Pages / reader-cloudflare / Metrics                                                                  |
| Jobs Worker metrics                                                                                                              | Workers & Pages / reader-cloudflare-jobs / Metrics                                                             |
| Sync Worker metrics, for the mail jobs                                                                                           | Workers & Pages / reader-cloudflare-sync / Metrics                                                             |
| Workers Logs, query builder, saved queries, over all three Workers                                                               | Workers & Pages / Observability                                                                                |
| Grouped Worker failures                                                                                                          | Workers & Pages / reader-cloudflare, and reader-cloudflare-sync / Observability / Issues                       |
| Durable Objects                                                                                                                  | Workers & Pages / Durable Objects / TenantMailV3, and TenantSync / Metrics                                     |
| D1                                                                                                                               | Storage & Databases / D1 SQL Database / reader-cloudflare / Metrics                                            |
| R2                                                                                                                               | Storage & Databases / R2 Object Storage / reader-cloudflare-mail / Metrics                                     |
| Queues backlog and DLQ depth, and whether a queue is paused                                                                      | Workers & Pages / Queues / reader-cloudflare-sync, -body, -mutation, -smtp, -fanout, -calendar, -dlq / Metrics |
| Billable usage                                                                                                                   | Manage Account / Billing / Billable Usage                                                                      |
| Notification policies                                                                                                            | Manage Account / Notifications                                                                                 |
| Budget alert at 5 and 20 USD (not in OpenTofu, [#7438](https://github.com/cloudflare/terraform-provider-cloudflare/issues/7438)) | Manage Account / Notifications / Add / Billing Budget Alert                                                    |
| Error rate alert (not in OpenTofu, [#7259](https://github.com/cloudflare/terraform-provider-cloudflare/issues/7259))             | Workers & Pages / reader-cloudflare, and reader-cloudflare-sync / Observability / Alerts                       |
| GraphQL explorer                                                                                                                 | https://graphql.cloudflare.com/explorer                                                                        |

## Bookmarks

| What                            | URL                                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Worker metrics                  | https://dash.cloudflare.com/<account-id>/workers/services/view/reader-cloudflare/production/metrics      |
| Sync Worker metrics             | https://dash.cloudflare.com/<account-id>/workers/services/view/reader-cloudflare-sync/production/metrics |
| Observability and saved queries | https://dash.cloudflare.com/<account-id>/workers-and-pages/observability                                 |
| Durable Objects                 | https://dash.cloudflare.com/<account-id>/workers/durable-objects                                         |
| Queues                          | https://dash.cloudflare.com/<account-id>/workers/queues                                                  |

## Log fields

Every line is one JSON object from `log` in `src/log.ts`. Lines that feed a dashboard carry an `event`. A request leaves one line, `http.response`, next to its warnings and errors. An MCP request can hold several API calls, so reader also writes `Request received`, `response` and `Request completed` for each of them.

| Field                         | Type           | On                                                                   | Meaning                                                                                                                                                              |
| ----------------------------- | -------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event`                       | string         | all below                                                            | `http.response`, `http.error`, `queue.consume`, `queue.dlq`, `imap.failure`, `smtp.failure`, `search.fill`, `search.wait`, `image.refused`, `calendar.givenUp`       |
| `message`                     | string         | every line                                                           | Free text; reader's sync handlers key their lines on it, such as `Message sync batch complete` and `Body sync complete`                                              |
| `correlationId`               | string         | every line                                                           | One request or queue message                                                                                                                                         |
| `route`                       | string         | every line of a request                                              | OpenAPI operationId, or `content`, `assets`, `unmatched`                                                                                                             |
| `tenantId`                    | string         | authenticated request lines, queue consumes, `search.fill`           | Stable tenant id, never an email                                                                                                                                     |
| `method`, `path`              | string         | `http.response`, `http.error`                                        | Request method and concrete path                                                                                                                                     |
| `status`                      | number         | `http.response`, `http.error`                                        | HTTP status                                                                                                                                                          |
| `statusClass`                 | string         | `http.response`                                                      | `2xx`, `3xx`, `4xx`, `5xx`                                                                                                                                           |
| `durationMs`                  | number         | `http.response`, `queue.consume`, `search index filled`              | Wall time of the request or delivery                                                                                                                                 |
| `errorKind`                   | string         | 4xx/5xx responses, `http.error`, `queue.consume`, `calendar.givenUp` | `quota`, `validation`, `auth`, `notFound`, `conflict`, `notImplemented`, `imap`, `smtp`, `storage`, `credential`, `interrupted`, `client`, `otherRelease`, `unknown` |
| `accountId`                   | string         | lines inside a delivery for one account                              | Mail account                                                                                                                                                         |
| `syncedCount`                 | number         | `Message sync batch complete`                                        | Envelopes reader's message sync stored in the batch                                                                                                                  |
| `synced`, `skipped`, `failed` | number         | `Body sync complete`                                                 | Bodies reader's body sync stored, already held, or failed in the batch                                                                                               |
| `family`                      | string         | `queue.consume`, `queue.dlq`                                         | Queue family: `sync`, `body`, `mutation`, `smtp`, `fanout`, `calendar`                                                                                               |
| `type`                        | string         | `queue.consume`, `queue.dlq`, `calendar.givenUp`                     | Reader event type, such as `SenderCategoryBackApply`, or `Unreadable`                                                                                                |
| `attempt`                     | number         | `queue.consume`, `queue.dlq`                                         | Delivery attempt of the queue message, or the try of a Workflow                                                                                                      |
| `outcome`                     | string         | `queue.consume`                                                      | `Acked`, `Retried`, or `Unreachable` when the call to the object or Worker that runs the job itself failed or was cut off                                            |
| `d1Queries`                   | number         | `http.response`, `queue.consume` `Acked` and `Retried`               | D1 statements prepared; on `http.response` only the Worker's own, so a request took `d1Queries` plus `tenantD1Queries`                                               |
| `tenantMs`, `tenantD1Queries` | number         | `http.response` of a request that TenantMail answered                | Wall time inside TenantMail, and the D1 statements it prepared, with those of the requests inside an MCP call                                                        |
| `poolWaitMs`                  | number         | `queue.consume` `Acked` and `Retried`                                | Time the delivery waited for the account's pooled IMAP connection                                                                                                    |
| `mailCalls`                   | number         | `queue.consume` `Acked` and `Retried`                                | Calls a job in the sync Worker or the jobs Worker made to the tenant object; jobs that share a call each count it, and a job in the tenant object makes none         |
| `slowestMailCallMs`           | number         | `queue.consume` `Acked` and `Retried`                                | The slowest of those calls                                                                                                                                           |
| `medianMailCallMs`            | number         | `queue.consume` `Acked` and `Retried`                                | The middle value of those calls                                                                                                                                      |
| `place`                       | string         | `queue.consume` of the jobs Worker                                   | The data center the job ran in, such as `AMS`. A job that ended before that was known has none                                                                       |
| `operation`                   | string         | `imap.failure`                                                       | Reader's failure counter, such as `FLAG_PUSH_EXHAUSTED`                                                                                                              |
| `failureKind`, `count`        | string, number | `imap.failure`, `smtp.failure`                                       | Reader's mail failure kind, and how many on `imap.failure`                                                                                                           |
| `indexed`                     | number         | `search index filled`, `search.wait`                                 | Messages in the new search index so far; the fill of a tenant is done at `search index filled`                                                                       |
| `reason`                      | string         | `image.refused`                                                      | Why the image proxy refused an image; the values are in `docs/external-image-proxy.md`                                                                               |

A try of a job in the Workflow `<project>-calendar-jobs` is logged as `queue.consume` with `family` `calendar`, like a delivery. `calendar.givenUp` follows when its last try has failed, and then one more `queue.consume`, for the step that settles what that try left.

`tenantMs` and `tenantD1Queries` come with TenantMail's answer to an API, calendar feed, Microsoft OAuth callback or MCP request. A request that the Worker refused or on which TenantMail threw has neither. Nor has a content read, even one that asked TenantMail for a missing part.

The Worker has no CPU clock, so per-batch CPU is read from `$workers.cpuTimeMs` on the invocation.

## Actions on the admin page

An action on `/admin` that succeeded leaves two lines in the audit log there, with the same actor and email. The first says how the operator confirmed it: `AdminStepUp` with a passkey or a code, or `AdminNoSecondFactor` by an operator who set up neither. The second is the action itself, such as `Disabled`. A first line alone means that the action was refused or did not finish. `Refused` on any of these lines means that nothing was changed.

## Restore of one person's mail

Before a restore, ask the person to stop sending, and to stop scripts that use the `remit` command line and assistants that send mail, until they have looked in Sent. A draft that was sent since comes back as an ordinary draft, and a script that sends all drafts would send it again.

**Put mail back** on `/admin` puts one person's mail database back to a point of the last 30 days. Finding the points and going back to one are two actions. Each asks an operator who set up a second factor for a fresh passkey or code, and leaves a line in the audit log there: `MailPointsFound`, and `MailRestored`, which is written before the restore starts, so that one that breaks off is there too. A second line, `Refused`, means that the bookmark was not valid and nothing happened. The log lines have the event `mail.restore`:

- `mail restore armed` holds `bookmark`, `undoBookmark` and the `tenantId`. It is written before the restart, so the way back is in the log even when the page never got its answer.
- `mail restore checked` holds `putBack`, `stoppedMails`, `newestChange` and `migrationsRunAgain`. With `putBack` false the mail was not put back yet, and it can still go back by itself.
- `mail restore check failed` comes instead of it when the check itself failed. The mail may be back already, so ask the person to look before you start again. It holds `undoBookmark` and the reason.
- `send from before a restore dropped` is one queue job that was not sent, because its mail may have gone out already.

Find them with `npm run logs -- 30 "restore"`. Workers Logs keeps a line for a few days only, and the undo works for 30 days, so write the bookmark down.

## Count of removed mailboxes

**Count** on `/admin` counts what the clean-up of earlier removed mailboxes would delete. It asks an operator who set up a second factor for a fresh passkey or code, and leaves a line in the audit log there. Its log line `removed mailboxes counted` (event `removed-mailboxes.counted`) holds numbers only: `expected`, `counted` and `missing` people, `unfinished`, `mailsWithoutFolder` (stored mails whose folder is gone, which this clean-up leaves), and for each step `touched`, `existing` and `unknown`. `missing` people have a `tenant_key` and no `tenant_account_config`. Find it with `npm run logs -- 30 "removed mailboxes counted"`. A database that cannot be read fails the whole count: the page says that the login site answered 500, and there is no log line and no audit line. The call that failed is in `npm run logs -- 10` with `outcome` `exception`.

## Count of mails that are not listed

**Count unlisted mails** on `/admin` compares, for each folder, the number of mails the server gave at the last sync with the mails Remit lists, and shows where they differ in either direction. It only reads, and asks no mail server. Its log line `unlisted mails counted` (event `unlisted-mails.counted`) holds numbers and folder roles only. `folders` has each folder where the two differ: `mailbox` (a number for this count only), `role` (`Other` for a folder whose role neither the server nor its name tells; a role the person chose is not read), `onServer` (its size), `listed` and `syncing` (its mails are still being read, so a difference is normal). At a server whose folders are labels, such as Gmail, Remit lists a mail with several labels once, so fewer mails say something only in `Junk` and `Trash`. The other folders with fewer are only counted, in `labelFolders`. All Mail is always in `allMail`, with `listedInLabels`: the mails Remit lists in all folders but `Junk` and `Trash`. The server keeps each of those in All Mail, so when `listedInLabels` is far above `onServer`, it shows only a part of All Mail, or many of those mails are gone. A folder with `listed` above `onServer` has mails that are gone from it on the server, or the server shows only a part of it; the count can't tell which. `unreachable` mailboxes belong to people without a `tenant_account_config`. A mail that Remit could not read (`sync_warning`, stage `Header`) is counted too. Equal numbers prove nothing, because a row of a mail that is gone hides a missing one. Find it with `npm run logs -- 30 "unlisted mails counted"`.

## Count of waiting read and star changes

Once for each release, on the scheduler tick between 10 and 15 minutes after the build, every mail object logs how many read and star changes wait for its mail server. It only reads, after the other work of that tick. Find the lines with `npm run logs -- 60 "waiting read and star changes"`.

- `waiting read and star changes counted` (event `flag-changes.counted`) comes once for each mail object, also when nothing waits. `read`, `star` and `other` (the spam mark, which waits in the same table) are totals. `changes` has one entry for each `flag`, `operation` (`add` or `remove`) and `state` (`pending`, `queued` or `processing`), with `waiting`, `withoutMail`, `olderThan20Minutes`, `oldestMinutes` and `newestMinutes`. `withoutMail` is the part of `waiting` whose mail is gone: those never go out. An age counts from the moment the person made the change.
- `waiting read and star changes: all mail objects` (event `flag-changes.total`) comes last and holds `mailObjects`, `counted` and `missing`. Without this line the count did not finish.
- `waiting read and star changes not counted` (event `flag-changes.failed`) comes instead of the first for a mail object that could not be read.

The next release counts again; `npm run builds:retry` makes one without a change.

## Count of accounts being removed

On the first scheduler tick of each hour, after its other work, the app Worker logs one line, `accounts being removed` (event `account-removals.counted`), also when the numbers are 0. It only reads. `accounts` counts the people whose Remit account has to go and isn't gone yet, not mailboxes. `longerThanOneDay` is the part of them that asked more than a day ago; asking again starts that day over. `accounts being removed not counted` (event `account-removals.failed`) comes instead when the count failed. Find both with `npm run logs -- 60 "accounts being removed"`. Dev has no scheduler, so it logs neither.

## Saved queries

`npm run dashboards` creates or updates these saved queries in Observability / Queries, each filtered on `$metadata.service in reader-cloudflare,reader-cloudflare-sync,reader-cloudflare-jobs` and named `reader-cloudflare: ...`. The definitions live in `npm-scripts/dashboards.mjs`. The Observability API has saved queries but no dashboards; each saved query renders its own charts over time.

| Saved query                   | Filter                                                        | Visualize                                                                                      | Group by                                                  |
| ----------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| requests by status class      | `event = http.response`                                       | Count                                                                                          | `statusClass`                                             |
| 4xx and 5xx by route          | `event = http.response`, `status >= 400`                      | Count, top 20                                                                                  | `route`, `statusClass`                                    |
| latency by route              | `event = http.response`                                       | Median, P95 `durationMs`, Count                                                                | `route`, top 20                                           |
| messages synced per account   | `message = Message sync batch complete`                       | Sum `syncedCount`, Count                                                                       | `accountId`                                               |
| bodies synced per account     | `message = Body sync complete`                                | Sum `synced`, `skipped`, `failed`                                                              | `accountId`                                               |
| sync failures per tenant      | `event = queue.consume`, `family = sync`, `outcome = Retried` | Count                                                                                          | `tenantId`, `type`, `errorKind`                           |
| body sync failures per tenant | `event = queue.consume`, `family = body`, `outcome = Retried` | Count                                                                                          | `tenantId`, `type`, `errorKind`                           |
| imap failures                 | `event = imap.failure`                                        | Sum `count`                                                                                    | `operation`, `failureKind`                                |
| queue consumes by family      | `event = queue.consume`                                       | Count, P95 `durationMs`, `poolWaitMs`, `slowestMailCallMs`, Median `medianMailCallMs`          | `place`, `$metadata.service`, `family`, `type`, `outcome` |
| queue dead letters            | `event = queue.dlq`                                           | Count                                                                                          | `family`, `type`                                          |
| scheduler ticks per tenant    | `event = scheduler.tick`                                      | Count, Sum `scanned`, `enqueued`, `redriven`, `redriveFailed`, `sweepFailed`, P95 `durationMs` | `tenantId`, `outcome`                                     |
| errors by kind                | `errorKind exists`                                            | Count                                                                                          | `errorKind`, `event`                                      |

## GraphQL

Queries 5 and 6 go into the GraphQL explorer with variables `{"accountTag": "<account-id>", "since": "2026-10-01T00:00:00Z", "until": "2026-11-01T00:00:00Z"}`.

### 5. Durable Object requests

```graphql
query DurableObjects($accountTag: string!, $since: Time!, $until: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      durableObjectsInvocationsAdaptiveGroups(
        limit: 1000
        filter: {
          scriptName_in: ["reader-cloudflare", "reader-cloudflare-sync"]
          datetime_geq: $since
          datetime_lt: $until
        }
        orderBy: [date_ASC]
      ) {
        dimensions {
          date
          scriptName
          namespaceId
          status
        }
        sum {
          requests
          errors
        }
        quantiles {
          wallTimeP50
          wallTimeP99
        }
      }
    }
  }
}
```

### 6. R2 operations

```graphql
query R2Operations($accountTag: string!, $since: Time!, $until: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      r2OperationsAdaptiveGroups(
        limit: 1000
        filter: { bucketName: "reader-cloudflare-mail", datetime_geq: $since, datetime_lt: $until }
        orderBy: [date_ASC]
      ) {
        dimensions {
          date
          actionType
          actionStatus
        }
        sum {
          requests
          responseObjectSize
        }
      }
    }
  }
}
```
