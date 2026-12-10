# Developer notes: Effect 4 + Cloudflare API findings

Pinned: `effect@4.1.4`, `@effect/platform-node@4.1.4`. Re-verify against the installed declarations on version bumps.

## Effect 4 API cheatsheet (what differs from v3)

- Services: `class Foo extends Context.Service<Foo, Shape>()("kvwn/Foo") {}` (there is no
  `Effect.Service`). Layers: `Layer.effect(Foo, Effect.gen(...))`, `Layer.succeed`, `Layer.unwrap`,
  `Layer.mergeAll`, `Layer.provide`, `Layer.provideMerge`.
- Schema: `effect/Schema`. `Schema.Struct`, `Schema.Array`, `Schema.NullOr`, `Schema.optional`,
  `Schema.Record(Schema.String, Schema.Unknown)`, `Schema.Literals([...])`, `Schema.Union([...])`.
  Decode with `Schema.decodeUnknownEffect(S)(input)`, `decodeUnknownSync`, `decodeUnknownResult`
  (returns `Result` with `_tag: "Success" | "Failure"`). Errors: `Schema.TaggedError<Self>()("Tag", fields)`.
- HTTP client: `effect/http` → `HttpClient`, `HttpClientRequest`, `HttpClientResponse`.
  Requests: `HttpClientRequest.get/post/put/delete(url)`, `.pipe(HttpClientRequest.bearerToken(t))`,
  `HttpClientRequest.bodyJsonUnsafe(obj)`, `bodyText`. Response: `response.status`, `response.json`
  (Effect), `response.text`, `response.stream`, `response.headers`. Retry:
  `HttpClient.retryTransient({ retryOn: "response-only", times, schedule })`.
  Node layer: `NodeHttpClient.layerUndici`. Test stub: `HttpClient.make((request) => Effect.sync(() =>
  HttpClientResponse.fromWeb(request, new Response(...))))`. Request body tag for text/json bodies is
  `"Uint8Array"` with `.body` bytes.
- CLI: `effect/cli` → `Command.make(name, { flag: Flag.String("x") }, handler)`,
  `Flag.Boolean/String/Int/Literals`, `Flag.withDefault`, `Flag.optional` (→ `Option`),
  `Flag.withDescription`, `Argument.String`, `Command.withSubcommands([...])`,
  `Command.withSharedFlags({...})` on the parent, and subcommands read them with `yield* parent`.
  `Command.run(cmd, { version })` reads args from `Stdio`; needs `NodeServices.layer`.
- Cause: `Cause.findErrorOption(cause)` → `Option<E>`, `Cause.pretty(cause)`.
- Effect: `Effect.orElseSucceed`, `Effect.ignore`, `Effect.cached`, `Effect.catchCause`,
  `Effect.catchTag`, `Effect.mapError`, `Effect.flip`, `Effect.provideService`.
  `Effect.catchAll` does not exist (use `catchCause` / `catchTag`).
- Platform: `FileSystem.FileSystem` / `Path.Path` from `effect`; layers `NodeFileSystem.layer`,
  `NodePath.layer`. `fs.exists`, `fs.readFileString`, `fs.writeFileString`, `fs.makeDirectory(p,
  { recursive: true })`, `fs.readDirectory`, `fs.glob`.
- Sockets: `effect/socket` → `Socket`; Node: `NodeSocket.layerWebSocketConstructor` (uses
  `ws`). HttpApi: `effect/http-api` → `HttpApi`, `HttpApiGroup`, `HttpApiEndpoint`,
  `HttpApiBuilder`, `HttpApiClient`. Server: `NodeHttpServer.layer(() => createServer(), { port })`.
- Stream: `Stream.fromQueue`, `Stream.unwrap`, `Stream.runForEach`, `Stream.take`, `Stream.map`.

## Cloudflare API facts (verified live)

- Base `https://api.cloudflare.com/client/v4`. Envelope `{ success, errors: [{code,message}] | null,
  messages, result }`. `errors` can be `null` (versions endpoint).
