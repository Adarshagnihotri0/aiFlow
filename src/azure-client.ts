/**
 * Azure OpenAI provider. Requests go to one configured deployment; Anthropic requests are
 * translated with the shared translation layer. Throttling (429) and server errors are
 * retried with exponential backoff, honouring `Retry-After`.
 */

import type { Response } from 'express';
import { logger } from './utils/logger';
import { cacheStreamResponse, clearStreamCache, generateRequestId } from './utils/redis-cache';
import { playChatCompletionSoundAsync } from './utils/sound-notification';
import { speakSummary } from './utils/voice-summary';
import { logPromptCacheUsage, toAnthropicInputUsage } from './utils/prompt-cache-usage';
import { withAzurePromptCacheKey } from './utils/azure-prompt-cache';
import { beginSseResponse, readSseStream } from './utils/sse';
import {
  AnthropicSseEncoder,
  anthropicResponseText,
  anthropicToOpenAIRequest,
  openAIDeltaText,
  openAIResponseText,
  openAIResponseToAnthropic,
  type JsonObject,
  type OpenAICompletion,
} from './translation/openai-anthropic';

const AZURE_OPENAI_API_KEY = process.env.AZURE_OPENAI_API_KEY;
const AZURE_OPENAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT?.replace(/\/$/, '');
const AZURE_OPENAI_API_VERSION = process.env.AZURE_OPENAI_API_VERSION ?? '2024-02-15-preview';
const AZURE_MAX_RETRIES = Number(process.env.AZURE_MAX_RETRIES ?? '2');
const AZURE_RETRY_BASE_MS = Number(process.env.AZURE_RETRY_BASE_MS ?? '300');

if (!AZURE_OPENAI_API_KEY) logger.warn('AZURE_OPENAI_API_KEY is not set: Azure requests will fail with 401.');
if (!AZURE_OPENAI_ENDPOINT) logger.warn('AZURE_OPENAI_ENDPOINT is not set: Azure requests will fail.');

function deploymentName(): string {
  return process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-4.1-deployment';
}

function deploymentUrl(deployment: string): string {
  if (!AZURE_OPENAI_ENDPOINT) throw new Error('AZURE_OPENAI_ENDPOINT is not configured');
  return `${AZURE_OPENAI_ENDPOINT}/openai/deployments/${deployment}/chat/completions?api-version=${AZURE_OPENAI_API_VERSION}`;
}

function azureHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', 'api-key': AZURE_OPENAI_API_KEY ?? '' };
}

/**
 * Deployment-specific request fixes: reasoning ("-sol") deployments take `max_completion_tokens`
 * instead of `max_tokens`. Also attaches a stable prompt-cache key.
 */
function normalizeAzurePayload(body: JsonObject, deployment: string): JsonObject {
  let payload = body;
  if (deployment.toLowerCase().includes('-sol') && payload['max_tokens'] !== undefined) {
    const { max_tokens: maxCompletionTokens, ...rest } = payload;
    payload = { ...rest, max_completion_tokens: rest['max_completion_tokens'] ?? maxCompletionTokens };
  }
  return withAzurePromptCacheKey(payload, deployment);
}

// ── Retry ─────────────────────────────────────────────────────────────────────

async function readErrorBody(res: globalThis.Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '<unreadable error body>';
  }
}

function parseRetryAfterMs(retryAfter: string | null): number | undefined {
  if (!retryAfter) return undefined;
  const seconds = Number(retryAfter);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

function backoffMs(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs && retryAfterMs > 0) return retryAfterMs;
  return AZURE_RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 120);
}

async function postWithRetry(deployment: string, payload: JsonObject): Promise<globalThis.Response> {
  const init: RequestInit = { method: 'POST', headers: azureHeaders(), body: JSON.stringify(payload) };
  const url = deploymentUrl(deployment);

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, init);
    if (res.ok) return res;

    const errText = await readErrorBody(res);
    const retryable = res.status === 429 || res.status >= 500;
    logger.error('Azure error', { status: res.status, errText, attempt });
    if (!retryable || attempt >= AZURE_MAX_RETRIES) {
      throw Object.assign(new Error(`Azure error ${res.status}: ${errText}`), { status: res.status });
    }
    await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt, parseRetryAfterMs(res.headers.get('retry-after')))));
  }
}

