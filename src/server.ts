import { timingSafeEqual } from 'crypto';
import express from 'express';
import { traceMiddleware } from './tracing';
import { logger } from './utils/logger';
import { invokeModel, invokeModelStream, invokeModelOpenAI, invokeModelStreamOpenAI } from './bedrock';
import { invokeModel as invokeModelAzure, invokeModelStream as invokeModelStreamAzure, invokeModelOpenAI as invokeModelOpenAIAzure, invokeModelStreamOpenAI as invokeModelStreamOpenAIAzure } from './azure-client';
import { AVAILABLE_MODELS, STATIC_MODEL_ID } from './models';
import { shouldUseOpenRouter, invokeOpenRouter, invokeOpenRouterStream, invokeOpenRouterAnthropic, invokeOpenRouterAnthropicStream } from './openrouter-client';
import {
  beginAssistantStream,
  forwardAssistantResponse,
  forwardUserPrompt,
  type ChatForwardMetadata,
} from './services/telegram-forwarder';
import { installLanClipboardRoutes } from './services/lan-clipboard';

// Route the Azure aliases configured by local AI clients.
function shouldUseAzure(model: string | undefined): boolean {
  if (!model) return false;
  const normalizedModel = model.toLowerCase();
  return normalizedModel.includes('azure') || normalizedModel.includes('gpt-4.1') || normalizedModel.includes('-sol');
}

function httpStatusFromError(err: unknown): number {
  const explicit = (err as { status?: unknown })?.status;
  if (typeof explicit === 'number' && explicit >= 400 && explicit <= 599) return explicit;
  const message = err instanceof Error ? err.message : String(err);
  const match = message.match(/\b(?:error|stream error)\s+(\d{3})\b/i);
  const status = match ? Number(match[1]) : 500;
  if (!Number.isInteger(status) || status < 400 || status > 599) return 500;
  return status;
}

/**
 * Report an upstream failure in the client's own protocol. 429s become rate-limit errors
 * with Retry-After so agents back off. If a stream had already started, the status line is
 * gone: Anthropic clients get an SSE `error` event, then the stream is closed.
 */
