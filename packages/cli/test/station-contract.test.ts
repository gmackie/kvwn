/**
 * The CLI's client against the station's real code.
 *
 * Requests the client makes are handed straight to the Worker's `fetch`, which runs on the real
 * schema in SQLite. Nothing is mocked in between, so if the Worker's answers and the schemas in
 * `@kvwn/core` drift apart, the decoding here fails.
 */

import { mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import {
  exitCodeFor,
  layerKvwnConfigStore,
  layerStation,
  Station,
  saveStationLogin,
  type StationError,
} from "@kvwn/core"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { beforeEach, describe, expect, it } from "vitest"
import { handleQueue } from "../../../apps/station/src/consumer.ts"
import type { Env } from "../../../apps/station/src/env.ts"
import worker from "../../../apps/station/src/index.ts"
import {
  type Harness,
  KEY,
  envelope,
  errorEvent,
  makeHarness,
  makeLimiter,
  post,
} from "../../../apps/station/test/harness.ts"
import {
  renderEvent,
  renderIssue,
  renderIssues,
  renderProjects,
  renderUsage,
} from "../src/commands/station-render.ts"

const ADMIN = "contract-admin-token"
const URL_BASE = "https://station.invalid"

let h: Harness
let env: Env
let home: string
beforeEach(() => {
  h = makeHarness()
  env = {
    ...h.env,
    ADMIN_TOKEN: ADMIN,
    PROJECT_LIMITER: makeLimiter(Infinity),
    ISSUE_LIMITER: makeLimiter(Infinity),
  }
  home = mkdtempSync(join(tmpdir(), "kvwn-station-"))
})

/** An HttpClient whose network is the Worker. */
const workerClient = () =>
  HttpClient.make((request) =>
    Effect.promise(async () => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : undefined
      const response = await worker.fetch(
        new Request(request.url, {
          method: request.method,
          headers: request.headers as Record<string, string>,
          ...(body ? { body: new TextDecoder().decode(body) } : {}),
        }),
        env,
        h.ctx,
      )
      return HttpClientResponse.fromWeb(request, response)
    }),
  )

const layer = (vars: { KVWN_STATION_URL?: string; KVWN_STATION_TOKEN?: string }) =>
  layerStation(vars).pipe(
    Layer.provideMerge(layerKvwnConfigStore(home)),
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, workerClient())),
    Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  )

const run = <A, E = StationError>(
  effect: Effect.Effect<A, E, Station>,
  vars: { KVWN_STATION_URL?: string; KVWN_STATION_TOKEN?: string } = {
    KVWN_STATION_URL: URL_BASE,
    KVWN_STATION_TOKEN: ADMIN,
  },
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(layer(vars))))

const failure = (
  effect: Effect.Effect<unknown, StationError, Station>,
  vars?: Parameters<typeof run>[1],
) => run(Effect.flip(effect), vars)

const station = <A>(use: (s: Station["Service"]) => Effect.Effect<A, StationError>) =>
  Effect.gen(function* () {
    return yield* use(yield* Station)
  })

async function report(events: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  for (const event of events) {
    await worker.fetch(
      post(`/api/7/envelope/?sentry_key=${KEY}`, envelope([["event", event]])),
      env,
      h.ctx,
    )
  }
  await h.ctx.settle()
  await handleQueue(h.queue.drain(), env)
}

