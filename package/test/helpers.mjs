import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { configure } from "@aiprimitivesstudio/mistral-vibe-runtime/process"

// The server's test helpers: the interpreter seam (the same convention as
// the runtime's and the plugin's suites) and the process seam - the tests
// point the runtime's process pool at the scripted fake bridge so the whole
// offline suite spawns no real bridge and spends nothing.

export const packageDir = fileURLToPath(new URL("..", import.meta.url))

/** The Vibe tool's Python interpreter: explicit override, else the uv tool layout per platform. */
export function vibePython() {
  if (process.env.OPENCODE_VIBE_PYTHON) return process.env.OPENCODE_VIBE_PYTHON
  const candidates =
    process.platform === "win32"
      ? [join(process.env.APPDATA ?? "", "uv", "tools", "mistral-vibe", "Scripts", "python.exe")]
      : [join(homedir(), ".local", "share", "uv", "tools", "mistral-vibe", "bin", "python")]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    "The mistral-vibe Python interpreter was not found in the uv tool directory. " +
      "Set OPENCODE_VIBE_PYTHON to the tool's python executable to run the Python-spawning tests.",
  )
}

/**
 * Point the runtime's process pool at the scripted fake bridge. prewarm is
 * forced OFF in the injected config: a warm worker captures its environment
 * at spawn, so a per-test FAKE_BRIDGE_SCENARIO would go stale against a
 * reused worker (cold spawns read the scenario fresh, exactly like the
 * runtime's own suite).
 */
export function useFakeBridge() {
  configure({
    bridge: join(packageDir, "test", "fixtures", "fake-bridge.py"),
    config: resolveConfig({ python: vibePython(), prewarm: false }),
  })
}

/** Poll a predicate until it returns a truthy value. */
export async function poll(fn, { timeoutMs = 30_000, intervalMs = 100, label = "condition" } = {}) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
