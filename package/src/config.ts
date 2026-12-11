// The server's config file: ~/.config/openai-mistral-vibe/config.json by
// default, overridable with --config <path>. The file carries the runtime's
// plugin-option shape minus the opencode-only surfaces (updateCheck is
// command-surface-driven and the server has no update surface; the runtime's
// strict schema rejects it with the real cause). The deep validation and
// the account resolution semantics are the RUNTIME's resolveConfig - the
// server never re-implements them.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveConfig, type ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"

export const defaultConfigPath = () => join(homedir(), ".config", "openai-mistral-vibe", "config.json")

/** Load the config file at the exact path; a missing or unparseable file is a loud error with its real cause. */
export function loadConfig(path: string): ResolvedConfig {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    throw new Error(
      `the config file could not be read (${path}): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `the config file is not valid JSON (${path}): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  // The server's config surface drops the runtime's updateCheck option: it
  // is command-surface-driven and the server has no update surface. The
  // runtime's shared schema still knows the field, so the gate lives HERE -
  // loud, with the real reason, never a silent drop.
  if (typeof parsed === "object" && parsed !== null && "updateCheck" in parsed)
    throw new Error(
      "the updateCheck option does not apply to the server (it has no update surface); remove it from the config file",
    )
  return resolveConfig(parsed)
}

/**
 * The default-path load: an ABSENT config file means the defaults (ZERO
 * accounts - the same zero-config semantics as the plugin: the models
 * route serves no models and every completion reference rejects loudly);
 * a PRESENT config file must parse. An explicitly-passed --config path
 * goes through loadConfig (loud on absent).
 */
export function loadDefaultConfig(path = defaultConfigPath()): ResolvedConfig {
  try {
    return loadConfig(path)
  } catch (error) {
    if (error instanceof Error && error.message.includes("ENOENT")) return resolveConfig({})
    throw error
  }
}
