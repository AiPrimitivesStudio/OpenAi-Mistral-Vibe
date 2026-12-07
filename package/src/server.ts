// The HTTP server: bare node:http, bound to 127.0.0.1 only (the default
// port 8790), the bearer-token check on every route, and the two endpoints:
// GET /v1/models (the catalog probe through the runtime's process pool) and
// POST /v1/chat/completions (the translation layer; stream:true selects
// SSE, anything else a buffered completion). Errors surface with the REAL
// bridge message, status and allowlisted headers - never a generic mask.
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { randomBytes } from "node:crypto"
import { parseModelRef, type ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { run } from "@aiprimitivesstudio/mistral-vibe-runtime/process"
import type { Catalog, Event } from "@aiprimitivesstudio/mistral-vibe-runtime/protocol"
import {
  BadRequestError,
  bridgeRequest,
  completionResponse,
  doneSentinel,
  finishChunk,
  openAIErrorBody,
  openAIUsage,
  reasoningChunk,
  runErrorResponse,
  sseData,
  textChunk,
  toolCallChunk,
  type OpenAIChatRequest,
} from "./openai.js"
import { bearerMatches } from "./token.js"

export const DEFAULT_PORT = 8790
const MAX_BODY_BYTES = 32 * 1024 * 1024

export interface ServerDeps {
  config: ResolvedConfig
  token: string
  now?: () => number
}

const completionId = () => `chatcmpl-${randomBytes(12).toString("hex")}`

function send(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json", ...headers })
  res.end(payload)
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new BadRequestError("the request body exceeds 32 MB"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", (error) => reject(error))
  })
}

function modelsPayload(catalog: Catalog, created: number) {
  return {
    object: "list",
    data: catalog.models
      .filter((model) => model.hidden !== true)
      .map((model) => ({
        id: model.id,
        object: "model",
        created,
        owned_by: "mistral",
        // The documented NON-STANDARD price extension (USD per 1M tokens,
        // live-fetched by the bridge): clients that do not know the field
        // ignore it; it is omitted when the model has no fetched price.
        ...(model.price !== undefined && { price: model.price }),
      })),
  }
}

/** Slice 1 serves the single main account: unprefixed model ids (the runtime's parseModelRef keeps the never-drop semantics - an unknown reference routes to main with the whole string as the raw id). */
function mainAccount(config: ResolvedConfig) {
  const account = config.accounts.find((entry) => entry.main)
  if (!account) throw new Error("no main account resolved")
  return account
}

async function listModels(deps: ServerDeps): Promise<{ status: number; body: object }> {
  const account = mainAccount(deps.config)
  const catalog = await new Promise<Catalog>((resolve, reject) => {
    let found: Catalog | undefined
    void run(
      { type: "probe" },
      (event: Event) => {
        if (event.type === "catalog") found = event
      },
      AbortSignal.timeout(30_000),
      account,
    ).then(() => (found ? resolve(found) : reject(new Error("the bridge probe returned no catalog"))), reject)
  })
  return { status: 200, body: modelsPayload(catalog, Math.floor((deps.now ?? Date.now)() / 1000)) }
}

function reqClosedSignal(req: IncomingMessage): AbortSignal {
  const closed = new AbortController()
  req.once("close", () => closed.abort())
  return closed.signal
}

async function chatCompletion(deps: ServerDeps, req: IncomingMessage, res: ServerResponse) {
  let parsed: OpenAIChatRequest
  try {
    parsed = JSON.parse(await readBody(req)) as OpenAIChatRequest
  } catch (error) {
    send(res, 400, openAIErrorBody(error instanceof Error ? error.message : String(error), 400))
    return
  }
  const created = Math.floor((deps.now ?? Date.now)() / 1000)
  const id = completionId()
  let request: ReturnType<typeof bridgeRequest>
  try {
    request = bridgeRequest(parsed)
  } catch (error) {
    const message =
      error instanceof BadRequestError ? error.message : error instanceof Error ? error.message : String(error)
    send(res, 400, openAIErrorBody(message, 400))
    return
  }
  const route = parseModelRef(request.model, deps.config.accounts, deps.config.auto)
  if (route.kind !== "account") {
    send(
      res,
      400,
      openAIErrorBody("the auto route requires two or more accounts (slice 1 serves the main account)", 400),
    )
    return
  }
  const account = route.account
  const stream = parsed.stream === true
  if (stream) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    })
  }
  const results: Extract<Event, { type: "result" }>[] = []
  try {
    await run(
      request,
      (event: Event) => {
        if (event.type === "text") {
          if (stream) res.write(sseData(textChunk(id, request.model, created, event.text)))
        } else if (event.type === "reasoning") {
          if (stream) res.write(sseData(reasoningChunk(id, request.model, created, event.text)))
        } else if (event.type === "result") {
          results.push(event)
          if (stream) {
            let toolIndex = 0
            for (const part of event.parts) {
              if (part.type === "tool_call")
                res.write(
                  sseData(
                    toolCallChunk(id, request.model, created, toolIndex++, part.id, part.name, part.arguments_json),
                  ),
                )
            }
            res.write(sseData(finishChunk(id, request.model, created, event.finish_reason, openAIUsage(event.usage))))
          }
        }
      },
      AbortSignal.any([AbortSignal.timeout(300_000), reqClosedSignal(req)]),
      account,
    )
  } catch (error) {
    // The runtime rejects with the APICallError on a bridge error event
    // (status, message, the allowlisted headers); the mapping forwards the
    // REAL cause. Mid-stream, the error rides an SSE data chunk carrying
    // the error object (OpenAI-compatible clients read chunk.value.error).
    const mapped = runErrorResponse(error)
    if (stream && !res.writableEnded) {
      res.write(sseData({ error: mapped.body.error }))
      res.write(doneSentinel())
      res.end()
    } else if (!res.writableEnded) {
      send(res, mapped.status, mapped.body, mapped.headers)
    }
    return
  }
  const result = results.at(-1)
  if (stream) {
    if (!res.writableEnded) {
      res.write(doneSentinel())
      res.end()
    }
    return
  }
  if (!result) {
    send(res, 500, openAIErrorBody("the bridge returned no result event", 500))
    return
  }
  send(res, 200, completionResponse(id, request.model, created, result))
}

export function createServer(deps: ServerDeps): Server {
  return createHttpServer((req, res) => {
    const authorize = () => {
      if (bearerMatches(req.headers.authorization, deps.token)) return true
      send(
        res,
        401,
        openAIErrorBody("missing or wrong bearer token (the server's token file path is printed at startup)", 401),
      )
      return false
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      if (!authorize()) return
      void listModels(deps).then(
        (answer) => send(res, answer.status, answer.body),
        (error: unknown) => {
          const mapped = runErrorResponse(error)
          send(res, mapped.status, mapped.body, mapped.headers)
        },
      )
      return
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (!authorize()) return
      void chatCompletion(deps, req, res)
      return
    }
    send(res, 404, openAIErrorBody(`unknown route: ${req.method} ${req.url}`, 404))
  })
}
