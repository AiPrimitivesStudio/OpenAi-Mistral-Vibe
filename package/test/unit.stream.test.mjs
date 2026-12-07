import assert from "node:assert/strict"
import { test } from "node:test"

// The response translation (the findings A4.2's event map): the usage
// mapping with cache_write_tokens OMITTED (the honesty note), the SSE chunk
// shapes ending with the [DONE] sentinel, the finish_reason mapping
// (with the logged note for finish reasons with no OpenAI equivalent), and
// the buffered completion.

const {
  openAIUsage,
  sseData,
  doneSentinel,
  textChunk,
  reasoningChunk,
  toolCallChunk,
  finishChunk,
  completionResponse,
} = await import("../src/openai.ts")

test("the usage mapping omits cache_write_tokens (no OpenAI slot; never folded, never invented)", () => {
  const usage = openAIUsage({
    input_tokens: 10,
    output_tokens: 4,
    cached_input_tokens: 3,
    cache_write_tokens: 2,
    reasoning_tokens: 1,
  })
  assert.deepEqual(usage, {
    prompt_tokens: 10,
    completion_tokens: 4,
    total_tokens: 14,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 1 },
  })
  assert.ok(!("cache_write_tokens" in usage), "cache_write_tokens must be omitted, not represented")
})

test("the SSE chunks carry the OpenAI chunk shapes", () => {
  const text = textChunk("chatcmpl-x", "mistral-medium-3", 1000, "Hel")
  assert.deepEqual(text, {
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    created: 1000,
    model: "mistral-medium-3",
    choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }],
  })
  const reasoning = reasoningChunk("chatcmpl-x", "mistral-medium-3", 1000, "thinking")
  assert.equal(reasoning.choices[0].delta.reasoning_content, "thinking")
  const toolCall = toolCallChunk("chatcmpl-x", "mistral-medium-3", 1000, 0, "call_1", "read_file", '{"path":"a"}')
  assert.deepEqual(toolCall.choices[0].delta.tool_calls, [
    { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
  ])
  assert.equal(sseData(text), `data: ${JSON.stringify(text)}\n\n`)
  assert.equal(doneSentinel(), "data: [DONE]\n\n")
})

test("the finish_reason mapping covers every bridge value (other maps to stop with a logged note)", () => {
  const usage = openAIUsage({
    input_tokens: 1,
    output_tokens: 2,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
  })
  assert.equal(finishChunk("id", "m", 1, "stop", usage).choices[0].finish_reason, "stop")
  assert.equal(finishChunk("id", "m", 1, "tool_call", usage).choices[0].finish_reason, "tool_calls")
  assert.equal(finishChunk("id", "m", 1, "length", usage).choices[0].finish_reason, "length")
  assert.equal(finishChunk("id", "m", 1, "content_filter", usage).choices[0].finish_reason, "content_filter")
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(" "))
  try {
    assert.equal(finishChunk("id", "m", 1, "other", usage).choices[0].finish_reason, "stop")
  } finally {
    console.warn = originalWarn
  }
  assert.ok(
    warnings.some((line) => line.includes('"other"')),
    `the unmappable finish reason must be logged, got: ${JSON.stringify(warnings)}`,
  )
})

test("the buffered completion assembles the message, the tool calls and the usage", () => {
  const completion = completionResponse("chatcmpl-x", "mistral-medium-3", 1000, {
    parts: [
      { type: "text", text: "calling a tool" },
      { type: "tool_call", id: "call_1", name: "read_file", arguments_json: '{"path":"a"}' },
    ],
    finish_reason: "tool_call",
    usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 1, cache_write_tokens: 9, reasoning_tokens: 0 },
  })
  assert.equal(completion.object, "chat.completion")
  assert.equal(completion.choices[0].message.role, "assistant")
  assert.equal(completion.choices[0].message.content, "calling a tool")
  assert.deepEqual(completion.choices[0].message.tool_calls, [
    { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
  ])
  assert.equal(completion.choices[0].finish_reason, "tool_calls")
  assert.equal(completion.usage.prompt_tokens_details.cached_tokens, 1)
  assert.ok(!("cache_write_tokens" in completion.usage), "cache_write_tokens stays omitted in the buffered shape too")
  // A text-only answer reports content and no tool_calls key.
  const plain = completionResponse("id", "m", 1, {
    parts: [{ type: "text", text: "hi" }],
    finish_reason: "stop",
    usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 },
  })
  assert.equal(plain.choices[0].message.content, "hi")
  assert.equal(plain.choices[0].message.tool_calls, undefined)
})
