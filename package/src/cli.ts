// The CLI: start [--port <port>] [--config <path>] - the foreground server
// with a graceful SIGINT/SIGTERM shutdown (the HTTP server closed, the
// runtime's process pool shut down). The token file is generated at first
// start and its path printed ONCE with the port.
import type { Server } from "node:http"
import { DEFAULT_PORT } from "./server.js"
import { shutdown } from "@aiprimitivesstudio/mistral-vibe-runtime/process"
import { loadConfig, loadDefaultConfig } from "./config.js"
import { ensureToken, tokenPath } from "./token.js"

export interface CliOptions {
  command: "start" | "help"
  port: number
  config?: string
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { command: "start", port: DEFAULT_PORT }
  const args = [...argv]
  // A leading flag implies the start command (openai-mistral-vibe --port
  // 9000 runs the server); an explicit command word names itself.
  const command = args[0] !== undefined && !args[0].startsWith("--") ? args.shift() : undefined
  if (command === undefined || command === "start") {
    // fall through to the flag scan
  } else if (command === "help" || command === "--help" || command === "-h") {
    return { command: "help", port: DEFAULT_PORT }
  } else {
    throw new Error(`unknown command "${command}" - run with: start [--port <port>] [--config <path>]`)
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
  start        run the server in the foreground (Ctrl+C stops it gracefully)
  --port       the port to bind on 127.0.0.1 (default ${DEFAULT_PORT})
  --config     the config file (default ~/.config/openai-mistral-vibe/config.json;
               an absent default file means the single main account)`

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
