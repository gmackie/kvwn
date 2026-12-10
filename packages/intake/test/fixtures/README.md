# Fixtures

- `*.recorded.envelope` follow the Sentry SDK wire format. Most were produced by
  running the real `@sentry/core` 11.14.0 client under Node with a transport that writes to disk:
  see `../../scripts/record.mjs`. The input event data is synthetic and local file paths are normalized.
- `cloudflare-scheduled-error.recorded.envelope` is based on the request body `@sentry/cloudflare` 11.14.0
  sent from a Worker running in workerd when its cron handler threw. It uses example tags and
  identifiers, and the Worker's bundle path is normalized to `/srv/worker/script-0.mjs`.
- `*.synthetic.json` are event payloads written by hand from the SDKs' documented shapes, for the
  cases the recorder cannot reach: a React Native JavaScript error and a native iOS crash. Replace
  them with envelopes captured from a real phone build when one is available, and keep both until
  the recorded ones pass the same tests.

There is no fixture yet from a browser SDK or from a real phone build. Both use the same
serialiser as the recorded ones, so the envelope format is covered; what is not yet checked
against real output is the contents of their events.
