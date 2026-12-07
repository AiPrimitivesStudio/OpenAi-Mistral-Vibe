import { cpSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

// The compiled-artifact staging step (the build's second half): README.md
// and LICENSE live at the REPO ROOT (the monorepo's one-copy rule); the
// files whitelist declares them, so every pack stages gitignored copies
// into the package dir (the same convention the runtime and the plugin
// use - the copies are never committed).

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = dirname(packageDir)
for (const file of ["README.md", "LICENSE"]) {
  cpSync(join(repoRoot, file), join(packageDir, file))
  console.log(`staged ${file} (gitignored copy)`)
}
