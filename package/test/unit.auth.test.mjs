import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The token auth: the token file generated at first start (a random
// 32-byte hex string, restrictive permissions where the platform honors
// them), the idempotent re-read of an existing token, and the bearer check.

const { ensureToken, bearerMatches, tokenPath } = await import("../src/token.ts")

test("the token is generated at first start and re-read idempotently", () => {
  const dir = mkdtempSync(join(tmpdir(), "server-token-"))
  const path = join(dir, "token")
  try {
    const token = ensureToken(path)
    assert.match(token, /^[0-9a-f]{64}$/, "a 32-byte hex string")
    assert.equal(readFileSync(path, "utf8").trim(), token)
    assert.equal(ensureToken(path), token, "an existing token is never regenerated")
    // A second, independent generation differs (real randomness).
    const other = ensureToken(join(dir, "token2"))
    assert.notEqual(other, token)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an empty token file regenerates the token", () => {
  const dir = mkdtempSync(join(tmpdir(), "server-token-empty-"))
  const path = join(dir, "token")
  try {
    writeFileSync(path, "   \n")
    const token = ensureToken(path)
    assert.match(token, /^[0-9a-f]{64}$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the bearer check accepts exactly this token", () => {
  const token = "a".repeat(64)
  assert.equal(bearerMatches(`Bearer ${token}`, token), true)
  assert.equal(bearerMatches(`bearer ${token}`, token), false)
  assert.equal(bearerMatches(undefined, token), false)
  assert.equal(bearerMatches("Bearer somethingelse", token), false)
})

test("the default token path lives under the server's config dir", () => {
  assert.ok(tokenPath().includes(join("openai-mistral-vibe", "token")), `got ${tokenPath()}`)
})
