/**
 * `kvwn ui` server: the `KvwnApi` handlers plus the static SPA on one Node HTTP server.
 *
 * The router itself lives in `app.ts` so tests can drive it through `HttpRouter.toWebHandler`
 * without opening a port or touching the account runtime.
 */
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { NodeHttpServer } from "@effect/platform-node"
import { Console, Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { apiLayer } from "../runtime.ts"
import { appLayer } from "./app.ts"
import { defaultDistDir } from "./static.ts"

export { appLayer } from "./app.ts"

export interface ServerOptions {
  readonly port: number
  readonly account: string | undefined
  readonly open: boolean
  readonly distDir?: string | undefined
}

/** Best-effort `open <url>`; failures are ignored so a headless box still serves. */
const openBrowser = (url: string) =>
  Effect.sync(() => {
    const [cmd, args] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["cmd", ["/c", "start", "", url]]
          : ["xdg-open", [url]]
    try {
      spawn(cmd, args, { stdio: "ignore", detached: true })
        .on("error", () => {})
        .unref()
    } catch {
      // ignore
    }
  })

const announce = (open: boolean) =>
  Layer.effectDiscard(
    HttpServer.addressFormattedWith((address) =>
      Effect.gen(function* () {
        yield* Console.log(`kvwn ui listening on ${address}  (Ctrl+C to stop)`)
        if (open) yield* openBrowser(address)
      }),
    ),
  )

/** Runs the server until interrupted. */
export const startServer = ({ port, account, open, distDir }: ServerOptions) => {
  const server = Layer.mergeAll(
    HttpRouter.serve(appLayer({ distDir: distDir ?? defaultDistDir() }), {
      disableListenLog: true,
    }),
    announce(open),
  ).pipe(
    // Loopback only: the API proxies the user's Cloudflare credential, so never expose it on the LAN.
    Layer.provide(NodeHttpServer.layer(() => createServer(), { port, host: "127.0.0.1" })),
    Layer.provide(apiLayer(account)),
  )
  return Layer.launch(server)
}
