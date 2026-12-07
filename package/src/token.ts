// The token auth: the bearer token lives at
// ~/.config/openai-mistral-vibe/token, generated at first start (a random
// 32-byte hex string, written with restrictive permissions where the
// platform honors them). The server binds 127.0.0.1 only, and the token is
// the second layer: a missing or wrong Authorization header is a 401 with
// the OpenAI error body.
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const tokenPath = () => join(homedir(), ".config", "openai-mistral-vibe", "token")

/** The existing token, or a freshly generated one written to the token file. */
export function ensureToken(path = tokenPath()): string {
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim()
    if (existing) return existing
  }
  mkdirSync(dirname(path), { recursive: true })
  const token = randomBytes(32).toString("hex")
  writeFileSync(path, `${token}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows chmod is largely a no-op (ACLs govern access); the write mode
    // already requested restrictive permissions where they apply.
  }
  return token
}

/** True when the Authorization header carries exactly this bearer token. */
export function bearerMatches(authorization: string | undefined, token: string): boolean {
  return authorization === `Bearer ${token}`
}
