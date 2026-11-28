'use strict';

// Protocol translation and streaming tests. Run after `npm run build`.
const assert = require('node:assert/strict');
const test = require('node:test');

const {
  AnthropicSseEncoder,
  anthropicToOpenAIRequest,
  openAIResponseToAnthropic,
  toAnthropicStopReason,
} = require('../dist/translation/openai-anthropic');
const { parseSseEvents, readSseStream } = require('../dist/utils/sse');

const noUsage = () => ({});

function streamOf(...chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function fakeResponse() {
  const writes = [];
  return {
    writes,
    headers: {},
    ended: false,
    setHeader(name, value) { this.headers[name] = value; },
    write(chunk) { writes.push(chunk); return true; },
    end() { this.ended = true; },
  };
}

function anthropicEvents(writes) {
  return writes.join('').split('\n\n').filter(Boolean).map((block) => {
    const [eventLine, dataLine] = block.split('\n');
    return { event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) };
  });
}

test('SSE parser keeps partial events, skips [DONE] and malformed events', () => {
  const seen = [];
  let rest = parseSseEvents('data: {"a":1}\n\ndata: {"b"', (e) => seen.push(e));
  assert.deepEqual(seen, [{ a: 1 }]);
  rest = parseSseEvents(rest + ':2}\n\ndata: [DONE]\n\ndata: not-json\n\n', (e) => seen.push(e));
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }]);
  assert.equal(rest, '');
});

test('SSE reader handles events split across network chunks and a missing final blank line', async () => {
  const seen = [];
  const raw = [];
  await readSseStream(streamOf('data: {"n":', '1}\n\nda', 'ta: {"n":2}'), {
    onRawChunk: (c) => raw.push(c),
    onEvent: (e) => seen.push(e.n),
  });
  assert.deepEqual(seen, [1, 2]);
  assert.equal(raw.join(''), 'data: {"n":1}\n\ndata: {"n":2}');
});

test('Anthropic request: system blocks become text, tool results precede user text', () => {
  const request = anthropicToOpenAIRequest({
    system: [{ type: 'text', text: 'Be brief.' }],
    messages: [
      { role: 'user', content: 'List files' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'ls', input: { path: '.' } }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a.txt' }] },
          { type: 'text', text: 'Now read it' },
        ],
      },
    ],
    tools: [{ name: 'ls', description: 'List', input_schema: { type: 'object' } }, { description: 'nameless' }],
    tool_choice: { type: 'any' },
  }, 'model-x');

  assert.equal(request.model, 'model-x');
  assert.equal(request.max_tokens, 4096);
  assert.deepEqual(request.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user']);
  assert.equal(request.messages[0].content, 'Be brief.');
  assert.deepEqual(request.messages[2].tool_calls[0].function, { name: 'ls', arguments: '{"path":"."}' });
  assert.equal(request.messages[3].tool_call_id, 't1');
  assert.equal(request.messages[3].content, 'a.txt');
  assert.equal(request.tools.length, 1, 'tools without a name are dropped');
  assert.equal(request.tool_choice, 'required');
});

test('OpenAI response: tool calls parsed, malformed arguments become {}', () => {
  const message = openAIResponseToAnthropic({
    id: 'c1',
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        content: 'Checking',
        tool_calls: [
          { id: 'a', function: { name: 'ls', arguments: '{"path":"/"}' } },
          { id: 'b', function: { name: 'cat', arguments: '{oops' } },
        ],
      },
    }],
    usage: { completion_tokens: 7 },
  }, 'model-x', noUsage);

  assert.equal(message.stop_reason, 'tool_use');
  assert.equal(message.usage.output_tokens, 7);
  assert.deepEqual(message.content, [
    { type: 'text', text: 'Checking' },
    { type: 'tool_use', id: 'a', name: 'ls', input: { path: '/' } },
    { type: 'tool_use', id: 'b', name: 'cat', input: {} },
  ]);
  assert.equal(toAnthropicStopReason('length'), 'max_tokens');
  assert.equal(toAnthropicStopReason(null), 'end_turn');
});

test('Stream encoder: block indices follow first appearance and every block is closed', () => {
  const writes = [];
  const text = [];
  const encoder = new AnthropicSseEncoder((c) => writes.push(c), 'model-x', (t) => text.push(t));
  encoder.start();
  encoder.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'ls', arguments: '{"pa' } }] } }] });
  encoder.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] } }] });
  encoder.push({ choices: [{ delta: { content: 'done' }, finish_reason: 'tool_calls' }], usage: { completion_tokens: 3 } });
  const summary = encoder.finish();

  const events = anthropicEvents(writes);
  const starts = events.filter((e) => e.event === 'content_block_start');
  assert.deepEqual(starts.map((e) => [e.data.index, e.data.content_block.type]), [[0, 'tool_use'], [1, 'text']]);
  assert.deepEqual(events.filter((e) => e.event === 'content_block_stop').map((e) => e.data.index), [0, 1]);
  const partial = events.filter((e) => e.data.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
  assert.deepEqual(JSON.parse(partial), { path: '.' });
  assert.equal(events.at(-2).data.delta.stop_reason, 'tool_use');
  assert.equal(events.at(-2).data.usage.output_tokens, 3);
  assert.equal(events.at(-1).event, 'message_stop');
  assert.deepEqual(summary, { stopReason: 'tool_use', toolCount: 1, text: ['done'] });
  assert.deepEqual(text, ['done']);
});

test('OpenRouter: OpenAI streams are relayed to the client and tools reach the upstream', async (t) => {
  process.env.OPENROUTER_API_KEY = 'fixture';
  const requests = [];
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.stream) {
      return new Response(streamOf('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n', 'data: [DONE]\n\n'), { status: 200 });
    }
    return Response.json({ id: 'r1', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'x', function: { name: 'ls', arguments: '{}' } }] } }], usage: {} });
  };
  const { invokeOpenRouterStream, invokeOpenRouterAnthropic } = require('../dist/openrouter-client');

  const res = fakeResponse();
  const text = await invokeOpenRouterStream({ model: 'deepseek', messages: [{ role: 'user', content: 'hi' }] }, res);
  assert.deepEqual(text, ['Hi']);
  assert.match(res.writes.join(''), /"content":"Hi"/, 'chunks are forwarded to the client');
  assert.ok(res.ended);
  assert.equal(res.headers['Content-Type'], 'text/event-stream');
  assert.equal(requests[0].model, 'deepseek/deepseek-v4-flash-0731');

  const message = await invokeOpenRouterAnthropic({
    model: 'qwen',
    messages: [{ role: 'user', content: 'list' }],
    tools: [{ name: 'ls', input_schema: { type: 'object' } }],
  });
  assert.equal(requests[1].tools[0].function.name, 'ls', 'tools are sent upstream');
  assert.equal(message.stop_reason, 'tool_use');
  assert.equal(message.content[0].name, 'ls');
});