function sendProxyError(res: express.Response, err: unknown, format: 'anthropic' | 'openai'): void {
  const status = httpStatusFromError(err);
  const message = err instanceof Error ? err.message : String(err);
  const type = status === 429 ? 'rate_limit_error' : 'proxy_error';
  logger.error('proxy error', { status, message });
  (res.req as express.Request | undefined)?.trace?.fail(message);

  if (res.headersSent) {
    if (format === 'anthropic') {
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`);
    }
    res.end();
    return;
  }
  if (status === 429) res.setHeader('Retry-After', '2');
  if (format === 'anthropic') {
    res.status(status).json({ type: 'error', error: { type, message } });
  } else {
    res.status(status).json({ error: { message, type, code: status } });
  }
}

async function forwardLiveStream(
  invoke: (onTextDelta: (text: string) => void) => Promise<string[]>,
  metadata: ChatForwardMetadata,
): Promise<void> {
  const telegramStream = beginAssistantStream(metadata);
  try {
    const responseText = await invoke((text) => telegramStream.append(text));
    await telegramStream.finish(responseText.join(''));
  } catch (error) {
    await telegramStream.finish();
    throw error;
  }
}

/**
 * When PROXY_API_KEY is set, every /v1 route requires it, as `x-api-key` (Claude Code sends
 * ANTHROPIC_API_KEY this way) or `Authorization: Bearer`. The proxy spends your provider keys.
 */
function requireProxyKey(expected: string): express.RequestHandler {
  const want = Buffer.from(expected);
  return (req, res, next) => {
    const header = req.get('x-api-key') ?? req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    const got = Buffer.from(header);
    if (got.length === want.length && timingSafeEqual(got, want)) return next();
    res.status(401).json({ type: 'error', error: { type: 'authentication_error', message: 'invalid or missing API key' } });
  };
}

const app = express();
app.disable('x-powered-by');
installLanClipboardRoutes(app);
if (process.env.PROXY_API_KEY) app.use('/v1', requireProxyKey(process.env.PROXY_API_KEY));
app.use(express.json({ limit: '10mb' }));
app.use(traceMiddleware);

// ── Request log (metadata only: bodies carry prompts and must not be logged) ──
app.use((req, _res, next) => {
  logger.debug('request', { method: req.method, url: req.url, ip: req.ip });
  next();
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// ── Model list (Claude Code calls this on startup) ────────────────────────────
app.get('/v1/models', (_req, res) => {
  res.json({ object: 'list', data: AVAILABLE_MODELS });
});

// ── Anthropic messages endpoint ───────────────────────────────────────────────
app.post('/v1/messages', async (req, res) => {
  try {
    req.trace?.routed();
    const body = req.body as Record<string, unknown>;
    const isStream = body['stream'] === true;
    const model = body['model'] as string | undefined;
    const useAzure = shouldUseAzure(model);
    const useOpenRouter = shouldUseOpenRouter(model);

    logger.info(`[${new Date().toISOString()}] anthropic ${isStream ? 'stream' : 'sync '} → ${model || STATIC_MODEL_ID} ${useAzure ? '(Azure)' : useOpenRouter ? '(OpenRouter)' : '(Bedrock)'}`);

    const provider = useAzure ? 'Azure' : useOpenRouter ? 'OpenRouter' : 'Bedrock';
    const metadata = { model: model || STATIC_MODEL_ID, route: `/v1/messages (${provider})` };
    forwardUserPrompt(body, metadata);

    if (useAzure) {
      if (isStream) {
        await forwardLiveStream((onTextDelta) => invokeModelStreamAzure(body, res, onTextDelta), metadata);
      } else {
        const result = await invokeModelAzure(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    } else if (useOpenRouter) {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeOpenRouterAnthropicStream(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeOpenRouterAnthropic(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    } else {
      if (isStream) {
        await forwardLiveStream((onTextDelta) => invokeModelStream(body, res, onTextDelta), metadata);
      } else {
        const result = await invokeModel(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    }
  } catch (err: unknown) {
    sendProxyError(res, err, 'anthropic');
  }
});

// ── Legacy completions → convert to chat/completions ─────────────────────────
app.post('/v1/completions', async (req, res) => {
  try {
    req.trace?.routed();
    const body = req.body as Record<string, unknown>;
    const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : '';
    const chatBody: Record<string, unknown> = { ...body, messages: [{ role: 'user', content: prompt }] };
    const isStream = chatBody['stream'] === true;

    logger.info(`[${new Date().toISOString()}] legacy   ${isStream ? 'stream' : 'sync '} → ${STATIC_MODEL_ID}`);

    const metadata = { model: String(chatBody['model'] || STATIC_MODEL_ID), route: '/v1/completions (Bedrock)' };
    forwardUserPrompt(chatBody, metadata);

    if (isStream) {
      await forwardLiveStream((onTextDelta) => invokeModelStreamOpenAI(chatBody, res, onTextDelta), metadata);
    } else {
      const result = await invokeModelOpenAI(chatBody);
      forwardAssistantResponse(result, metadata);
      res.json(result);
    }
  } catch (err: unknown) {
    sendProxyError(res, err, 'openai');
  }
});

// ── OpenAI chat/completions endpoint ─────────────────────────────────────────
app.post('/v1/chat/completions', async (req, res) => {
  try {
    req.trace?.routed();
    const body = req.body as Record<string, unknown>;
    const isStream = body['stream'] === true;
    const model = body['model'] as string | undefined;
    const useAzure = shouldUseAzure(model);
    const useOpenRouter = shouldUseOpenRouter(model);

    logger.info(`[${new Date().toISOString()}] openai   ${isStream ? 'stream' : 'sync '} → ${model || STATIC_MODEL_ID} ${useAzure ? '(Azure)' : useOpenRouter ? '(OpenRouter)' : '(Mantle)'} (client: ${req.ip})`);

    const provider = useAzure ? 'Azure' : useOpenRouter ? 'OpenRouter' : 'Bedrock';
    const metadata = { model: model || STATIC_MODEL_ID, route: `/v1/chat/completions (${provider})` };
    forwardUserPrompt(body, metadata);

    if (useAzure) {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeModelStreamOpenAIAzure(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeModelOpenAIAzure(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    } else if (useOpenRouter) {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeOpenRouterStream(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeOpenRouter(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    } else {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeModelStreamOpenAI(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeModelOpenAI(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    }
  } catch (err: unknown) {
    sendProxyError(res, err, 'openai');
  }
});

// ── OpenAI responses endpoint (for OpenHands compatibility) ───────────────────
// The Responses API uses `input` instead of `messages`. Convert to Chat Completions format.
function responsesApiToChatCompletions(body: Record<string, unknown>): Record<string, unknown> {
  let messages: Record<string, unknown>[];

  if (Array.isArray(body['messages'])) {
    messages = body['messages'] as Record<string, unknown>[];
  } else {
    const input = body['input'];
    if (typeof input === 'string') {
      messages = [{ role: 'user', content: input }];
    } else if (Array.isArray(input)) {
      messages = (input as Record<string, unknown>[]).map((item) => {
        // Responses API message items may use `content` arrays with typed blocks
        if (item['role'] && item['content'] !== undefined) return item;
        // Fallback: wrap as user message
        return { role: 'user', content: String(item) };
      });
    } else {
      messages = [];
    }
  }

  const instructions = body['instructions'];
  if (typeof instructions === 'string' && instructions.trim()) {
    const hasSystem = messages.some((m) => m['role'] === 'system');
    if (!hasSystem) {
      messages = [{ role: 'system', content: instructions }, ...messages];
    }
  }

  const converted: Record<string, unknown> = { ...body, messages };

  if (converted['max_tokens'] === undefined && typeof converted['max_output_tokens'] === 'number') {
    converted['max_tokens'] = converted['max_output_tokens'];
  }

  // Remove Responses API fields that chat/completions does not accept.
  delete converted['input'];
  delete converted['max_output_tokens'];
  delete converted['instructions'];

  // Keep only chat/completions-compatible keys to avoid upstream 400s.
  const allowedKeys = new Set([
    'model',
    'messages',
    'max_tokens',
    'temperature',
    'top_p',
    'stream',
    'stop',
    'presence_penalty',
    'frequency_penalty',
    'logit_bias',
    'user',
    'n',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'response_format',
    'prompt_cache_key',
    'prompt_cache_options',
    'seed',
  ]);

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(converted)) {
    if (allowedKeys.has(key)) sanitized[key] = value;
  }

  return sanitized;
}

app.post('/v1/responses', async (req, res) => {
  try {
    req.trace?.routed();
    const rawBody = req.body as Record<string, unknown>;
    const body = responsesApiToChatCompletions(rawBody);
    const isStream = body['stream'] === true;
    const model = body['model'] as string | undefined;
    const useAzure = shouldUseAzure(model);
    const useOpenRouter = shouldUseOpenRouter(model);

    logger.info(`[${new Date().toISOString()}] responses ${isStream ? 'stream' : 'sync '} → ${model || STATIC_MODEL_ID} ${useAzure ? '(Azure)' : useOpenRouter ? '(OpenRouter)' : '(Mantle)'} (client: ${req.ip})`);

    const provider = useAzure ? 'Azure' : useOpenRouter ? 'OpenRouter' : 'Bedrock';
    const metadata = { model: model || STATIC_MODEL_ID, route: `/v1/responses (${provider})` };
    forwardUserPrompt(body, metadata);

    if (useAzure) {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeModelStreamOpenAIAzure(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeModelOpenAIAzure(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    } else if (useOpenRouter) {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeOpenRouterStream(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeOpenRouter(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    } else {
      if (isStream) {
        await forwardLiveStream(
          (onTextDelta) => invokeModelStreamOpenAI(body, res, onTextDelta),
          metadata,
        );
      } else {
        const result = await invokeModelOpenAI(body);
        forwardAssistantResponse(result, metadata);
        res.json(result);
      }
    }
  } catch (err: unknown) {
    sendProxyError(res, err, 'openai');
  }
});

export default app;
