import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { packageDir } from "./helpers.mjs"

// The published artifact's exec contract: the npm bin target is written in
// npm's normalized form (a leading "./" makes publish auto-correct the
// manifest and emit its "auto-corrected some errors" warning), and the
// compiled entrypoint starts with the POSIX shebang so npm's shim can exec
// it. The build is compiled here through the repo's own tsconfig.build.json
// into a temp outDir, so the assertion is hermetic (no prior build needed)
// and pins exactly what the build emits.

const require = createRequire(import.meta.url)
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"))

test("the bin target is the npm-normalized relative path (publish never auto-corrects it)", () => {
  assert.equal(
    manifest.bin["openai-mistral-vibe"],
    "dist/index.js",
    'the bin target must be "dist/index.js" - a leading "./" is auto-corrected by npm publish with a warning',
  )
})

test("the build emits a shebang-first entrypoint (POSIX exec of the bin)", () => {
  const outDir = mkdtempSync(join(tmpdir(), "artifact-build-"))
  try {
    const tsc = require.resolve("typescript/lib/tsc.js")
    const built = spawnSync(
      process.execPath,
      [tsc, "-p", join(packageDir, "tsconfig.build.json"), "--outDir", outDir],
      {
        cwd: packageDir,
        encoding: "utf8",
      },
    )
    assert.equal(built.status, 0, `the build must succeed:\n${built.stdout}\n${built.stderr}`)
    const entry = readFileSync(join(outDir, "index.js"), "utf8")
    assert.ok(
      entry.startsWith("#!/usr/bin/env node\n"),
      `the compiled dist/index.js must start with the shebang, got: ${JSON.stringify(entry.slice(0, 40))}`,
    )
    assert.ok(entry.includes("./cli.js"), "the compiled entry still imports its CLI module after the shebang")
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})