function requireBody(res: globalThis.Response): ReadableStream<Uint8Array> {
  if (!res.body) throw new Error('Azure returned an empty stream');
  return res.body as ReadableStream<Uint8Array>;
}

function speakSummaryInBackground(text: string): void {
  if (text.trim()) void speakSummary(text);
}

// ── Anthropic format ──────────────────────────────────────────────────────────

/** Non-streaming Anthropic Messages request. */
export async function invokeModel(body: JsonObject): Promise<JsonObject> {
  const deployment = deploymentName();
  const payload = normalizeAzurePayload(anthropicToOpenAIRequest(body, deployment), deployment);
  const res = await postWithRetry(deployment, payload);
  const completion = (await res.json()) as OpenAICompletion;
  logPromptCacheUsage(logger, 'azure-openai', deployment, completion.usage);

  const result = openAIResponseToAnthropic(completion, deployment, toAnthropicInputUsage);
  playChatCompletionSoundAsync();
  speakSummaryInBackground(anthropicResponseText(result));
  return result;
}

/** Streaming Anthropic Messages request: Azure's OpenAI chunks are re-encoded as Anthropic SSE. */
export async function invokeModelStream(
  body: JsonObject,
  res: Response,
  onTextDelta?: (text: string) => void,
): Promise<string[]> {
  const deployment = deploymentName();
  const requestId = generateRequestId();
  const payload = normalizeAzurePayload({ ...anthropicToOpenAIRequest(body, deployment), stream: true }, deployment);

  try {
    const upstream = await postWithRetry(deployment, payload);
    beginSseResponse(res);
    const encoder = new AnthropicSseEncoder((chunk) => res.write(chunk), deployment, (text) => {
      onTextDelta?.(text);
      void cacheStreamResponse(requestId, text);
    });
    encoder.start();
    await readSseStream(requireBody(upstream), { onEvent: (event) => encoder.push(event) });
    const { text } = encoder.finish();
    res.end();
    playChatCompletionSoundAsync();
    return text;
  } finally {
    await clearStreamCache(requestId);
  }
}

// ── OpenAI format ─────────────────────────────────────────────────────────────

/** Non-streaming OpenAI-format request. */
export async function invokeModelOpenAI(body: JsonObject): Promise<JsonObject> {
  const deployment = deploymentName();
  const res = await postWithRetry(deployment, normalizeAzurePayload(body, deployment));
  const result = (await res.json()) as JsonObject;
  logPromptCacheUsage(logger, 'azure-openai', deployment, result['usage']);
  playChatCompletionSoundAsync();
  speakSummaryInBackground(openAIResponseText(result));
  return result;
}

/** Streaming OpenAI-format request: Azure's SSE bytes are passed through unchanged. */
export async function invokeModelStreamOpenAI(
  body: JsonObject,
  res: Response,
  onTextDelta?: (text: string) => void,
): Promise<string[]> {
  const deployment = deploymentName();
  const requestId = generateRequestId();
  const text: string[] = [];

  try {
    const upstream = await postWithRetry(deployment, normalizeAzurePayload({ ...body, stream: true }, deployment));
    beginSseResponse(res);
    await readSseStream(requireBody(upstream), {
      onRawChunk: (chunk) => res.write(chunk),
      onEvent: (event) => {
        const delta = openAIDeltaText(event);
        if (!delta) return;
        text.push(delta);
        onTextDelta?.(delta);
        void cacheStreamResponse(requestId, delta);
      },
    });
    res.end();
  } finally {
    await clearStreamCache(requestId);
  }

  playChatCompletionSoundAsync();
  speakSummaryInBackground(text.join(''));
  return text;
}
