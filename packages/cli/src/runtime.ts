import { NodeFileSystem, NodePath } from "@effect/platform-node"
import {
  layerAnalytics,
  layerBundle,
  layerCloudflareApiResolved,
  layerCloudflareAuth,
  layerD1,
  layerKvwnConfigStore,
  layerQueues,
  layerRegistry,
  layerSourceResolver,
  layerStation,
  layerTail,
  layerTailWebSocketConstructor,
  layerTelemetry,
  layerWorkers,
} from "@kvwn/core"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"

/** Platform services every command needs. */
export const platformLayer = Layer.mergeAll(
  // Fetch, not undici: undici's dispatcher is unsupported under Bun, where every request fails
  // with a transport error. Fetch behaves identically on Node and lets the CLI run under both.
  FetchHttpClient.layer,
  NodeFileSystem.layer,
  NodePath.layer,
)

export const baseLayer = Layer.mergeAll(layerCloudflareAuth(), layerKvwnConfigStore()).pipe(
  Layer.provideMerge(platformLayer),
)

/**
 * Workers + Telemetry + Tail + Bundle over the Cloudflare API.
 *
 * An embedder that brokers Cloudflare through something else does not reuse this: it composes the
 * same core layers over its own `CloudflareApi`. See `docs/dev/embedding.md`.
 */
export const apiLayer = (account: string | undefined) =>
  Layer.mergeAll(
    layerWorkers,
    layerTelemetry,
    layerTail.pipe(Layer.provide(layerTailWebSocketConstructor)),
    // Queues and D1 read GraphQL analytics as well as the account API. Building them is free —
    // they only capture services — so every command gets them, the web server included.
    layerQueues,
    layerD1,
  ).pipe(
    Layer.provideMerge(layerBundle),
    Layer.provideMerge(layerSourceResolver),
    Layer.provideMerge(layerRegistry()),
    Layer.provideMerge(Layer.mergeAll(layerWorkers, layerTelemetry, layerAnalytics)),
    Layer.provideMerge(layerCloudflareApiResolved(account)),
    Layer.provideMerge(baseLayer),
  )

export const withApi =
  (account: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provide(effect, apiLayer(account))

/** The station client. It needs no Cloudflare credential: only where the station is, and a token. */
export const stationLayer = layerStation().pipe(Layer.provideMerge(baseLayer))

export const withStation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, stationLayer)

/** Where the Cloudflare credential came from, for `kvwn doctor`. */
export const credentialSource = (): string =>
  process.env.CLOUDFLARE_API_TOKEN ? "CLOUDFLARE_API_TOKEN" : "wrangler OAuth"

/** Registry + config store on top of the platform (no Cloudflare API needed). */
export const registryLayer = layerRegistry().pipe(Layer.provideMerge(baseLayer))

export const withRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, registryLayer)