- Auth: wrangler 4.x OAuth config lives at `~/.wrangler/config/default.toml`
  (`oauth_token`, `refresh_token`, `expiration_time`, `scopes`). Refresh: POST
  `https://dash.cloudflare.com/oauth2/token` form `grant_type=refresh_token&refresh_token=&client_id=
  54d11594-84e4-41aa-b438-e81b8fa78ee7`. The OAuth token has scopes for scripts, tail, etc. but
  **NOT** Workers Observability: telemetry endpoints return `{code: 10000, "Authentication error"}`.
  A user API token with "Workers Observability: Read" is required; `CLOUDFLARE_API_TOKEN` wins over
  wrangler when set.
- `GET /accounts/{a}/workers/scripts` → array of `{id, created_on, modified_on, compatibility_date,
  compatibility_flags, handlers, has_assets, last_deployed_from, logpush, tail_consumers}`.
- `GET …/scripts/{name}/settings` → `{compatibility_date, compatibility_flags, bindings: [{name,type,
  ...}], observability?: {enabled, head_sampling_rate, logs?}, tail_consumers, logpush, placement,
  annotations}`. Secret bindings have type `secret_text` with no value.
- `GET …/scripts/{name}/deployments` → `{deployments: [{id, source, strategy, author_email,
  annotations: {"workers/triggered_by"}, versions: [{version_id, percentage}], created_on}]}`.
- `GET …/scripts/{name}/versions` → `{items: [{id, number, metadata: {created_on, source,
  author_email, has_preview}, annotations}]}`; `GET …/versions/{id}` adds `resources: {script,
  script_runtime, bindings}` (no code).
- `GET …/scripts/{name}/content/v2` → `multipart/form-data`, one part per module
  (`Content-Disposition: form-data; name="…js"`, `Content-Type: application/javascript+module`),
  sourcemap parts are `application/source-map` when `upload_source_maps = true`.
- Tail: `POST …/scripts/{name}/tails` (body `{filters: [...]}` optional) → `{id, url, expires_at}`;
  connect websocket to `url` with subprotocol `trace-v1` and header `Sec-WebSocket-Protocol: trace-v1`;
  `DELETE …/tails/{id}` when done. Messages are JSON `TailEventMessage`:
  `{outcome: "ok"|"exception"|"exceededCpu"|"exceededMemory"|"canceled"|"unknown", scriptName,
  scriptVersion?: {id, tag?, message?}, entrypoint?, eventTimestamp (ms), event: {request: {url,
  method, headers, cf}, response?: {status}} | {cron, scheduledTime} | {queue, batchSize} |
  {rpcMethod} | {mailFrom, rcptTo, rawSize} | {scheduledTime} (alarm) | {consumedEvents} (tail) |
  {type: "overload"|"overload-stop", message}, logs: [{level, message: unknown[], timestamp}],
  exceptions: [{name, message, timestamp, stack?}], diagnosticsChannelEvents?, truncated?}`.
- Observability query: `POST /accounts/{a}/workers/observability/telemetry/query` body
  `{queryId: string, timeframe: {from: ms, to: ms}, view: "events"|"invocations"|"calculations",
  limit ≤ 2000, offset?: string (cursor), parameters: {datasets: ["cloudflare-workers"],
  filters: [{key, operation, type: "string"|"number"|"boolean", value?}], filterCombination?: "and",
  calculations: [{operator: "count"} | {key, operator: "p99"|"avg"|"max"|..., keyType}],
  groupBys: [{type: "string", value: "$metadata.service"}], needle?: {value, isRegex?, matchCase?},
  orderBy?: {value, order}}}`. Filter operations: `eq, neq, gt, gte, lt, lte, includes,
  not_includes, starts_with, ends_with, regex, exists, is_null, in, not_in`.
  Response `result.events.events[]` rows: `{dataset, timestamp (ms), source: string|object,
  $metadata: {id, requestId, service, type ("cf-worker-event"|"cf-worker-log"), level, message,
  error, url, statusCode, duration, coldStart, trigger, account, region, ...},
  $workers?: {scriptName, eventType, requestId, outcome, wallTimeMs, cpuTimeMs, event: {request:
  {url, method, path?, headers?}, response?: {status}} | ..., scriptVersion, entrypoint,
  truncated, executionModel}}`; `result.calculations[].aggregates[]: {value, count, groups:
  [{key, value}]}` and `series[].data[]`. Well-known keys: `$metadata.service`,
  `$metadata.requestId`, `$metadata.level`, `$metadata.error`, `$workers.outcome`,
  `$workers.event.request.method`, `$workers.event.request.url`, `$workers.event.response.status`,
  `$workers.wallTimeMs`, `$workers.cpuTimeMs`, `$workers.scriptVersion.id`.
  `POST …/telemetry/keys` body `{datasets, from, to, limit, keyNeedle?}` → `[{key, type, lastSeenAt}]`.
  `POST …/telemetry/values` similar with `key`.

