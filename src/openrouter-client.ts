/**
 * OpenRouter provider. OpenRouter speaks the OpenAI Chat Completions protocol; Anthropic
 * requests are translated with the shared translation layer.
 */

import type { Response } from 'express';
import { playChatCompletionSoundAsync } from './utils/sound-notification';
import { logger } from './utils/logger';
import { logPromptCacheUsage, toAnthropicInputUsage } from './utils/prompt-cache-usage';
import { beginSseResponse, readSseStream } from './utils/sse';
import {
  AnthropicSseEncoder,
  DEFAULT_MAX_TOKENS,
  anthropicToOpenAIRequest,
  openAIDeltaText,
  openAIResponseToAnthropic,
  type JsonObject,
  type OpenAICompletion,
} from './translation/openai-anthropic';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_MODEL = 'deepseek/deepseek-v4-flash-0731';

const MODEL_MAPPINGS: Record<string, string> = {
  'deepseek-v4-flash': DEFAULT_MODEL,
  'deepseek-v4': DEFAULT_MODEL,
  deepseek: DEFAULT_MODEL,
  'fable-5': 'anthropic/claude-fable-5',
  fable: 'anthropic/claude-fable-5',
  'claude-fable-5': 'anthropic/claude-fable-5',
  'claude-fable': 'anthropic/claude-fable-5',
  'qwen-3.8-max': 'qwen/qwen3.8-max',
  'qwen-max': 'qwen/qwen3.8-max',
  'qwen3.8-max': 'qwen/qwen3.8-max',
  qwen: 'qwen/qwen3.8-max',
};

/** True when the requested model should be served by OpenRouter. */
export function shouldUseOpenRouter(model: string | undefined): boolean {
  if (!model) return false;
  const lowerModel = model.toLowerCase();
  return (
    lowerModel.includes('deepseek') ||
    lowerModel.includes('fable') ||
    lowerModel.includes('qwen') ||
    lowerModel in MODEL_MAPPINGS
  );
}

/** Resolve an alias ("deepseek", "fable-5") or a full "vendor/model" id to an OpenRouter model id. */
export function getOpenRouterModel(requestedModel: string | undefined): string {
  if (!requestedModel) return DEFAULT_MODEL;
  const lowerModel = requestedModel.toLowerCase();
  if (lowerModel in MODEL_MAPPINGS) return MODEL_MAPPINGS[lowerModel];
  if (requestedModel.includes('/')) return requestedModel;
  return DEFAULT_MODEL;
}

function openRouterHeaders(): Record<string, string> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured');
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    // Attribution headers shown in the OpenRouter dashboard.
    'HTTP-Referer': process.env.OPENROUTER_REFERER ?? 'https://github.com/Adarshagnihotri0/aiFlow',
    'X-Title': process.env.OPENROUTER_TITLE ?? 'aiFlow',
  };
}

async function postChatCompletion(requestBody: JsonObject): Promise<globalThis.Response> {
  const response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: openRouterHeaders(),
    body: JSON.stringify(requestBody),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`OpenRouter API error ${response.status}: ${await response.text()}`), {
      status: response.status,
    });
  }
  return response;
}

/** OpenAI-format request: every client field (tools, tool_choice, ...) passes through; the model alias is resolved. */
function openAIRequest(body: JsonObject, stream: boolean): JsonObject {
  return {
    ...body,
    model: getOpenRouterModel(body['model'] as string | undefined),
    max_tokens: body['max_tokens'] ?? DEFAULT_MAX_TOKENS,
    stream,
  };
}

async function completeOpenAI(requestBody: JsonObject): Promise<OpenAICompletion> {
  const model = requestBody['model'] as string;
  logger.info('openrouter request', { model, stream: false });
  const response = await postChatCompletion(requestBody);
  const completion = (await response.json()) as OpenAICompletion;
  logPromptCacheUsage(logger, 'openrouter', model, completion.usage);
  playChatCompletionSoundAsync();
  return completion;
}

// ── OpenAI format ─────────────────────────────────────────────────────────────

/** Non-streaming OpenAI-format completion. */
export async function invokeOpenRouter(body: JsonObject): Promise<JsonObject> {
  const completion = await completeOpenAI(openAIRequest(body, false));
  return {
    id: completion.id,
    object: 'chat.completion',
    created: completion.created,
    model: completion.model,
    choices: completion.choices,
    usage: completion.usage,
  };
}

/** Streaming OpenAI-format completion: OpenRouter's SSE bytes are relayed to the client unchanged. */
export async function invokeOpenRouterStream(
  body: JsonObject,
  res: Response,
  onTextDelta?: (text: string) => void,
): Promise<string[]> {
  const requestBody = openAIRequest(body, true);
  logger.info('openrouter request', { model: requestBody['model'], stream: true });
  const response = await postChatCompletion(requestBody);
  if (!response.body) throw new Error('OpenRouter response body is empty');

  beginSseResponse(res);
  const text: string[] = [];
  await readSseStream(response.body as ReadableStream<Uint8Array>, {
    onRawChunk: (chunk) => res.write(chunk),
    onEvent: (event) => {
      const delta = openAIDeltaText(event);
      if (!delta) return;
      text.push(delta);
      onTextDelta?.(delta);
    },
  });
  res.end();
  playChatCompletionSoundAsync();
  return text;
}

// ── Anthropic format ──────────────────────────────────────────────────────────

/** Non-streaming Anthropic Messages request served by OpenRouter. */
export async function invokeOpenRouterAnthropic(body: JsonObject): Promise<JsonObject> {
  const model = getOpenRouterModel(body['model'] as string | undefined);
  const completion = await completeOpenAI(anthropicToOpenAIRequest(body, model));
  return openAIResponseToAnthropic(completion, model, toAnthropicInputUsage);
}

/** Streaming Anthropic Messages request: OpenAI chunks are re-encoded as Anthropic SSE events. */
export async function invokeOpenRouterAnthropicStream(
  body: JsonObject,
  res: Response,
  onTextDelta?: (text: string) => void,
): Promise<string[]> {
  const model = getOpenRouterModel(body['model'] as string | undefined);
  const requestBody = { ...anthropicToOpenAIRequest(body, model), stream: true };
  logger.info('openrouter request', { model, stream: true });
  const response = await postChatCompletion(requestBody);
  if (!response.body) throw new Error('OpenRouter response body is empty');

  beginSseResponse(res);
  const encoder = new AnthropicSseEncoder((chunk) => res.write(chunk), model, onTextDelta);
  encoder.start();
  await readSseStream(response.body as ReadableStream<Uint8Array>, { onEvent: (event) => encoder.push(event) });
  const summary = encoder.finish();
  res.end();
  playChatCompletionSoundAsync();
  return summary.text;
}
