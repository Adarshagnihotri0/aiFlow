/**
 * AWS Bedrock provider, via the bedrock-mantle endpoint.
 *
 * Mantle serves third-party and open-weight models (GLM, Qwen, DeepSeek, ...) on an
 * OpenAI-compatible surface and native Claude models (`anthropic.*`) on the Anthropic
 * Messages API. It authenticates with a Bedrock API key, not SigV4 access keys.
 *
 * - Anthropic request + native Claude model → forwarded as-is, streamed bytes passed through.
 * - Anthropic request + any other model     → translated to OpenAI and back.
 * - OpenAI request                          → forwarded to the OpenAI surface.
 */

import type { Response } from 'express';
import { STATIC_MODEL_ID } from './models';
import { logger } from './utils/logger';
import { cacheStreamResponse, clearStreamCache, generateRequestId } from './utils/redis-cache';
import { playChatCompletionSoundAsync } from './utils/sound-notification';
import { speakSummary } from './utils/voice-summary';
import { logPromptCacheUsage, toAnthropicInputUsage } from './utils/prompt-cache-usage';
import { beginSseResponse, readSseStream } from './utils/sse';
import {
  AnthropicSseEncoder,
  anthropicDeltaText,
  anthropicToOpenAIRequest,
  openAIDeltaText,
  openAIResponseToAnthropic,
  type JsonObject,
  type OpenAICompletion,
} from './translation/openai-anthropic';

const MANTLE_REGION = process.env.AWS_REGION ?? 'ap-south-1';
const MANTLE_BASE_URL =
  process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL ?? `https://bedrock-mantle.${MANTLE_REGION}.api.aws`;
const MANTLE_API_KEY = process.env.BEDROCK_MANTLE_API_KEY;

if (!MANTLE_API_KEY) {
  logger.warn('BEDROCK_MANTLE_API_KEY is not set: Mantle requests will fail with 401/403.');
}

/** Native Claude models accept the Anthropic Messages API directly; others are OpenAI-surface only. */
const IS_NATIVE_ANTHROPIC_MODEL = STATIC_MODEL_ID.startsWith('anthropic.');

function anthropicHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': MANTLE_API_KEY ?? '',
    'anthropic-version': '2023-06-01',
  };
}

function openaiHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${MANTLE_API_KEY ?? ''}`,
  };
}

async function readErrorBody(res: globalThis.Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '<unreadable error body>';
  }
}

/** POST to Mantle; non-2xx responses become errors carrying the HTTP status. */
async function postMantle(
  path: string,
  headers: Record<string, string>,
  payload: JsonObject,
  signal?: AbortSignal,
): Promise<globalThis.Response> {
  const res = await fetch(`${MANTLE_BASE_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const errText = await readErrorBody(res);
    logger.error('Mantle error', { status: res.status, path, errText });
    throw Object.assign(new Error(`Mantle error ${res.status}: ${errText}`), { status: res.status });
  }
  return res;
}

function requireBody(res: globalThis.Response): ReadableStream<Uint8Array> {
  if (!res.body) throw new Error('Mantle returned an empty stream');
  return res.body as ReadableStream<Uint8Array>;
}

/** Record a streamed text chunk in Redis. Failures are logged inside the cache layer, never thrown. */
function cacheChunk(requestId: string, text: string): void {
  void cacheStreamResponse(requestId, text);
}

// ── Anthropic format ──────────────────────────────────────────────────────────

/** Non-streaming Anthropic Messages request. */
export async function invokeModel(body: JsonObject): Promise<JsonObject> {
  if (IS_NATIVE_ANTHROPIC_MODEL) {
    const res = await postMantle('/anthropic/v1/messages', anthropicHeaders(), { ...body, model: STATIC_MODEL_ID });
    const json = (await res.json()) as JsonObject;
    logPromptCacheUsage(logger, 'mantle-anthropic', STATIC_MODEL_ID, json['usage']);
    return json;
  }

  const res = await postMantle('/v1/chat/completions', openaiHeaders(), anthropicToOpenAIRequest(body, STATIC_MODEL_ID));
  const completion = (await res.json()) as OpenAICompletion;
  logPromptCacheUsage(logger, 'mantle-openai', STATIC_MODEL_ID, completion.usage);
  return openAIResponseToAnthropic(completion, STATIC_MODEL_ID, toAnthropicInputUsage);
}

/**
 * Streaming Anthropic Messages request. Native Claude streams are passed through byte for
 * byte; other models are re-encoded from OpenAI chunks. Text deltas are mirrored to Redis
 * and to `onTextDelta` either way.
 */