## Live tail (trace-v1) facts (verified live 2026-09-09)

- Frame keys: `wallTime`, `cpuTime` (ms, top level), `truncated`, `executionModel`, `outcome`,
  `scriptVersion.id`, `scriptName`, `diagnosticsChannelEvents`, `exceptions`, `logs`,
  `eventTimestamp` (ms), `event`. There is **no request id**; `Invocation.requestId` is the
  `cf-ray` request header when present, else `tail-<ts36>-<fnv1a>` (see `model/trace.ts`).
- 404s arrive as `outcome: "ok"` with `event.response.status: 404`. `event.request.cf.colo` is the colo.
- Connect with `new ws.WebSocket(url, "trace-v1", { headers: { "User-Agent": ... } })`; the server
  echoes `trace-v1` as the accepted protocol. wrangler sends `{"debug":false}` as its first frame; we do
  too. ws-level pings get pongs.
- Deleting the tail server-side does **not** close the websocket (observed >80s silence, pongs still
  answered). Only socket close/error triggers the reconnect loop; expiry is handled by proactively
  re-creating the tail 60s before `expires_at` (fresh POST, then DELETE of the old id).
- `Tail.open` is a `Stream.callback`; the frame handler is synchronous (`Queue.offerUnsafe`) because
  `Socket.runRaw` forks handlers that return Effects into a FiberSet (ordering would be lost).
  `Socket.runRaw` fails with `SocketError`/`SocketCloseError` on **every** close code by default.
  Consumers must run the stream inside a scope that ends on client disconnect so the DELETE finalizer runs.

## Workers Logs row shapes

The Workers Logs API returns the following row shapes.

- **Row types.** Invocation summaries are `$metadata.type = "cf-worker-event"`. Log lines are
  **`cf-worker`** — there is no `cf-worker-log`. Never filter *for* the log type; filter
  `$metadata.type neq "cf-worker-event"` so an added or renamed log type still matches.
- **Log rows carry `$workers`** (`event`, `eventType`, `requestId`, `scriptName`, `scriptVersion`,
  `spanId`, `traceId`, `truncated`) but **no `outcome`, `wallTimeMs` or `cpuTimeMs`**. So the
  presence of `$workers` does not identify a summary row; `outcome` does.
- **`$metadata` on both types**: `id`, `requestId`, `rayId`, `traceId`, `spanId`, `service`,
  `level`, `message`, `trigger` (e.g. `"GET /"`), `origin` (`"fetch"`), `account`, `type`.
  Not present on healthy rows: `statusCode`, `duration`, `url`, `error`, `coldStart`, `region`.
- **`$workers.event`** for a fetch is `{ request: { url, method, headers, cf }, path, response:
  { status } }` — note **`event.path` exists** alongside the full URL, so
  `$workers.event.path` is likely a better path filter than `includes` on the URL. Unverified as
  a *filterable* key; do not switch until a query can be run.
- `$workers.scriptVersion` is `{ id: "<uuid>" }`; `source` on a log row is the structured object
  the Worker logged.
- `$metadata.account` is the real account id — scrub it when recording fixtures, along with
  `event.request.headers` (cookies) and most of `cf`.

Example rows live in `packages/core/test/fixtures/telemetry-events.sanitized.json` and are asserted
in `telemetry-sanitized.test.ts`.

### Verified against the live query API (2026-09-10)

Run directly against the telemetry query API. Three of our guesses were wrong:

