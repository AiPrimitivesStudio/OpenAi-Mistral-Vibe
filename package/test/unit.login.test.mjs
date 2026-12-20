import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useFakeBridge } from "./helpers.mjs"

// The login CLI (slice 2): the guided sign-in through the runtime's
// onboardLogin with the AUTH_URL relayed to the TERMINAL (the server has no
// opencode session to steer), driven offline through the runtime's
// _setLoginDeps seam - the same seam the plugin's accounts suite uses. The
// failure tails are the runtime's real captured output (never-mask).

useFakeBridge()

const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
const { parseArgs, login, loginAccount } = await import("../src/cli.ts")
const { resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")

const scratchConfig = (accounts) => {
  const dir = mkdtempSync(join(tmpdir(), "server-login-"))
  const path = join(dir, "config.json")
  writeFileSync(path, JSON.stringify({ accounts }))
  return { dir, path, options: parseArgs(["login", "--config", path]) }
}

test("parseArgs: the login and status commands", () => {
  assert.deepEqual(parseArgs(["login"]), { command: "login", port: 8790, account: undefined })
  assert.equal(parseArgs(["login", "Alpha"]).command, "login")
  assert.equal(parseArgs(["login", "Alpha"]).account, "Alpha")
  assert.equal(parseArgs(["login", "--config", "C:/cfg.json"]).config, "C:/cfg.json")
  assert.equal(parseArgs(["status"]).command, "status")
  assert.throws(() => parseArgs(["login", "Alpha", "Extra"]), /at most one account name/)
})

test("loginAccount: no name resolves the first configured account; 'main' is a loud rejection; a name resolves case-insensitively; unknown is loud", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe" }, { name: "Alpha" }] })
  assert.equal(loginAccount(config, undefined).name, "Mistral Vibe")
  assert.equal(loginAccount(config, "").name, "Mistral Vibe")
  assert.throws(
    () => loginAccount(config, "main"),
    /The "main" argument is gone: every account is named. Configured accounts: Mistral Vibe, Alpha. Use one of those names./,
    "the removed main argument is rejected loudly, never silently re-pointed",
  )
  assert.throws(() => loginAccount(config, "Main"), /The "main" argument is gone/, "the rejection is case-insensitive")
  assert.equal(loginAccount(config, "alpha").name, "Alpha")
  assert.equal(loginAccount(config, "mistral-vibe-alpha").name, "Alpha")
  assert.throws(() => loginAccount(config, "Ghost"), /not configured. Configured accounts: Mistral Vibe, Alpha/)
  const empty = resolveConfig({ accounts: [] })
  assert.throws(
    () => loginAccount(empty, undefined),
    /No accounts are configured/,
    "the all-named zero state errors loudly",
  )
})

