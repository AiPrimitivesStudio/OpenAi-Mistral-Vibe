// The CLI: start [--port <port>] [--config <path>] (the foreground server
// with a graceful SIGINT/SIGTERM shutdown), login [<account>] (the guided
// sign-in through the runtime's shipped headless OIDC driver, the AUTH_URL
// relayed to the terminal - the server has no session to steer), and
// status (the per-account catalog and budget snapshot with honest skips).
import type { Server } from "node:http"
import { DEFAULT_PORT } from "./server.js"
import { shutdown, run } from "@aiprimitivesstudio/mistral-vibe-runtime/process"
import { autoState } from "@aiprimitivesstudio/mistral-vibe-runtime/auto"
import { onboardLogin } from "@aiprimitivesstudio/mistral-vibe-runtime/accounts"
import type { Account, ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import type { Catalog, Event } from "@aiprimitivesstudio/mistral-vibe-runtime/protocol"
import { loadConfig, loadDefaultConfig } from "./config.js"
import { ensureToken, tokenPath } from "./token.js"

export interface CliOptions {
  command: "start" | "login" | "status" | "help"
  port: number
  config?: string
  /** The login command's account argument (empty = the first configured account). */
  account?: string
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { command: "start", port: DEFAULT_PORT }
  const args = [...argv]
  // A leading flag implies the start command (openai-mistral-vibe --port
  // 9000 runs the server); an explicit command word names itself.
  const command = args[0] !== undefined && !args[0].startsWith("--") ? args.shift() : undefined
  if (command === "login" || command === "status") {
    options.command = command
    // The flag scan first (so --config's VALUE is consumed, never mistaken
    // for the account name), then the remaining non-flag token is the
    // account name.
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]
      if (arg === "--config") {
        const value = args[index + 1]
        if (!value) throw new Error("--config needs a file path")
        options.config = value
        args.splice(index, 2)
        index--
      } else if (arg.startsWith("--")) {
        throw new Error(`unknown argument "${arg}" for ${command}`)
      }
    }
    const rest = args
    if (command === "login") {
      if (rest.length > 1)
        throw new Error("login takes at most one account name (or none for the first configured account)")
      options.account = rest[0]
    } else if (rest.length > 0) {
      throw new Error("status takes no arguments")
    }
    return options
  }
  if (command === undefined || command === "start") {
    // fall through to the flag scan
  } else if (command === "help" || command === "--help" || command === "-h") {
    return { command: "help", port: DEFAULT_PORT }
  } else {
    throw new Error(
      `unknown command "${command}" - run with: start [--port <port>] [--config <path>] | login [<account>] | status`,
    )
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--help" || arg === "-h") return { command: "help", port: DEFAULT_PORT }
    if (arg === "--port") {
      const value = args[index + 1]
      const port = Number(value)
      // 0 is allowed: node binds an ephemeral free port for it.
      if (!Number.isInteger(port) || port < 0 || port > 65535)
        throw new Error(`--port needs a valid port number (got ${value})`)
      options.port = port
      index++
    } else if (arg === "--config") {
      const value = args[index + 1]
      if (!value) throw new Error("--config needs a file path")
      options.config = value
      index++
    } else {
      throw new Error(`unknown argument "${arg}" - run with: start [--port <port>] [--config <path>]`)
    }
  }
  return options
}

export const HELP_TEXT = `openai-mistral-vibe - the OpenAI-compatible Mistral Vibe server

Usage: openai-mistral-vibe start [--port <port>] [--config <path>]
       openai-mistral-vibe login [<account>]
       openai-mistral-vibe status
  start        run the server in the foreground (Ctrl+C stops it gracefully)
  --port       the port to bind on 127.0.0.1 (default ${DEFAULT_PORT})
  --config     the config file (default ~/.config/openai-mistral-vibe/config.json;
               an absent default file means zero accounts)
  login        the guided browser sign-in (no name = the first configured
               account; a configured account name signs into that account's own store)
  status       the per-account catalog and budget snapshot`

/** Load the config for a command (the same file rules as start). */
export function commandConfig(options: CliOptions) {
  return options.config ? loadConfig(options.config) : loadDefaultConfig()
}

/**
 * Resolve the login command's account argument against the config
 * (case-insensitive). No name = the FIRST configured account (the main
 * concept is gone); the reserved "main" argument is a LOUD rejection
 * naming the removal and the configured accounts - never a silent
 * re-pointing to the first account.
 */
export function loginAccount(config: ResolvedConfig, name: string | undefined): Account {
  const names = config.accounts.map((account) => account.name).join(", ")
  if (name !== undefined && name.toLowerCase() === "main")
    throw new Error(
      `The "main" argument is gone: every account is named. Configured accounts: ${names}. Use one of those names.`,
    )
  if (name === undefined || name.trim() === "") {
    const first = config.accounts[0]
    if (!first)
      throw new Error(
        "No accounts are configured: the config's accounts array is empty. Add a named account to the config file first, then run login <name>.",
      )
    return first
  }
  const found = config.accounts.find(
    (account) => account.name.toLowerCase() === name.toLowerCase() || account.id === name,
  )
  if (!found) {
    throw new Error(
      `account "${name}" is not configured. Configured accounts: ${names}. Add it to the config file first.`,
    )
  }
  return found
}

