#!/usr/bin/env node
// The CLI entrypoint: parse the arguments, run the start command in the
// foreground with the graceful signal shutdown, print help for the help
// command or a bad invocation (with the real parse error - never masked).
import { HELP_TEXT, login, parseArgs, start, status, stop, type StartResult } from "./cli.js"
import { pathToFileURL } from "node:url"

export async function main(
  argv: string[] = process.argv.slice(2),
  deps: { tokenPath?: string } = {},
): Promise<StartResult | void> {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(HELP_TEXT)
    process.exitCode = 1
    return
  }
  if (options.command === "help") {
    console.log(HELP_TEXT)
    return
  }
  if (options.command === "login") {
    console.log(await login(options))
    return
  }
  if (options.command === "status") {
    console.log(await status(options))
    return
  }
  const result = await start(options, deps)
  const shutdownOnce = () => {
    stop(result).then(
      () => process.exit(0),
      (error) => {
        console.error(`the graceful shutdown failed: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      },
    )
  }
  process.on("SIGINT", shutdownOnce)
  process.on("SIGTERM", shutdownOnce)
  return result
}

// The bin entry: run main() only when this module is the executed script
// (never on imports - the tests import main directly).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
