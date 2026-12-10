# @kvwn/core

The engine behind [kvwn](https://github.com/gmackie/kvwn): Cloudflare Workers diagnosis as
composable Effect services — worker settings and deployments, Workers Logs queries with error
grouping, live tail over `trace-v1`, sourcemap-resolved stack frames, and agent-ready context
bundles.

It talks to the Cloudflare API and nothing else. To put it behind a different transport — a
platform that holds the token server-side, a proxy, a fixture — implement `CloudflareApi` and
compose the same layers. See [docs/dev/embedding.md](https://github.com/gmackie/kvwn/blob/main/docs/dev/embedding.md).

Use the Node version pinned in the root workspace. The build emits JavaScript with declarations.
