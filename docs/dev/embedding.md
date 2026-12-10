# Embedding kvwn

kvwn talks to the Cloudflare API and knows nothing else. If you need it to reach Cloudflare some
other way — through a platform that holds the token server-side, a proxy, a recorded fixture — you
do not fork it and you do not pass it a flag. You implement one of two seams and compose the same
core services kvwn's own CLI composes.

The embedding platform can broker Cloudflare requests with its own credential and supply a
Worker-to-repository mapping for source resolution.

## Seam 1 — `CloudflareApi`

Everything that reaches Cloudflare goes through this one interface, so replacing it replaces the
transport for `Workers`, `Telemetry`, `Tail`, `SourceResolver` and `Bundle` at once.

```ts
export interface CloudflareApiShape {
  readonly accountId: string
  readonly get: <A>(path: string, schema: ResultSchema<A>, options?: RequestOptions) => Effect<A, CloudflareApiError>
  readonly post: <A>(path: string, body: unknown, schema: ResultSchema<A>, options?: RequestOptions) => Effect<A, CloudflareApiError>
  readonly del: (path: string, options?: RequestOptions) => Effect<void, CloudflareApiError>
  readonly raw: (request: HttpClientRequest) => Effect<HttpClientResponse, CloudflareApiError>
}
```

Paths are **account-relative** (`/workers/scripts/<name>/settings`) — that is what lets an
implementation route them anywhere. `raw` takes a whole request and has two uses: the multipart
`/workers/scripts/<name>/content/v2` that carries the sourcemaps, and the one call that cannot be
account-relative, GraphQL analytics (see below).

The paths kvwn actually asks for:

| Path | Used by |
|------|---------|
| `GET /workers/scripts` | `Workers.list`, worker-name resolution |
| `GET /workers/scripts/{name}/settings` | `Workers.settings`, the observability gate |
| `GET /workers/scripts/{name}/deployments`, `/versions`, `/versions/{id}` | `Workers.deployments`, `Workers.versions`, bundles |
| `GET /workers/scripts/{name}/content/v2` (via `raw`) | `SourceResolver` sourcemaps |
| `POST /workers/scripts/{name}/tails`, `DELETE …/tails/{id}` | `Tail` session lifecycle |
| `POST /workers/observability/telemetry/query` | `Telemetry.events`, `errorGroups`, `fleetStats` |
| `GET /queues`, `GET /queues/{id}/metrics` | `Queues.list`, `Queues.metrics` |
| `GET /d1/database` | `D1.list` |
| `POST https://api.cloudflare.com/client/v4/graphql` (via `raw`) | `Analytics`, and through it `Queues.stats` and `D1.stats` |

Fail anything else loudly rather than guessing — an implementation that silently returns nothing
for an unknown path produces empty results that look like healthy ones.

### The GraphQL exception

Queue and D1 metrics do not live in the Workers Observability API. They come from Cloudflare's
GraphQL Analytics API, which is not under `/accounts/{id}` at all — the account is passed as a
`filter: {accountTag}` argument. `Analytics` therefore sends an **absolute URL** through `raw`,
which is the one request an implementation will see that does not start with `/`.

Three things differ from every other call, and an implementation that brokers this must preserve
all three:

- The response is `{data, errors}`, not Cloudflare's `{success, errors, result}` envelope.
- A failed query still answers **HTTP 200** with a populated `errors` array. Passing the status
  through as success will turn a broken query into an empty dashboard.
- An account with no rows legitimately answers with an empty `accounts` array. That is "no data",
  not an error, and must not be reported as one.

Brokering it is optional. An implementation that rejects it loses only the queue and D1 statistics;
the lists and the exact per-queue backlog come from the account-relative paths above, and kvwn
degrades those panes individually rather than failing.

### Errors

Return `CloudflareApiError`. Set `hint` to the fix that applies to *your* transport and the CLI
will print it instead of kvwn's Cloudflare-token advice. `isAuthError` (401/403, or code 10000 /
9109) drives exit code 2, so map upstream auth failures onto those.

## Seam 2 — `WorkerMapping`

kvwn's registry guesses which repository a worker belongs to by scanning wrangler configs. If you
know better, inject it:

```ts
layerRegistry({
  ...defaultRegistryOptions(),
  workers: Effect.succeed([
    { name: "demo-shop-beta", app: "demo-shop", stage: "beta", repo: { name: "demo-shop" } },
  ]),
})
```

The injected mapping wins; the local scan fills in `configPath` and any worker it did not mention.
Workers you omit are still registered, just without a repository. `apps` does the same for plain
app → repo pairs when you have those but not per-worker detail.

## Composing

Build the core layers over your `CloudflareApi` exactly as `packages/cli/src/runtime.ts` does:

```ts
const apiLayer = Layer.mergeAll(
  layerWorkers,
  layerTelemetry,
  layerTail.pipe(Layer.provide(layerTailWebSocketConstructor)),
).pipe(
  Layer.provideMerge(layerBundle),
  Layer.provideMerge(layerSourceResolver),
  Layer.provideMerge(layerRegistry(myRegistryOptions)),
  Layer.provideMerge(Layer.mergeAll(layerWorkers, layerTelemetry)),
  Layer.provideMerge(myCloudflareApiLayer),   // <- the only line that differs
  Layer.provideMerge(basePlatformLayer),
)
```

Everything above that line — rendering, grouping, stack-frame resolution, bundle writing — is
shared, which is the point: a wrapper should be transport and mapping, not a second implementation
of the tool.

## What you do not get

`Tail` opens the websocket itself from the URL your `post` returns, so a broker must hand back a
URL the client can reach directly (`{ id, url, expires_at }`). And `kvwn ui` composes the same
layers; if you want the web UI over your transport you will need to start the server yourself.

## Consuming the packages

The workspace packages expose TypeScript sources inside the checkout. Run
`pnpm build` to compile the packages and generate JavaScript and type declarations.
The package manifests define the compiled entry points for pnpm packing.