export async function invokeModelStream(
  body: JsonObject,
  res: Response,
  onTextDelta?: (text: string) => void,
): Promise<string[]> {
  const requestId = generateRequestId();
  const onText = (text: string): void => {
    onTextDelta?.(text);
    cacheChunk(requestId, text);
  };
  let text: string[] = [];
  let stopReason = 'end_turn';
  let toolCount = 0;

  try {
    if (IS_NATIVE_ANTHROPIC_MODEL) {
      const upstream = await postMantle('/anthropic/v1/messages', anthropicHeaders(), {
        ...body,
        model: STATIC_MODEL_ID,
        stream: true,
      });
      beginSseResponse(res);
      await readSseStream(requireBody(upstream), {
        onRawChunk: (chunk) => res.write(chunk),
        onEvent: (event) => {
          const delta = anthropicDeltaText(event);
          if (!delta) return;
          text.push(delta);
          onText(delta);
        },
      });
      res.end();
    } else {
      const upstream = await postMantle('/v1/chat/completions', openaiHeaders(), {
        ...anthropicToOpenAIRequest(body, STATIC_MODEL_ID),
        stream: true,
      });
      beginSseResponse(res);
      const encoder = new AnthropicSseEncoder((chunk) => res.write(chunk), STATIC_MODEL_ID, onText);
      encoder.start();
      await readSseStream(requireBody(upstream), { onEvent: (event) => encoder.push(event) });
      const summary = encoder.finish();
      res.end();
      ({ text, stopReason, toolCount } = summary);
    }
  } finally {
    await clearStreamCache(requestId);
  }

  if (stopReason === 'end_turn') {
    playChatCompletionSoundAsync();
    await speakSummary(text.join(''), toolCount);
  }
  return text;
}

// ── OpenAI format ─────────────────────────────────────────────────────────────

/**
 * Prepare an OpenAI request for Mantle: pin the configured model, drop tools without a
 * function name, and omit `tools` entirely when none remain (Mantle rejects `tools: []`).
 */
function buildOpenAIPayload(body: JsonObject): JsonObject {
  const rawTools = Array.isArray(body['tools']) ? (body['tools'] as JsonObject[]) : [];
  const tools = rawTools.flatMap((tool) => {
    const fn = tool['function'] as JsonObject | undefined;
    if (!fn || typeof fn['name'] !== 'string' || !fn['name']) return [];
    return [
      {
        type: 'function',
        function: {
          name: fn['name'],
          ...(fn['description'] ? { description: fn['description'] } : {}),
          ...(fn['parameters'] ? { parameters: fn['parameters'] } : {}),
        },
      },
    ];
  });

  const payload: JsonObject = { ...body, model: STATIC_MODEL_ID };
  if (tools.length) payload['tools'] = tools;
  else delete payload['tools'];
  return payload;
}

/** Non-streaming OpenAI-format request. Upstream error bodies are not logged: they can echo prompts. */
export async function invokeModelOpenAI(body: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
  const res = await fetch(`${MANTLE_BASE_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: openaiHeaders(),
    body: JSON.stringify(buildOpenAIPayload(body)),
    signal,
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error('Mantle HTTP request failed'), { status: res.status });
  }
  const json = (await res.json()) as JsonObject;
  logPromptCacheUsage(logger, 'mantle-openai', STATIC_MODEL_ID, json['usage']);
  return json;
}

/** Streaming OpenAI-format request: Mantle's SSE bytes are passed through unchanged. */
export async function invokeModelStreamOpenAI(
  body: JsonObject,
  res: Response,
  onTextDelta?: (text: string) => void,
): Promise<string[]> {
  const requestId = generateRequestId();
  const text: string[] = [];
  let finishReason: string | undefined;

  try {
    const upstream = await postMantle('/v1/chat/completions', openaiHeaders(), {
      ...buildOpenAIPayload(body),
      stream: true,
    });
    beginSseResponse(res);
    await readSseStream(requireBody(upstream), {
      onRawChunk: (chunk) => res.write(chunk),
      onEvent: (event) => {
        const reason = (event as OpenAICompletion)?.choices?.[0]?.finish_reason;
        if (typeof reason === 'string') finishReason = reason;
        const delta = openAIDeltaText(event);
        if (!delta) return;
        text.push(delta);
        onTextDelta?.(delta);
        cacheChunk(requestId, delta);
      },
    });
    res.end();
  } finally {
    await clearStreamCache(requestId);
  }

  if (finishReason !== 'tool_calls') {
    playChatCompletionSoundAsync();
    await speakSummary(text.join(''));
  }
  return text;
}
