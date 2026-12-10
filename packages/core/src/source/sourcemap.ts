import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping"

export interface GeneratedPosition {
  readonly file: string
  readonly line: number
  readonly column: number
}

export interface OriginalPosition {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly fn?: string | undefined
}

export interface SourceMapInput {
  readonly generatedFile: string
  readonly map: string | object
}

const basename = (p: string) => p.split(/[\\/]/).pop() ?? p

/** Index of sourcemaps keyed by the generated file they describe. */
export class SourceMapIndex {
  private readonly maps: ReadonlyArray<{ readonly file: string; readonly tracer: TraceMap }>

  private constructor(maps: ReadonlyArray<{ readonly file: string; readonly tracer: TraceMap }>) {
    this.maps = maps
  }

  static fromMaps(inputs: ReadonlyArray<SourceMapInput>): SourceMapIndex {
    const maps: Array<{ file: string; tracer: TraceMap }> = []
    for (const input of inputs) {
      try {
        const raw = typeof input.map === "string" ? JSON.parse(input.map) : input.map
        maps.push({ file: input.generatedFile.replace(/\.map$/, ""), tracer: new TraceMap(raw) })
      } catch {
        // skip unparsable maps
      }
    }
    return new SourceMapIndex(maps)
  }

  get size(): number {
    return this.maps.length
  }

  /** Resolve a 1-based generated line/column. Falls back to any map when the file name is unknown. */
  resolve(pos: GeneratedPosition): OriginalPosition | undefined {
    const wanted = basename(pos.file)
    const ordered = [
      ...this.maps.filter((m) => basename(m.file) === wanted),
      ...this.maps.filter((m) => basename(m.file) !== wanted),
    ]
    for (const m of ordered) {
      const original = originalPositionFor(m.tracer, {
        line: pos.line,
        column: Math.max(0, pos.column - 1),
      })
      if (original.source !== null && original.line !== null) {
        return {
          file: original.source.replace(/^(\.\.\/)+/, "").replace(/^\.\//, ""),
          line: original.line,
          column: (original.column ?? 0) + 1,
          fn: original.name ?? undefined,
        }
      }
    }
    return undefined
  }
}
