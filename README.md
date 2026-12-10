# kvwn

KVWN is a self-hosted error tracker and Cloudflare Workers observability toolkit. Group Sentry SDK
errors from web, mobile, and Workers by app and environment. Follow release health, uptime, and
incidents in the hosted dashboard, CLI, or MCP. Diagnose Workers directly through recent
invocations, live tail, deployment history, and bundles with source-linked stack frames.

- **CLI first.** Every command has `--json`; agents use the CLI directly.
- **Web UI for humans.** `kvwn ui` serves a Cloudflare-styled (Kumo) dashboard on localhost after you build it.
- **Bundles.** `kvwn bundle <worker>` writes a directory an agent can debug from: README with
  suggested first checks, `errors.json`, `invocations.jsonl`, deploys, config, and source snippets.
- **Zero-config registry.** Worker → repo mapping is discovered by scanning the wrangler configs
  under `~/dev` and `~/work`; an embedder can inject an authoritative mapping instead.

Built on Effect 4 (services, CLI, HttpApi) with React 19 + `@cloudflare/kumo` for the UI.

## Install from source

Use Node and pnpm at the versions pinned in the workspace. Install [Bun](https://bun.sh/) for the
interactive terminal monitor and its tests.

```sh
pnpm install --frozen-lockfile
pnpm -F @kvwn/cli exec pnpm link --global   # puts `kvwn` on your PATH (runs from source)
kvwn            # the live monitor: workers, queues and D1
kvwn --help     # everything else
```

Just `kvwn` works. Run `pnpm build` before starting the local web UI. The interactive monitor uses OpenTUI's native
renderer under Bun, so the launcher hands a source checkout off to Bun automatically when you
have it. Everything else — every subcommand, and `kvwn --once` / `--json`, which render plain text
and need no terminal library — runs under Node too.

## Auth

kvwn reads the Cloudflare API directly, in this order:

1. `CLOUDFLARE_API_TOKEN` — an API token. **Required for `logs`, `errors`, `bundle`, and fleet
   metrics**: create one with *Workers Observability: Read* + *Workers Scripts: Read*.
2. `wrangler login` OAuth token (`~/.wrangler/config/default.toml`), refreshed automatically.
   Enough for `workers`, `deploys`, `logs --follow` (tail), and `ui` config screens.

`monitor` degrades one pane at a time rather than all at once. Cloudflare's GraphQL analytics —
where queue and D1 metrics live — answer on the wrangler login, so those two panes populate with no
API token at all, while the workers pane names the scope it is missing and keeps listing names.

The account id is taken from `--account`, `CLOUDFLARE_ACCOUNT_ID`, `~/.kvwn/config.json`, or the
only account the credential can see. `kvwn doctor` prints what is in use and probes each
capability.

Embedding kvwn behind a different transport — a platform that brokers Cloudflare so no token sits
on the machine — is a supported seam rather than a build flag: see
[docs/dev/embedding.md](docs/dev/embedding.md).

## Commands

```
kvwn                             live screen: workers, queues and D1 (also `kvwn monitor`)
  enter opens a row · t tails the open worker live · esc back
kvwn --once [--pane queues]      one frame, for pipes
kvwn workers                     fleet with 1h requests / errors / error rate
kvwn workers show <name>         settings, bindings (secrets as names), observability
kvwn logs <name> [filters]       recent invocations; --since 15m --status error --path /api/*
kvwn logs <name> --follow        live tail, same record shape
kvwn errors <name>               exception groups with counts, first/last seen, sample
kvwn deploys <name>              deployments joined with versions and rollout %
kvwn bundle <name> [filters]     write an agent-ready bundle; prints the path
kvwn doctor                      show the credential and account, probe each capability
kvwn issues [--project p]        errors from your apps, grouped into issues (the station)
  issues show|resolve|ignore|reopen <project> <id>
kvwn events show <project> <id>  one stored event in full: stack, device, breadcrumbs
kvwn projects [create <slug>]    apps that report to the station, and their DSNs
kvwn station [login <url>]       where the station is and whether the token works
kvwn registry sync|list          rebuild / show the worker → repo registry
kvwn link <worker> [path]        pin a local checkout for a worker
kvwn ui [--port 4747] [--open]   local web UI
kvwn skill install               install the agent skill (SKILL.md) for Claude Code / agents
```

Worker names resolve fuzzily (`kvwn logs shop` matches `shop-web-production`). Exit codes:
`0` ok, `1` user error, `2` auth, `3` Cloudflare API error.

## The station

Everything above reads what Cloudflare recorded. The **station** is kvwn's own error tracker: a
Worker you deploy once that accepts what the Sentry SDKs send, from phones and browsers as well as
Workers, and groups it into issues. An app joins by setting its `SENTRY_DSN` to the one
`kvwn projects create` prints. See [docs/dev/station.md](docs/dev/station.md).

## Agent workflow

```sh
kvwn errors <worker> --since 1h          # what is failing
kvwn deploys <worker>                    # did a release line up with it
kvwn bundle <worker> --since 1h --status error
# → ~/.kvwn/bundles/<worker>/<timestamp>/README.md  (start here)
```

`kvwn skill install` writes a SKILL.md into `~/.claude/skills/kvwn` and `~/.agents/skills/kvwn`
that teaches this loop, generated from the live `--help` output so flags never drift.

## Licensing

KVWN's own code is currently UNLICENSED. The
[third-party notices](packages/intake/THIRD_PARTY_NOTICES.md) retain the MIT license for the
code adapted from Dataflare.

## Development

```sh
pnpm test          # Vitest and Bun test suites
pnpm typecheck
pnpm lint          # Oxlint
pnpm kvwn <args>   # run the CLI from the workspace
pnpm -F @kvwn/web dev   # Vite dev server (proxies /api to kvwn ui on :4747)
```

See the [local and hosted station setup](docs/dev/station.md), [API notes](docs/dev/notes.md), and
[fixture guidance](packages/core/test/fixtures/README.md).