/**
 * The guided sign-in: the runtime's shipped headless OIDC driver with the
 * AUTH_URL relayed to the TERMINAL (the server has no opencode session to
 * steer - the URL prints directly with the fallback instruction). The
 * runtime's own failure path rejects with the driver's real captured
 * output; the poll verdicts render honestly.
 */
export async function login(options: CliOptions, deps: { onAuthUrl?: (url: string) => void } = {}): Promise<string> {
  const config = commandConfig(options)
  const account = loginAccount(config, options.account)
  const result = await onboardLogin(account, {
    onAuthUrl: (url) =>
      (deps.onAuthUrl ?? ((text: string) => console.log(text)))(
        `The browser is opening for the "${account.name}" sign-in. ` +
          `If it did not open by itself, open this URL and sign in there: ${url}`,
      ),
  })
  if (result.status === "completed")
    return `Account "${account.name}" logged in - its credential is at ${account.credentials}. Reconnect clients (or restart the server) to load its models.`
  return `Timed out waiting for the login for "${account.name}". Nothing was changed. Run login ${account.name} again when ready.`
}

/**
 * The status snapshot: per account, the catalog's model count (a fresh
 * zero-spend probe) and the Vibe plan budget (a zero-spend bridge fetch),
 * plus the auto-route usage-limit and cooldown states. The usage-limited
 * state renders the API's own recorded sentence verbatim with its status
 * and the hourly probe schedule - never a mask. Every failure renders with
 * its REAL cause inline and the snapshot continues - never a mask, never a
 * skip without its reason.
 */

/** The probe-in duration in whole minutes (the compact CLI readout style, e.g. "41m"). */
const probeInMinutes = (ms: number): string => `${Math.max(0, Math.floor(ms / 60_000))}m`

export async function status(options: CliOptions): Promise<string> {
  const config = commandConfig(options)
  const lines = [`${config.accounts.length} account(s) configured:`]
  for (const account of config.accounts) {
    const parts: string[] = []
    let catalog: Catalog | undefined
    try {
      catalog = await probeCatalog(account)
      const authenticated = catalog.models.filter((model) => model.authenticated === true).length
      parts.push(`${catalog.models.length} models (${authenticated} authenticated)`)
    } catch (error) {
      parts.push(`catalog probe failed (real cause: ${error instanceof Error ? error.message : String(error)})`)
    }
    try {
      const budget = await fetchBudget(account)
      parts.push(
        `budget ${(budget.initial_budget * (1 - budget.usage_percentage / 100)).toFixed(2)} ${budget.currency ?? ""} remaining (${budget.usage_percentage}% used)`,
      )
    } catch (error) {
      parts.push(`budget: fetch failed (real cause: ${error instanceof Error ? error.message : String(error)})`)
    }
    const state = autoState(account.id)
    parts.push(
      state.usageLimited !== undefined
        ? `usage-limited (real cause: ${state.usageLimited.message} (status ${state.usageLimited.status})), hourly probe in ${probeInMinutes(state.usageLimited.nextProbeAt - Date.now())}`
        : "no usage limit",
    )
    parts.push(
      state.cooldownUntil > Date.now() ? `cooling until ${new Date(state.cooldownUntil).toISOString()}` : "no cooldown",
    )
    lines.push(`Account "${account.name}" (${account.id}): ${parts.join("; ")}`)
  }
  return lines.join("\n")
}

async function probeCatalog(account: Account): Promise<Catalog> {
  let found: Catalog | undefined
  await run(
    { type: "probe" },
    (event: Event) => {
      if (event.type === "catalog") found = event
    },
    AbortSignal.timeout(30_000),
    account,
  )
  if (!found) throw new Error("the bridge probe returned no catalog")
  return found
}

async function fetchBudget(account: Account): Promise<Extract<Event, { type: "budget" }>> {
  let budget: Extract<Event, { type: "budget" }> | undefined
  await run(
    { type: "budget" },
    (event: Event) => {
      if (event.type === "budget") budget = event
    },
    AbortSignal.timeout(10_000),
    account,
  )
  if (!budget) throw new Error("the bridge returned no budget event")
  return budget
}

export interface StartResult {
  server: Server
  port: number
  tokenPath: string
}

/** Wire the config, token and server together and start listening. */
export async function start(options: CliOptions, deps: { tokenPath?: string } = {}): Promise<StartResult> {
  const config = options.config ? loadConfig(options.config) : loadDefaultConfig()
  const token = ensureToken(deps.tokenPath)
  const { createServer } = await import("./server.js")
  const server = createServer({ config, token })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, "127.0.0.1", resolve)
  })
  console.log(`openai-mistral-vibe listening on http://127.0.0.1:${options.port}`)
  console.log(`auth token file: ${deps.tokenPath ?? tokenPath()} (bearer token required on every request)`)
  return { server, port: options.port, tokenPath: deps.tokenPath ?? tokenPath() }
}

/** The graceful shutdown: close the HTTP server, then the runtime's process pool. */
export async function stop(result: StartResult): Promise<void> {
  await new Promise<void>((resolve) => result.server.close(() => resolve()))
  shutdown()
}
