import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The config file: the explicit-path load (loud on absent or unparseable,
// the real cause never masked), the default-path load (absent means ZERO
// accounts - the all-named empty state, the same zero-config semantics as
// the plugin), and the runtime's own all-named resolution semantics riding
// resolveConfig.

const { loadConfig, loadDefaultConfig, defaultConfigPath } = await import("../src/config.ts")

test("an explicit config file loads with the runtime's all-named resolution semantics", () => {
  const dir = mkdtempSync(join(tmpdir(), "server-config-"))
  const path = join(dir, "config.json")
  try {
    writeFileSync(path, JSON.stringify({ accounts: [{ name: "Alpha" }], prewarm: false }))
    const config = loadConfig(path)
    // The all-named resolution: every entry is one named account with its
    // own slug namespace and its own credential store - nothing is ever
    // prepended and no account is special.
    assert.equal(config.accounts.length, 1)
    assert.equal(config.accounts[0].name, "Alpha")
    assert.equal(config.accounts[0].namespace, "alpha")
    assert.ok(
      (config.accounts[0].credentials ?? "").includes("file_keyring.alpha.json"),
      "the account's own credential store",
    )
    assert.equal(config.prewarm, false)
    assert.equal(config.auto, undefined, "one account: no derived auto route")
    // The R1 migration gate: a legacy "main" flag is rejected loudly with
    // the runtime's real migration error, never silently tolerated.
    writeFileSync(path, JSON.stringify({ accounts: [{ name: "Alpha", main: true }] }))
    assert.throws(() => loadConfig(path), /The "main" flag is removed: every account is a named account/)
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

test("the default config: absent means zero accounts, present must parse", () => {
  const absent = loadDefaultConfig(join(tmpdir(), "no-such-default.json"))
  assert.equal(absent.accounts.length, 0, "the all-named zero-config state: no accounts, no hidden default")
  assert.equal(absent.auto, undefined, "zero accounts: no derived auto route")
  const dir = mkdtempSync(join(tmpdir(), "server-config-default-"))
  const path = join(dir, "config.json")
  try {
    writeFileSync(path, JSON.stringify({ python: "X:/py/python.exe" }))
    assert.equal(loadDefaultConfig(path).accounts.length, 0)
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
