import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useFakeBridge } from "./helpers.mjs"

// The CLI: the argument parsing (start with the defaults, --port, --config,
// help, the real-cause errors for bad invocations) and the foreground start
// with the graceful shutdown (the HTTP server closed, the runtime's process
// pool shut down).

useFakeBridge()

const { parseArgs, start, stop, HELP_TEXT } = await import("../src/cli.ts")
const { main } = await import("../src/index.ts")

test("parseArgs: the defaults, the flags, and the real-cause errors", () => {
  assert.deepEqual(parseArgs([]), { command: "start", port: 8790 })
  assert.equal(parseArgs(["start"]).command, "start")
  assert.equal(parseArgs(["start", "--port", "9000"]).port, 9000)
  assert.equal(parseArgs(["--port", "9000"]).port, 9000)
  const withConfig = parseArgs(["start", "--config", "C:/cfg.json", "--port", "1"])
  assert.equal(withConfig.config, "C:/cfg.json")
  assert.equal(withConfig.port, 1)
  assert.equal(parseArgs(["help"]).command, "help")
  assert.equal(parseArgs(["--help"]).command, "help")
  assert.throws(() => parseArgs(["teleport"]), /unknown command "teleport"/)
  assert.throws(() => parseArgs(["start", "--port", "nope"]), /valid port number/)
  assert.throws(() => parseArgs(["start", "--port"]), /valid port number/)
  assert.throws(() => parseArgs(["start", "--config"]), /needs a file path/)
  assert.throws(() => parseArgs(["start", "--wizard"]), /unknown argument "--wizard"/)
})

test("start runs the foreground server on the port and stop shuts it down gracefully", async () => {
  const dir = mkdtempSync(join(tmpdir(), "server-cli-"))
  const configPath = join(dir, "config.json")
  writeFileSync(configPath, JSON.stringify({}))
  try {
    const result = await start(parseArgs(["start", "--port", "0", "--config", configPath]), {
      tokenPath: join(dir, "token"),
    })
    assert.ok(result.server.listening)
    const address = result.server.address()
    const answer = await fetch(`http://127.0.0.1:${address.port}/v1/nope`, { headers: { Authorization: "Bearer t" } })
    assert.equal(answer.status, 404, "the started server answers on its bound port")
    await stop(result)
    assert.equal(result.server.listening, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("main runs the start path and hands back the running server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "server-main-"))
  const configPath = join(dir, "config.json")
  writeFileSync(configPath, JSON.stringify({}))
  try {
    const result = await main(["start", "--port", "0", "--config", configPath], { tokenPath: join(dir, "token") })
    assert.ok(result && result.server.listening, "main starts the foreground server")
    await stop(result)
    assert.equal(result.server.listening, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a port already bound rejects with the real error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "server-port-conflict-"))
  const configPath = join(dir, "config.json")
  writeFileSync(configPath, JSON.stringify({}))
  try {
    const first = await start(parseArgs(["start", "--port", "0", "--config", configPath]), {
      tokenPath: join(dir, "token"),
    })
    const port = first.server.address().port
    await assert.rejects(
      start(parseArgs(["start", "--port", String(port), "--config", configPath]), { tokenPath: join(dir, "token") }),
      /EADDRINUSE|listen/,
      "binding the same port twice rejects with the OS error",
    )
    await stop(first)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a SIGINT triggers the graceful shutdown (the registered handler stops the server)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "server-sigint-"))
  const configPath = join(dir, "config.json")
  writeFileSync(configPath, JSON.stringify({}))
  const exits = []
  const originalExit = process.exit
  const listeners = process.listeners("SIGINT")
  process.removeAllListeners("SIGINT")
  process.exit = (code) => {
    exits.push(code)
  }
  try {
    const result = await main(["start", "--port", "0", "--config", configPath], { tokenPath: join(dir, "token") })
    assert.ok(result && result.server.listening)
    // main registered its own SIGINT listener: invoke it directly (the same
    // path the real signal takes), with process.exit captured so the test
    // runner survives.
    const handler = process.listeners("SIGINT").at(-1)
    assert.ok(typeof handler === "function", "main registers the signal handler")
    handler("SIGINT")
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(result.server.listening, false, "the graceful shutdown closed the server")
    assert.ok(exits.includes(0), `the shutdown exits 0, got: ${JSON.stringify(exits)}`)
  } finally {
    process.exit = originalExit
    for (const listener of listeners) process.on("SIGINT", listener)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("main prints help for the help command and the real error for a bad one", async () => {
  const logged = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args) => logged.push(["log", ...args].join(" "))
  console.error = (...args) => logged.push(["error", ...args].join(" "))
  try {
    await main(["help"])
    assert.ok(logged.some((line) => line.includes("Usage: openai-mistral-vibe start")))
    logged.length = 0
    process.exitCode = 0
    await main(["teleport"])
    assert.ok(
      logged.some((line) => line.includes('unknown command "teleport"')),
      "the real parse error is printed",
    )
    assert.equal(process.exitCode, 1)
  } finally {
    console.log = originalLog
    console.error = originalError
    process.exitCode = 0
  }
  assert.ok(HELP_TEXT.includes("--config"))
})
