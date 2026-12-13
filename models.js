const { randomUUID } = require('node:crypto');
const fetch = require('node-fetch');

function toOllamaMessage({ role, content }) {
  if (Array.isArray(content)) {
    // TRAE sends multipart content even for text-only prompts.
    content = content.filter(p => p?.type === 'text' && typeof p.text === 'string')
      .map(p => p.text).join('\n');
  }
  return { role, content: typeof content === 'string' && content.length ? content : ' ' };
}

function toOllamaChatPayload(body, mapping) {
  const { temperature, top_p, max_tokens, stop } = body;
  const options = { ...mapping?.options };
  if (temperature != null) options.temperature = temperature;
  if (top_p != null) options.top_p = top_p;
  if (typeof max_tokens === 'number') options.num_predict = max_tokens;
  if (stop != null) options.stop = typeof stop === 'string' ? [stop] : stop;
  return {
    model: mapping?.model || body.model,
    messages: body.messages.map(toOllamaMessage),
    stream: Boolean(body.stream),
    options,
  };
}

// Keep only an unfinished line between reads. setEncoding preserves split UTF-8 characters.
async function* lines(stream) {
  let pending = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const parts = (pending + chunk).split('\n');
    pending = parts.pop();
    for (const line of parts) if (line.trim()) yield line.trim();
  }
  if (pending.trim()) yield pending.trim();
}

function checkError(data) {
  if (data?.error) throw new Error(data.error.message || String(data.error));
}

async function* ollamaChunks(stream, meta, stripThink) {
  const filter = stripThink ? createThinkFilter() : text => text;
  const chunk = (delta, finish_reason = null) => ({
    ...meta, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
  });
  let started = false;
  for await (const line of lines(stream)) {
    const data = JSON.parse(line);
    checkError(data);
    if (!data.message && !data.done) throw new Error('Invalid Ollama chat response');
    const content = filter(data.message?.content || '', data.done);
    if (content) {
      if (!started) yield chunk({ role: 'assistant', content: '' });
      started = true;
      yield chunk({ content });
    }
    if (data.done) {
      if (!started) throw new Error('Ollama returned no visible content');
      yield chunk({}, data.done_reason || 'stop');
      return;
    }
  }
  throw new Error('Ollama stream ended before done');
}

async function* openAIChunks(stream, model, stripThink) {
  const filters = new Map();
  for await (const line of lines(stream)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return;
    const data = JSON.parse(payload);
    checkError(data);
    if (!Array.isArray(data.choices)) throw new Error('Invalid OpenAI stream');
    if (stripThink) {
      for (const { index, delta, finish_reason } of data.choices) {
        if (!delta) continue;
        if (!filters.has(index)) filters.set(index, createThinkFilter());
        const text = filters.get(index)(delta.content || '', Boolean(finish_reason));
        if (text || delta.content) delta.content = text;
      }
    }
    yield { ...data, model };
  }
  throw new Error('OpenAI stream ended before [DONE]');
}

// A think tag may itself span several tokens. Never buffer the whole reasoning block.
function createThinkFilter() {
  let pending = '';
  let hidden = false;
  return (text, final) => {
    pending += text;
    let result = '';
    while (pending) {
      const tag = hidden ? '</think>' : '<think>';
      const index = pending.indexOf(tag);
      if (index < 0) {
        let keep = final ? 0 : Math.min(tag.length - 1, pending.length);
        while (keep && !tag.startsWith(pending.slice(-keep))) keep--;
        if (!hidden) result += pending.slice(0, pending.length - keep);
        pending = pending.slice(pending.length - keep);
        break;
      }
      if (!hidden) result += pending.slice(0, index);
      pending = pending.slice(index + tag.length);
      hidden = !hidden;
    }
    return result;
  };
}

async function sendStream(res, chunks) {
  let started = false;
  for await (const chunk of chunks) {
    if (!started) {
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
      started = true;
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  }
  if (!started) throw new Error('Empty upstream stream');
  res.end('data: [DONE]\n\n');
}

async function request(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error' });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const message = data?.error?.message || data?.error || response.statusText;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return response;
}

function registerModelRoutes(app, readMappings, authMiddleware, env = process.env) {
  const openAI = Boolean(env.OPENAI_BASE_URL);
  const base = (env.OPENAI_BASE_URL || env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const stripThink = env.STRIP_THINK_TAGS?.toLowerCase() === 'true';
  const headers = { 'Content-Type': 'application/json' };
  if (openAI && env.OPENAI_API_KEY) headers.Authorization = 'Bearer ' + env.OPENAI_API_KEY;

  app.get('/bridge/ollama/models', async (req, res) => {
    try {
      const response = await request(base + (openAI ? '/models' : '/api/tags'), { headers });
      const data = await response.json();
      checkError(data);
      const models = openAI
        ? data.data.map(m => ({ name: m.id }))
        : data.models.map(({ name, size, modified_at }) => ({ name, size, modified_at }));
      res.json({ models });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message });
    }
  });

  app.get('/v1/models', authMiddleware, (req, res) => {
    const data = readMappings().map(m => ({
      id: m.id, object: 'model', owned_by: openAI ? 'openai-compatible' : 'ollama',
    }));
    res.json({ object: 'list', data });
  });

  app.post('/v1/chat/completions', authMiddleware, async (req, res) => {
    const body = req.body || {};
    if (!body.model || !Array.isArray(body.messages) || !body.messages.length ||
        body.messages.some(m => !m?.role)) {
      return res.status(400).json({ error: { message: 'model and messages are required', type: 'invalid_request_error' } });
    }
    const mapping = readMappings().find(m => m.id === body.model);
    const payload = openAI
      ? { ...body, model: mapping?.model || body.model }
      : toOllamaChatPayload(body, mapping);
    const meta = {
      id: 'chatcmpl-' + randomUUID().replace(/-/g, ''),
      created: Math.floor(Date.now() / 1000),
      model: body.model,
    };
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const response = await request(base + (openAI ? '/chat/completions' : '/api/chat'), {
        method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal,
      });
      if (body.stream) {
        const chunks = openAI
          ? openAIChunks(response.body, body.model, stripThink)
          : ollamaChunks(response.body, meta, stripThink);
        await sendStream(res, chunks);
        return;
      }

      const data = await response.json();
      checkError(data);
      if (openAI ? !data.choices?.length : typeof data.message?.content !== 'string') {
        throw new Error('Invalid upstream chat response');
      }
      const completion = openAI ? { ...data, model: body.model } : {
        ...meta, object: 'chat.completion',
        choices: [{
          index: 0, message: { role: 'assistant', content: data.message.content },
          finish_reason: data.done_reason || 'stop',
        }],
      };
      if (stripThink) {
        for (const { message } of completion.choices) {
          if (typeof message?.content === 'string') message.content = createThinkFilter()(message.content, true);
        }
      }
      if (!openAI && !completion.choices[0].message.content) throw new Error('Ollama returned no visible content');
      res.json(completion);
    } catch (error) {
      if (res.destroyed) return;
      const failure = { error: { message: error.message, type: 'upstream_error' } };
      if (!res.headersSent) return res.status(error.status || 502).json(failure);
      res.end('data: ' + JSON.stringify(failure) + '\n\ndata: [DONE]\n\n');
    }
  });
}

module.exports = { registerModelRoutes, lines };
