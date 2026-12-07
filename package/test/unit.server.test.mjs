import assert from "node:assert/strict"
import { test } from "node:test"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { useFakeBridge } from "./helpers.mjs"

// The end-to-end HTTP surface through the scripted fake bridge: the token
// gate (401), the routes (404), the models list (the probe-driven catalog
// with the documented price extension), the streamed completion (the SSE
// chunks and the [DONE] sentinel) and the buffered one, and THE NEVER-MASK
// TEST: the bridge's real 429 message and its retry-after headers survive
// to the OpenAI wire (both the buffered and the mid-stream shapes).

useFakeBridge()

const { createServer } = await import("../src/server.ts")

// Two accounts so the derived auto route EXISTS (slice 1 still serves only
// the main account, but the auto-reference boundary is then reachable and
// asserted); the models and completions routes below all use unprefixed
// main-account ids.
const config = resolveConfig({ accounts: [{ name: "A", main: true }, { name: "B" }] })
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
  assert.ok(ids.includes("fake-model"), "the catalog's models are listed with unprefixed ids")
  assert.ok(!ids.includes("hidden-model"), "a hidden model is not offered")
  const priced = answer.json.data.find((model) => model.id === "zai-glm-5-3-flash")
  assert.deepEqual(
    priced.price,
    { input: 0.15, output: 0.5, cache_read: 0.03 },
    "the live price rides the documented non-standard field",
  )
  const unpriced = answer.json.data.find((model) => model.id === "fake-model")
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
      body: { model: "fake-model", messages: [{ role: "user", content: "hi" }], stream: true },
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
    body: { model: "fake-model", messages: [{ role: "user", content: "hi" }] },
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
    const buffered = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "fake-model", messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(buffered.status, 429)
    assert.equal(
      buffered.json.error.message,
      "SDKError: API error occurred: Status 429. Body: {'code': '1300'}",
      "the REAL bridge message rides verbatim - never a mask",
    )
    assert.equal(buffered.json.error.type, "rate_limit_error")
    assert.equal(buffered.headers.get("retry-after"), "5", "the forwarded retry-after survives as an HTTP header")
    assert.equal(buffered.headers.get("retry-after-ms"), "5000")
    assert.equal(buffered.headers.get("x-ratelimit-remaining-req-minute"), "0")
    // The mid-stream shape: the error rides an SSE data chunk carrying the
    // error object, then the stream ends.
    const streamed = await request("/v1/chat/completions", {
      method: "POST",
      body: { model: "fake-model", messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(streamed.status, 200)
    const payloads = streamed.text
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => frame.replace(/^data: /, ""))
    assert.equal(payloads.at(-1), "[DONE]")
    const errorChunk = JSON.parse(payloads.find((p) => p !== "[DONE]" && JSON.parse(p).error !== undefined))
    assert.equal(errorChunk.error.message, "SDKError: API error occurred: Status 429. Body: {'code': '1300'}")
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
      model: "fake-model",
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/x.png" } }] }],
    },
  })
  assert.equal(answer.status, 400)
  assert.match(answer.json.error.message, /base64 data URLs/)
})

test("the auto route is slice 2 (a namespaced auto reference is a 400 naming the boundary)", async () => {
  const answer = await request("/v1/chat/completions", {
    method: "POST",
    body: { model: "auto/fake-model", messages: [{ role: "user", content: "hi" }] },
  })
  assert.equal(answer.status, 400)
  assert.match(answer.json.error.message, /auto route requires two or more accounts/)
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
      body: { model: "fake-model", messages: [{ role: "user", content: "hi" }], stream: true },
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
