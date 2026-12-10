import type { StationApi } from "@kvwn/core"
import { describe, expect, it } from "vitest"
import {
  renderCreatedProject,
  renderIssue,
  renderIssues,
  renderProjects,
  sparkline,
} from "../src/commands/station-render.ts"

const now = new Date("2026-12-07T12:00:00Z")
const HOUR = 3_600_000

const project = (over: Partial<StationApi.ProjectSummary> = {}): StationApi.ProjectSummary => ({
  id: 3,
  slug: "demo-shop-mobile",
  name: "Demo Shop phone",
  platform: "react-native",
  createdAt: 0,
  limits: {
    eventsPerMinute: 300,
    issueEventsPerMinute: 30,
    eventsPerDay: 5000,
    rawPerIssuePerHour: 10,
  },
  dropTransactions: true,
  pausedUntil: null,
  keys: [
    {
      publicKey: "a".repeat(32),
      label: "default",
      active: true,
      dsn: `https://${"a".repeat(32)}@kvwn.example/3`,
    },
  ],
  today: { accepted: 12, rateLimited: 4, overQuota: 1 },
  ...over,
})

const issue = (over: Partial<StationApi.IssueDetail> = {}): StationApi.IssueDetail => ({
  projectId: 3,
  project: "demo-shop-mobile",
  id: "0123456789abcdef",
  state: "regressed",
  title: "TypeError: undefined is not a function",
  culprit: "onPress (CalendarScreen.tsx)",
  level: "fatal",
  platform: "javascript",
  handled: false,
  events: 41,
  firstSeen: now.getTime() - 3 * 24 * HOUR,
  lastSeen: now.getTime() - 5 * 60_000,
  firstRelease: "app@1.2.0",
  lastRelease: "app@1.3.0",
  regressions: 2,
  type: "TypeError",
  value: "undefined is not a function",
  resolvedAt: null,
  regressedAt: now.getTime() - HOUR,
  hourly: [
    { hour: now.getTime() - 2 * HOUR, events: 1 },
    { hour: now.getTime() - HOUR, events: 8 },
    { hour: now.getTime(), events: 4 },
  ],
  tags: {
    os: [
      { value: "Android 14", events: 30 },
      { value: "iOS 18.2", events: 11 },
    ],
  },
  recentEvents: [
    {
      eventId: "f".repeat(32),
      timestamp: now.getTime() - 5 * 60_000,
      level: "fatal",
      release: "app@1.3.0",
      environment: "production",
      title: "TypeError: undefined is not a function",
    },
  ],
  ...over,
})

describe("station renderers", () => {
  it("lists projects with today's counts, and says when one is paused", () => {
    const out = renderProjects([
      project(),
      project({ id: 4, slug: "bob", pausedUntil: Date.parse("2026-12-08T00:00:00Z"), keys: [] }),
    ])
    const [header, first, second] = out.split("\n")
    expect(header).toMatch(/^ID\s+PROJECT\s+TODAY\s+REFUSED\s+STATE\s+DSN$/)
    expect(first).toMatch(/^3\s+demo-shop-mobile\s+12\s+5\s+ok\s+https:\/\/a+@kvwn\.example\/3$/)
    expect(second).toMatch(/^4\s+bob\s+12\s+5\s+paused until 00:00 UTC\s+\(no active key\)$/)
    expect(renderProjects([])).toContain("kvwn projects create")
  })

  it("tells you what to do with a new DSN", () => {
    const out = renderCreatedProject(project())
    expect(out).toContain("created demo-shop-mobile (project 3)")
    expect(out).toContain(`DSN  https://${"a".repeat(32)}@kvwn.example/3`)
    expect(out).toContain("SENTRY_DSN")
    expect(out).toContain("300 errors a minute and 5000 a day")
  })

  it("lists issues with short ids and points at the next page", () => {
    const out = renderIssues({ issues: [issue()], next: "1796624063065:0123456789abcdef" }, now)
    expect(out.split("\n")[1]).toMatch(
      /^regressed\s+41\s+5m ago\s+demo-shop-mobile\s+01234567\s+TypeError: undefined is not a function$/,
    )
    expect(out).toContain("more: --before 1796624063065:0123456789abcdef")
    expect(renderIssues({ issues: [] }, now)).toBe("no issues match")
  })

  it("shows one issue: a crash, its releases, its history and where to read an event", () => {
    const out = renderIssue(issue(), now)
    expect(out).toContain(
      "demo-shop-mobile/0123456789abcdef  regressed  fatal  CRASH (never caught)",
    )
    expect(out).toContain("first   3d ago in app@1.2.0")
    expect(out).toContain("last    5m ago in app@1.3.0")
    expect(out).toContain("came back 2 times after being resolved")
    expect(out).toContain("os          Android 14 (30), iOS 18.2 (11)")
    expect(out).toContain(`kvwn events show demo-shop-mobile ${"f".repeat(12)}`)
    expect(
      renderIssue(
        issue({ handled: null, regressions: 0, culprit: null, hourly: [], recentEvents: [] }),
        now,
      ),
    ).not.toMatch(/CRASH|handled|came back|where|last 48h|stored events/)
  })

  it("draws the last 48 hours, scaled to the busiest", () => {
    const line = sparkline(issue().hourly, now)
    expect(line).toHaveLength(48)
    expect(line.slice(-3)).toBe("▁█▄")
    expect(line.slice(0, 45).trim()).toBe("")
    expect(sparkline([], now)).toBe("")
  })
})
