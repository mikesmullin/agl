import { readFile } from 'fs/promises';
import { debug } from './debug.mjs';

// ---------------------------------------------------------------------------
// aigw — the gateway agl talks to.
//
// Learn more: https://github.com/mikesmullin/aigw
//
// Provider routing, the model catalog and API keys all live in aigw now. agl
// is a thin client: every request is an OpenAI-shaped POST to the gateway.
//
//   AIGW      destination — host:port or full URL   (default: localhost:1234)
//   AIGW_KEY  bearer token                          (default: none)
//
// A schemeless AIGW becomes https:// (the gateway redirects plain HTTP to TLS
// when a cert is configured). Hostname verification is skipped for https so a
// `localhost` destination works against a cert that names an IP or hostname;
// the chain is still verified against the system trust store (or `ca_file`).
// ---------------------------------------------------------------------------

const DEFAULT_AIGW = 'localhost:1234';

export function aigwUrl() {
  const raw = String(process.env.AIGW || '').trim() || DEFAULT_AIGW;
  let s = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  return s.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

export function aigwKey() {
  return String(process.env.AIGW_KEY || '').trim();
}

const _caCache = new Map();

async function loadCa(caFile) {
  if (!caFile) return null;
  if (_caCache.has(caFile)) return _caCache.get(caFile);
  let ca = null;
  try {
    ca = await readFile(caFile, 'utf8');
  } catch {
    ca = null;
  }
  _caCache.set(caFile, ca);
  return ca;
}

async function aigwFetch(uri, body, { signal, base_url, api_key, ca_file } = {}) {
  const base = String(base_url || '').trim() || aigwUrl();
  const key = api_key != null ? String(api_key) : aigwKey();
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const opts = { method: 'POST', headers, signal, body: JSON.stringify(body) };
  if (base.startsWith('https://')) {
    const tls = { checkServerIdentity: () => undefined };
    const ca = await loadCa(ca_file);
    if (ca) tls.ca = ca;
    opts.tls = tls;
  }
  debug('aigw fetch.', {
    uri,
    base,
    body: body?.messages ? `[${body.messages.length} msgs]` : undefined,
  });
  try {
    return await fetch(`${base}${uri}`, opts);
  } catch (err) {
    const cause = err?.cause ? ` (${String(err.cause).slice(0, 200)})` : '';
    throw new Error(
      `Unable to reach aigw at ${base}${uri}: ${err?.message || err}${cause}. ` +
        `Set AIGW=host:port (default ${DEFAULT_AIGW}).`,
    );
  }
}

async function aigwRequest(uri, body, opts) {
  const response = await aigwFetch(uri, body, opts);
  if (response.ok) return response;
  const errorBody = await response.text();
  debug('aigw error.', { status: response.status, statusText: response.statusText, body: errorBody });
  let detail = '';
  try {
    const parsed = JSON.parse(errorBody);
    const code = parsed?.error?.code ?? parsed?.code;
    const message = parsed?.error?.message ?? parsed?.message;
    if (code || message) {
      detail = ` (${[code, message].filter(Boolean).join(': ')}`.slice(0, 300) + ')';
    }
  } catch {
    if (errorBody) detail = ` (${errorBody.slice(0, 200)})`;
  }
  const err = new Error(`aigw request error: ${response.status} ${response.statusText}${detail}`);
  err.status = response.status;
  err.body = errorBody;
  throw err;
}

// ---------------------------------------------------------------------------
// inference — chat completions, blocking and streamed (SSE assembled here).
// ---------------------------------------------------------------------------

export async function inference({
  model,
  messages,
  tools,
  tool_choice,
  max_tokens,
  temperature,
  top_p,
  chat_template_kwargs,
  reasoning_effort,
  stream = false,
  on_delta,
  signal,
  base_url,
  api_key,
  ca_file,
} = {}) {
  const body = { model, messages, stream: Boolean(stream) };
  if (tools?.length) body.tools = tools;
  if (tool_choice !== undefined) body.tool_choice = tool_choice;
  if (max_tokens != null) body.max_tokens = max_tokens;
  if (temperature != null) body.temperature = temperature;
  else body.temperature = 1.0;
  if (top_p != null) body.top_p = top_p;
  else body.top_p = 0.95;
  if (chat_template_kwargs && typeof chat_template_kwargs === 'object') {
    body.chat_template_kwargs = chat_template_kwargs;
  }
  if (reasoning_effort) body.reasoning_effort = reasoning_effort;

  const reqOpts = { signal, base_url, api_key, ca_file };

  if (!stream) {
    const response = await aigwRequest('/v1/chat/completions', body, reqOpts);
    return await response.json();
  }

  body.stream_options = { include_usage: true };
  const response = await aigwRequest('/v1/chat/completions', body, reqOpts);
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  const message = { role: 'assistant', content: '' };
  const toolCalls = [];
  let finish_reason = null;
  let usage = null;
  let reasoning = '';
  let buf = '';
  const onAbort = () => {
    try {
      reader.cancel('aborted');
    } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const handleLine = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish_reason = choice.finish_reason;
    const delta = choice.delta || {};
    const rdelta =
      delta.reasoning_content ?? delta.reasoning ?? delta.reasoning_text ?? delta.thinking;
    if (typeof rdelta === 'string' && rdelta) {
      reasoning += rdelta;
      if (on_delta) {
        try {
          on_delta(rdelta, { channel: 'reasoning' });
        } catch (err) {
          debug('on_delta reasoning error.', err);
        }
      }
    }
    if (delta.content) {
      message.content += delta.content;
      if (on_delta) {
        try {
          on_delta(delta.content, { channel: 'content' });
        } catch (err) {
          debug('on_delta error.', err);
        }
      }
    }
    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        const i = tc.index ?? 0;
        if (!toolCalls[i]) {
          toolCalls[i] = { id: tc.id || `call_${i}`, type: 'function', function: { name: '', arguments: '' } };
        }
        if (tc.id) toolCalls[i].id = tc.id;
        if (tc.function?.name) toolCalls[i].function.name += tc.function.name;
        if (tc.function?.arguments) toolCalls[i].function.arguments += tc.function.arguments;
      }
    }
  };
  try {
    while (true) {
      if (signal?.aborted) {
        const e = new Error(typeof signal.reason === 'string' ? signal.reason : 'user stop');
        e.name = 'AbortError';
        e.aborted = true;
        e.userAbort = true;
        throw e;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, idx).trim());
        buf = buf.slice(idx + 1);
      }
    }
    if (buf.trim()) handleLine(buf.trim());
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  const assembled = toolCalls.filter(Boolean);
  if (assembled.length) message.tool_calls = assembled;
  if (reasoning) message.reasoning_content = reasoning;
  return {
    choices: [{ message, finish_reason: finish_reason || (assembled.length ? 'tool_calls' : 'stop') }],
    usage,
  };
}

// ---------------------------------------------------------------------------
// decisions — the System One endpoint (agent.switch()).
// ---------------------------------------------------------------------------

export async function decisions({
  model,
  state,
  questions,
  files,
  signal,
  base_url,
  api_key,
  ca_file,
} = {}) {
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
    throw new Error('decisions: `questions` must be an object of question id → question');
  }
  if (Object.keys(questions).length === 0) {
    const err = new Error(
      'decisions: `questions` is empty — an empty question set ends a run, it is not a request',
    );
    err.code = 'EMPTY_QUESTIONS';
    throw err;
  }
  const body = { state: state ?? null, questions };
  if (model) body.model = model;
  if (files?.length) body.files = files;
  const response = await aigwRequest('/v1/systemone', body, { signal, base_url, api_key, ca_file });
  return await response.json();
}