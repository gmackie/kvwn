import { apps, coverage, keys } from "./apps.ts"
import { bundle } from "./bundle.ts"
import { checks } from "./checks.ts"
import { deploys } from "./deploys.ts"
import { doctor } from "./doctor.ts"
import { errors } from "./errors.ts"
import { incidents } from "./incidents.ts"
import { insights, objectives } from "./insights.ts"
import { jobs } from "./jobs.ts"
import { link } from "./link.ts"
import { logs } from "./logs.ts"
import { metrics } from "./metrics.ts"
import { monitor } from "./monitor.ts"
import { registry } from "./registry.ts"
import { changes, releases } from "./releases.ts"
import { skill } from "./skill.ts"
import { sourcemaps } from "./sourcemaps.ts"
import { events, issues, projects, station } from "./station.ts"
import { ui } from "./ui.ts"
import { workers } from "./workers.ts"

/** Every top-level subcommand. Add new commands here (one line each). */
export const commands = [
  monitor,
  workers,
  logs,
  errors,
  deploys,
  registry,
  link,
  bundle,
  station,
  apps,
  coverage,
  checks,
  jobs,
  incidents,
  objectives,
  metrics,
  insights,
  changes,
  releases,
  sourcemaps,
  keys,
  projects,
  issues,
  events,
  doctor,
  skill,
  ui,
] as const
