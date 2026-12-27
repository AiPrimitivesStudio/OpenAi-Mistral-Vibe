import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useFakeBridge } from "./helpers.mjs"

// The status command (slice 2): the per-account catalog and budget snapshot
// with the auto-route cooldown state, every failure rendering its REAL
// cause inline and the snapshot continuing - never a mask, never a silent
// skip. The usage-limit part (the usage-limited state landing) renders
// between the budget part and the cooldown part with its two states.

useFakeBridge()

const { parseArgs, status } = await import("../src/cli.ts")
const { noteRateLimit, noteUsageLimited, resetAutoState } =
  await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")

const statusOptions = (accounts) => {
  const dir = mkdtempSync(join(tmpdir(), "server-status-"))
  const path = join(dir, "config.json")
  writeFileSync(path, JSON.stringify({ accounts }))
  return { dir, options: parseArgs(["status", "--config", path]) }
}

test.before(() => resetAutoState())

test("the status snapshot: the model counts, the budget figures, the cooldown state", async () => {
  const { dir, options } = statusOptions([{ name: "Mistral Vibe" }, { name: "Alpha" }])
  try {
    // The cooldown observation: the first account just rate-limited, Alpha
    // did not - the snapshot renders both states honestly.
    noteRateLimit("mistral-vibe", { "retry-after": "5" }, Date.now())
    const text = await status(options)
    assert.ok(text.includes("2 account(s) configured"), text)
    assert.ok(text.includes('Account "Mistral Vibe" (mistral-vibe):'), text)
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
  const { dir, options } = statusOptions([{ name: "Mistral Vibe" }])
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

test("the usage-limit part renders between the budget part and the cooldown part with its two states", async () => {
  const { dir, options } = statusOptions([{ name: "Mistral Vibe" }, { name: "Alpha" }])
  // The earlier failing-fetch test's real 402 entered the usage-limited
  // state on the first account; start from a clean slate so this test
  // renders exactly the states it notes.
  resetAutoState()
  // A frozen clock keeps the probe-in duration byte-deterministic: the state
  // was entered 19 minutes before the frozen now, so the hourly probe is
  // 41 minutes out.
  const fixed = Date.parse("2026-12-23T20:31:07.000Z")
  const realNow = Date.now
  Date.now = () => fixed
  try {
    noteUsageLimited(
      "mistral-vibe-alpha",
      { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402 },
      fixed - 19 * 60_000,
    )
    const text = await status(options)
    assert.ok(
      text.includes(
        'Account "Alpha" (mistral-vibe-alpha): 5 models (5 authenticated); budget 5.75 USD remaining (42.5% used); ' +
          "usage-limited (real cause: Vibe budget exhausted. Wait for your included usage to reset. (status 402)), " +
          "hourly probe in 41m; no cooldown",
      ),
      `the limited account's full line renders the usage-limit part between budget and cooldown, got: ${text}`,
    )
    assert.ok(
      text.includes(
        'Account "Mistral Vibe" (mistral-vibe): 5 models (5 authenticated); budget 5.75 USD remaining (42.5% used); ' +
          "no usage limit; no cooldown",
      ),
      `the untouched account's full line renders the no-usage-limit state, got: ${text}`,
    )
  } finally {
    Date.now = realNow
    resetAutoState()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a usage-limited account that is also cooling renders both parts honestly", async () => {
  const { dir, options } = statusOptions([{ name: "Mistral Vibe" }])
  resetAutoState()
  const fixed = Date.parse("2026-12-23T20:31:07.000Z")
  const realNow = Date.now
  Date.now = () => fixed
  try {
    noteUsageLimited(
      "mistral-vibe",
      { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402 },
      fixed,
    )
    noteRateLimit("mistral-vibe", { "retry-after": "5" }, fixed)
    const text = await status(options)
    assert.ok(
      text.includes(
        "usage-limited (real cause: Vibe budget exhausted. Wait for your included usage to reset. (status 402)), hourly probe in 60m",
      ),
      `the usage-limited state renders, got: ${text}`,
    )
    assert.ok(text.includes("cooling until "), "the cooldown part still renders after the usage-limit part")
  } finally {
    Date.now = realNow
    resetAutoState()
    rmSync(dir, { recursive: true, force: true })
  }
})
