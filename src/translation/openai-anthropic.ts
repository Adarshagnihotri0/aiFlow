/**
 * Translation between the Anthropic Messages API and the OpenAI Chat Completions API.
 *
 * Every provider that only speaks the OpenAI protocol (Bedrock Mantle for non-Claude models,
 * Azure OpenAI, OpenRouter) uses this one module, so Anthropic clients such as Claude Code
 * see identical behaviour whichever upstream serves them.
 */

export type JsonObject = Record<string, unknown>;

// ── Wire types (only the fields read or written here) ─────────────────────────

export interface OpenAIToolCall {
  index?: number;
  id?: string;
  type?: 'function';
  function?: { name?: string; arguments?: string };
}

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  [key: string]: unknown;
}

export interface OpenAIChoice {
  message?: { content?: string | null; tool_calls?: OpenAIToolCall[] };
  delta?: { content?: string | null; tool_calls?: OpenAIToolCall[] };
  finish_reason?: string | null;
}

export interface OpenAICompletion {
  id?: string;
  created?: number;
  model?: string;
  choices?: OpenAIChoice[];
  usage?: OpenAIUsage;
}

interface AnthropicBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
}

interface AnthropicMessage {
  role?: string;
  content?: string | AnthropicBlock[];
}

interface AnthropicTool {
  name?: string;
  description?: string;
  input_schema?: unknown;
}

export type AnthropicStopReason = 'tool_use' | 'max_tokens' | 'end_turn';

export const DEFAULT_MAX_TOKENS = 4096;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── Small helpers ─────────────────────────────────────────────────────────────

export function toAnthropicStopReason(finishReason: string | null | undefined): AnthropicStopReason {
  if (finishReason === 'tool_calls') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  return 'end_turn';
}

/** Concatenate the text blocks of an Anthropic content value (string or block array). */
export function anthropicContentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as AnthropicBlock[])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return anthropicContentToText(content);
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/** Anthropic `tool_choice` → OpenAI `tool_choice`. */
function toOpenAIToolChoice(choice: unknown): unknown {
  if (!isObject(choice)) return undefined;
  switch (choice['type']) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return typeof choice['name'] === 'string' ? { type: 'function', function: { name: choice['name'] } } : undefined;
    default:
      return undefined;
  }
}

// ── Requests ──────────────────────────────────────────────────────────────────

/**
 * Anthropic Messages request → OpenAI Chat Completions request for `model`.
 *
 * Tool results become `tool` messages placed directly after the assistant turn that
 * requested them, before any accompanying user text: OpenAI rejects a conversation in
 * which anything else sits between a `tool_calls` message and its results.
 */
export function anthropicToOpenAIRequest(body: JsonObject, model: string): JsonObject {
  const messages: OpenAIMessage[] = [];
  const system = anthropicContentToText(body['system']);
  if (system) messages.push({ role: 'system', content: system });

  const inputMessages = Array.isArray(body['messages']) ? (body['messages'] as AnthropicMessage[]) : [];
  for (const message of inputMessages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (!Array.isArray(message.content)) {
      messages.push({ role: message.role, content: typeof message.content === 'string' ? message.content : '' });
      continue;
    }

    const text = anthropicContentToText(message.content);
    if (message.role === 'assistant') {
      const toolCalls: OpenAIToolCall[] = message.content
        .filter((block) => block?.type === 'tool_use')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        }));
      if (text || toolCalls.length) {
        messages.push({ role: 'assistant', content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      }
      continue;
    }

    for (const block of message.content) {
      if (block?.type !== 'tool_result') continue;
      messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: toolResultText(block.content) });
    }
    if (text) messages.push({ role: 'user', content: text });
  }

  // Tools without a name are dropped; empty optional fields are omitted (some upstreams reject them).
  const tools = Array.isArray(body['tools'])
    ? (body['tools'] as AnthropicTool[])
        .filter((tool) => typeof tool?.name === 'string' && tool.name)
        .map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            ...(tool.input_schema ? { parameters: tool.input_schema } : {}),
          },
        }))
    : [];
  const toolChoice = toOpenAIToolChoice(body['tool_choice']);

  return {
    model,
    messages,
    max_tokens: body['max_tokens'] ?? DEFAULT_MAX_TOKENS,
    ...(body['temperature'] !== undefined ? { temperature: body['temperature'] } : {}),
    ...(body['top_p'] !== undefined ? { top_p: body['top_p'] } : {}),
    ...(Array.isArray(body['stop_sequences']) ? { stop: body['stop_sequences'] } : {}),
    ...(tools.length ? { tools } : {}),
    ...(tools.length && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  };
}

// ── Responses ─────────────────────────────────────────────────────────────────

/** OpenAI tool-call arguments are a JSON string; a malformed one becomes `{}` rather than an error. */
function parseToolArguments(raw: string | undefined): unknown {
  try {
    return JSON.parse(raw || '{}') as unknown;
  } catch {
    return {};
  }
}

/**
 * Non-streaming OpenAI completion → Anthropic Messages response.
 * `inputUsage` maps the provider's usage object onto Anthropic's input-token fields.
 */
