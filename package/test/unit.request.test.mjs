import assert from "node:assert/strict"
import { test } from "node:test"

// The request translation (the findings A4.2's field map): every OpenAI
// message shape becomes the bridge's RustMessage shape, tools become the
// bridge's definitions, reasoning_effort rides the runtime's own effort
// table (the bridge's validation as the backstop), and the sampling
// parameters pass through under the bridge's field names.

const { bridgeRequest, translateMessages, translateTools } = await import("../src/openai.ts")

test("system messages become a text-part system message", () => {
  const [message] = translateMessages([{ role: "system", content: "be brief" }])
  assert.deepEqual(message, { role: "system", content: [{ type: "text", text: "be brief" }] })
})

test("user content as a string and as parts (text plus a base64 data URL)", () => {
  const [plain] = translateMessages([{ role: "user", content: "hello" }])
  assert.deepEqual(plain.content, [{ type: "text", text: "hello" }])
  const [parts] = translateMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ],
    },
  ])
  assert.deepEqual(parts.content, [
    { type: "text", text: "what is this" },
    { type: "image", data: "QUJD", mimeType: "image/png" },
  ])
  assert.throws(
    () =>
      translateMessages([
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/cat.png" } }] },
      ]),
    /base64 data URLs/,
  )
})

test("assistant tool_calls become tool_call parts with parsed JSON arguments", () => {
  const [message] = translateMessages([
    {
      role: "assistant",
      content: "let me look",
      tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
    },
  ])
  assert.deepEqual(message.content, [
    { type: "text", text: "let me look" },
    {
      type: "tool_call",
      id: "call_1",
      name: "read_file",
      arguments: { type: "json", raw: '{"path":"a.txt"}', value: { path: "a.txt" } },
    },
  ])
  assert.throws(
    () =>
      translateMessages([
        { role: "assistant", tool_calls: [{ id: "x", function: { name: "f", arguments: "not json" } }] },
      ]),
    /not valid JSON/,
  )
})

test("tool messages carry the tool_call_id and the success outcome (the OpenAI wire has no outcome concept)", () => {
  const [message] = translateMessages([{ role: "tool", tool_call_id: "call_1", content: "the file body" }])
  assert.equal(message.role, "tool")
  assert.equal(message.tool_call_id, "call_1")
  assert.equal(message.outcome, "success")
  assert.deepEqual(message.content, [{ type: "text", text: "the file body" }])
})

test("function tools become the bridge's tool definitions", () => {
  const tools = translateTools([
    { type: "function", function: { name: "read_file", description: "Reads a file", parameters: { type: "object" } } },
  ])
  assert.deepEqual(tools, [{ name: "read_file", description: "Reads a file", parameters: { type: "object" } }])
  assert.deepEqual(translateTools(undefined), [])
  assert.throws(() => translateTools([{ type: "provider", function: { name: "x" } }]), /unsupported tool type/)
})

test("the bridge request maps the sampling fields and rides the runtime's effort table", () => {
  const request = bridgeRequest({
    model: "mistral-medium-3",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "high",
    temperature: 0.5,
    top_p: 0.9,
    max_tokens: 100,
  })
  assert.equal(request.type, "generate")
  assert.equal(request.model, "mistral-medium-3")
  assert.equal(request.effort, "high")
  assert.equal(request.temperature, 0.5)
  assert.equal(request.topP, 0.9)
  assert.equal(request.maxTokens, 100)
  assert.deepEqual(request.tools, [])
  // The refused-level fallback rides the runtime's table (medium -> high
  // for deepseek-v4-1-flash-1017); the bridge's validation backstops the
  // rest.
  const fallback = bridgeRequest({
    model: "deepseek-v4-1-flash-1017",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "medium",
  })
  assert.equal(fallback.effort, "high")
  const noEffort = bridgeRequest({ model: "m", messages: [{ role: "user", content: "hi" }] })
  assert.equal(noEffort.effort, undefined)
})

test("invalid requests fail with their real cause", () => {
  assert.throws(() => bridgeRequest({ model: "", messages: [{ role: "user", content: "hi" }] }), /model is required/)
  assert.throws(() => bridgeRequest({ model: "m", messages: [] }), /non-empty array/)
  assert.throws(() => translateMessages([{ role: "wizard", content: "hi" }]), /unsupported message role/)
})

test("an unsupported content part type fails with its real cause (never a silent drop)", () => {
  assert.throws(
    () => translateMessages([{ role: "user", content: [{ type: "audio", input_audio: { data: "QUJD" } }] }]),
    /unsupported content part type: audio/,
  )
})

test("empty content drops out: an empty string, an empty part and an empty message", () => {
  // A user message with an empty string content produces no message; an
  // empty text part is skipped; an assistant message with neither content
  // nor tool calls disappears.
  assert.deepEqual(translateMessages([{ role: "user", content: "" }]), [])
  assert.deepEqual(
    translateMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "" },
          { type: "text", text: "real" },
        ],
      },
    ]),
    [{ role: "user", content: [{ type: "text", text: "real" }] }],
  )
  assert.deepEqual(translateMessages([{ role: "assistant", content: undefined }]), [])
  assert.deepEqual(translateMessages([{ role: "assistant", tool_calls: [] }]), [])
})
