import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

// THE BILLING-WIRING TEST (the findings A5's one cheap server-side guard):
// the billing metadata (call_source: "vibe_code") is built INSIDE the
// runtime's bridge.py, so the server inherits it by construction; the
// server-side guard pins the WIRING - the bridge the server spawns is the
// RUNTIME'S OWN in-package file (dist/bridge.py resolved relative to the
// runtime's compiled process.js), and the server's own sources carry no
// vendored bridge copy (no "bridge.py" literal anywhere in src). The
// runtime's compiled module is located through the package resolution
// itself (import.meta.resolve - the same path the server's imports take),
// so the guard holds under any hoisting layout.

const packageDir = fileURLToPath(new URL("..", import.meta.url))
const runtimeProcessPath = fileURLToPath(import.meta.resolve("@aiprimitivesstudio/mistral-vibe-runtime/process"))

test("the runtime's compiled process pool resolves its bridge relative to itself (the in-package file)", () => {
  // The self-relative resolution: the compiled dist/process.js computes the
  // default bridge path from its own import.meta.url, so the spawned
  // bridge is always the runtime package's own dist/bridge.py - the file
  // that carries the billing metadata.
  const runtimeProcess = readFileSync(runtimeProcessPath, "utf8")
  assert.ok(
    runtimeProcess.includes('"./bridge.py"'),
    "the compiled process pool must keep the self-relative ./bridge.py resolution",
  )
  assert.ok(
    runtimeProcessPath.includes(join("mistral-vibe-runtime")) && runtimeProcessPath.includes(join("dist")),
    `the resolved module must be the runtime package's own dist (got ${runtimeProcessPath})`,
  )
})

test("the server's own sources carry no vendored bridge copy", () => {
  const serverSources = ["config.ts", "openai.ts", "server.ts", "cli.ts", "index.ts", "token.ts"]
  for (const name of serverSources) {
    const source = readFileSync(join(packageDir, "src", name), "utf8")
    assert.ok(
      !source.includes("bridge.py"),
      `the server's ${name} must not name a bridge.py (the runtime owns the bridge; a stray copy would break the billing wiring)`,
    )
  }
})
