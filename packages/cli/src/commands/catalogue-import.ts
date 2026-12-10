import { readFile } from "node:fs/promises"
import { Station, type StationApi } from "@kvwn/core"
import { Console, Effect, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.ts"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const Manifest = Schema.Struct({
  apps: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      name: Schema.optional(Schema.String),
      services: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          name: Schema.optional(Schema.String),
          platform: Schema.optional(Schema.String),
          environments: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
  unmatched: Schema.optional(Schema.Array(Schema.String)),
})
type Manifest = typeof Manifest.Type

export function readCatalogue(text: string): Manifest {
  const manifest = Schema.decodeUnknownSync(Manifest)(JSON.parse(text))
  const slugPattern = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/
  const apps = new Set<string>()
  const services = new Set<string>()
  function addSlug(known: Set<string>, slug: string) {
    if (!slugPattern.test(slug)) throw new Error(`Invalid slug ${slug}`)
    if (known.has(slug)) throw new Error(`${slug} appears more than once`)
    known.add(slug)
  }
  for (const app of manifest.apps) {
    addSlug(apps, app.slug)
    for (const service of app.services) {
      addSlug(services, service.slug)
      for (const environment of service.environments ?? []) {
        if (!slugPattern.test(environment)) throw new Error(`Invalid environment ${environment}`)
      }
    }
  }
  return manifest
}

type Action =
  | { action: "create-app"; slug: string; name: string | undefined }
  | { action: "attach-service"; app: string; service: string; projectId: number }
  | {
      action: "create-service"
      app: string
      slug: string
      name: string | undefined
      platform: string | undefined
    }
  | { action: "create-key"; service: string; environment: string }

export function catalogueActions(
  manifest: Manifest,
  current: ReadonlyArray<StationApi.AppSummary>,
): Action[] {
  const apps = new Set(current.map((app) => app.slug))
  const services = new Map(
    current.flatMap((app) =>
      app.services.map((service) => [service.slug, { app: app.slug, service }] as const),
    ),
  )
  const actions: Action[] = []
  for (const app of manifest.apps) {
    if (!apps.has(app.slug)) actions.push({ action: "create-app", slug: app.slug, name: app.name })
    for (const entry of app.services) {
      const match = services.get(entry.slug)
      if (!match) {
        actions.push({
          action: "create-service",
          app: app.slug,
          slug: entry.slug,
          name: entry.name,
          platform: entry.platform,
        })
      } else if (match.app !== app.slug) {
        actions.push({
          action: "attach-service",
          app: app.slug,
          service: entry.slug,
          projectId: match.service.id,
        })
      }
      const ready = new Set(
        match
          ? match.service.environments
              .filter((cell) => cell.activeKeys > 0)
              .map((cell) => cell.environment)
          : ["production"],
      )
      for (const environment of new Set(entry.environments ?? ["production"])) {
        if (!ready.has(environment))
          actions.push({ action: "create-key", service: entry.slug, environment })
      }
    }
  }
  return actions
}

const applyActions = (station: Station["Service"], actions: Action[]) =>
  Effect.gen(function* () {
    for (const action of actions) {
      switch (action.action) {
        case "create-app":
          yield* station.createApp(action)
          break
        case "attach-service":
          yield* station.attachService(String(action.projectId), action.app)
          break
        case "create-service":
          yield* station.createProject(action)
          break
        case "create-key":
          yield* station.createKey(action.service, { environment: action.environment })
          break
      }
    }
  })

const runImport = (path: string, apply: boolean, app?: string) =>
  Effect.gen(function* () {
    const read = yield* Effect.tryPromise({
      try: async () => readCatalogue(await readFile(path, "utf8")),
      catch: (error) =>
        new UsageError({ message: `Could not read catalogue ${path}. ${String(error)}` }),
    })
    const apps = app ? read.apps.filter((entry) => entry.slug === app) : read.apps
    if (app && apps.length === 0)
      return yield* new UsageError({ message: `No app called ${app} in ${path}` })
    const { json } = yield* root
    yield* withStation(
      Effect.gen(function* () {
        const station = yield* Station
        const actions = catalogueActions({ apps }, yield* station.apps)
        if (apply) yield* applyActions(station, actions)
        const keys = []
        if (apply && app) {
          for (const service of apps[0]?.services ?? []) {
            const wanted = new Set(service.environments ?? ["production"])
            for (const key of yield* station.keys(service.slug)) {
              if (key.active && wanted.has(key.environment))
                keys.push({ service: service.slug, ...key })
            }
          }
        }
        const unmatched = read.unmatched ?? []
        if (json) return yield* Console.log(toJson({ applied: apply, actions, unmatched, keys }))

        const rows = actions.map((action) => {
          switch (action.action) {
            case "create-app":
              return [action.action, action.slug, ""]
            case "create-service":
              return [action.action, action.slug, action.app]
            case "attach-service":
              return [action.action, action.service, action.app]
            case "create-key":
              return [action.action, action.service, action.environment]
          }
        })
        const lines = [apply ? "Catalogue applied" : "Catalogue preview"]
        lines.push(
          rows.length ? renderTable(["ACTION", "NAME", "APP OR ENVIRONMENT"], rows) : "No changes",
        )
        if (unmatched.length) lines.push("", "Unmatched inventory", ...unmatched)
        if (keys.length) {
          lines.push(
            "",
            renderTable(
              ["SERVICE", "ENVIRONMENT", "DSN"],
              keys.map((key) => [key.service, key.environment, key.dsn]),
            ),
          )
        } else if (apply && rows.length) {
          lines.push("", "View DSNs with kvwn keys list <service>.")
        }
        yield* Console.log(lines.join("\n"))
      }),
    )
  })

const manifestArg = Argument.String("inventory").pipe(
  Argument.withDescription("Path to the reviewed inventory JSON"),
)
const applyFlag = Flag.Boolean("apply").pipe(
  Flag.withDescription("Apply the proposed catalogue changes"),
  Flag.withDefault(false),
)

export const importCatalogue = Command.make(
  "import",
  { inventory: manifestArg, apply: applyFlag },
  ({ inventory, apply }) => runImport(inventory, apply),
).pipe(Command.withDescription("Preview or apply a fleet catalogue"))

export const onboardApp = Command.make(
  "onboard",
  { app: Argument.String("app"), inventory: manifestArg, apply: applyFlag },
  ({ app, inventory, apply }) => runImport(inventory, apply, app),
).pipe(Command.withDescription("Preview or provision one app's services and DSN keys"))