- **Filter groups need `kind`.** A nested group without `kind: "group"` is rejected with HTTP 400.
  With `kind: "group"` (and `kind: "filter"` on its children) it is accepted. Flat filters work
  with or without `kind`. This is why `--status error` returned a 400 for every worker.
- **`in` with an array value is rejected** (HTTP 400). Use an OR group of `eq` filters instead —
  verified to return exactly the matching rows. `hydrate` and the log-row re-attach both use it.
- **There is no cursor in the response.** `result` has `run`, `events`, `statistics`; `result.events`
  has `events`, `fields`, `count`, `series` — no `cursor` at either level. Pagination has to be
  time-based, which is what the `ts:<ms>` cursor does.
- **`timestamp` is not a usable calculation key.** `min(timestamp)`/`max(timestamp)` are accepted
  and echo their aliases but come back with zero aggregates, while `max($workers.wallTimeMs)`
  returns a real value — so the calculations path is fine and the key is not. Error-group first/last
  seen therefore come from each group's sample and are flagged `timesKnown: false`.
- Calculations echo `calculation` as `min(timestamp)` / `max($workers.wallTimeMs)` and preserve
  `alias`, so selecting by alias works.

- **Counts are sample-extrapolated.** Aggregates carry `sampleInterval` (100 on a busy worker,
  i.e. 1% head sampling), and `value`/`count` are already scaled up by it — which is why request
  counts come back as round multiples. Percentiles are real percentiles of the sampled set, not
  scaled. Long-running SSE and tail connections can push p99 into the minutes even when the
  median is under a second. Treat request and error counts as estimates.

### Error rows (verified 2026-09-10)

A failing Worker invocation can produce two rows with different meanings for the error field.

| row | `$metadata.error` | where the truth is |
|-----|-------------------|--------------------|
| `cf-worker-event` (the invocation summary, `level: "error"`) | the **request line** — `"GET https://…/boom"` | `$workers.outcome: "exception"` |
| `cf-worker` (the log row, `level: "error"`) | the **message only** — `"Cannot read properties of undefined (reading 'total')"` | `source.exception: { name, stack, timestamp }` |

Two consequences, both of which were bugs here:

- **The exception name is only in `source.exception.name`.** Building it from `$metadata.error`
  alone reports every failure as a plain `Error`, because that string carries no name. The stack is
  in `source.exception.stack` (already handled). `assembleInvocations` now prefers the
  `source.exception` name and treats `$metadata.error` as the message.
- **Error grouping must exclude summary rows.** Grouping by `$metadata.error` filtered only on
  `level = "error"` also picks up summaries, so request URLs turn into error groups. The grouping
  query now adds `$metadata.type neq "cf-worker-event"`.

Recorded rows: `packages/core/test/fixtures/telemetry-errors.sanitized.json`, asserted in
`error-rows.test.ts`.

**Ingestion is slow for a new Worker.** The probe's rows did not appear for roughly 15 minutes
after its first requests, while an established worker returned rows throughout — so an empty result
right after a deploy means "wait", not "misconfigured". Cloudflare's own
`workersInvocationsAdaptive` analytics never attributed the probe's traffic to its script name at
all during that window, so analytics is not a reliable cross-check for a fresh Worker either.


## Queues and D1 (verified live 2026-09-15)

Both are reachable on the **wrangler OAuth login**, unlike Workers Observability. A monitor can
therefore show queue and database health with no `CLOUDFLARE_API_TOKEN` at all, while the Workers
panes still need one.

- `GET /accounts/{a}/queues` → array of `{queue_id, queue_name, created_on, modified_on,
  settings: {delivery_delay, message_retention_period}, producers_total_count,
  producers: [{script, type}], consumers_total_count, consumers: [{consumer_id, script, type,
  settings: {batch_size, max_retries, max_wait_time_ms, max_concurrency, retry_delay}}]}`.
  `max_concurrency` is `null` when unset — not 0.
- `GET /accounts/{a}/queues/{queue_id}/metrics` → `{backlog_count, backlog_bytes,
  oldest_message_timestamp_ms}`. Exact and point-in-time. `oldest_message_timestamp_ms` is `0`,
  not null, when nothing is queued — treat 0 as absent.
