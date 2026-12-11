# openai-mistral-vibe

[![npm package](https://img.shields.io/npm/v/@aiprimitivesstudio/openai-mistral-vibe?label=npm&logo=npm)](https://www.npmjs.com/package/@aiprimitivesstudio/openai-mistral-vibe)
[![GitHub release](https://img.shields.io/github/v/release/AiPrimitivesStudio/openai-mistral-vibe?label=release&logo=github)](https://github.com/AiPrimitivesStudio/openai-mistral-vibe/releases)

The OpenAI-compatible Mistral Vibe server: a standalone daemon that speaks the OpenAI wire (`/v1/models`, `/v1/chat/completions` with SSE streaming) over the [mistral-vibe runtime](https://github.com/AiPrimitivesStudio/mistral-vibe-runtime) - so any OpenAI-compatible client can run on the models your Vibe plan already pays for, billed to the plan, never a pay-per-token API key. Built on the same bridge and account model as the [opencode plugin](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe).

## Quick start

```sh
npm install -g @aiprimitivesstudio/openai-mistral-vibe
openai-mistral-vibe start            # foreground; http://127.0.0.1:8790
```

At first start the server generates its bearer token at `~/.config/openai-mistral-vibe/token` (printed once, restrictive permissions) - every request must carry `Authorization: Bearer <token>`. The server binds `127.0.0.1` only. The config file (`~/.config/openai-mistral-vibe/config.json`, overridable with `--config <path>`) mirrors the plugin's options; an absent config file means the single main account (the original `~/.vibe` login):

```json
{
  "accounts": [{ "name": "Personal", "main": true }, { "name": "Work" }],
  "python": "C:/path/to/python.exe"
}
```

Options: `accounts` (the same merge semantics as the plugin - a named-only list never drops the original store's account), `python`, `vibePath`, `prewarm`, `uv`, `basePython`, `autoInstall`. There is no `updateCheck` option (the server has no update surface; the option is rejected with its reason).

## The API

`GET /v1/models` - the OpenAI list shape from live catalog probes through the runtime's process pool, one per configured account, listed with the same namespace scheme as the opencode plugin:

```json
{
  "object": "list",
  "data": [
    {
      "id": "mistral-medium-3",
      "object": "model",
      "created": 1765185600,
      "owned_by": "mistral"
    }
  ]
}
```

The main account's ids are UNPREFIXED (identical to the single-account server); each named account's ids carry its namespace (`work/mistral-medium-3`); with two or more accounts the deduped authenticated-only `auto/` union is listed too (`auto/mistral-medium-3`). Each entry MAY carry a non-standard `price` field (`{input, output, cache_read?, cache_write?}`, USD per 1M tokens, live-fetched by the bridge): it is an extension clients that do not know it ignore, and it is omitted when the model has no fetched price. Hidden catalog models are not offered.

`POST /v1/chat/completions` - the OpenAI chat request; `stream: true` selects SSE (`text/event-stream` chunks ending with `data: [DONE]`), anything else a buffered completion. The `model` id routes exactly like the plugin's: unprefixed ids go to the main account, `<slug>/<model>` to that account's own credential, and `auto/<model>` through the shared budget-ranked router (the account with the most remaining Vibe plan budget serves, 429-cooled accounts are skipped while another viable account exists, and a model no account offers surfaces the router's real error). `messages` (system, user with string or parts content including base64 `image_url` data URLs, assistant with `tool_calls`, tool results), `tools`, `temperature`, `top_p`, `max_tokens` and `reasoning_effort` are translated onto the bridge's request; the effort mapping rides the runtime's own per-model table with the bridge's validation as the backstop.

## The commands

```sh
openai-mistral-vibe start [--port <port>] [--config <path>]   # the foreground server (Ctrl+C stops it gracefully)
openai-mistral-vibe login [<account>]                         # the guided browser sign-in
openai-mistral-vibe status                                    # the per-account catalog and budget snapshot
```

`login` with no name (or `main`) signs in the main account; a configured account name signs into that account's own store (`~/.vibe/file_keyring.<slug>.json`) - the browser opens itself and the authorization URL prints to the terminal as the fallback, the store is polled for the landed credential, and a driver failure surfaces with its real captured output. `status` probes every account's catalog and budget (both zero-spend bridge requests) and renders the model counts, the remaining budget figures and any 429 cooldown state, with every failure shown by its real cause and the snapshot continuing.

## Honesty notes (the deliberate wire choices)

- **`reasoning_content`**: the OpenAI wire has no standard reasoning-delta field; the server streams bridge reasoning as `choices[0].delta.reasoning_content` - the de-facto DeepSeek/GLM convention.
- **`cache_write_tokens` omitted**: the bridge reports cache-write usage, but the OpenAI usage object has no slot for it; the server omits it rather than folding it invisibly into another field (prompt_tokens already includes cached tokens by OpenAI semantics).
- **Tool outcomes default to success**: the OpenAI tool message has no outcome concept, so tool results cross as successful calls.
- **Unknown finish reasons map to "stop"**: the bridge can report finishes with no OpenAI equivalent; they map to `"stop"` with a logged note.
- **Errors are never masked**: a bridge failure surfaces with its REAL message verbatim in the OpenAI error body, the bridge's own HTTP status, and the allowlisted `retry-after` / `retry-after-ms` / `x-ratelimit-*` headers forwarded as HTTP headers (mid-stream, the error rides an SSE data chunk carrying the error object). The server writes nothing to disk except its token file.

## Development

```sh
cd package
npm install
npm run test:unit      # offline suite (the scripted fake bridge; no API spend)
npm run typecheck
npm run build          # the compiled dist/ artifact (the publish surface)
npm run coverage:unit  # c8 gate: >= 85% lines AND >= 85% branches
```

The suite needs the mistral-vibe Python interpreter (from `uv tool install mistral-vibe`, or set `OPENCODE_VIBE_PYTHON`). Bug reports: [open an issue](https://github.com/AiPrimitivesStudio/openai-mistral-vibe/issues).

## License

MIT. Vibe is installed separately and remains subject to its own license and service terms.

## Recommended extensions

For agent-driven workflows we recommend the [Plan-Execute-Review skill](https://github.com/AiPrimitivesStudio/Plan-Execute-Review): it takes an idea through planning, execution and an independent review without babysitting the session.

To run such a workflow outside opencode, this daemon is the serving layer: it exposes Mistral Vibe models over an OpenAI-compatible API to any client that speaks the OpenAI protocol, and it is published as the npm package [`@aiprimitivesstudio/openai-mistral-vibe`](https://www.npmjs.com/package/@aiprimitivesstudio/openai-mistral-vibe) - start it with `npx @aiprimitivesstudio/openai-mistral-vibe start` and point any OpenAI client at it.
