import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useFakeBridge } from "./helpers.mjs"

// The status command (slice 2): the per-account catalog and budget snapshot
// with the auto-route cooldown state, every failure rendering its REAL
// cause inline and the snapshot continuing - never a mask, never a silent
// skip.

useFakeBridge()

const { parseArgs, status } = await import("../src/cli.ts")
const { noteRateLimit, resetAutoState } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")

const statusOptions = (accounts) => {
  const dir = mkdtempSync(join(tmpdir(), "server-status-"))
  const path = join(dir, "config.json")
  writeFileSync(path, JSON.stringify({ accounts }))
  return { dir, options: parseArgs(["status", "--config", path]) }
}

test.before(() => resetAutoState())

test("the status snapshot: the model counts, the budget figures, the cooldown state", async () => {
  const { dir, options } = statusOptions([{ name: "Mistral Vibe", main: true }, { name: "Alpha" }])
  try {
    // The cooldown observation: the main account just rate-limited, Work
    // did not - the snapshot renders both states honestly.
    noteRateLimit("mistral-vibe", { "retry-after": "5" }, Date.now())
    const text = await status(options)
    assert.ok(text.includes("2 account(s) configured"), text)
    assert.ok(text.includes('Account "Mistral Vibe" (mistral-vibe, main):'), text)
    assert.ok(text.includes('Account "Alpha" (mistral-vibe-alpha):'), text)
    assert.ok(text.includes("5 models (5 authenticated)"), `the fake catalog's count renders, got: ${text}`)
    assert.ok(text.includes("budget 5.75 USD remaining (42.5% used)"), `the fake budget figures render, got: ${text}`)
    assert.ok(text.includes("cooling until "), "the rate-limited account's cooldown renders")
    assert.ok(text.includes("no cooldown"), "the untouched account's clean state renders")
  } finally {
    resetAutoState()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a failing budget fetch renders its real cause and the snapshot continues", async () => {
  const { dir, options } = statusOptions([{ name: "Mistral Vibe", main: true }])
  process.env.FAKE_BRIDGE_SCENARIO = "bridge-error"
  try {
    const text = await status(options)
    assert.ok(
      text.includes("catalog probe failed (real cause:") || text.includes("budget: fetch failed (real cause:"),
      `the failure renders its real cause, got: ${text}`,
    )
    assert.ok(text.includes("no cooldown"), "the snapshot continues past the failure")
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
    rmSync(dir, { recursive: true, force: true })
  }
})
