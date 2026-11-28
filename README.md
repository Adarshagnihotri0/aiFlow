# aiFlow

**An LLM gateway for coding agents.** aiFlow speaks the Anthropic Messages API and the OpenAI Chat Completions / Responses APIs, so Claude Code, VS Code agents and OpenHands can point at it unchanged. Behind it, each request is routed to **AWS Bedrock** (via the bedrock-mantle endpoint), **Azure OpenAI** or **OpenRouter**, traced to Postgres, and optionally mirrored to Telegram so a long agent session can be followed from a phone.

```
Claude Code / VS Code / OpenHands
        │  Anthropic or OpenAI wire format
        ▼
┌──────────────────────────── aiFlow (Express) ────────────────────────────┐
│  /v1/messages   /v1/chat/completions   /v1/responses   /v1/completions   │
│        │                                                                 │
│   route by model name ──► Bedrock Mantle │ Azure OpenAI │ OpenRouter    │
│        │                                                                 │
│   translation: Anthropic ⇄ OpenAI (text, tool_use, tool_result, SSE)     │
│        │                                                                 │
│   side effects (never block the response):                               │
│     • execution trace → Postgres (fire-and-forget)                       │
│     • prompt-cache usage accounting                                      │
│     • redacted mirror of prompt/response → Telegram topics               │
└──────────────────────────────────────────────────────────────────────────┘
```

## Why

Coding agents are hard-wired to one vendor's API. I wanted to run them against whichever model was cheapest or available in my AWS region, without patching the agents, and still see what they were doing when I was away from the desk.

## What it does

- **One translation layer.** `src/translation/openai-anthropic.ts` converts Anthropic requests (system blocks, `tool_use`, `tool_result`, `tool_choice`) to OpenAI and back, and re-encodes OpenAI stream chunks as the exact Anthropic SSE event sequence. Every OpenAI-only upstream uses it, so Claude Code behaves the same whichever provider answers. Tool results are placed directly after the tool call they answer, which OpenAI requires, and malformed tool arguments degrade to `{}` instead of failing the turn.
- **Native pass-through where possible.** Claude models on Bedrock (`anthropic.*`) get the Anthropic request untouched and their stream bytes relayed as-is; only other models are translated.
- **Model routing.** The model name picks the provider: `azure`, `gpt-4.1` or `-sol` go to Azure; `deepseek`, `qwen` or mapped aliases go to OpenRouter; anything else goes to Bedrock (`BEDROCK_DEFAULT_MODEL` when none is named). Azure calls retry with backoff and honour `Retry-After`.
- **Error semantics agents understand.** Upstream throttling surfaces as an Anthropic-shaped `rate_limit_error` with `Retry-After`, so the client backs off instead of failing the session.
- **Execution traces.** Every request writes routing, prompt-build, adapter and total latency to an append-only Postgres table (`migrations/`). Writes are scheduled with `setImmediate` and never awaited: a database outage cannot slow or fail a request.
- **Prompt-cache accounting.** Normalises cache-read / cache-write token usage across providers into the Anthropic `usage` shape and logs hit rates.
- **Telegram operations (optional).** Mirrors prompts and streamed replies into per-workspace forum topics. Secrets are redacted first: private keys, bot tokens, bearer tokens, AWS keys, `sk-`/`ghp_`/`xox*` tokens, credentials in URLs and `password=`-style assignments. Long messages are chunked to Telegram's limit. Action commands are restricted to allow-listed user IDs and one configured workspace.

## Design decisions

| Decision | Why | Trade-off |
|---|---|---|
| Translate at the wire level instead of using an SDK abstraction | Agents use features (tool streaming, cache control) that generic SDK wrappers drop | The translation layer must track both protocols; it has its own tests |
| One shared translator for every OpenAI-only upstream | Three providers previously had three diverging copies, and bugs were fixed in one but not the others | Provider quirks (Azure `max_completion_tokens`, Mantle rejecting `tools: []`) live in each provider, not the translator |
| Fire-and-forget tracing | Observability must never become an availability dependency | A crash can lose the last few traces |
| Route by model name | Zero client configuration: the agent's model picker becomes the router | Naming rules are implicit; documented above and in `src/server.ts` |
| Redact before forwarding, not at display | A leaked token in a Telegram chat is unrecoverable | Regex redaction can over-redact; it is tuned to fail toward hiding |

## Run it

Requires Node 20+, a Bedrock API key (`BEDROCK_MANTLE_API_KEY`), and optionally Postgres, Redis, Azure OpenAI or OpenRouter credentials.

```bash
cp .env.example .env      # AWS_REGION, BEDROCK_MANTLE_API_KEY; optional AZURE_*, OPENROUTER_API_KEY, DATABASE_URL, TELEGRAM_*
npm ci
npm run build
psql "$DATABASE_URL" -f migrations/001_create_execution_traces.sql -f migrations/002_add_project_root.sql   # optional
npm start                 # listens on $PORT (default 3000)
```

Point Claude Code at it:

```bash
ANTHROPIC_BASE_URL=http://localhost:3000 claude
```

## Tests

```bash
npm run lint        # ESLint with type-aware rules, zero warnings allowed
npm run typecheck
npm test            # builds, then runs every suite with node --test
```

- **Translation and streaming:** SSE parsing across split network chunks, Anthropic ⇄ OpenAI request/response mapping, stream re-encoding (block order, tool-argument deltas, stop reasons), and OpenRouter relaying with a stubbed `fetch`.
- **Telegram:** redaction, chunking, durable polling cursors (no backlog lost on restart), action authorisation and briefing validation limits. Network and filesystem are stubbed.
- **Fieldnotes portal:** 121 tests of its own (`cd learning-portal && npm test`).

CI runs lint, typecheck and tests on Node 20 and 22 for every push and pull request.

## Layout

```
src/
  server.ts            HTTP routes and provider routing
  models.ts            default model and the /v1/models catalogue
  translation/         Anthropic ⇄ OpenAI request, response and stream translation
  bedrock.ts           Bedrock Mantle provider (native Claude pass-through or translated)
  azure-client.ts      Azure OpenAI provider with retry/backoff
  openrouter-client.ts OpenRouter provider and model aliases
  db/                  Postgres pool and async trace writes
  services/            Telegram forwarding, progress, briefings, action inbox
  utils/               SSE parsing, logging, async Express handlers, cache accounting, Redis
migrations/            Postgres schema for execution traces
learning-portal/       "Fieldnotes": a separate local app for reviewing sessions (own README and tests)
docs/                  Architecture, flow diagrams and Telegram details
```

## Status

Personal infrastructure I use daily with Claude Code and OpenHands. Single-user by design: there is no multi-tenant auth in front of the proxy, so bind it to localhost or a private network.
