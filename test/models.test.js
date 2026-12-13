const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { once } = require('node:events');
const express = require('express');
const fetch = require('node-fetch');
const { registerModelRoutes, lines } = require('../models');

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

const messages = [{ role: 'user', content: [
  { type: 'text', text: '你好' }, { type: 'image_url', image_url: { url: 'ignored' } },
  { type: 'text', text: '世界' },
] }];

async function bridge(t, handler, openAI = false) {
  const upstream = express();
  upstream.use(express.json(), handler);
  const base = await listen(t, upstream);
  const app = express();
  app.use(express.json());
  const mappings = [{ id: 'gemma4', model: 'gemma4:e4b', options: { temperature: 1, num_ctx: 8192 } }];
  registerModelRoutes(app, () => mappings, (req, res, next) => next(), {
    OLLAMA_BASE_URL: base + '/',
    OPENAI_BASE_URL: openAI ? base + '/v1/' : '',
    OPENAI_API_KEY: 'upstream',
    STRIP_THINK_TAGS: 'true',
  });
  const url = await listen(t, app);
  const chat = (params = {}) => fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer client' },
    body: JSON.stringify({ model: 'gemma4', messages, ...params }),
  });
  return { url, chat };
}

async function events(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const frames = (await response.text()).trim().split('\n\n');
  assert.equal(frames.pop(), 'data: [DONE]');
  return frames.map(frame => JSON.parse(frame.slice(6)));
}

test('Ollama receives text parts, existing strings and mapped options', async t => {
  let request;
  const { url, chat } = await bridge(t, (req, res) => {
    if (req.path === '/api/tags') return res.json({ models: [{ name: 'gemma4:e4b', size: 12 }] });
    request = req;
    res.json({ message: { content: '<think>private</think>你好' }, done: true });
  });
  const response = await chat({
    messages: [{ role: 'system', content: '  keep\n' }, ...messages, { role: 'assistant', content: null }],
    temperature: 0, max_tokens: 20, stop: 'end',
  });
  assert.equal(request.path, '/api/chat');
  assert.equal(request.headers.authorization, undefined);
  assert.deepEqual(request.body, {
    model: 'gemma4:e4b', stream: false,
    messages: [{ role: 'system', content: '  keep\n' }, { role: 'user', content: '你好\n世界' },
      { role: 'assistant', content: ' ' }],
    options: { temperature: 0, num_predict: 20, num_ctx: 8192, stop: ['end'] },
  });
  const result = await response.json();
  assert.equal(result.model, 'gemma4');
  assert.equal(result.choices[0].message.content, '你好');
  const list = await (await fetch(url + '/bridge/ollama/models')).json();
  assert.deepEqual(list.models, [{ name: 'gemma4:e4b', size: 12 }]);
});

test('NDJSON decodes UTF-8 split at every byte and a final line without newline', async () => {
  const bytes = Buffer.from('{"text":"你好👋"}\r\n\n{"done":true}');
  const stream = Readable.from([...bytes].map(b => Buffer.from([b])), { objectMode: false });
  const result = [];
  for await (const line of lines(stream)) result.push(JSON.parse(line));
  assert.deepEqual(result, [{ text: '你好👋' }, { done: true }]);
});

test('Ollama SSE keeps adjacent tokens, split tags, final text and finish reason', async t => {
  let body;
  const { chat } = await bridge(t, (req, res) => {
    body = req.body;
    res.end(['你<th', 'ink>secret', '</thi', 'nk>好', '👋'].map((content, i) =>
      JSON.stringify({ message: { content }, done: i === 4, done_reason: 'length' })).join('\n'));
  });
  const frames = await events(await chat({ stream: true, model: 'unmapped' }));
  assert.equal(body.messages[0].content, '你好\n世界');
  assert.equal(body.model, 'unmapped');
  assert.equal(body.stream, true);
  assert.equal(frames[0].choices[0].delta.role, 'assistant');
  assert.equal(frames.map(f => f.choices[0].delta.content).join(''), '你好👋');
  assert.equal(frames.at(-1).choices[0].finish_reason, 'length');
  assert.ok(frames.every(f => f.model === 'unmapped' && f.id === frames[0].id));
});

test('upstream errors before any content are HTTP errors in both modes', async t => {
  const { chat } = await bridge(t, (req, res) => {
    res.status(req.body.model === 'missing' ? 404 : 200).json({ error: 'missing model' });
  });
  for (const stream of [false, true]) {
    for (const model of ['missing', 'gemma4']) {
      const response = await chat({ stream, model });
      assert.equal(response.status, model === 'missing' ? 404 : 502);
      assert.equal((await response.json()).error.message, 'missing model');
    }
  }
  assert.equal((await chat({ messages: [] })).status, 400);
});

test('empty, malformed and interrupted Ollama streams cannot silently succeed', async t => {
  const { chat } = await bridge(t, (req, res) => {
    if (req.body.model === 'empty') return res.end();
    if (req.body.model === 'broken') return res.end('{invalid');
    res.write('{"message":{"content":"partial"}}\n');
    if (req.body.model === 'error') res.write('{"error":"failed"}\n');
    res.end();
  });
  for (const model of ['empty', 'broken']) assert.equal((await chat({ stream: true, model })).status, 502);
  for (const model of ['error', 'truncated']) {
    const frames = await events(await chat({ stream: true, model }));
    assert.match(frames.at(-1).error.message, /failed|ended before done/);
  }
});

test('Ollama returning only reasoning is reported instead of an empty success', async t => {
  const { chat } = await bridge(t, (req, res) => {
    res.json({ message: { content: '<think>hidden</think>' }, done: true });
  });
  for (const stream of [false, true]) {
    const response = await chat({ stream });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error.message, /no visible content/);
  }
});

test('OpenAI-compatible upstream uses its own key, paths and multipart format', async t => {
  const requests = [];
  const { url, chat } = await bridge(t, (req, res) => {
    requests.push(req);
    if (req.path === '/v1/models') return res.json({ data: [{ id: 'gemma4:e4b' }] });
    if (req.body.stream) {
      return res.end(': ping\r\n\r\ndata: {"choices":[{"delta":{"content":"Hi"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    }
    res.json({ choices: [{ message: { content: 'Hi' } }] });
  }, true);
  const list = await (await fetch(url + '/bridge/ollama/models')).json();
  assert.deepEqual(list.models, [{ name: 'gemma4:e4b' }]);
  assert.equal((await (await chat()).json()).choices[0].message.content, 'Hi');
  const [frame] = await events(await chat({ stream: true }));
  assert.equal(frame.model, 'gemma4');
  assert.equal(frame.choices[0].delta.content, 'Hi');
  assert.ok(requests.every(req => req.headers.authorization === 'Bearer upstream'));
  for (const req of requests.slice(1)) {
    assert.equal(req.path, '/v1/chat/completions');
    assert.equal(req.body.model, 'gemma4:e4b');
    assert.deepEqual(req.body.messages, messages);
  }
});
