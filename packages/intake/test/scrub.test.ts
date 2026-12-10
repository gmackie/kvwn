import { describe, expect, it } from "vitest"
import { FILTERED, isSecretKey, scrubEvent, scrubQuery, scrubText, scrubUrl } from "../src/scrub.ts"
import { firstItem, fixtureJson } from "./helpers.ts"

describe("scrubEvent on the recorded private-data event", () => {
  const { payload } = firstItem("node-private-data.recorded.envelope")
  const { event, removed } = scrubEvent(payload)
  const json = JSON.stringify(event)

  it("leaves none of the planted secrets anywhere in the event", () => {
    for (const secret of [
      "203.0.113.42",
      "pat@example.com",
      '"pat"',
      "sid=abc123",
      "abc.def.ghi",
      "4242424242424242",
      "s3cr3t",
      "example-payments-token",
      "hunter2",
      "abc123secret",
      "eyJhbGciOiJIUzI1NiJ9",
      "Pat's iPhone",
    ]) {
      expect(json, secret).not.toContain(secret)
    }
    expect(removed).toBeGreaterThan(10)
  })

  it("drops cookies, the body, the request environment and IP headers outright", () => {
    const request = event.request as Record<string, unknown>
    expect(request.cookies).toBeUndefined()
    expect(request.data).toBeUndefined()
    expect(request.env).toBeUndefined()
    expect(request.headers).toEqual({ "User-Agent": "Mozilla/5.0" })
    expect(request.method).toBe("POST")
    expect(request.url).toBe(`https://app.example.com/api/pay?session=${FILTERED}&plan=${FILTERED}`)
    expect(request.query_string).toBe(`session=${FILTERED}&plan=${FILTERED}`)
  })

  it("keeps the user id and nothing else about the user", () => {
    expect(event.user).toEqual({ id: "user-123" })
  })

  it("keeps what is not private", () => {
    expect(event.release).toBe("fixture-app@1.4.2")
    expect(event.message).toBe("Upstream returned 500 for [ip]")
    const extra = event.extra as { config: Record<string, unknown> }
    expect(extra.config).toEqual({ apiKey: FILTERED, retries: 3, nested: { password: FILTERED } })
    const contexts = event.contexts as { device: Record<string, unknown> }
    expect(contexts.device).toEqual({ model: "iPhone15,2" })
    const crumbs = event.breadcrumbs as Array<{ data?: Record<string, unknown>; message?: string }>
    expect(crumbs[0]!.data).toEqual({
      url: `https://api.example.com/v1/me?access_token=${FILTERED}&page=${FILTERED}`,
      status_code: 500,
    })
    expect(crumbs[1]!.message).toBe("sending Authorization: Bearer [jwt]")
  })

  it("does not change its input", () => {
    expect((payload.user as Record<string, unknown>).email).toBe("pat@example.com")
  })
})

