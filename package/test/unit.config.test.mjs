import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The config file: the explicit-path load (loud on absent or unparseable,
// the real cause never masked), the default-path load (absent means the
// single main account - the same zero-config semantics as the plugin), and
// the runtime's own account merge semantics riding resolveConfig.

const { loadConfig, loadDefaultConfig, defaultConfigPath } = await import("../src/config.ts")

test("an explicit config file loads with the runtime's merge semantics", () => {
  const dir = mkdtempSync(join(tmpdir(), "server-config-"))
  const path = join(dir, "config.json")
  try {
    writeFileSync(path, JSON.stringify({ accounts: [{ name: "Alpha" }], prewarm: false }))
    const config = loadConfig(path)
    // The merged main account: a named-only array resolves with the
    // default main PREPENDED (the runtime's merge semantics).
    assert.equal(config.accounts.length, 2)
    assert.equal(config.accounts[0].main, true)
    assert.equal(config.accounts[1].name, "Alpha")
    assert.equal(config.prewarm, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("updateCheck is rejected with the runtime's real cause (the server has no update surface)", () => {
  const dir = mkdtempSync(join(tmpdir(), "server-config-reject-"))
  const path = join(dir, "config.json")
  try {
    writeFileSync(path, JSON.stringify({ updateCheck: false }))
    assert.throws(() => loadConfig(path), /updateCheck/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a missing explicit config file and invalid JSON fail with their real causes", () => {
  assert.throws(() => loadConfig(join(tmpdir(), "no-such-config.json")), /could not be read/)
  const dir = mkdtempSync(join(tmpdir(), "server-config-bad-"))
  const path = join(dir, "config.json")
  try {
    writeFileSync(path, "{not json")
    assert.throws(() => loadConfig(path), /not valid JSON/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the default config: absent means the single main account, present must parse", () => {
  const absent = loadDefaultConfig(join(tmpdir(), "no-such-default.json"))
  assert.equal(absent.accounts.length, 1)
  assert.equal(absent.accounts[0].main, true)
  const dir = mkdtempSync(join(tmpdir(), "server-config-default-"))
  const path = join(dir, "config.json")
  try {
    writeFileSync(path, JSON.stringify({ python: "X:/py/python.exe" }))
    assert.equal(loadDefaultConfig(path).accounts.length, 1)
    assert.equal(loadDefaultConfig(path).python, "X:/py/python.exe")
    // A PRESENT but invalid default file rethrows its real cause (the
    // ENOENT pass-through covers absence only).
    writeFileSync(path, "{broken")
    assert.throws(() => loadDefaultConfig(path), /not valid JSON/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  assert.ok(defaultConfigPath().includes(join("openai-mistral-vibe", "config.json")))
})
