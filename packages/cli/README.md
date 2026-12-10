# @kvwn/cli

The `kvwn` command line: Cloudflare Workers diagnosis in the terminal, and the local web UI
(`kvwn ui`). See the [repository README](https://github.com/gmackie/kvwn) for usage.

Wrappers can reuse the pure
renderers (`renderLogs`, `renderErrors`, `renderDeploys`, `renderWorkersTable`, `renderDoctor`) and
the output helpers. A wrapper supplies its own runtime and its own `CloudflareApi`; everything it
prints should still come from here, so its output cannot drift from kvwn's.

Use the Node version pinned in the root workspace. The build emits JavaScript with declarations.
Use Bun for the interactive monitor.
