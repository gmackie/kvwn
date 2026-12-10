export interface MultipartPart {
  readonly name: string
  readonly filename: string | undefined
  readonly contentType: string
  readonly body: string
}

/** Parse a `multipart/form-data` body (as text). Boundary is taken from the first line. */
export const parseMultipart = (body: string, boundary?: string): ReadonlyArray<MultipartPart> => {
  const firstLine = body.slice(0, body.indexOf("\n")).replace(/\r$/, "")
  const b = boundary ? `--${boundary}` : firstLine
  if (!b.startsWith("--")) return []
  const parts: Array<MultipartPart> = []
  for (const chunk of body.split(b)) {
    const trimmed = chunk.replace(/^\r?\n/, "")
    if (trimmed === "" || trimmed.startsWith("--")) continue
    const sep = trimmed.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n"
    const headerEnd = trimmed.indexOf(sep)
    if (headerEnd < 0) continue
    const headers = trimmed.slice(0, headerEnd)
    let content = trimmed.slice(headerEnd + sep.length)
    content = content.replace(/\r?\n$/, "")
    const disposition = /Content-Disposition:\s*form-data;([^\n]*)/i.exec(headers)?.[1] ?? ""
    const name = /name="([^"]*)"/.exec(disposition)?.[1] ?? ""
    const filename = /filename="([^"]*)"/.exec(disposition)?.[1]
    const contentType =
      /Content-Type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() ?? "application/octet-stream"
    parts.push({ name, filename, contentType, body: content })
  }
  return parts
}

export const sourceMapParts = (parts: ReadonlyArray<MultipartPart>) =>
  parts.filter((p) => p.contentType.includes("source-map") || p.name.endsWith(".map"))
