import assert from "node:assert/strict"
import { test } from "node:test"

// The error mapping (the never-mask discipline): the bridge's real message
// rides verbatim in the OpenAI error body with the bridge's own status, the
// allowlisted rate-limit headers survive as HTTP headers, and a plain
// failure keeps its real cause - no generic 500 masks anywhere.

const { bridgeErrorResponse, runErrorResponse, allowlistedHeaders, openAIErrorBody } = await import("../src/openai.ts")

test("a bridge error event maps to its REAL status, message and allowlisted headers", () => {
  const mapped = bridgeErrorResponse({
    message: "SDKError: API error occurred: Status 429. Body: {'code': '1300'}",
    status: 429,
    headers: {
      "retry-after": "5",
      "retry-after-ms": "5000",
      "x-ratelimit-remaining-req-minute": "0",
      "content-type": "application/json",
    },
  })
  assert.equal(mapped.status, 429)
  assert.equal(mapped.body.error.message, "SDKError: API error occurred: Status 429. Body: {'code': '1300'}")
  assert.equal(mapped.body.error.type, "rate_limit_error")
  assert.equal(mapped.body.error.code, 429)
  assert.deepEqual(mapped.headers, {
    "retry-after": "5",
    "retry-after-ms": "5000",
    "x-ratelimit-remaining-req-minute": "0",
  })
})

test("the runtime's run() rejection (the APICallError) keeps its real status and headers", () => {
  const rejection = Object.assign(new Error("boom with a status"), {
    statusCode: 402,
    responseHeaders: { "retry-after": "5", "x-surprise": "dropped" },
  })
  const mapped = runErrorResponse(rejection)
  assert.equal(mapped.status, 402)
  assert.equal(mapped.body.error.message, "boom with a status")
  assert.deepEqual(mapped.headers, { "retry-after": "5" })
  const plain = runErrorResponse(new Error("spawn exploded"))
  assert.equal(plain.status, 500)
  assert.equal(plain.body.error.message, "spawn exploded")
  assert.equal(plain.body.error.type, "server_error")
})

test("the allowlist drops every non-rate-limit header", () => {
  assert.deepEqual(allowlistedHeaders({ "Retry-After": "1", "x-ratelimit-limit": "10", allow: "none" }), {
    "Retry-After": "1",
    "x-ratelimit-limit": "10",
  })
})

test("the OpenAI error body types the 401 and the bad request", () => {
  assert.equal(openAIErrorBody("no token", 401).error.type, "authentication_error")
  assert.equal(openAIErrorBody("bad shape", 400).error.type, "invalid_request_error")
  assert.equal(openAIErrorBody("boom", 500).error.type, "server_error")
})
