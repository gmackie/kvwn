/**
 * Serves the built SPA (`apps/web/dist`) behind the API routes.
 *
 * Any path that is not a real file under `distDir` falls back to `index.html` so react-router can
 * own the URL. `/api/*` never falls back: an unknown API path is a 404, not a page.
 */
import { fileURLToPath } from "node:url"
import { Effect, FileSystem, Path } from "effect"
import { HttpPlatform, HttpRouter, HttpServerResponse } from "effect/http"

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
}

/** `apps/web/dist`, resolved relative to this file so it works from both `src/` and `dist/`. */
export const defaultDistDir = () =>
  fileURLToPath(new URL("../../../../apps/web/dist/", import.meta.url))

/**
 * Platform services are resolved once when the layer is built: Effect 4's router turns anything a
 * handler needs at request time into a `Request.Requires` marker that `HttpRouter.serve` /
 * `toWebHandler` expect the caller to supply per request, so we close over them here instead.
 */
export const staticLayer = (distDir: string) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const platform = yield* HttpPlatform.HttpPlatform
      const root = path.resolve(distDir)
      const index = path.join(root, "index.html")

      const fileAt = (pathname: string) =>
        Effect.gen(function* () {
          const candidate = path.resolve(root, `.${pathname}`)
          const inside = candidate === root || candidate.startsWith(root + path.sep)
          if (!inside) return index
          const isFile = yield* fs.stat(candidate).pipe(
            Effect.map((s) => s.type === "File"),
            Effect.orElseSucceed(() => false),
          )
          return isFile ? candidate : index
        })

      yield* router.add("GET", "/*", (request) =>
        Effect.gen(function* () {
          const rawPath = new URL(request.url, "http://localhost").pathname
          let pathname: string
          try {
            pathname = decodeURIComponent(rawPath)
          } catch {
            return HttpServerResponse.text("bad request: malformed path", { status: 400 })
          }
          if (pathname === "/api" || pathname.startsWith("/api/")) {
            return HttpServerResponse.empty({ status: 404 })
          }
          const file = yield* fileAt(pathname)
          const contentType = MIME[path.extname(file)] ?? "application/octet-stream"
          return yield* HttpServerResponse.file(file, { contentType }).pipe(
            Effect.provideService(HttpPlatform.HttpPlatform, platform),
          )
        }).pipe(
          // A missing dist (UI not built) should be a readable error, not a crash.
          Effect.catchTag("PlatformError", () =>
            Effect.succeed(
              HttpServerResponse.text(
                `kvwn ui: no built web UI found at ${distDir}. Run: pnpm -F @kvwn/web build`,
                { status: 503 },
              ),
            ),
          ),
        ),
      )
    }),
  )