- `GET /accounts/{a}/d1/database` → array of `{uuid, name, created_at, version, num_tables,
  file_size, jurisdiction}`. Note `num_tables` reads 0 for databases that clearly have tables, so
  it is not trustworthy; `file_size` is.

### GraphQL Analytics (`POST /client/v4/graphql`)

Not account-relative: the account goes in `filter: {accountTag}`, not the path. The Cloudflare
`{success, errors, result}` envelope does **not** apply — the body is `{data, errors}`, and a
failed query still answers **HTTP 200** with a populated `errors` array. Anything decoding these
must check `errors` rather than the status.

- `queueMessageOperationsAdaptiveGroups` → `count`, `avg {lagTime retryCount}`, `sum {bytes}`,
  dimensions `{queueId, actionType, consumerType, outcome}`. `actionType` is
  `WriteMessage|ReadMessage|DeleteMessage`; `outcome` (`success|dlq|fail`) is only set on deletes.
  `lagTime` is 0 on write rows, so averaging across all rows understates lag — average over read
  rows only.
- `queueBacklogAdaptiveGroups` → `avg {messages bytes}` by `queueId`. The docs also name a plural
  `queuesBacklogAdaptiveGroups`; the **singular** is the real one (the plural errors, and an
  unknown field is an error, whereas the singular returns `errors: null` with an empty array for an
  idle queue).
- `queueConsumerMetricsAdaptiveGroups` → `avg {concurrency}` by `queueId`.
- `d1AnalyticsAdaptiveGroups` → `sum {readQueries writeQueries rowsRead rowsWritten}`,
  `quantiles {queryBatchTimeMsP90}` by `databaseId`.
- `d1StorageAdaptiveGroups` → `max {databaseSizeBytes}` by `databaseId`. Returns rows for
  databases the analytics dataset has no row for, so the two must be merged, not zipped.
- D1 datasets filter on `date_geq`/`date_leq` (`YYYY-MM-DD`), while the queue datasets filter on
  `datetime_geq`/`datetime_leq` (ISO). Contrary to the D1 docs, which list only `date`,
  introspection of `AccountD1AnalyticsAdaptiveGroupsDimensions` shows `datetime`,
  `datetimeMinute`, `datetimeFiveMinutes`, `datetimeFifteenMinutes`, `datetimeHour`,
  `datetimeSixHours`, plus `databaseRole`, `servedByRegion` and `servedByInstance`.
- Introspecting `__type(name: "Account")` returns nothing useful; the account type is named
  something else, so discover datasets by querying them rather than by listing fields.

## Runtimes: Node and Bun (verified 2026-09-15)

- **Node cannot load JSX at all.** A `.tsx` file fails with `ERR_UNKNOWN_FILE_EXTENSION`; type
  stripping removes types but does not transform JSX. Compiled `dist/` is unaffected, so this only
  bites when running from a checkout.
- **Bun runs everything from source**: TypeScript, JSX, and the `ws`-backed tail websocket. Verified
  by streaming live invocations under both runtimes (Node 7 events, Bun 4, over 25s on the same
  worker).
- **`NodeHttpClient.layerUndici` does not work under Bun.** Every request fails with
  `HttpClientError: Transport error`, which reads like an auth problem and is not: Bun's own `fetch`
  reaches the same URL fine, and the identical program works under Node. Undici's dispatcher is the
  part Bun does not support.
- **Use `FetchHttpClient.layer` instead.** It behaves identically on both runtimes, for JSON and for
  streamed non-JSON bodies (the shape the multipart sourcemap fetch needs).
- TypeScript needs `"jsx": "react-jsx"` in any package that *resolves into* a `.tsx` file, not just
  the one that contains it — the CLI contains no JSX but type-resolves across the workspace link
  into `@kvwn/tui/run`.
- vitest's `include` must name `tsx` explicitly. A renamed test file that no longer matches is
  silently **not collected**, and the run still reports success.
- **`publishConfig` only applies at pack time.** Building `dist/` does not change how anything
  resolves inside the workspace: the in-repo `exports` still point at the sources. So a built
  `dist/` does not let Node run the JSX monitor from a checkout — only a published install, or Bun,
  does.

## OAuth refresh: the body must carry its own content type (fixed 2026-09-15)

