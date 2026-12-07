import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

// THE PRIVACY SOURCE TEST (mirroring the plugin's bridge.direct privacy
// guard, per the findings A5): the server must not persist request bodies.
// The guard is source-level - the repo's established guard pattern: no
// append or stream file writes anywhere in src, and the ONLY file write is
// token.ts's token file (the auth credential, never request data).

const packageDir = fileURLToPath(new URL("..", import.meta.url))
const serverSources = ["config.ts", "openai.ts", "server.ts", "cli.ts", "index.ts", "token.ts"]

test("the server never appends or streams file writes (no request persistence)", () => {
  for (const name of serverSources) {
    const source = readFileSync(join(packageDir, "src", name), "utf8")
    assert.ok(!source.includes("appendFile"), `${name} must not append to files`)
    assert.ok(!source.includes("createWriteStream"), `${name} must not stream-write files`)
  }
})

test("the only file write in src is the token file (auth material, never request data)", () => {
  for (const name of serverSources) {
    const source = readFileSync(join(packageDir, "src", name), "utf8")
    if (name === "token.ts") {
      assert.ok(source.includes("writeFileSync"), "token.ts writes the token file (its one legitimate write)")
      continue
    }
    assert.ok(
      !source.includes("writeFile"),
      `${name} must not write files (requests, completions, logs - nothing persists)`,
    )
  }
})
