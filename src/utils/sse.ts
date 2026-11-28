/**
 * Server-sent events helpers shared by every streaming provider.
 *
 * Upstreams send `data: <json>` events separated by blank lines. Network chunks split
 * events at arbitrary byte offsets, so parsing keeps the unfinished tail in a buffer.
 */

/**
 * Parse every complete event in `buffer`, calling `onEvent` with its decoded JSON.
 * Returns the trailing partial event for the caller to prepend to the next chunk.
 * `[DONE]` sentinels and malformed events are skipped, never thrown.
 */
export function parseSseEvents(buffer: string, onEvent: (event: unknown) => void): string {
  const blocks = buffer.split('\n\n');
  const remainder = blocks.pop() ?? '';
  for (const block of blocks) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
    if (!dataLine) continue;
    const data = dataLine.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    onEvent(event);
  }
  return remainder;
}

export interface ReadSseOptions {
  /** Called with each decoded text chunk before parsing, e.g. to pass bytes through unchanged. */
  onRawChunk?: (chunk: string) => void;
  /** Called with every complete JSON event. */
  onEvent: (event: unknown) => void;
}

/** Read an SSE response body to the end. */
export async function readSseStream(body: ReadableStream<Uint8Array>, options: ReadSseOptions): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const chunk = (await reader.read()) as { done: boolean; value?: Uint8Array };
    if (chunk.done) break;
    const text = decoder.decode(chunk.value, { stream: true });
    options.onRawChunk?.(text);
    buffer = parseSseEvents(buffer + text, options.onEvent);
  }
  const tail = decoder.decode();
  if (tail) options.onRawChunk?.(tail);
  // Whatever is left is a final event that arrived without its trailing blank line.
  parseSseEvents(buffer + tail + '\n\n', options.onEvent);
}

/** Set the response headers for an SSE stream. */
export function beginSseResponse(res: { setHeader(name: string, value: string): unknown }): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
}