export function openAIResponseToAnthropic(
  completion: OpenAICompletion,
  model: string,
  inputUsage: (usage: unknown) => object,
): JsonObject {
  const choice = completion.choices?.[0];
  const message = choice?.message ?? {};
  const content: JsonObject[] = [];
  if (typeof message.content === 'string' && message.content) content.push({ type: 'text', text: message.content });
  for (const toolCall of message.tool_calls ?? []) {
    content.push({
      type: 'tool_use',
      id: toolCall.id,
      name: toolCall.function?.name,
      input: parseToolArguments(toolCall.function?.arguments),
    });
  }

  return {
    id: completion.id ?? `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model,
    stop_reason: toAnthropicStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: { ...inputUsage(completion.usage), output_tokens: completion.usage?.completion_tokens ?? 0 },
  };
}

/** Text of an OpenAI streaming chunk, if it carries any. */
export function openAIDeltaText(event: unknown): string | undefined {
  const delta = (event as OpenAICompletion)?.choices?.[0]?.delta?.content;
  return typeof delta === 'string' && delta ? delta : undefined;
}

/** Text of an Anthropic `content_block_delta` event, if it carries any. */
export function anthropicDeltaText(event: unknown): string | undefined {
  if (!isObject(event) || event['type'] !== 'content_block_delta') return undefined;
  const delta = event['delta'];
  if (!isObject(delta) || delta['type'] !== 'text_delta') return undefined;
  return typeof delta['text'] === 'string' && delta['text'] ? delta['text'] : undefined;
}

/** Joined text blocks of a non-streaming Anthropic response. */
export function anthropicResponseText(result: JsonObject): string {
  return anthropicContentToText(result['content']);
}

/** Message text of a non-streaming OpenAI response. */
export function openAIResponseText(result: JsonObject): string {
  const content = (result as OpenAICompletion).choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : '';
}

// ── Streaming: OpenAI chunks → Anthropic SSE events ───────────────────────────

export interface AnthropicStreamSummary {
  stopReason: AnthropicStopReason;
  toolCount: number;
  text: string[];
}

/**
 * Re-encodes an OpenAI chunk stream as the Anthropic SSE event sequence:
 * `message_start`, then a `content_block_start`/`delta`/`stop` group per text or tool block
 * (indices assigned in order of first appearance), then `message_delta` and `message_stop`.
 */
export class AnthropicSseEncoder {
  private readonly openBlocks: number[] = [];
  private readonly toolBlocks = new Map<number, number>();
  private readonly text: string[] = [];
  private nextBlockIndex = 0;
  private textBlockIndex: number | undefined;
  private finishReason: string | null | undefined;
  private outputTokens = 0;

  constructor(
    private readonly write: (chunk: string) => void,
    private readonly model: string,
    private readonly onText?: (text: string) => void,
  ) {}

  private emit(event: string, data: JsonObject): void {
    this.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  start(): void {
    this.emit('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model: this.model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    this.emit('ping', { type: 'ping' });
  }

  private openBlock(contentBlock: JsonObject): number {
    const index = this.nextBlockIndex++;
    this.openBlocks.push(index);
    this.emit('content_block_start', { type: 'content_block_start', index, content_block: contentBlock });
    return index;
  }

  /** Feed one decoded OpenAI streaming chunk. */
  push(event: unknown): void {
    const chunk = event as OpenAICompletion;
    const choice = chunk?.choices?.[0];
    const delta = choice?.delta;
    if (typeof choice?.finish_reason === 'string') this.finishReason = choice.finish_reason;
    if (typeof chunk?.usage?.completion_tokens === 'number') this.outputTokens = chunk.usage.completion_tokens;

    const text = delta?.content;
    if (typeof text === 'string' && text) {
      if (this.textBlockIndex === undefined) this.textBlockIndex = this.openBlock({ type: 'text', text: '' });
      this.text.push(text);
      this.onText?.(text);
      this.emit('content_block_delta', {
        type: 'content_block_delta',
        index: this.textBlockIndex,
        delta: { type: 'text_delta', text },
      });
    }

    for (const toolCall of delta?.tool_calls ?? []) {
      const toolIndex = Number(toolCall.index ?? 0);
      let blockIndex = this.toolBlocks.get(toolIndex);
      if (blockIndex === undefined) {
        blockIndex = this.openBlock({
          type: 'tool_use',
          id: toolCall.id || `toolu_${toolIndex}_${Date.now()}`,
          name: toolCall.function?.name || 'tool',
          input: {},
        });
        this.toolBlocks.set(toolIndex, blockIndex);
      }
      const partialJson = toolCall.function?.arguments;
      if (typeof partialJson === 'string' && partialJson) {
        this.emit('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: partialJson },
        });
      }
    }
  }

  /** Close every open block and end the message. */
  finish(): AnthropicStreamSummary {
    for (const index of this.openBlocks) {
      this.emit('content_block_stop', { type: 'content_block_stop', index });
    }
    const stopReason = toAnthropicStopReason(this.finishReason);
    this.emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: this.outputTokens },
    });
    this.emit('message_stop', { type: 'message_stop' });
    return { stopReason, toolCount: this.toolBlocks.size, text: this.text };
  }
}
