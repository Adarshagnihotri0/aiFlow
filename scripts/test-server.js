'use strict';

// HTTP-level tests: auth and execution traces, with the provider stubbed. Run after `npm run build`.
const assert = require('node:assert/strict');
const test = require('node:test');

process.env.PROXY_API_KEY = 'proxy-secret';
process.env.BEDROCK_MANTLE_API_KEY = 'unused';
process.env.TELEGRAM_FORWARD_ENABLED = 'false';
process.env.ENABLE_SOUND_NOTIFICATIONS = 'false';

const realFetch = global.fetch;
let upstream;
global.fetch = (url, init) => (String(url).startsWith('http://127.0.0.1') ? realFetch(url, init) : Promise.resolve(upstream(String(url), init)));

const app = require('../dist/server').default;
const { setTraceSink } = require('../dist/tracing');

async function serve(t) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const body = JSON.stringify({ max_tokens: 20, system: [{ type: 'text', text: 'sys' }], messages: [{ role: 'user', content: 'hi' }] });
const headers = { 'content-type': 'application/json', 'x-api-key': 'proxy-secret' };

test('model routes require PROXY_API_KEY; /health does not', async (t) => {
  upstream = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
  const url = await serve(t);
  assert.equal((await realFetch(`${url}/health`)).status, 200);
  const denied = await realFetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal(denied.status, 401);
  const bearer = await realFetch(`${url}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer proxy-secret' }, body,
  });
  assert.equal(bearer.status, 200);
});

test('each model request records one trace with timings and no prompt text', async (t) => {
  const rows = [];
  setTraceSink((row) => rows.push(row));
  t.after(() => setTraceSink(null));
  upstream = () => Response.json({ id: 'c1', choices: [{ finish_reason: 'stop', message: { content: 'Hello' } }] });
  const url = await serve(t);

  const res = await realFetch(`${url}/v1/messages`, { method: 'POST', headers, body });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).content[0].text, 'Hello');
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.route, 'anthropic');
  assert.equal(row.status, 'success');
  assert.equal(res.headers.get('x-trace-id'), row.trace_id);
  assert.ok(row.routing_ms !== null && row.adapter_ms !== null && row.total_ms >= row.adapter_ms);
  assert.ok(!JSON.stringify(row).includes('hi'), 'traces must not carry prompt text');
});

test('an upstream 429 reaches the client and the trace as an error', async (t) => {
  const rows = [];
  setTraceSink((row) => rows.push(row));
  t.after(() => setTraceSink(null));
  upstream = () => new Response('slow down', { status: 429 });
  const url = await serve(t);

  const res = await realFetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '2');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rows[0].route, 'openai');
  assert.equal(rows[0].status, 'error');
  assert.ok(rows[0].error_message, 'the failure is recorded');
});

test('no sink, no tracing', async (t) => {
  upstream = () => Response.json({ choices: [{ message: { content: 'ok' } }] });
  const url = await serve(t);
  const res = await realFetch(`${url}/v1/messages`, { method: 'POST', headers, body });
  assert.equal(res.headers.get('x-trace-id'), null);
});
