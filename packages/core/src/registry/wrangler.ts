import { parse as parseToml } from "smol-toml"

/** Strip `//` and `/* *\/` comments and trailing commas from JSONC without touching strings. */
export const stripJsonComments = (src: string): string => {
  let out = ""
  let i = 0
  let inString = false
  while (i < src.length) {
    const c = src[i]!
    const next = src[i + 1]
    if (inString) {
      out += c
      if (c === "\\") {
        out += next ?? ""
        i += 2
        continue
      }
      if (c === '"') inString = false
      i++
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      i++
      continue
    }
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    if (c === "/" && next === "*") {
      i += 2
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  // trailing commas before } or ]
  return out.replace(/,(\s*[}\]])/g, "$1")
}

export interface WranglerNames {
  readonly name: string
  /** env key → resolved worker name (explicit `env.X.name`, else `<name>-<env>` per wrangler rules). */
  readonly envNames: Record<string, string>
}

const namesFromObject = (doc: Record<string, unknown>): WranglerNames | undefined => {
  const name = doc.name
  if (typeof name !== "string" || name.length === 0) return undefined
  const envNames: Record<string, string> = {}
  const env = doc.env
  if (env && typeof env === "object") {
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      const explicit =
        value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string"
          ? ((value as { name: string }).name as string)
          : undefined
      envNames[key] = explicit ?? `${name}-${key}`
    }
  }
  return { name, envNames }
}

export const parseWranglerConfigNames = (
  filePath: string,
  src: string,
): WranglerNames | undefined => {
  try {
    if (filePath.endsWith(".toml"))
      return namesFromObject(parseToml(src) as Record<string, unknown>)
    return namesFromObject(JSON.parse(stripJsonComments(src)) as Record<string, unknown>)
  } catch {
    return undefined
  }
}

export const WRANGLER_CONFIG_FILES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"] as const
