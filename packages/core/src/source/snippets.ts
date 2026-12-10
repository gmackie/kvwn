export interface Snippet {
  readonly startLine: number
  readonly targetLine: number
  readonly lines: ReadonlyArray<string>
  readonly render: () => string
}

/** Lines around `line` (1-based) with `context` lines on each side. */
export const extractSnippet = (text: string, line: number, context = 15): Snippet => {
  const all = text.split(/\r?\n/)
  const start = Math.max(1, line - context)
  const end = Math.min(all.length, line + context)
  const lines = all.slice(start - 1, end)
  const width = String(end).length
  const render = () =>
    lines
      .map((l, i) => {
        const n = start + i
        return `${n === line ? ">" : " "} ${String(n).padStart(width)} | ${l}`
      })
      .join("\n")
  return { startLine: start, targetLine: line, lines, render }
}
