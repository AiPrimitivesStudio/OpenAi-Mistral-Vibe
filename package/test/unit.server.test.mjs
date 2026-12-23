import assert from "node:assert/strict"
import { test } from "node:test"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { poll, useFakeBridge } from "./helpers.mjs"

// The end-to-end HTTP surface through the scripted fake bridge: the token
// gate (401), the routes (404), the models list (the probe-driven catalog
// with the documented price extension), the streamed completion (the SSE
// chunks and the [DONE] sentinel) and the buffered one, and THE NEVER-MASK
// TEST: the bridge's real 429 message and its retry-after headers survive
// to the OpenAI wire (both the buffered and the mid-stream shapes).

useFakeBridge()

const { createServer } = await import("../src/server.ts")

// Two accounts so the derived auto route EXISTS; every account is named,
// so the models and completions routes below all use NAMESPACE-PREFIXED
// ids (A's models under a/, B's under b/).
const config = resolveConfig({ accounts: [{ name: "A" }, { name: "B" }] })
const token = "t".repeat(64)
let server
let baseUrl

async function request(path, { method = "GET", body, auth = `Bearer ${token}` } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: response.status, headers: response.headers, json, text }
}

test.before(async () => {
  server = createServer({ config, token, now: () => Date.parse("2026-12-08T12:00:00Z") })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

test.after(async () => {
  await new Promise((resolve) => server.close(resolve))
})

test("a missing or wrong bearer token is a 401 with the OpenAI error body", async () => {
  const missing = await request("/v1/models", { auth: null })
  assert.equal(missing.status, 401)
  assert.equal(missing.json.error.type, "authentication_error")
  const wrong = await request("/v1/models", { auth: "Bearer wrong" })
  assert.equal(wrong.status, 401)
})

test("unknown routes are a 404 with the real route named", async () => {
  const answer = await request("/v1/nope")
  assert.equal(answer.status, 404)
  assert.match(answer.json.error.message, /unknown route: GET \/v1\/nope/)
})

test("GET /v1/models lists the probe catalog with the price extension field", async () => {
  const answer = await request("/v1/models")
  assert.equal(answer.status, 200)
  assert.equal(answer.json.object, "list")
  const ids = answer.json.data.map((model) => model.id)
  assert.ok(ids.includes("a/fake-model"), "the catalog's models are listed under the account's namespace")
  assert.ok(!ids.includes("hidden-model") && !ids.includes("a/hidden-model"), "a hidden model is not offered")
  const priced = answer.json.data.find((model) => model.id === "a/zai-glm-5-3-flash")
  assert.deepEqual(
    priced.price,
    { input: 0.15, output: 0.5, cache_read: 0.03 },
    "the live price rides the documented non-standard field",
  )
  const unpriced = answer.json.data.find((model) => model.id === "a/fake-model")
  assert.equal(unpriced.price, undefined, "a model with no fetched price omits the field")
  assert.equal(
    answer.json.data.every((model) => model.object === "model" && model.owned_by === "mistral"),
    true,
  )
})

test("a streamed completion emits the SSE chunks and the [DONE] sentinel", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "stream"
  try {
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(answer.status, 200)
    assert.match(answer.headers.get("content-type"), /text\/event-stream/)
    const frames = answer.text.split("\n\n").filter(Boolean)
    const payloads = frames.map((frame) => frame.replace(/^data: /, ""))
    assert.equal(payloads.at(-1), "[DONE]", "the stream ends with the sentinel")
    const reasoning = JSON.parse(
      payloads.find((p) => p !== "[DONE]" && JSON.parse(p).choices?.[0]?.delta?.reasoning_content !== undefined),
    )
    assert.equal(reasoning.choices[0].delta.reasoning_content, "thinking")
    const contents = payloads
      .filter((p) => p !== "[DONE]")
      .map((p) => JSON.parse(p).choices?.[0]?.delta?.content)
      .filter(Boolean)
    assert.equal(contents.join(""), "Hello")
    const finish = JSON.parse(
      payloads.find((p) => p !== "[DONE]" && JSON.parse(p).choices?.[0]?.finish_reason !== null),
    )
    assert.equal(finish.choices[0].finish_reason, "stop")
    assert.equal(finish.usage.prompt_tokens_details.cached_tokens, 0)
    assert.ok(!("cache_write_tokens" in finish.usage), "the usage carries no invented cache_write slot")
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a buffered completion answers the chat.completion shape", async () => {
  const answer = await request("/v1/chat/completions", {
    method: "POST",
    body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }] },
  })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.object, "chat.completion")
  assert.equal(answer.json.choices[0].message.content, "fake answer")
  assert.equal(answer.json.choices[0].finish_reason, "stop")
  assert.match(answer.json.id, /^chatcmpl-/)
  assert.equal(answer.json.usage.total_tokens, 3)
})

