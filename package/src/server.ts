// The HTTP server: bare node:http, bound to 127.0.0.1 only (the default
// port 8790), the bearer-token check on every route, and the two endpoints:
// GET /v1/models (the catalog probes per account, listed with the plugin's
// all-named namespace scheme - every account under its own <slug>/, plus
// the deduped authenticated-only auto/ union with 2+ accounts) and
// POST /v1/chat/completions (the translation layer; the model id routes by
// the runtime's parseModelRef - <slug>/x to that account, auto/x through
// the shared budget-ranked router, and an unprefixed or unknown reference
// is a loud error, never a fallback). Errors
// surface with the REAL bridge message, status and allowlisted headers -
// never a generic mask.
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { randomBytes } from "node:crypto"
import { parseModelRef, type ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { createAutoRouter } from "@aiprimitivesstudio/mistral-vibe-runtime/auto"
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

// --- the per-account catalog store + the probes (the plugin's pattern) ---
export interface CatalogStore {
  /** The in-memory catalogs keyed by account id, filled by probeAccount. */
  readonly catalogs: Map<string, Catalog>
  /** Probe one account's catalog through the runtime's process pool (zero-spend). */
  probe: (accountId: string) => Promise<Catalog>
  /** Probe every configured account (the models route and the router's refresh). */
  probeAll: () => Promise<void>
}

export function createCatalogStore(config: ResolvedConfig, signal: AbortSignal): CatalogStore {
  const catalogs = new Map<string, Catalog>()
  const account = (accountId: string) => {
    const found = config.accounts.find((entry) => entry.id === accountId)
    if (!found) throw new Error(`no account with id ${accountId}`)
    return found
  }
  const probe = async (accountId: string) => {
    let found: Catalog | undefined
    await run(
      { type: "probe" },
      (event: Event) => {
        if (event.type === "catalog") found = event
      },
      AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      account(accountId),
    )
    if (!found) throw new Error(`the bridge probe returned no catalog for account ${accountId}`)
    catalogs.set(accountId, found)
    return found
  }
  return {
    catalogs,
    probe,
    probeAll: async () => {
      const results = await Promise.allSettled(config.accounts.map((entry) => probe(entry.id)))
      const failure = results.find((result) => result.status === "rejected")
      if (failure) throw (failure as PromiseRejectedResult).reason
    },
  }
}

/** The models payload: the plugin's namespace scheme on the OpenAI list shape. */
export function modelsPayload(catalogs: ReadonlyMap<string, Catalog>, config: ResolvedConfig, created: number) {
  const entry = (id: string, price: Catalog["models"][number]["price"]) => ({
    id,
    object: "model" as const,
    created,
    owned_by: "mistral",
    // The documented NON-STANDARD price extension (USD per 1M tokens,
    // live-fetched by the bridge): clients that do not know the field
    // ignore it; it is omitted when the model has no fetched price.
    ...(price !== undefined && { price }),
  })
  const data: ReturnType<typeof entry>[] = []
  const listed = new Set<string>()
  const offer = (catalog: Catalog | undefined, namespace: string | undefined) => {
    for (const model of catalog?.models ?? []) {
      if (model.hidden === true) continue
      const id = namespace === undefined ? model.id : `${namespace}/${model.id}`
      if (listed.has(id)) continue
      listed.add(id)
      data.push(entry(id, model.price))
    }
  }
  // Config order: every account's ids under its own namespace (all-named
  // accounts, each with its own store - no merge, no unprefixed first
  // account) - the plugin's registration order.
  for (const account of config.accounts) offer(catalogs.get(account.id), account.namespace)
  if (config.auto) {
    // The deduped authenticated-only auto union, exactly the plugin's.
    const seen = new Set<string>()
    for (const account of config.accounts) {
      for (const model of catalogs.get(account.id)?.models ?? []) {
        if (model.authenticated !== true || seen.has(model.id) || model.hidden === true) continue
        seen.add(model.id)
        data.push(entry(`${config.auto.namespace}/${model.id}`, model.price))
      }
    }
  }
  return { object: "list", data }
}

function reqClosedSignal(req: IncomingMessage): AbortSignal {
  const closed = new AbortController()
  req.once("close", () => closed.abort())
  return closed.signal
}

interface RequestContext {
  deps: ServerDeps
  store: CatalogStore
  selectAccount: (model: string) => Promise<{
    account: import("@aiprimitivesstudio/mistral-vibe-runtime/config").Account | undefined
    error?: string
  }>
}

async function chatCompletion(ctx: RequestContext, req: IncomingMessage, res: ServerResponse) {
  const { deps } = ctx
  try {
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
    const routed = await ctx.selectAccount(request.model)
    if (!routed.account) {
      send(res, 400, openAIErrorBody(routed.error ?? "the model could not be routed", 400))
      return
    }
    const account = routed.account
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
  } catch (error) {
    // The catch-all the auto route made necessary: the shared router's
    // selection REJECTS with its real never-masked error (no account
    // offers the model) and the response must carry it - an unhandled
    // rejection here would hang the socket. Mid-stream failures ride the
    // SSE error chunk; everything else maps through runErrorResponse with
    // the real cause.
    const mapped = runErrorResponse(error)
    if (res.headersSent && !res.writableEnded) {
      res.write(sseData({ error: mapped.body.error }))
      res.write(doneSentinel())
      res.end()
    } else if (!res.writableEnded) {
      send(res, mapped.status, mapped.body, mapped.headers)
    }
  }
}

export function createServer(deps: ServerDeps): Server {
  const abort = new AbortController()
  const store = createCatalogStore(deps.config, abort.signal)
  // The shared budget-ranked auto router (the plugin's wiring): the
  // budget fetch is one bridge round-trip per account under that account's
  // own credential (zero-spend), the catalogs come from the store the
  // models route fills, and the router's missing-model retry re-probes
  // every account. 429 cooldowns and usage-limited states are recorded
  // inside the runtime's run() error path, so selection steers away from
  // cooling and usage-limited accounts for free.
  const router = createAutoRouter({
    accounts: deps.config.accounts,
    hasModel: (accountId, modelId) =>
      store.catalogs.get(accountId)?.models.some((model) => model.id === modelId && model.authenticated === true) ??
      false,
    fetchBudget: async (account) => {
      let budget: Extract<Event, { type: "budget" }> | undefined
      await run(
        { type: "budget" },
        (event: Event) => {
          if (event.type === "budget") budget = event
        },
        AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
        account,
      )
      if (!budget) throw new Error(`the bridge returned no budget for account "${account.id}"`)
      // The event's windows array rides into the fetch verbatim (names
      // verbatim from the payload, never interpreted); the remaining
      // computation stays on the top-level primary figure.
      return {
        remaining: Math.max(0, budget.initial_budget * (1 - budget.usage_percentage / 100)),
        ...(typeof budget.reset_at === "number" || typeof budget.reset_at === "string"
          ? { resetAt: typeof budget.reset_at === "number" ? budget.reset_at : Date.parse(budget.reset_at) }
          : {}),
        ...(budget.windows !== undefined && { windows: budget.windows }),
      }
    },
    refreshCatalogs: () => store.probeAll(),
  })
  const selectAccount = async (model: string) => {
    const route = parseModelRef(model, deps.config.accounts, deps.config.auto)
    // parseModelRef's union has exactly two kinds (account | auto): a
    // <slug>/ reference routes to that account, an auto/ reference SELECTS
    // through the shared router (whose no-offer error rejects here), and
    // an unprefixed or unknown-head reference THROWS the runtime's loud
    // error - never a fallback (the main account is gone) - which lands in
    // the chatCompletion catch-all with its real message.
    if (route.kind === "auto") return { account: await router.select(route.rawId), error: undefined }
    return { account: route.account, error: undefined }
  }
  const server = createHttpServer((req, res) => {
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
      void store.probeAll().then(
        () => send(res, 200, modelsPayload(store.catalogs, deps.config, Math.floor((deps.now ?? Date.now)() / 1000))),
        (error: unknown) => {
          const mapped = runErrorResponse(error)
          send(res, mapped.status, mapped.body, mapped.headers)
        },
      )
      return
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (!authorize()) return
      void chatCompletion({ deps, store, selectAccount }, req, res)
      return
    }
    send(res, 404, openAIErrorBody(`unknown route: ${req.method} ${req.url}`, 404))
  })
  server.once("close", () => abort.abort())
  return server
}
