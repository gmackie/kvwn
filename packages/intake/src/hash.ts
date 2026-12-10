const encoder = new TextEncoder()

/** Hex SHA-256 through WebCrypto, which Workers, browsers and Node all provide. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * 32-bit FNV-1a as 8 hex characters. Synchronous, for places that need a stable short label and
 * not a secure hash: anonymising a user id that turned out to be an email address.
 */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (const byte of encoder.encode(input)) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}