test("THE NEVER-MASK TEST: the bridge's real 429 message and headers survive to the OpenAI wire", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "bridge-error-headers"
  try {
    // The runtime appends its informational retry-after hint to the real
    // bridge message (pinned by the runtime's own suite); the REAL message
    // rides verbatim as the message, never masked, never replaced.
    const real = "SDKError: API error occurred: Status 429. Body: {'code': '1300'}"
    const hint = / - this account should be safe to use again around \d{2}:\d{2} \(retry-after 5s\)$/
    const buffered = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(buffered.status, 429)
    assert.ok(
      buffered.json.error.message.startsWith(real),
      `the REAL bridge message rides verbatim - never a mask, got: ${buffered.json.error.message}`,
    )
    assert.match(buffered.json.error.message, hint, "the runtime's informational hint follows the real message")
    assert.equal(buffered.json.error.type, "rate_limit_error")
    assert.equal(buffered.headers.get("retry-after"), "5", "the forwarded retry-after survives as an HTTP header")
    assert.equal(buffered.headers.get("retry-after-ms"), "5000")
    assert.equal(buffered.headers.get("x-ratelimit-remaining-req-minute"), "0")
    // The mid-stream shape: the error rides an SSE data chunk carrying the
    // error object, then the stream ends.
    const streamed = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(streamed.status, 200)
    const payloads = streamed.text
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => frame.replace(/^data: /, ""))
    assert.equal(payloads.at(-1), "[DONE]")
    const errorChunk = JSON.parse(payloads.find((p) => p !== "[DONE]" && JSON.parse(p).error !== undefined))
    assert.ok(
      errorChunk.error.message.startsWith(real),
      `the REAL bridge message rides the mid-stream chunk verbatim, got: ${errorChunk.error.message}`,
    )
    assert.match(errorChunk.error.message, hint)
    assert.equal(errorChunk.error.type, "rate_limit_error")
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("an invalid request body is a 400 with its real cause", async () => {
  const malformed = await request("/v1/chat/completions", { method: "POST", body: undefined })
  // body undefined sends no payload: an empty body parses as JSON only when
  // non-empty; assert either the 400 shape arrives.
  assert.equal(malformed.status, 400)
  const badModel = await request("/v1/chat/completions", { method: "POST", body: { model: "", messages: [] } })
  assert.equal(badModel.status, 400)
  assert.match(badModel.json.error.message, /model is required|non-empty array/)
})

test("a translation failure (a non-data image URL) is a 400, not a 500 mask", async () => {
  const answer = await request("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "a/fake-model",
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/x.png" } }] }],
    },
  })
  assert.equal(answer.status, 400)
  assert.match(answer.json.error.message, /base64 data URLs/)
})

test("an auto reference now routes (the slice-1 boundary is gone; the auto tests above cover the route)", async () => {
  const answer = await request("/v1/chat/completions", {
    method: "POST",
    body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
  })
  assert.equal(answer.status, 200, "slice 2 routes the auto reference through the shared router")
})