describe("scrubEvent on other shapes", () => {
  it("removes the ask-the-server-for-my-IP marker and anonymises an email used as an id", () => {
    const rn = scrubEvent(fixtureJson("rn-js-error.synthetic.json")).event
    expect(rn.user).toEqual({ id: "u_8812" })
    expect(JSON.stringify(rn)).not.toContain("{{auto}}")
    expect(JSON.stringify(rn)).not.toContain("Sam's Pixel")

    const a = scrubEvent({ user: { id: "pat@example.com" } }).event.user as { id: string }
    const b = scrubEvent({ user: { id: "pat@example.com", email: "x@y.zz" } }).event.user as {
      id: string
    }
    expect(a.id).toMatch(/^anon-[0-9a-f]{8}$/)
    expect(a.id).toBe(b.id)
    expect(scrubEvent({ user: { ip_address: "203.0.113.9" } }).event.user).toBeUndefined()
    expect(
      scrubEvent(
        { user: { id: "u1", email: "x@y.zz" } },
        { keepUserFields: ["email", "ip_address"] },
      ).event.user,
    ).toEqual({ id: "u1", email: "[email]" })
  })

  it("drops local variables from stack frames but leaves the frames alone", () => {
    const frame = {
      filename: "/srv/node_modules/@scope/pkg@1.2.3/index.js",
      function: "send",
      lineno: 4,
      vars: { password: "x", n: 1 },
    }
    const out = scrubEvent({
      exception: {
        values: [{ type: "Error", value: "from 203.0.113.7", stacktrace: { frames: [frame] } }],
      },
      threads: { values: [{ stacktrace: { frames: [frame] } }] },
    }).event
    const value = (out.exception as { values: Array<Record<string, unknown>> }).values[0]!
    expect(value.value).toBe("from [ip]")
    expect((value.stacktrace as { frames: unknown[] }).frames).toEqual([
      { filename: frame.filename, function: "send", lineno: 4 },
    ])
    expect(JSON.stringify(out.threads)).not.toContain("vars")
  })

  it("does not mistake versions for IP addresses, or times for IPv6", () => {
    const out = scrubEvent({
      release: "app@10.0.19041.1",
      contexts: {
        os: { name: "Windows", version: "10.0.19041.1", kernel_version: "10.0.19041.1" },
      },
      sdk: {
        name: "sentry.javascript.node",
        version: "11.14.0",
        packages: [{ name: "npm:@sentry/node", version: "11.14.0" }],
      },
      modules: { cookie: "0.7.2", "express-session": "1.18.0" },
      message: "started at 12:34:56 on 2001:db8::8a2e:370:7334 and ::1",
    }).event
    expect(out.release).toBe("app@10.0.19041.1")
    expect((out.contexts as { os: Record<string, unknown> }).os.version).toBe("10.0.19041.1")
    expect(out.sdk).toEqual({
      name: "sentry.javascript.node",
      version: "11.14.0",
      packages: [{ name: "npm:@sentry/node", version: "11.14.0" }],
    })
    expect(out.modules).toEqual({ cookie: "0.7.2", "express-session": "1.18.0" })
    expect(out.message).toBe("started at 12:34:56 on [ip] and [ip]")
  })

  it("handles headers and tags sent as pairs", () => {
    const out = scrubEvent({
      request: {
        headers: [
          ["Cookie", "a=b"],
          ["Accept", "*/*"],
          ["X-Api-Key", "k"],
          ["X-Real-IP", "203.0.113.1"],
        ],
        query_string: [
          ["token", "t"],
          ["q", "cats"],
        ],
      },
      tags: [
        ["auth_token", "abc"],
        ["plan", "pro"],
      ],
    }).event
    expect((out.request as Record<string, unknown>).headers).toEqual([["Accept", "*/*"]])
    expect((out.request as Record<string, unknown>).query_string).toEqual([
      ["token", FILTERED],
      ["q", FILTERED],
    ])
    expect(out.tags).toEqual([
      ["auth_token", FILTERED],
      ["plan", "pro"],
    ])
  })
})

describe("scrub helpers", () => {
  it("matches secret key names as whole words", () => {
    for (const key of [
      "password",
      "userPassword",
      "API_KEY",
      "x-api-key",
      "access_token",
      "sessionId",
      "Set-Cookie",
      "clientSecret",
      "private_key",
      "Authorization",
      "cardNumber",
    ]) {
      expect(isSecretKey(key), key).toBe(true)
    }
    for (const key of [
      "author",
      "authority",
      "discard",
      "keyboard",
      "monkey",
      "passenger",
      "tokenizer",
      "sessions_count",
      "pinned",
      "key",
      "id",
      "url",
    ]) {
      expect(isSecretKey(key), key).toBe(false)
    }
  })

  it("filters secret-looking values in free text", () => {
    expect(scrubText("retry with token=abc123def and code=998877")).toBe(
      `retry with token=${FILTERED} and code=${FILTERED}`,
    )
    expect(scrubText("status_code=500 keys=3")).toBe("status_code=500 keys=3")
    expect(scrubText("card 4242 4242 4242 4242 declined")).toBe("card [card] declined")
    expect(scrubText("order 1234567812345678 shipped")).toBe("order 1234567812345678 shipped")
    expect(scrubText("at 1796624063065 ms")).toBe("at 1796624063065 ms")
    expect(scrubText("mail pat@example.com from 198.51.100.7")).toBe("mail [email] from [ip]")
    expect(scrubText("ghp_abcdefghijklmnopqrstuvwxyz0123 leaked")).toBe(`${FILTERED} leaked`)
    expect(scrubText("v1.2.3.4.5 is not an address")).toBe("v1.2.3.4.5 is not an address")
  })

  it("empties query values and URL credentials", () => {
    expect(scrubQuery("?a=1&b=&c")).toBe(`?a=${FILTERED}&b=&c`)
    expect(scrubUrl("https://user:pw@example.com/p?x=1#frag")).toBe(
      `https://example.com/p?x=${FILTERED}`,
    )
    expect(scrubUrl("/relative/path")).toBe("/relative/path")
  })
})
