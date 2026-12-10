import { Station, saveStationLogin } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.ts"
import { toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"
import {
  renderCreatedProject,
  renderEvent,
  renderIssue,
  renderIssues,
  renderProjects,
  renderUsage,
} from "./station-render.ts"

/** Everything piped to stdin, or "" when stdin is a terminal. */
const readStdin = Effect.promise(async () => {
  if (process.stdin.isTTY) return ""
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8").trim()
})

const login = Command.make(
  "login",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("Where the station is, e.g. https://station.example.com"),
    ),
  },
  ({ url }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      // The token comes from stdin or the environment, never an argument: arguments end up in
      // shell history and in the process list.
      const token = (yield* readStdin) || process.env.KVWN_STATION_TOKEN || ""
      if (!token) {
        return yield* new UsageError({
          message:
            "no token given\n  pipe a station token to kvwn station login <url>, or set KVWN_STATION_TOKEN",
        })
      }
      if (!/^https?:\/\//.test(url)) {
        return yield* new UsageError({ message: `not a URL: ${url}` })
      }
      yield* withStation(
        Effect.gen(function* () {
          const path = yield* saveStationLogin(url, token)
          // Check it works before saying so, with the token just saved rather than the env's.
          const who = yield* (yield* Station).whoami
          yield* Console.log(
            json
              ? toJson({ url, scope: who.scope, version: who.version, tokenFile: path })
              : `signed in to ${url} with ${who.scope} scope (station ${who.version})\ntoken saved to ${path}`,
          )
        }),
      )
    }),
).pipe(Command.withDescription("Remember where the station is; reads the token from stdin"))

export const station = Command.make("station", {}, () =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withStation(
      Effect.gen(function* () {
        const client = yield* Station
        const target = yield* client.target
        const who = yield* client.whoami
        yield* Console.log(
          json
            ? toJson({ url: target.url, tokenFrom: target.source, ...who })
            : `${target.url}\n  token from ${target.source === "env" ? "KVWN_STATION_TOKEN" : "~/.kvwn/station-token"}, ${who.scope} scope\n  station ${who.version}`,
        )
      }),
    )
  }),
).pipe(
  Command.withDescription(
    "The station: kvwn's deployed error tracker. Shows where it is and whether the token works",
  ),
  Command.withSubcommands([login]),
)

const createProject = Command.make(
  "create",
  {
    slug: Argument.String("slug").pipe(
      Argument.withDescription("Short name, lower-case with hyphens, e.g. demo-shop-mobile"),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Display name (defaults to the slug)"),
      Flag.optional,
    ),
    platform: Flag.String("platform").pipe(
      Flag.withDescription("react-native, cloudflare, browser, node, … (informational)"),
      Flag.optional,
    ),
    app: Flag.String("app").pipe(Flag.withDescription("Attach to an existing app"), Flag.optional),
  },
  ({ slug, name, platform, app }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const project = yield* (yield* Station).createProject({
            slug,
            name: Option.getOrUndefined(name),
            platform: Option.getOrUndefined(platform),
            app: Option.getOrUndefined(app),
          })
          yield* Console.log(json ? toJson(project) : renderCreatedProject(project))
        }),
      )
    }),
).pipe(Command.withDescription("Create a project and print its DSN (needs an admin token)"))

export const projects = Command.make("projects", {}, () =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withStation(
      Effect.gen(function* () {
        const list = yield* (yield* Station).projects
        yield* Console.log(json ? toJson(list) : renderProjects(list))
      }),
    )
  }),
).pipe(
  Command.withDescription(
    "Apps reporting to the station: today's error counts, whether any is paused, and each DSN",
  ),
  Command.withSubcommands([createProject]),
)

const issueArgs = {
  project: Argument.String("project").pipe(Argument.withDescription("Project slug or number")),
  id: Argument.String("id").pipe(
    Argument.withDescription("Issue id; the first 6 or more characters are enough"),
  ),
}