test("the models endpoint surfaces the probe's real 429 with its headers (never-mask on the list route)", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "bridge-error-headers"
  try {
    const answer = await request("/v1/models")
    assert.equal(answer.status, 429)
    assert.match(answer.json.error.message, /Status 429/)
    assert.equal(answer.headers.get("retry-after"), "5")
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a streamed tool_call answer emits the tool_calls delta and the tool_calls finish", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "tool-call"
  try {
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }], stream: true },
    })
    const payloads = answer.text
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => frame.replace(/^data: /, ""))
    const toolChunk = JSON.parse(payloads.find((p) => p !== "[DONE]" && JSON.parse(p).choices?.[0]?.delta?.tool_calls))
    assert.deepEqual(toolChunk.choices[0].delta.tool_calls, [
      { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
    ])
    const finish = JSON.parse(
      payloads.find((p) => p !== "[DONE]" && JSON.parse(p).choices?.[0]?.finish_reason === "tool_calls"),
    )
    assert.equal(finish.usage.total_tokens, 5)
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the multi-account namespaces (slice 2) ---

test("GET /v1/models lists the union with the namespace prefixes and the auto route", async () => {
  const answer = await request("/v1/models")
  assert.equal(answer.status, 200)
  const ids = answer.json.data.map((model) => model.id)
  // Every account is named: A's ids under a/, B's under b/, and the deduped
  // auto/ union (both accounts share the fake catalog, so the union carries
  // one auto/ entry per raw id) - no unprefixed ids anywhere.
  assert.ok(ids.includes("a/fake-model"), "the first account's ids carry its namespace")
  assert.ok(ids.includes("b/fake-model"), "the second account's ids carry its namespace")
  assert.ok(ids.includes("b/zai-glm-5-3-flash"), "every catalog model is namespaced")
  assert.ok(ids.includes("auto/fake-model"), "the auto route lists the union")
  assert.ok(!ids.includes("fake-model"), "no id is unprefixed - the main account is gone")
  assert.ok(
    !ids.includes("hidden-model") && !ids.includes("b/hidden-model") && !ids.includes("auto/hidden-model"),
    "hidden models are not offered anywhere",
  )
  const priced = answer.json.data.find((model) => model.id === "b/zai-glm-5-3-flash")
  assert.deepEqual(
    priced.price,
    { input: 0.15, output: 0.5, cache_read: 0.03 },
    "the price extension rides the namespaced entries too",
  )
})

test("a namespaced completion routes to that account's own bridge (the env echo proves it)", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "env-echo"
  try {
    const viaB = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "b/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(viaB.status, 200)
    assert.ok(
      (viaB.json.choices[0].message.content ?? "").includes("file_keyring.b.json"),
      `the b/ namespace serves through B's own credential store, got: ${viaB.json.choices[0].message.content}`,
    )
    assert.equal(viaB.json.model, "b/fake-model", "the namespaced reference survives the response")
    const viaA = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.ok(
      (viaA.json.choices[0].message.content ?? "").includes("file_keyring.a.json"),
      `the a/ namespace serves through A's own credential store, got: ${viaA.json.choices[0].message.content}`,
    )
    // The all-named routing contract: an unprefixed reference is a LOUD
    // error (the main account is gone), never a silent fallback.
    const unprefixed = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(unprefixed.status, 500, "the unprefixed reference rejects loudly")
    assert.match(
      unprefixed.json.error.message,
      /has no account namespace/,
      "the runtime's real unprefixed-ref error surfaces",
    )
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("an auto/ completion serves through the budget-winning account's bridge", async () => {
  const { _setBudgetFetcher, resetAutoState } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  // The earlier auto request recorded budgets through the real bridge fetch;
  // wipe the state so the router's first-use fetch runs against THIS seam
  // (the recorded budgets would otherwise stay fresh for 5 minutes).
  resetAutoState()
  let fetched = 0
  _setBudgetFetcher(async (account) => {
    fetched++
    // Budget-value discrimination (the main field is gone): A's remaining
    // budget is starved so the ranking hands the win to B.
    return account.namespace === "a" ? { remaining: 1 } : { remaining: 999 }
  })
  try {
    process.env.FAKE_BRIDGE_SCENARIO = "env-echo"
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(answer.status, 200)
    assert.ok(
      (answer.json.choices[0].message.content ?? "").includes("file_keyring.b.json"),
      `the auto route serves through the budget-winning account B, got: ${answer.json.choices[0].message.content}`,
    )
    assert.ok(fetched >= 2, `both accounts' budgets were fetched through the seam, got ${fetched}`)
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
    _setBudgetFetcher(undefined)
  }
})

test("a 429 cooldown steers the auto route to the other account", async () => {
  const { _setBudgetFetcher, noteRateLimit, resetAutoState } =
    await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  resetAutoState()
  _setBudgetFetcher(async () => ({ remaining: 5 }))
  // Equal budgets; the first account (id mistral-vibe-a in this suite's
  // config) is cooling down, so B serves.
  noteRateLimit("mistral-vibe-a", { "retry-after": "60" }, Date.now())
  try {
    process.env.FAKE_BRIDGE_SCENARIO = "env-echo"
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(answer.status, 200)
    assert.ok(
      (answer.json.choices[0].message.content ?? "").includes("file_keyring.b.json"),
      `the cooldown steers selection away from the first account, got: ${answer.json.choices[0].message.content}`,
    )
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
    _setBudgetFetcher(undefined)
    resetAutoState()
  }
})

test("the models endpoint surfaces a probe failure with its real cause (the union is never silently partial)", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "bridge-error-headers"
  try {
    const answer = await request("/v1/models")
    assert.equal(answer.status, 429)
    assert.match(answer.json.error.message, /Status 429/)
    assert.equal(answer.headers.get("retry-after"), "5")
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the usage-limited state rides the runtime's landed router core (E1-E3) ---

test("the router's fetchBudget maps the budget event's windows into the recorded budget verbatim", async () => {
  const { _setBudgetFetcher, autoState, resetAutoState } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  // The earlier auto requests recorded budgets through other fetchers; wipe
  // the state so the router's first-use fetch runs against THIS scenario.
  resetAutoState()
  _setBudgetFetcher(undefined)
  process.env.FAKE_BRIDGE_SCENARIO = "budget-windows"
  try {
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(answer.status, 200, "the auto completion serves against the windows-carrying budget")
    // The preceding test left the router's sticky binding on B, and resetAutoState() wipes the state maps without touching that closure binding (E3's designed stickiness). So this request serves the binding WITHOUT awaiting its background refreshBudgets(): the response can land while both accounts' budget fetches are still in flight. Wait, bounded, for the recorded budgets before asserting on them; the assertions themselves stay strict.
    await poll(() => ["mistral-vibe-a", "mistral-vibe-b"].every((id) => autoState(id).budget !== undefined), {
      timeoutMs: 30_000,
      label: "both accounts' recorded budgets",
    })
    for (const id of ["mistral-vibe-a", "mistral-vibe-b"]) {
      const budget = autoState(id).budget
      assert.ok(budget, `the router recorded account ${id}'s fetched budget`)
      assert.deepEqual(
        budget.windows,
        [
          {
            name: "month",
            counts_for: "customer",
            amount: 300,
            used: 43.9795371,
            usage_percentage: 14.66,
            included: true,
            resets_at: "2026-12-26T00:00:00Z",
          },
          {
            name: "week",
            counts_for: "customer",
            amount: 300,
            used: 183.6,
            usage_percentage: 61.2,
            included: true,
            resets_at: "2026-12-28T09:00:00Z",
          },
        ],
        `the event's windows ride into the recorded budget verbatim for account ${id}`,
      )
    }
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
    resetAutoState()
  }
})

test("a usage-limited account is skipped by the auto route (inputs carry usageLimited; the sibling serves)", async () => {
  const { _setBudgetFetcher, noteUsageLimited, resetAutoState } =
    await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  resetAutoState()
  // The limited account's fetch must show NO headroom (remaining 0), or the
  // probe outcome rule lifts the state before selection runs.
  _setBudgetFetcher(async (account) => (account.namespace === "a" ? { remaining: 0 } : { remaining: 5 }))
  // Equal-eligible budgets; the first account (id mistral-vibe-a in this
  // suite's config) is usage-limited, so B serves.
  noteUsageLimited(
    "mistral-vibe-a",
    { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402 },
    Date.now(),
  )
  try {
    process.env.FAKE_BRIDGE_SCENARIO = "env-echo"
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(answer.status, 200)
    assert.ok(
      (answer.json.choices[0].message.content ?? "").includes("file_keyring.b.json"),
      `the limited account is skipped and the sibling serves, got: ${answer.json.choices[0].message.content}`,
    )
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
    _setBudgetFetcher(undefined)
    resetAutoState()
  }
})

test("an all-limited auto selection surfaces the honest all-limited error through the existing catch-all", async () => {
  const { _setBudgetFetcher, noteUsageLimited, resetAutoState } =
    await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  resetAutoState()
  // No headroom in either fetch, or the probe outcome rule lifts the states
  // before selection throws.
  _setBudgetFetcher(async () => ({ remaining: 0 }))
  noteUsageLimited(
    "mistral-vibe-a",
    { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402 },
    Date.now(),
  )
  noteUsageLimited(
    "mistral-vibe-b",
    {
      message:
        "You've used your weekly included Vibe usage · resets Mon 09:00 UTC. Enable pay-as-you-go at admin.mistral.ai to keep going.",
      status: 402,
    },
    Date.now(),
  )
  try {
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(answer.status, 500, "the plain selection error rides the existing catch-all body")
    assert.match(
      answer.json.error.message,
      /All Mistral Vibe accounts are usage-limited for model "fake-model" \(mistral-vibe\/auto\/fake-model\)/,
    )
    assert.match(
      answer.json.error.message,
      /account "mistral-vibe-a": Vibe budget exhausted\. Wait for your included usage to reset\. \(status 402/,
      "the first account's verbatim recorded API sentence rides the error",
    )
    assert.match(
      answer.json.error.message,
      /account "mistral-vibe-b": You've used your weekly included Vibe usage · resets Mon 09:00 UTC\. Enable pay-as-you-go at admin\.mistral\.ai to keep going\. \(status 402/,
      "the second account's verbatim recorded API sentence rides the error",
    )
    assert.match(answer.json.error.message, /hourly probe in /)
  } finally {
    _setBudgetFetcher(undefined)
    resetAutoState()
  }
})

test("an auto model no account offers surfaces the router's never-masked error", async () => {
  const answer = await request("/v1/chat/completions", {
    method: "POST",
    body: { model: "auto/kimi-k2", messages: [{ role: "user", content: "hi" }] },
  })
  assert.equal(answer.status, 500)
  assert.match(
    answer.json.error.message,
    /No configured Mistral Vibe account offers model "kimi-k2"/,
    "the router's real selection error surfaces",
  )
})

test("a run that ends with no result event is a loud 500, never a completion with no content", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "budget-as-answer"
  try {
    const answer = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "a/fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(answer.status, 500)
    assert.match(answer.json.error.message, /the bridge returned no result event/)
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("an auto selection against an empty catalog store surfaces the probe's real error (no catalog never fakes an offer)", async () => {
  // A FRESH server whose probes have never succeeded: hasModel must report
  // no offer for an account with no catalog (the empty-store arm), and the
  // router's missing-model retry re-probes through the failing bridge, so
  // the REAL probe error and its headers surface - never a masked
  // selection failure and never a fabricated offer.
  const { _setBudgetFetcher, resetAutoState } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  const fresh = createServer({ config, token, now: () => Date.parse("2026-12-08T12:00:00Z") })
  await new Promise((resolve) => fresh.listen(0, "127.0.0.1", resolve))
  const freshBase = `http://127.0.0.1:${fresh.address().port}`
  try {
    process.env.FAKE_BRIDGE_SCENARIO = "bridge-error-headers"
    resetAutoState()
    _setBudgetFetcher(async () => ({ remaining: 5 }))
    const response = await fetch(`${freshBase}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] }),
    })
    const text = await response.text()
    const json = JSON.parse(text)
    assert.equal(response.status, 429, "the re-probe's real 429 surfaces through the catch-all")
    assert.match(json.error.message, /Status 429/)
    assert.equal(response.headers.get("retry-after"), "5", "the forwarded retry-after survives")
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
    _setBudgetFetcher(undefined)
    resetAutoState()
    await new Promise((resolve) => fresh.close(resolve))
  }
})