describe("the CLI's client against the station", () => {
  it("reads who it is, and the projects with their DSNs", async () => {
    expect(await run(station((s) => s.whoami))).toMatchObject({ scope: "admin" })
    const projects = await run(station((s) => s.projects))
    expect(projects.map((p) => p.slug)).toEqual(["fixture-app", "other-app"])
    expect(projects[0]!.keys[0]!.dsn).toBe(`https://${KEY}@station.invalid/7`)
    expect(renderProjects(projects)).toContain("fixture-app")
  })

  it("creates a project", async () => {
    const created = await run(
      station((s) => s.createProject({ slug: "demo-shop-mobile", platform: "react-native" })),
    )
    expect(created).toMatchObject({
      id: 9,
      slug: "demo-shop-mobile",
      name: "demo-shop-mobile",
      platform: "react-native",
    })
    expect(created.keys[0]!.dsn).toMatch(/^https:\/\/[0-9a-f]{32}@station\.invalid\/9$/)
  })

  it("reads the app catalogue and manages pinned keys through the client", async () => {
    const test = Effect.gen(function* () {
      const s = yield* Station
      const app = yield* s.createApp({ slug: "combined-app", name: "Combined App" })
      yield* s.attachService("fixture-app", app.slug)
      yield* s.attachService("other-app", app.slug)
      const staging = yield* s.createKey("fixture-app", { environment: "staging", eventsPerDay: 5 })
      const cells = yield* s.app(app.slug)
      const inventory = yield* s.apps
      const keys = yield* s.keys("fixture-app")
      const revoked = yield* s.revokeKey("fixture-app", staging.publicKey)
      return { cells, inventory, keys, revoked }
    })
    const { cells, inventory, keys, revoked } = await run(test)
    expect(inventory).toEqual([cells])
    expect(cells.environments).toEqual(["production", "staging"])
    expect(cells.services[0]!.environments).toMatchObject([
      { environment: "production", activeKeys: 1 },
      { environment: "staging", activeKeys: 1, eventsPerDay: 5 },
    ])
    expect(cells.services[1]!.environments).toMatchObject([
      { environment: "production", activeKeys: 1 },
      { environment: "staging", activeKeys: 0, lastReportHour: null },
    ])
    expect(keys.map((k) => k.environment)).toEqual(["production", "staging"])
    expect(revoked).toMatchObject({ environment: "staging", active: false })
    const denied = await worker.fetch(
      post(
        `/api/7/envelope/?sentry_key=${revoked.publicKey}`,
        envelope([["event", errorEvent("No key")]]),
      ),
      env,
      h.ctx,
    )
    expect(denied.status).toBe(403)
  })

  it("lists, shows, resolves and reopens issues, and reads a stored event", async () => {
    await report([
      errorEvent("Cannot read properties of undefined (reading 'price')", "total", {
        contexts: { os: { name: "iOS", version: "18.2" } },
        breadcrumbs: [{ category: "navigation", data: { to: "Checkout" } }],
      }),
      errorEvent("Cannot read properties of undefined (reading 'price')", "total"),
      errorEvent("Something else", "other"),
    ])
    const page = await run(station((s) => s.issues({ project: "fixture-app" })))
    expect(page.issues).toHaveLength(2)
    expect(renderIssues(page)).toMatch(/new\s+2\s+.*fixture-app/)

    const target = page.issues.find((i) => i.events === 2)!
    const detail = await run(station((s) => s.issue("fixture-app", target.id.slice(0, 8))))
    expect(detail).toMatchObject({ id: target.id, events: 2, type: "TypeError", state: "new" })
    expect(detail.tags.os).toEqual([{ value: "iOS 18.2", events: 1 }])
    expect(renderIssue(detail)).toContain("where   total (/srv/app/src/checkout.mjs)")

    const event = await run(station((s) => s.event("7", detail.recentEvents.at(-1)!.eventId)))
    expect(event.issueId).toBe(target.id)
    const printed = renderEvent(event)
    expect(printed).toContain("TypeError: Cannot read properties of undefined (reading 'price')")
    expect(printed).toContain("> total (/srv/app/src/checkout.mjs:31)")
    expect(printed).toContain("os      iOS 18.2")
    expect(printed).toContain('navigation   {"to":"Checkout"}')

    expect(
      (await run(station((s) => s.setIssueStatus("fixture-app", target.id, "resolved")))).state,
    ).toBe("resolved")
    expect(
      (await run(station((s) => s.issues({ status: "resolved" })))).issues.map((i) => i.id),
    ).toEqual([target.id])
    expect(
      (await run(station((s) => s.setIssueStatus("fixture-app", target.id, "unresolved")))).state,
    ).toBe("new")
    expect((await run(station((s) => s.issues({ query: "something" })))).issues).toHaveLength(1)
  })

  it("reads usage", async () => {
    await report([errorEvent("Counted")])
    const rows = await run(station((s) => s.usage({ project: "fixture-app", days: 1 })))
    expect(rows).toEqual([
      {
        projectId: 7,
        day: Math.floor(Date.now() / 86_400_000) * 86_400_000,
        category: "error",
        outcome: "accepted",
        quantity: 1,
      },
    ])
    expect(renderUsage(rows, await run(station((s) => s.projects)))).toMatch(
      /fixture-app\s+error\s+accepted\s+1/,
    )
  })

  it("turns the station's refusals into errors that say what to do", async () => {
    const wrong = await failure(
      station((s) => s.projects),
      { KVWN_STATION_URL: URL_BASE, KVWN_STATION_TOKEN: "nope" },
    )
    expect(wrong).toMatchObject({ _tag: "StationError", status: 401, isAuthError: true })

    const missing = await failure(station((s) => s.issue("fixture-app", "abcdef12")))
    expect(missing).toMatchObject({ status: 404, isAuthError: false })
    expect(missing.message).toContain("no issue abcdef12")

    const unknown = await failure(station((s) => s.issues({ project: "nope" })))
    expect(unknown.hint).toContain("/v1/projects")

    // Exit codes: not signed in is 2, a wrong name is 1, the station failing is 3.
    expect([wrong, missing, unknown].map(exitCodeFor)).toEqual([2, 1, 1])
    env = {
      ...env,
      DB: {
        ...env.DB,
        prepare: () => {
          throw new Error("D1 is down")
        },
      },
    }
    const broken = await failure(station((s) => s.projects))
    expect(broken).toMatchObject({ status: 500, message: "internal error" })
    expect(exitCodeFor(broken)).toBe(3)
  })

  it("says how to sign in when nothing is configured", async () => {
    const none = await failure(
      station((s) => s.projects),
      {},
    )
    expect(none).toMatchObject({ status: 0, isAuthError: true })
    expect(none.message).toBe("no station is configured")
    expect(none.hint).toContain("kvwn station login")
    const noToken = await failure(
      station((s) => s.projects),
      { KVWN_STATION_URL: URL_BASE },
    )
    expect(noToken.message).toContain("no token for the station")
  })

  it("signs in from saved config, with the token in a file only its owner can read", async () => {
    const path = await Effect.runPromise(
      saveStationLogin(`${URL_BASE}/`, `${ADMIN}\n`).pipe(Effect.provide(layer({}))),
    )
    expect(path).toBe(join(home, ".kvwn", "station-token"))
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, "utf8")).toBe(`${ADMIN}\n`)
    expect(JSON.parse(readFileSync(join(home, ".kvwn", "config.json"), "utf8"))).toEqual({
      station: { url: URL_BASE },
    })

    const target = await run(
      station((s) => s.target),
      {},
    )
    expect(target).toEqual({ url: URL_BASE, token: ADMIN, source: "config" })
    expect(
      await run(
        station((s) => s.whoami),
        {},
      ),
    ).toMatchObject({ scope: "admin" })
    // The environment wins over what is saved.
    expect(
      (
        await failure(
          station((s) => s.whoami),
          { KVWN_STATION_TOKEN: "other" },
        )
      ).status,
    ).toBe(401)
  })
})