kvwn's wrangler OAuth refresh had never worked. It built the request as

```ts
HttpClientRequest.setHeader("Content-Type", "application/x-www-form-urlencoded"),
HttpClientRequest.bodyText(form),   // <- no content type argument
```

`bodyText` without a content type sets `text/plain`, **overwriting** the header set immediately
before it. Cloudflare then cannot parse the form and answers HTTP 400 with
`{"error":"invalid_request","error_description":"... The POST body can not be empty."}` — which
reads like a transport or auth problem and is neither.

Use `HttpClientRequest.bodyUrlParams(UrlParams.fromInput({...}))`, which sets
`application/x-www-form-urlencoded` itself and cannot be undone by ordering.

Verified against the live endpoint with a deliberately invalid refresh token: the shipped
construction is rejected as an empty body under **both** undici and fetch, and both succeed
(reaching `invalid_grant`, meaning the form parsed) when the content type travels with the body.
The bug is independent of the HTTP client — it was masked because the refresh path only runs at
the moment a token expires.

## OpenTUI (adopted 2026-09-15, replacing Ink)

- `@opentui/core` + `@opentui/react` 0.5.11, React ≥ 19.2. `tsconfig` needs `"jsx": "react-jsx"` and
  `"jsxImportSource": "@opentui/react"` — in **every** package that type-resolves into a `.tsx`
  file, so the CLI too, or `<box>` is checked against React DOM's intrinsics.
- **Node cannot run it** (Node 24: "OpenTUI native FFI is not available for this runtime yet";
  the package declares `node >= 26.4`). So component tests run under `bun test`
  (`packages/tui/test/tui`, root `test:tui`) and are excluded from vitest; the pure tests stay in
  vitest. `--once`/`--json` use `text.ts`, which imports no terminal library and runs anywhere.
- Components return `ReactNode`, not `ReactElement`: OpenTUI's JSX runtime types elements as
  `ReactNode`.
- Test renderer: `testRender(<X/>, { width, height })` from `@opentui/react/test-utils`,
  `captureCharFrame()`, `mockInput.pressKey(code, mods)` / `typeText()`. `pressKey` takes a single
  character or a code from `KeyCodes` (`RETURN`, `ESCAPE`, `TAB`, `ARROW_UP`, `HOME`, …); an
  unknown name like `"ENTER"` or `"PAGE_DOWN"` is *typed as letters*. A lone `ESCAPE` is held by
  the parser as a possible sequence prefix and only delivered after a short timeout or the next
  key — wait ~150 ms before reading the frame.
- Key events: `name` (`"up"`, `"escape"`, `"return"`, or the character), `ctrl`, `shift`, `meta`,
  `sequence`. Handlers are global; gate by focus yourself.
- Renderer: `createCliRenderer({ exitOnCtrlC, screenMode: "alternate-screen", onDestroy })`;
  `createRoot(renderer).render(<App/>)` re-renders in place, keeping component state. `onDestroy`
  is the one exit path for both Ctrl-C and an in-app quit.

## OpenTUI keyboard listeners

OpenTUI 0.5.11 registered another keyboard listener on each root render. The monitor mounts once
and delivers snapshots and clock ticks through `useSyncExternalStore`.

OpenTUI 0.9.3 handles one keypress once after six root renders. `test/tui/mount.test.tsx` checks
that behavior directly and verifies that toggles and typed filters still work after repeated
store updates.

## Queue backlog: exact beats sampled (2026-09-27)

`queueBacklogAdaptiveGroups` has **no rows for a queue with no traffic in the window**, so with only
the sampled figure most quiet queues rendered as unknown — measured live, 10 of 11 at the 1h
default, every one of them actually empty. The one sampled figure present (1) was stale: exact was 0.

The monitor now reads `GET /queues/{id}/metrics` for every queue (capped at 50) on each refresh.
It needs only the queue list, so it runs alongside the sampled stats rather than after them:
running it sequentially doubled a one-shot from ~2.5s to ~5s, overlapping it brought it back to the
same ~1.9s as before. The exact response also carries the oldest message's timestamp, which now
drives a warning when a message has waited ten minutes, however short the queue.
