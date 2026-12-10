# The station

The station is the deployed part of kvwn: one Cloudflare Worker (`apps/station`) that accepts what
Sentry SDKs send, groups errors into issues, and serves the dashboard, REST API, and MCP endpoint.

## How it is laid out

| Path | What it is |
|------|------------|
| `packages/intake` | Pure code: envelope parsing, scrubbing, the event model, fingerprints. No platform dependencies. |
| `apps/station/src/ingest.ts` | `POST /api/<project>/envelope/`. Checks the key, applies the door limits, scrubs, queues. |
| `apps/station/src/consumer.ts` | The queue consumer. Finds or creates the issue, counts, keeps raw samples in R2. |
| `apps/station/src/api.ts` | `/v1/*`. Apps, projects, keys, issues, events, usage and tokens. |
| `apps/station/src/catalogue.ts` | App membership, service environments and DSN keys. |
| `apps/station/migrations/` | The D1 schema. Applied by the deploy, in order. |

## Running it locally

`wrangler dev` runs the Worker in the real Workers runtime with a local D1, R2, queue and rate
limiter. Nothing touches the Cloudflare account.

```sh
cd apps/station
printf 'ADMIN_TOKEN=local-dev-admin-token\n' > .dev.vars     # git-ignored
pnpm exec wrangler d1 migrations apply kvwn --local
pnpm dev                                                     # http://127.0.0.1:8787
```

Create a project and a read token, then send it the recorded fixtures:

```sh
A='authorization: Bearer local-dev-admin-token'
curl -s -X POST -H "$A" -d '{"slug":"smoke-test","name":"Smoke test"}' http://127.0.0.1:8787/v1/projects
curl -s -X POST -H "$A" -d '{"name":"smoke","scope":"read"}'           http://127.0.0.1:8787/v1/tokens

node scripts/smoke.mjs 'http://<publicKey>@127.0.0.1:8787/<id>' --token <read token> --flood
```

For local HTTP, use the public key and project ID from the create-project response with the
`http://` DSN shown above. The smoke script creates issues in that project. Use a dedicated test project when
running it against a hosted station.

## Deploying

Use the Wrangler version pinned by the workspace. Create the station resources in your own
Cloudflare account, then copy the local config to a git-ignored deployment config.

```sh
cd apps/station
pnpm exec wrangler login
pnpm exec wrangler d1 create kvwn
pnpm exec wrangler r2 bucket create kvwn-events
pnpm exec wrangler queues create kvwn-events
pnpm exec wrangler queues create kvwn-events-dlq
cp wrangler.jsonc wrangler.deploy.jsonc
```

1. Set `database_id` in `wrangler.deploy.jsonc` to the ID printed by `d1 create`. If you
   selected different bucket or queue names, update the corresponding bindings.
