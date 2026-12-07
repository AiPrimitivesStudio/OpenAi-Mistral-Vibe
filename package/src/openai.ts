// The OpenAI translation layer (the design D4, the findings A4.2's field
// map): the OpenAI chat request -> the bridge's generate request; the
// bridge's NDJSON events -> OpenAI SSE chunks (or the buffered completion);
// the bridge error event -> the OpenAI error body with the REAL message and
// the allowlisted headers (never-mask). Every honesty note from the wire
// inventory is carried in place: reasoning_content is the de-facto
// DeepSeek/GLM convention, cache_write_tokens has no OpenAI slot and is
// omitted (never folded invisibly, never invented), the tool outcome
// defaults to success because the OpenAI wire has no outcome concept, and
// an unknown bridge finish_reason maps to "stop" with a logged note.
import { effective } from "@aiprimitivesstudio/mistral-vibe-runtime/efforts"

// --- the OpenAI request shape (hand-rolled: the server's dependency set is
// the runtime plus node built-ins ONLY, so no zod here; the bridge's own
// validation is the backstop for everything that crosses) ---
export interface OpenAIChatRequest {
  model: string
  messages: OpenAIMessage[]
  tools?: OpenAITool[]
  reasoning_effort?: string
  temperature?: number
  top_p?: number
  max_tokens?: number
  stream?: boolean
}

export interface OpenAIMessage {
  role: string
  content?: string | OpenAIContentPart[]
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}

export interface OpenAIContentPart {
  type: string
  text?: string
  image_url?: { url: string }
}

export interface OpenAITool {
  type: string
  function: { name: string; description?: string; parameters?: unknown }
}

// --- the bridge message shapes (the runtime's wire; the plugin's
// messages.ts is the reference implementation) ---
export type TextPart = { type: "text"; text: string }
export type ImagePart = { type: "image"; data: string; mimeType: string }
export type ToolCallPart = {
  type: "tool_call"
  id: string
  name: string
  arguments: { type: "json"; raw: string; value: unknown }
}
export type BridgeMessage = {
  role: string
  content: (TextPart | ImagePart | ToolCallPart)[]
  tool_call_id?: string
  outcome?: string
}
export type BridgeTool = { name: string; description: string; parameters: unknown }

const badRequest = (message: string) => new BadRequestError(message)
export class BadRequestError extends Error {}

function parseDataUrl(url: string): ImagePart {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url)
  if (!match) throw badRequest("only base64 data URLs are supported for image_url parts (got a non-data URL)")
  return { type: "image", data: match[2], mimeType: match[1] }
}

function translateContent(content: string | OpenAIContentPart[] | undefined): (TextPart | ImagePart)[] {
  if (content === undefined) return []
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  return content.flatMap((part): (TextPart | ImagePart)[] => {
    if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : []
    if (part.type === "image_url") {
      if (!part.image_url?.url) throw badRequest("an image_url part carries no url")
      return [parseDataUrl(part.image_url.url)]
    }
    throw badRequest(`unsupported content part type: ${part.type}`)
  })
}

export function translateMessages(messages: OpenAIMessage[]): BridgeMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) throw badRequest("messages must be a non-empty array")
  return messages.flatMap((message): BridgeMessage[] => {
    if (message.role === "system") {
      const text = typeof message.content === "string" ? message.content : undefined
      if (text === undefined || !text) return []
      return [{ role: "system", content: [{ type: "text", text }] }]
    }
    if (message.role === "tool") {
      if (!message.tool_call_id) throw badRequest("a tool message carries no tool_call_id")
      // The bridge's tool message has no name on the OpenAI wire (the id
      // identifies the call) and the OpenAI protocol has no outcome
      // concept: success is the only representable outcome here.
      return [
        {
          role: "tool",
          tool_call_id: message.tool_call_id,
          outcome: "success",
          content: translateContent(message.content),
        },
      ]
    }
    const parts: (TextPart | ImagePart | ToolCallPart)[] = translateContent(message.content)
    const toolCalls = (message.tool_calls ?? []).map((call) => {
      let value: unknown
      try {
        value = JSON.parse(call.function.arguments)
      } catch {
        throw badRequest(`tool_call arguments are not valid JSON (id ${call.id})`)
      }
      return {
        type: "tool_call" as const,
        id: call.id,
        name: call.function.name,
        arguments: { type: "json" as const, raw: call.function.arguments, value },
      }
    })
    const content = [...parts, ...toolCalls]
    if (message.role !== "user" && message.role !== "assistant")
      throw badRequest(`unsupported message role: ${message.role}`)
    return content.length ? [{ role: message.role, content }] : []
  })
}

export function translateTools(tools: OpenAITool[] | undefined): BridgeTool[] {
  return (tools ?? []).flatMap((tool): BridgeTool[] => {
    if (tool.type !== "function") throw badRequest(`unsupported tool type: ${tool.type}`)
    return [
      {
        name: tool.function.name,
        description: tool.function.description ?? "",
        parameters: tool.function.parameters ?? {},
      },
    ]
  })
}

export function bridgeRequest(request: OpenAIChatRequest): {
  type: "generate"
  model: string
  messages: BridgeMessage[]
  tools: BridgeTool[]
  maxTokens?: number
  temperature?: number
  topP?: number
  effort?: string
} {
  if (!request.model || typeof request.model !== "string") throw badRequest("model is required")
  return {
    type: "generate",
    model: request.model,
    messages: translateMessages(request.messages),
    tools: translateTools(request.tools),
    maxTokens: request.max_tokens,
    temperature: request.temperature,
    topP: request.top_p,
    // The reasoning-effort mapping rides the runtime's own table; the
    // bridge's validation is the backstop for anything the table does not
    // know (the same two-layer contract the plugin uses).
    effort: request.reasoning_effort === undefined ? undefined : effective(request.model, request.reasoning_effort),
  }
}

