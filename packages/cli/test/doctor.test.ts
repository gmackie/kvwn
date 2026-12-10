import { describe, expect, it } from "vitest"
import { type ProbeResult, renderDoctor } from "../src/commands/doctor.ts"

const probe = (over: Partial<ProbeResult> & { name: string }): ProbeResult => ({
  ok: true,
  detail: "",
  ...over,
})

describe("renderDoctor", () => {
  it("names the credential and account, and ticks or crosses each probe", () => {
    const out = renderDoctor({
      credential: "CLOUDFLARE_API_TOKEN",
      account: "c07a7e70",
      probes: [
        probe({ name: "workers", detail: "174 workers" }),
        probe({
          name: "telemetry",
          ok: false,
          detail: "Authentication error (HTTP 403)",
          fix: "set CLOUDFLARE_API_TOKEN to a token with Workers Observability: Read",
        }),
      ],
    })
    expect(out).toContain("credential  CLOUDFLARE_API_TOKEN")
    expect(out).toContain("account     c07a7e70")
    expect(out).toContain("✓ workers")
    expect(out).toContain("174 workers")
    expect(out).toContain("✗ telemetry")
    expect(out).toContain("fix: set CLOUDFLARE_API_TOKEN")
  })

  it("prints no fix line for a passing probe", () => {
    const out = renderDoctor({
      credential: "wrangler OAuth",
      account: "acc",
      probes: [probe({ name: "workers", detail: "3 workers" })],
    })
    expect(out).not.toContain("fix:")
  })
})

describe("credentialSource", () => {
  it("prefers an explicit API token over the wrangler login", async () => {
    const { credentialSource } = await import("../src/runtime.ts")
    const saved = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.CLOUDFLARE_API_TOKEN = "tok"
      expect(credentialSource()).toBe("CLOUDFLARE_API_TOKEN")
      process.env.CLOUDFLARE_API_TOKEN = ""
      expect(credentialSource()).toBe("wrangler OAuth")
    } finally {
      if (saved === undefined) process.env.CLOUDFLARE_API_TOKEN = ""
      else process.env.CLOUDFLARE_API_TOKEN = saved
    }
  })
})
