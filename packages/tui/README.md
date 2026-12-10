# @kvwn/tui

The terminal monitor behind `kvwn`: a live [OpenTUI](https://opentui.com) screen over Cloudflare
Workers, Queues and D1, plus the pure pieces it is built from.

- `@kvwn/tui/run` — `runMonitor` (the interactive screen) and `renderOnce`. Needs Bun: OpenTUI's
  native renderer has no Node build yet.
- `@kvwn/tui/text` — `renderText`, the same rows as plain text. Runs anywhere, Node included.
- `@kvwn/tui/snapshot` — `snapshot`, `queuesData`, `d1Data`: fetching, against `@kvwn/core`'s
  services, with per-pane degradation.
- `@kvwn/tui/rows/*` — the severity rules (`queueSeverity`, `d1Severity`, `workerSeverity`). The
  web UI's server uses these too, so every surface agrees on what is red.

Import the subpaths you need. The package index re-exports the components, which loads OpenTUI.