// --- the response direction: SSE chunks and the buffered completion ---
export interface UsageInput {
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
}

export function openAIUsage(usage: UsageInput) {
  return {
    // By OpenAI semantics prompt_tokens already includes cached tokens (the
    // bridge's input_tokens has the same decomposition), and cache_write
    // tokens have NO standard slot: omitted and documented, never folded
    // invisibly into another field.
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.input_tokens + usage.output_tokens,
    prompt_tokens_details: { cached_tokens: usage.cached_input_tokens },
    completion_tokens_details: { reasoning_tokens: usage.reasoning_tokens },
  }
}

const finishOf = (reason: string): string => {
  if (reason === "stop") return "stop"
  if (reason === "tool_call") return "tool_calls"
  if (reason === "length") return "length"
  if (reason === "content_filter") return "content_filter"
  // Honesty note: the bridge can report finishes with no OpenAI equivalent;
  // "stop" is the least-misleading mapping and the note is logged here.
  console.warn(`[openai-mistral-vibe] the bridge reported finish_reason "${reason}"; mapping it to "stop"`)
  return "stop"
}

export function sseData(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

export const doneSentinel = () => "data: [DONE]\n\n"

export function chunkBase(id: string, model: string, created: number) {
  return { id, object: "chat.completion.chunk" as const, created, model }
}

export function deltaChunk(id: string, model: string, created: number, delta: object, finishReason: string | null) {
  return {
    ...chunkBase(id, model, created),
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

export function textChunk(id: string, model: string, created: number, text: string) {
  return deltaChunk(id, model, created, { content: text }, null)
}

export function reasoningChunk(id: string, model: string, created: number, text: string) {
  // The OpenAI wire has no standard reasoning-delta field; reasoning_content
  // is the de-facto DeepSeek/GLM convention (documented in the README).
  return deltaChunk(id, model, created, { reasoning_content: text }, null)
}

export function toolCallChunk(
  id: string,
  model: string,
  created: number,
  index: number,
  toolCallId: string,
  name: string,
  argumentsJson: string,
) {
  return deltaChunk(
    id,
    model,
    created,
    {
      tool_calls: [{ index, id: toolCallId, type: "function", function: { name, arguments: argumentsJson } }],
    },
    null,
  )
}

export function finishChunk(
  id: string,
  model: string,
  created: number,
  finishReason: string,
  usage: ReturnType<typeof openAIUsage>,
) {
  return {
    ...chunkBase(id, model, created),
    choices: [{ index: 0, delta: {}, finish_reason: finishOf(finishReason) }],
    usage,
  }
}

// The buffered (stream:false) completion assembled from the terminal result.
export function completionResponse(
  id: string,
  model: string,
  created: number,
  result: {
    parts: {
      type: string
      text?: string
      content?: { text?: string }[]
      id?: string
      name?: string
      arguments_json?: string
    }[]
    finish_reason: string
    usage: UsageInput
  },
) {
  const content = result.parts.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("")
  const toolCalls = result.parts
    .filter((part) => part.type === "tool_call")
    .map((part, index) => ({
      index,
      id: part.id ?? "",
      type: "function" as const,
      function: { name: part.name ?? "", arguments: part.arguments_json ?? "" },
    }))
  const message: { role: string; content: string | null; tool_calls?: typeof toolCalls } = {
    role: "assistant",
    content: content || null,
  }
  if (toolCalls.length) message.tool_calls = toolCalls
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishOf(result.finish_reason) }],
    usage: openAIUsage(result.usage),
  }
}

// --- the error mapping (never-mask) ---
const HEADER_ALLOWLIST = /^(retry-after(-ms)?|x-ratelimit-.*)$/

export function allowlistedHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => HEADER_ALLOWLIST.test(name.toLowerCase())))
}

export function openAIErrorBody(message: string, status: number, type?: string) {
  return {
    error: {
      message,
      type:
        type ?? (status === 401 ? "authentication_error" : status >= 500 ? "server_error" : "invalid_request_error"),
      code: status,
    },
  }
}

export function bridgeErrorResponse(event: { message: string; status?: number; headers?: Record<string, string> }) {
  const status = event.status ?? 500
  return {
    status,
    headers: allowlistedHeaders(event.headers ?? {}),
    // The REAL bridge message rides verbatim - never a generic mask.
    body: openAIErrorBody(event.message, status, status === 429 ? "rate_limit_error" : undefined),
  }
}

/**
 * The runtime's run() rejects with an APICallError on a bridge error event
 * (statusCode, the real message, responseHeaders with the allowlisted
 * rate-limit headers) or a plain Error elsewhere: the mapping keeps the
 * REAL status, message and headers - never a generic mask.
 */
export function runErrorResponse(error: unknown) {
  const status = (error as { statusCode?: unknown } | null)?.statusCode
  if (typeof status === "number") {
    return {
      status,
      headers: allowlistedHeaders((error as { responseHeaders?: Record<string, string> }).responseHeaders ?? {}),
      body: openAIErrorBody(
        error instanceof Error ? error.message : String(error),
        status,
        status === 429 ? "rate_limit_error" : undefined,
      ),
    }
  }
  return {
    status: 500,
    headers: {},
    body: openAIErrorBody(error instanceof Error ? error.message : String(error), 500),
  }
}