2. Add a Worker [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
   in a Cloudflare zone you own. For example, add
   `"routes": [{ "pattern": "station.example.com", "custom_domain": true }]` to your config.
   For an isolated staging station use a separate Worker name, D1 database, bucket,
   queues, rate limiter namespaces, and hostname.
3. In R2, create an object lifecycle rule expiring the `events/` prefix after 30 days.
   The station also enforces each app environment's retention policy.

```sh
pnpm exec wrangler d1 migrations apply kvwn --remote --config wrangler.deploy.jsonc
pnpm exec wrangler deploy --config wrangler.deploy.jsonc
pnpm exec wrangler secret put ADMIN_TOKEN --config wrangler.deploy.jsonc
```

Use a long random value for `ADMIN_TOKEN`. It creates projects and scoped tokens for CI and MCP.
Subsequent deploys use the same migration and deploy commands.

For email delivery, enable [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/)
on your account. Add `"send_email": [{ "name": "EMAIL" }]` to the deployment config and set
`ALERT_FROM` and `STATION_URL` in `vars`. Store the operator inbox with
`wrangler secret put ALERT_TO --config wrangler.deploy.jsonc`.

### After a deploy

`GET /health` checks whether the Worker is responding. `GET /health/ready` returns 200 after the
minute cron has completed its uptime and scheduled-job checks. It returns 503 if D1 is unavailable
or a check has yet to complete in the past five minutes.

```sh
curl -fsS https://station.example.com/health
curl -fsS https://station.example.com/health/ready
```

## Adding an app

An app can contain a Worker, a mobile app and other services. Each service has its own numeric
project ID and a DSN key for each environment it reports from.

```sh
printf '%s\n' "$KVWN_STATION_TOKEN" | kvwn station login https://station.example.com
kvwn apps create my-app --name "My app"
kvwn projects create my-app-mobile --app my-app --platform react-native
kvwn projects create my-app-worker --app my-app --platform cloudflare
kvwn keys create my-app-worker staging --events-per-day 500
kvwn keys list my-app-worker
kvwn apps show my-app
```

Set each service's `SENTRY_DSN` to its environment's DSN, in the form
`https://<publicKey>@station.example.com/<id>`. The key determines the environment for errors and
sessions. Use `kvwn keys revoke <service> <public-key>` to disable a key. Revocation can take up
to 30 seconds to reach other Workers locations.

During migration, each existing project gets a provisional app and the production environment.
Its existing DSNs keep working. Move a service into a shared app with
`kvwn apps attach <app> <service>`. The migration carries legacy daily usage and issue counts
into production because those totals were recorded before keys identified an environment.

Fleet import takes a JSON inventory assembled from the deployment platform, the Worker settings,
mobile build variants, and the old project's list. Each app has a slug and a list of services.
Each service has a slug and optionally a name, platform, and list of environments. Keep sources
whose owner or environment is uncertain in the inventory's `unmatched` list.

```sh
kvwn apps import inventory.json --json
kvwn apps onboard my-app inventory.json --apply
kvwn coverage
kvwn coverage record my-app-worker production kvwn
```

The import previews changes by default. Apply provisions catalogue records and DSN keys. Record
the destination once the client has deployed. Coverage shows the configured destination and the
most recent report hour. A report from the hour of a cutover needs verification because the
hourly counter cannot establish whether it arrived before or after the change.

## Uptime and alerts

```sh
kvwn checks add my-app web https://example.com/health
kvwn checks --app my-app
kvwn checks show 1 --json
```

KVWN probes configured HTTPS endpoints once a minute and records an outage after two consecutive
failures. A successful probe closes the outage. Check history includes hourly counts and latency.
Production outage, recovery, issue and quota alerts go to the email outbox. Set the Worker
`ALERT_TO` secret to the operator inbox to deliver them with Cloudflare Email Sending.
An app environment can send ten individual alerts in a rolling hour. Unsent overflow from an hour
that reached the ceiling is grouped into one email with counts by alert type.

The weekly fleet email summarises open production insights and recently closed
findings on Mondays after 14:00 UTC. It links to the full insights page and uses
the same email sender and recipient as operational alerts.

### Scheduled jobs

```sh
kvwn jobs add my-app reconcile --interval-minutes 60 --grace-minutes 5 --runtime-minutes 15
kvwn jobs ping 1 "$RUN_ID" --status running
kvwn jobs ping 1 "$RUN_ID" --status ok
kvwn jobs show 1 --json
```

Use the same run ID for start, completion and retries. Report a failed run with
`--status error`. The minute cron detects missing starts and runs that exceed their
expected runtime. Production failures, misses and timeouts enter the email outbox.
For a Sentry SDK check-in, set `--sdk-project` to the service that owns the job when
registering it. KVWN accepts that project's check-ins in the environment pinned to
its DSN. Jobs using `kvwn jobs ping` need an upload token and can omit `--sdk-project`.

## Hosted dashboard and MCP

Protect the dashboard path (`/app` and `/app/*`) with a
[Cloudflare Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).
Set `DASHBOARD_AUD` as a Worker secret to that application's audience tag, then open
`https://station.example.com/app` and sign in. SDK and API clients authenticate on their own paths. Pick an app and environment to see its services,
open issues and uptime checks. An issue links to its retained, scrubbed events. Each uptime check
links to hourly results and outage history. Use **Usage** to see accepted and refused reports.

The MCP endpoint is `https://station.example.com/mcp` over Streamable HTTP. Use an existing station
bearer token. A read token can inspect apps, issues, events, usage and checks. A write token can
also triage issues. Tool output marks event and issue text as untrusted telemetry.

## Environment policy

```sh
kvwn apps policy my-app --environment staging --json
kvwn apps policy my-app --environment staging --alerts enabled --raw-retention-days 7
```

Production email is enabled by default. Other environments can opt in. Each app
environment has its own email budget and overflow digest. Enabling email applies to
new alerts. The dashboard and the `get_environment_policy` MCP tool show the policy.
Changing it requires an admin token.

All environments start with 30 days of raw error retention. Shortening it hides
expired copies immediately and the hourly cleanup removes their objects and rows.
Use zero to skip storing raw copies. Issue counts, tags and session summaries
continue to aggregate.

## Incidents

```sh
kvwn incidents --app my-app
kvwn incidents show 1 --json
kvwn incidents acknowledge 1
kvwn incidents note 1 --detail 'The canary recovered after the rollback.'
kvwn incidents resolve 1 --detail 'Health checks are passing again.'
kvwn bundle --incident 1 --json
kvwn incidents review 1 > incident-1-review.md
```

Production outages, post-change error spikes and crash-free alerts open an incident
or update the open incident for that app environment. The incident page ranks changes
linked to spike alerts ahead of changes from the 30 minutes before it opened. A write token lets the CLI
and MCP acknowledge, annotate, and resolve incidents with an attributed timeline.
The spike rule compares the first 30 minutes after a recorded deployment to the
preceding window and requires at least 10 reports and a threefold increase.

Download the evidence from the incident page, call `get_incident_bundle` over MCP,
or use `kvwn bundle --incident`. The export includes the incident timeline, candidate
changes, Worker metrics and up to five retained stack samples from that environment.
Use `--out <directory>` to write JSON to a file. The review draft includes measured
acknowledgement and resolution times and leaves space for the confirmed cause and
follow-ups. An agent can request it with `draft_incident_review`.

## Objectives and insights

```sh
kvwn objectives --app my-app --environment production --json
kvwn insights --app my-app --all --json
```

The station measures 99.9% uptime over the last 30 days once there are at least 60
probe minutes and a recent result. Mobile services show a 99.5% crash-free objective
after 50 sessions. The app board shows the measured rate and remaining error budget.
An hourly evaluation tracks services still on Sentry, changed destinations with no
telemetry, quota pauses and objective shortfalls. Findings close when the evidence clears.

### Incident runbooks

```sh
kvwn incidents runbook set my-app ./runbook.txt --environment production
kvwn incidents runbook my-app --environment production --json
kvwn incidents show 123
```

An admin can save plain-text instructions for each app environment. The station
records the latest author and time. Active incidents show the runbook and a
ForgeGraph rollback command when the nearest preceding change is a known
deployment. Review the candidate deployment in ForgeGraph before running the
command. The dashboard, CLI and MCP use the same incident details.

## Cloudflare Worker metrics

```sh
kvwn metrics bind my-worker my-app-worker --environment production
kvwn metrics --app my-app --days 1 --json
```

Set `CF_ANALYTICS_ACCOUNT_ID` to the Cloudflare account ID and `CF_ANALYTICS_TOKEN`
to a token with Account Analytics Read on that account. The station queries all bound
Workers once per hour, starting at :15 UTC. It refreshes the last three complete hours to account for
ingestion delay and retains hourly samples for 90 days. The 99.9% Worker objective
uses successful invocations as reported by Cloudflare and needs at least 1,000 samples
in 30 days. HTTP endpoint availability is measured separately by the uptime checks.

A production Worker opens a SEV2 and queues one email when it burns the 30-day error
budget at 14.4 times the allowed rate over one complete hour, or at six times the
allowed rate over six complete hours. Each window needs at least 200 invocations and
three invocation errors to alert. One alert covers a continuous burn. A measured
recovery re-arms it. Staging signals appear in the dashboard and in
`kvwn insights --environment staging`.

Baseline findings compare an hour with the same UTC hour over the preceding four
weeks. The comparison needs at least two historical hours and 200 invocations in each
hour used. Error-rate findings require five current errors and twice the historical
rate or twice the SLO's error rate, whichever is higher. Latency findings use 1.5
times the median historical wall time p95. Findings appear on the app page and in
`kvwn insights` and MCP.

### Workers without an SDK

Map the producer with `kvwn metrics bind`, then add the station as a tail
consumer in the producer's Wrangler config. Use `kvwn-staging` for producers
in an isolated station test and `kvwn` for production producers.

```json
{ "tail_consumers": [{ "service": "kvwn" }] }
```

KVWN records uncaught exceptions and CPU or memory limit failures through
the standard event queue. It uses the producer's mapped environment, omits
request data and console logs, and keeps frames when the runtime provides
them. Cloudflare can deliver an exception with only a type and message.
Attach the tail consumer to Workers that lack the SDK to avoid duplicate
reports and unnecessary tail invocations.

### Queue and D1 metrics

```sh
kvwn metrics bind-resource queue <queue-id> uploads my-app-worker --environment production
kvwn metrics bind-resource d1 <database-id> state my-app-worker --environment staging
kvwn metrics resources --app my-app --environment production --kind queue --days 2 --json
```

The station collects analytics for explicitly mapped resources using the same Cloudflare
account token as Worker metrics. Each resource has one owning service and environment.
Queues show reads, writes, dead letters, mean backlog and mean consumption lag in
complete UTC hours. D1 shows row and query counts, query-batch latency p90 and peak
storage by UTC day. The latest D1 day is updated as data arrives. An empty window may
mean Cloudflare has no readings for that resource.

Open **Platform** for fleet-wide readings or open an app and pick its environment.
The history is retained for 90 days and is available through `GET /v1/platform-metrics`,
`kvwn metrics resources`, and the `query_resource_metrics` MCP tool.

KVWN flags a queue when its mean backlog rises across three consecutive complete hours
and grows by at least ten messages. It flags a D1 database when the previous UTC day's
query-batch p90 is at least twice its recent daily median and at least 5 ms slower.
The latency comparison needs at least 100 queries on the measured day and on each of
at least three baseline days in the preceding week. Findings appear on the app page
and in the weekly production digest. They close when a later reading shows recovery.

## Releases and changes

```sh
kvwn releases --app my-app --environment production --json
kvwn changes --app my-app --environment production --json
kvwn changes record my-app-worker "$CI_COMMIT_SHA" --kind deploy --source forgegraph --external-id "$DEPLOYMENT_ID"
```

Use a stable deployment, build, or store submission ID as `--external-id` when reporting
a change from CI. The station treats a retry with that ID as the same change. An `upload` token
can record changes and cannot read app or issue data. The dashboard and MCP show the same
timeline, crash-free session rate, and release adoption. The station aggregates the last 30 days
by default. A production mobile release with at least 50 reported sessions in the previous 24
complete hours can send a crash-free rate alert below 99.5%.

### Importing provider changes

Run these commands where the provider CLI already has access. Give the reporting
job a KVWN token with `upload` scope. Provider credentials stay outside the hosted
station. A five-minute ForgeGraph poll gives the incident detector time to correlate
deployed revisions with error spikes.

```sh
# Run inside the ForgeGraph app checkout.
forge deploy history --stage production --json |
  kvwn changes import forgegraph my-worker --environment production

# Use the native application ID and the exact lane that produced the build.
preflight apps status pfapp_my_app --platform ios --json |
  kvwn changes import preflight my-mobile --environment production \
    --source-app pfapp_my_app --platform ios --profile beta \
    --bundle-id com.example.myapp --include-store
```

Imports keep the last seven days of provider evidence. They can run again with the
same input. Scheduled jobs can use `--since-minutes 30` to overlap recent runs
without uploading a week of duplicate records. For mobile, the build lane,
platform, and app ID have to match. Builds
with a known version and build number use the SDK's `bundle@version+build` release.
An optional published store entry with only a marketing version appears as
`bundle@version`. Preflight can return exit code 2 with a valid JSON release status
when a store step requires a person. Scheduled jobs can save that response and
import it when present. Use the existing record command for signed OTA publishes
and migration receipts.

## JavaScript source maps

Upload maps from the same build that sets the SDK release. Use a CI token with
`upload` scope and set `KVWN_STATION_URL` and `KVWN_STATION_TOKEN` in CI.

```sh
# A build folder containing assets/*.js.map
kvwn sourcemaps upload my-web ./dist --release "$RELEASE"

# One bundle whose runtime path is known
kvwn sourcemaps upload my-mobile ./index.android.bundle.map \
  --path index.android.bundle --release "$RELEASE" --environment staging
```

The station looks for a matching debug ID in the event's debug images, then an exact
release and generated path. Maps are scoped to a service and environment. The event view
and `kvwn events show` display mapped frames when a map is available. Uploads after ingest
also work. Mapping at read time preserves the original event and issue ID.

What an app's developers should expect to differ from Sentry:

- **Transactions, replays, profiles, attachments and logs are dropped.** The station tells the SDK
  so on every response, and the SDK stops sending them.
- **IP addresses, cookies, auth headers, request bodies and the user's email and name are removed**
  before anything is stored. The user id is kept.
- **A repeated error is refused past 30 a minute** and an environment past 300 a minute, with HTTP 429.
  The SDK backs off for a minute and reports how many it dropped.
- **Each service environment defaults to 5,000 accepted errors per day.** Its pause ends at midnight UTC.
  Raw samples have independent limits too. An issue keeps the same ID across environments.

## Reading it

```sh
kvwn issues                                  # unresolved issues, every app, most recent first
kvwn issues --app my-app --environment staging
kvwn issues --project my-app --query timeout
kvwn issues show my-app 6a32f09b             # counts, releases, breakdown, stored events
kvwn events show my-app 5fb5d1384482         # one event in full: stack, device, breadcrumbs
kvwn issues resolve my-app 6a32f09b          # comes back as "regressed" if it happens again
kvwn events --days 7                         # what arrived and what became of it, per day
kvwn events --project my-app-worker --environment staging
kvwn station                                 # where the station is and whether the token works
```

Every command takes `--json`. The token is read from `KVWN_STATION_TOKEN`, or from
`~/.kvwn/station-token`, which `kvwn station login` writes readable by its owner only. For CI and
agents, make a narrower token than the admin one: `POST /v1/tokens` with a `read` or `write` scope.

Exit codes follow the rest of kvwn: 2 when the station is not set up or refuses the token, 1 for
a name that does not exist, 3 when the station or the network fails.

## Operating notes

- **The consumer must run one batch at a time** (`max_concurrency: 1` in `wrangler.jsonc`). It
  reads an issue and then writes it; two batches at once could both decide an error is new.
- **Events that cannot be applied go to `kvwn-events-dlq`** after five tries. kvwn's own Queues
  view (`kvwn`, then the queues pane) shows its backlog.
- **The station cannot report its own failures to itself.** Its errors go to its Worker log, which
  `kvwn errors kvwn` reads.
- **Per-request logs are off for the station** on purpose: they would record the address of every
  device that reports to it, and they are what Cloudflare bills by volume.
- **Refusal counts in `usage_hourly` are approximate.** They are added up in memory and written at
  most every ten seconds, so that a flood of refusals costs no database writes.
- **A replayed event id is counted again.** The station does not remember event ids, so sending the
  same envelope twice counts two events and keeps one raw copy. SDKs never do this.
- **`events` rows outlive their raw copies** until the cleanup job arrives with the cron handler
  (Phase 2). Asking for such an event answers 404, "this event's raw copy has expired".