test("login relays the AUTH_URL to the terminal and confirms the completed sign-in", async () => {
  const { dir, options } = scratchConfig([{ name: "Mistral Vibe" }, { name: "Alpha" }])
  const relayed = []
  let reads = 0
  try {
    options.account = "Alpha"
    _setLoginDeps({
      pollMs: 1,
      timeoutMs: 50,
      loginArgv: () => ["C:/py/python.exe", "C:/plugin/oidc_login.py"],
      launch: async (argv, env, onAuthUrl) => {
        assert.deepEqual(argv, ["C:/py/python.exe", "C:/plugin/oidc_login.py"])
        assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
        assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring")
        assert.ok(
          (env.VIBE_FILE_KEYRING_PATH ?? "").includes("file_keyring.alpha.json"),
          "the named account's own store",
        )
        onAuthUrl?.("https://auth.mistral.ai/authorize?client_id=vibe")
      },
      read: async () => (reads++ === 0 ? "OLD-LOGIN" : "NEW-LOGIN"),
    })
    const message = await login({ ...options, account: "Alpha" }, { onAuthUrl: (url) => relayed.push(url) })
    assert.equal(relayed.length, 1)
    assert.ok(
      relayed[0].includes("browser is opening") &&
        relayed[0].includes("https://auth.mistral.ai/authorize?client_id=vibe"),
    )
    assert.match(message, /logged in/)
    assert.match(message, /file_keyring\.alpha\.json/)
  } finally {
    _setLoginDeps(undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("login without a name signs in the FIRST configured account (its own store)", async () => {
  const { dir, options } = scratchConfig([{ name: "Mistral Vibe" }, { name: "Alpha" }])
  try {
    let sawEnv
    let reads = 0
    _setLoginDeps({
      pollMs: 1,
      timeoutMs: 50,
      loginArgv: () => ["py", "driver.py"],
      launch: async (argv, env) => {
        sawEnv = env
      },
      read: async () => (reads++ === 0 ? "OLD-LOGIN" : "NEW-LOGIN"),
    })
    const message = await login(options)
    assert.ok(
      (sawEnv.VIBE_FILE_KEYRING_PATH ?? "").includes("file_keyring.mistral-vibe.json"),
      "the first account logs into its OWN store",
    )
    assert.match(message, /Account "Mistral Vibe" logged in - its credential is at .*file_keyring\.mistral-vibe\.json/)
  } finally {
    _setLoginDeps(undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("login timeout and failure render honestly (the real tail, never a mask)", async () => {
  const { dir, options } = scratchConfig([{ name: "Mistral Vibe" }, { name: "Alpha" }])
  try {
    _setLoginDeps({
      pollMs: 1,
      timeoutMs: 30,
      loginArgv: () => ["py", "d"],
      launch: async () => {},
      read: async () => "UNCHANGED",
    })
    const timeout = await login({ ...options, account: "Alpha" })
    assert.match(timeout, /Timed out waiting for the login for "Alpha"/)
    assert.match(timeout, /Nothing was changed/)
    _setLoginDeps({
      pollMs: 1,
      timeoutMs: 50,
      loginArgv: () => ["py", "d"],
      launch: async () => {
        throw new Error("The sign-in driver exited with code 1.\nInteractive mode needs a terminal")
      },
    })
    await assert.rejects(
      login({ ...options, account: "Alpha" }),
      /The sign-in driver exited with code 1/,
      "the runtime's real captured tail propagates",
    )
  } finally {
    _setLoginDeps(undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("parseArgs: the login/status flag errors are loud", () => {
  assert.throws(() => parseArgs(["login", "--wizard"]), /unknown argument "--wizard" for login/)
  assert.throws(() => parseArgs(["login", "--config"]), /--config needs a file path/)
  assert.throws(() => parseArgs(["status", "extra"]), /status takes no arguments/)
  assert.throws(() => parseArgs(["status", "--wizard"]), /unknown argument "--wizard" for status/)
})

test("login without --config loads the absent default config (zero accounts: the loud empty-state error)", async () => {
  // The default config file does not exist on this machine (the server's
  // config dir is never created by the suite): the all-named zero-config
  // state is ZERO accounts, so a no-name login fails loudly with the real
  // empty-state error - never a hidden default account.
  await assert.rejects(login(parseArgs(["login"])), /No accounts are configured/)
})

test("main dispatches the login and status commands", async () => {
  const { main } = await import("../src/index.ts")
  const { dir, path } = scratchConfig([{ name: "Mistral Vibe" }, { name: "Alpha" }])
  const logged = []
  const originalLog = console.log
  console.log = (...args) => logged.push(args.map(String).join(" "))
  try {
    _setLoginDeps({
      pollMs: 1,
      timeoutMs: 50,
      loginArgv: () => ["py", "d"],
      launch: async (argv, env, onAuthUrl) => {
        onAuthUrl?.("https://auth.example/xyz")
      },
      read: async () => (logged.length === 0 ? "OLD" : "NEW"),
    })
    await main(["login", "Alpha", "--config", path])
    assert.ok(
      logged.some((line) => line.includes("browser is opening")),
      `the AUTH_URL relay prints, got: ${logged.join(" | ")}`,
    )
    assert.ok(
      logged.some((line) => line.includes('Account "Alpha" logged in')),
      `the completion prints, got: ${logged.join(" | ")}`,
    )
    logged.length = 0
    await main(["status", "--config", path])
    assert.ok(logged.at(-1).includes("2 account(s) configured"), `the status snapshot prints, got: ${logged.at(-1)}`)
    assert.ok(logged.at(-1).includes("budget"), "the status prints the budget figures")
  } finally {
    _setLoginDeps(undefined)
    console.log = originalLog
    rmSync(dir, { recursive: true, force: true })
  }
})

test("cli.ts source: no .main reads outside comments (the main concept is gone)", () => {
  const source = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8")
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
  assert.doesNotMatch(stripped, /\.main\b/, "cli.ts must not read the removed main field")
})
