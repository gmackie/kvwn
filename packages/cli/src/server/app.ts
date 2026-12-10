/**
 * API routes + SSE tail + SPA fallback as one router layer. Requires `Workers`, `Telemetry`,
 * `Bundle`, `SourceResolver`, `Tail` and the Node HTTP platform services; `server.ts` provides them, tests drive it
 * through `HttpRouter.toWebHandler` with stub layers.
 */
import { Api } from "@kvwn/core"
import { Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { apiHandlersLayer } from "./api.ts"
import { staticLayer } from "./static.ts"
import { tailRoutesLayer } from "./tail.ts"

export interface AppOptions {
  readonly distDir: string
}

export const appLayer = ({ distDir }: AppOptions) =>
  Layer.mergeAll(HttpApiBuilder.layer(Api.KvwnApi), tailRoutesLayer, staticLayer(distDir)).pipe(
    Layer.provide(apiHandlersLayer),
  )