const showIssue = Command.make("show", issueArgs, ({ project, id }) =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withStation(
      Effect.gen(function* () {
        const issue = yield* (yield* Station).issue(project, id)
        yield* Console.log(json ? toJson(issue) : renderIssue(issue))
      }),
    )
  }),
).pipe(
  Command.withDescription("One issue: counts, where it happens, its breakdown and stored events"),
)

const statusCommand = (
  name: string,
  status: "resolved" | "ignored" | "unresolved",
  description: string,
) =>
  Command.make(name, issueArgs, ({ project, id }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const issue = yield* (yield* Station).setIssueStatus(project, id, status)
          yield* Console.log(
            json
              ? toJson(issue)
              : `${issue.project}/${issue.id.slice(0, 8)} is now ${issue.state}: ${issue.title}`,
          )
        }),
      )
    }),
  ).pipe(Command.withDescription(description))

export const issues = Command.make(
  "issues",
  {
    app: Flag.String("app").pipe(Flag.withDescription("Only this app"), Flag.optional),
    environment: Flag.String("environment").pipe(
      Flag.withDescription("Only sightings in this environment"),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Only this project (slug or number)"),
      Flag.optional,
    ),
    status: Flag.Literals("status", ["unresolved", "resolved", "ignored", "all"] as const).pipe(
      Flag.withDescription("Which issues to list (default unresolved)"),
      Flag.withDefault("unresolved" as const),
    ),
    query: Flag.String("query").pipe(
      Flag.withDescription("Only issues whose title contains this text"),
      Flag.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("How many to show (default 25, at most 100)"),
      Flag.withDefault(25),
    ),
    before: Flag.String("before").pipe(
      Flag.withDescription("Continue from a previous page (the value it printed)"),
      Flag.optional,
    ),
  },
  ({ app, environment, project, status, query, limit, before }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const page = yield* (yield* Station).issues({
            app: Option.getOrUndefined(app),
            environment: Option.getOrUndefined(environment),
            project: Option.getOrUndefined(project),
            status,
            query: Option.getOrUndefined(query),
            limit,
            before: Option.getOrUndefined(before),
          })
          yield* Console.log(json ? toJson(page) : renderIssues(page))
        }),
      )
    }),
).pipe(
  Command.withDescription(
    "Errors grouped into issues, most recent first, across every app that reports to the station",
  ),
  Command.withSubcommands([
    showIssue,
    statusCommand(
      "resolve",
      "resolved",
      "Mark an issue fixed; if it happens again it comes back as regressed",
    ),
    statusCommand("ignore", "ignored", "Keep counting an issue but never alert on it"),
    statusCommand("reopen", "unresolved", "Put a resolved or ignored issue back in the list"),
  ]),
)

const showEvent = Command.make(
  "show",
  {
    project: Argument.String("project").pipe(Argument.withDescription("Project slug or number")),
    id: Argument.String("id").pipe(
      Argument.withDescription("Event id; the first 8 or more characters are enough"),
    ),
  },
  ({ project, id }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const event = yield* (yield* Station).event(project, id)
          yield* Console.log(json ? toJson(event) : renderEvent(event))
        }),
      )
    }),
).pipe(
  Command.withDescription(
    "One stored event in full: the stack, the device, and what led up to it. --json is the raw event",
  ),
)

export const events = Command.make(
  "events",
  {
    project: Flag.String("project").pipe(
      Flag.withDescription("Only this project (slug or number)"),
      Flag.optional,
    ),
    environment: Flag.String("environment").pipe(
      Flag.withDescription("Only report usage from this environment"),
      Flag.optional,
    ),
    days: Flag.Int("days").pipe(
      Flag.withDescription("How many days back (default 7, at most 90)"),
      Flag.withDefault(7),
    ),
  },
  ({ project, environment, days }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const client = yield* Station
          const rows = yield* client.usage({
            project: Option.getOrUndefined(project),
            environment: Option.getOrUndefined(environment),
            days,
          })
          if (json) return yield* Console.log(toJson(rows))
          yield* Console.log(renderUsage(rows, yield* client.projects))
        }),
      )
    }),
).pipe(
  Command.withDescription(
    "What arrived at the station and what became of it, per day: accepted, refused, dropped",
  ),
  Command.withSubcommands([showEvent]),
)
