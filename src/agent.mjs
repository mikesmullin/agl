import { debug } from './lib/debug.mjs';
import { applyLocals } from './lib/mini-handlebars.mjs';
import * as generic from './providers/generic.mjs';
import { openaiErrorResponse } from './lib/openai-gateway.mjs';
import { runSwitch, pick, formatTrace, parseTrace } from './switch.mjs';
import {
  readUserDefaultModel,
  readUserEndpoints,
  readUserEndpointsSync,
  readUserProviders,
  readUserProvidersSync,
  readUserConfigSync,
  userConfigPath,
} from './lib/config.mjs';
const FALLBACK_DEFAULT_MODEL = 'local-server:default';
function _blankModel(model) {
  return model == null || String(model).trim() === '';
}
export async function resolveDefaultModel() {
  const fromFile = await readUserDefaultModel();
  if (fromFile) return fromFile;
  const baked = String(Agent.default?.model || FALLBACK_DEFAULT_MODEL).trim();
  return baked || FALLBACK_DEFAULT_MODEL;
}
export { userConfigPath };
const PROVIDERS = {
  generic,
};
const PROVIDER_ALIASES = {
  'local-server': 'generic',
  openai: 'generic',
  systemone: 'generic',
  meta: 'generic',
  muse: 'generic',
};
function resolveProviderId(name) {
  const n = String(name ?? '');
  return Object.prototype.hasOwnProperty.call(PROVIDER_ALIASES, n)
    ? PROVIDER_ALIASES[n]
    : n;
}
function providerModule(name) {
  return PROVIDERS[resolveProviderId(name)];
}
function knownProviderIds() {
  return [...Object.keys(PROVIDERS), ...Object.keys(PROVIDER_ALIASES)];
}
function _localServerEndpoint() {
  return {
    base_url: process.env.LOCAL_SERVER_BASE_URL || 'http://127.0.0.1:1234',
    api_key: process.env.LOCAL_SERVER_API_KEY || '',
  };
}
function _systemOneEndpoint() {
  return {
    base_url: process.env.SYSTEMONE_URL || 'http://127.0.0.1:1237',
    api_key: process.env.SYSTEMONE_API_KEY || '',
    quirks: { decisions: true },
  };
}
function _metaEndpoint() {
  return {
    base_url: process.env.META_BASE_URL || 'https://api.meta.ai',
    api_key: process.env.META_API_KEY || process.env.MUSE_API_KEY || '',
    quirks: {
      tool_choice: 'auto',
      stream: false,
    },
  };
}
function _quirksFromEntry(ep) {
  if (!ep || typeof ep !== 'object') return undefined;
  const q = {};
  if (ep.tool_choice !== undefined) q.tool_choice = ep.tool_choice;
  if (ep.stream !== undefined) q.stream = Boolean(ep.stream);
  if (ep.decisions !== undefined) q.decisions = Boolean(ep.decisions);
  return Object.keys(q).length ? q : undefined;
}
function _envStem(provider) {
  return String(provider).toUpperCase().replace(/-/g, '_');
}
function _templateEndpoint(url, model) {
  return String(applyLocals(String(url ?? ''), { model: String(model ?? '') })).trim();
}
function _mergeCompat(base, over) {
  if (!base) return over ?? null;
  if (!over) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = base[k];
    if (b && typeof b === 'object' && !Array.isArray(b) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = _mergeCompat(b, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
function _resolveModelEntry(entry, requested) {
  if (!entry || !requested) return null;
  const want = String(requested).trim();
  if (!want) return null;
  for (const m of entry.models) {
    if (m.id === want) return m;
  }
  for (const m of entry.models) {
    if (m.id.toLowerCase() === want.toLowerCase()) return m;
  }
  for (const m of entry.models) {
    if (m.id.startsWith(`${want}/`)) return m;
  }
  for (const m of entry.models) {
    const tail = m.id.includes('/') ? m.id.slice(m.id.lastIndexOf('/') + 1) : m.id;
    if (tail === want) return m;
  }
  return null;
}
function _endpointExtra(provider, model) {
  const entry = readUserProvidersSync()[provider];
  if (entry) {
    const modelEntry = _resolveModelEntry(entry, model);
    const url = modelEntry?.baseUrl ?? entry.baseUrl;
    if (!url) return {};
    const extra = { base_url: _templateEndpoint(url, model) };
    if (entry.apiKey) extra.api_key = entry.apiKey;
    if (entry.caFile) extra.ca_file = entry.caFile;
    extra.api = modelEntry?.api ?? entry.api ?? 'openai-completions';
    const compat = _mergeCompat(entry.compat, modelEntry?.compat);
    if (compat) extra.compat = compat;
    const q = entry.quirks ?? modelEntry?.quirks;
    if (q) extra.quirks = q;
    if (modelEntry) extra.upstreamModel = modelEntry.id;
    return extra;
  }
  const ep = readUserEndpointsSync()[provider];
  if (ep) {
    const url = typeof ep === 'string' ? ep : ep.url;
    const stem = _envStem(provider);
    const extra = { base_url: _templateEndpoint(url, model) };
    const key =
      typeof ep === 'object' && Object.prototype.hasOwnProperty.call(ep, 'api_key')
        ? String(ep.api_key ?? '')
        : process.env[`${stem}_API_KEY`] || '';
    if (key) extra.api_key = key;
    const cf = (typeof ep === 'object' && ep.ca_file) || process.env[`${stem}_CA_FILE`];
    if (cf) extra.ca_file = String(cf);
    const q = _quirksFromEntry(ep) ?? _builtinEndpoint(provider)?.quirks;
    if (q) extra.quirks = q;
    return extra;
  }
  const builtin = _builtinEndpoint(provider);
  if (builtin) return builtin;
  return {};
}
function _builtinEndpoint(provider) {
  if (provider === 'local-server') return _localServerEndpoint();
  if (provider === 'openai') {
    return { base_url: process.env.OPENAI_BASE_URL || 'https://api.openai.com' };
  }
  if (provider === 'meta') return _metaEndpoint();
  if (provider === 'systemone') return _systemOneEndpoint();
  return null;
}
export function normalizeProxy(proxy) {
  if (proxy == null) return '';
  let s = String(proxy).trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  return s.replace(/\/+$/, '').replace(/\/v1$/i, '');
}
function _splitProviderModel(spec) {
  const s = String(spec || '').trim();
  let provider = null;
  let model = s;
  const idx = s.indexOf(':');
  if (idx > 0) {
    provider = s.slice(0, idx);
    model = s.slice(idx + 1);
  }
  if (!provider) {
    provider = 'generic';
  }
  return { provider, model };
}
export function resolveContextWindow(spec, opts = {}) {
  const fallback =
    Number.isFinite(opts.default) && opts.default > 0 ? opts.default : 32_768;
  let s = spec;
  if (String(s ?? '').trim() === 'default') {
    const d = readUserConfigSync().default_model;
    s = d && String(d).trim() !== 'default' ? d : FALLBACK_DEFAULT_MODEL;
  }
  if (!s) return fallback;
  const { provider: rawProvider, model } = _splitProviderModel(s);
  const provider = _normalizeGatewayProvider(rawProvider);
  const n = _lookupContextWindow(provider, model);
  return n != null ? n : fallback;
}
export async function resolveContextWindowAsync(spec, opts = {}) {
  return resolveContextWindow(spec, opts);
}
function _pickWindow(group, key) {
  if (!key || group == null || typeof group !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(group, key)) return null;
  const n = Number(group[key]);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function _lookupContextWindow(provider, model) {
  const entry = readUserProvidersSync()[provider];
  if (entry) {
    const hit = _resolveModelEntry(entry, model);
    if (hit?.contextWindow) return hit.contextWindow;
    const d = entry.models.find((m) => m.id === 'default');
    if (d?.contextWindow) return d.contextWindow;
    return null;
  }
  const windows = readUserConfigSync().context_windows;
  if (!windows || typeof windows !== 'object') return null;
  const groups = [];
  const primary = windows[provider];
  if (primary && typeof primary === 'object') groups.push(primary);
  if (provider === 'meta' && windows.muse && windows.muse !== primary) {
    groups.push(windows.muse);
  } else if (provider === 'muse' && windows.meta && windows.meta !== primary) {
    groups.push(windows.meta);
  }
  if (!groups.length) return null;
  const id = String(model || '').trim();
  for (const group of groups) {
    const exact = _pickWindow(group, id);
    if (exact != null) return exact;
  }
  if (id) {
    const lower = id.toLowerCase();
    for (const group of groups) {
      for (const [k, v] of Object.entries(group)) {
        if (String(k).toLowerCase() !== lower) continue;
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  }
  for (const group of groups) {
    const d = _pickWindow(group, 'default');
    if (d != null) return d;
  }
  return null;
}
export { PROVIDERS as providers };
export { pick, formatTrace, parseTrace, runSwitch } from './switch.mjs';
function _normalizeGatewayProvider(name) {
  if (name === 'llama-server') return 'local-server';
  if (name === 'muse') return 'meta';
  return name;
}
export async function chatCompletions(body, { signal } = {}) {
  if (!body || typeof body !== 'object') {
    return openaiErrorResponse(400, 'Request body must be JSON', 'invalid_json');
  }
  if (!Array.isArray(body.messages)) {
    return openaiErrorResponse(400, '`messages` array is required', 'missing_messages');
  }
  let raw = _blankModel(body.model) ? await resolveDefaultModel() : String(body.model).trim();
  if (raw === 'default') {
    const sub = await resolveDefaultModel();
    raw = sub && String(sub).trim() !== 'default' ? String(sub).trim() : '';
  }
  if (!raw) {
    return openaiErrorResponse(
      400,
      `No model specified and ${userConfigPath()} default_model is unset.`,
      'missing_model',
    );
  }
  let { provider, model } = _splitProviderModel(raw);
  provider = _normalizeGatewayProvider(provider);
  const mod = providerModule(provider);
  if (!mod) {
    return openaiErrorResponse(
      400,
      `Unknown provider "${provider}". Known: ${knownProviderIds().join(', ')} — or add it to the \`providers\` map in ${userConfigPath()}. Model format: provider:model`,
      'unknown_provider',
    );
  }
  if (typeof mod.chatCompletionsRequest !== 'function') {
    return openaiErrorResponse(
      501,
      `Provider "${provider}" does not support chat completions passthrough`,
      'unsupported',
    );
  }
  try {
    await mod.init?.({});
  } catch (err) {
    return openaiErrorResponse(
      err.status || 500,
      err.message || String(err),
      err.code || 'init_error',
    );
  }
  const extra = _endpointExtra(provider, model);
  const upstream = extra.upstreamModel ?? model;
  try {
    return await mod.chatCompletionsRequest({
      model: upstream,
      body: { ...body, model: upstream },
      signal,
      ...extra,
    });
  } catch (err) {
    return openaiErrorResponse(
      err.status || 502,
      err.message || String(err),
      err.code || 'upstream_error',
    );
  }
}
export async function listModels() {
  const data = [];
  const seen = new Set();
  const windows = readUserConfigSync().context_windows || {};
  const add = (provider, id) => {
    if (!id) return;
    const spec = `${provider}:${id}`;
    if (seen.has(spec)) return;
    seen.add(spec);
    data.push({ id: spec, object: 'model', created: 0, owned_by: provider });
  };
  for (const [providerRaw, entry] of Object.entries(readUserProvidersSync())) {
    const provider = _normalizeGatewayProvider(providerRaw);
    for (const m of entry.models) add(provider, m.id);
  }
  for (const [providerRaw, models] of Object.entries(windows)) {
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    const provider = _normalizeGatewayProvider(providerRaw);
    for (const id of Object.keys(models)) add(provider, id);
  }
  return { object: 'list', data };
}
export async function embeddingsRequest(body, { signal } = {}) {
  if (!body || body.input == null) {
    return openaiErrorResponse(400, '`input` is required', 'missing_input');
  }
  let raw = _blankModel(body.model) ? await resolveDefaultModel() : String(body.model).trim();
  if (raw === 'default') {
    const sub = await resolveDefaultModel();
    raw = sub && String(sub).trim() !== 'default' ? String(sub).trim() : '';
  }
  if (!raw) {
    return openaiErrorResponse(
      400,
      `No model specified and ${userConfigPath()} default_model is unset.`,
      'missing_model',
    );
  }
  let { provider, model } = _splitProviderModel(raw);
  provider = _normalizeGatewayProvider(provider);
  const mod = providerModule(provider);
  if (!mod) {
    return openaiErrorResponse(400, `Unknown provider "${provider}" — or add it to the \`providers\` map in ${userConfigPath()}`, 'unknown_provider');
  }
  if (typeof mod.embeddingsRequest !== 'function' && typeof mod.embeddings !== 'function') {
    return openaiErrorResponse(
      400,
      `Provider "${provider}" does not support embeddings`,
      'unsupported',
    );
  }
  try {
    await mod.init?.({});
  } catch (err) {
    return openaiErrorResponse(
      err.status || 500,
      err.message || String(err),
      err.code || 'init_error',
    );
  }
  const extra = _endpointExtra(provider, model);
  const upstream = extra.upstreamModel ?? model;
  try {
    if (typeof mod.embeddingsRequest === 'function') {
      return await mod.embeddingsRequest({
        model: upstream,
        body: { ...body, model: upstream },
        signal,
        ...extra,
      });
    }
    const json = await mod.embeddings({
      model: upstream,
      input: body.input,
    });
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return openaiErrorResponse(
      err.status || 502,
      err.message || String(err),
      err.code || 'upstream_error',
    );
  }
}
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function _retryConfig() {
  return {
    attempts: Math.max(1, Number(process.env.AGL_RETRY_ATTEMPTS || 5)),
    baseMs: Number(process.env.AGL_RETRY_BASE_MS || 1000),
    maxMs: Number(process.env.AGL_RETRY_MAX_MS || 30000),
    timeoutMs: Number(process.env.AGL_TIMEOUT_MS ?? 180000),
  };
}
function _withTimeout(promise, ms, ac) {
  if (!ms) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ac?.abort(`agl: provider call timed out after ${ms}ms`); } catch {  }
      reject(new Error(`agl: provider call timed out after ${ms}ms`));
    }, ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
export function isRetryableProviderError(err) {
  if (err?.aborted === true || err?.userAbort === true) return false;
  const status = Number(err?.status);
  if (Number.isFinite(status)) {
    if (status === 400 && err?.model) {
      const message = String(err?.message || '');
      const contradictoryModelRoute = message.includes('requested model is not available')
        && message.includes('Available models:')
        && message.includes(String(err.model));
      if (contradictoryModelRoute) return true;
    }
    return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
  }
  const name = String(err?.name || '');
  const code = String(err?.code || '');
  const message = String(err?.message || err || '').toLowerCase();
  if (
    name === 'AbortError' &&
    /user stop|agent aborted|interrupted|aborted by user|user abort/.test(message)
  ) {
    return false;
  }
  if (name === 'AbortError' || message.includes('timed out') || message.includes('timeout')) return true;
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENETDOWN', 'ENETUNREACH', 'EAI_AGAIN'].includes(code)) return true;
  return err?.retryable !== false;
}
export function abortError(reason = 'aborted') {
  const e = new Error(reason || 'aborted');
  e.name = 'AbortError';
  e.aborted = true;
  e.userAbort = true;
  return e;
}
export async function withProviderRetry(fn, opts = {}) {
  const cfg = _retryConfig();
  const attempts = Math.max(
    1,
    Number.isFinite(opts.attempts) ? Math.floor(opts.attempts) : cfg.attempts,
  );
  const { baseMs, maxMs } = cfg;
  const timeoutMs = opts.timeoutMs ?? cfg.timeoutMs;
  const signal = opts.signal;
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) {
      throw abortError(
        typeof signal.reason === 'string' ? signal.reason : 'user stop',
      );
    }
    const attemptAc = new AbortController();
    const onOuterAbort = () => {
      try {
        attemptAc.abort(
          typeof signal?.reason === 'string' ? signal.reason : 'user stop',
        );
      } catch {  }
    };
    if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
    try {
      return await _withTimeout(
        Promise.resolve().then(() => fn({ signal: attemptAc.signal })),
        timeoutMs,
        attemptAc,
      );
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || err?.aborted || err?.userAbort) {
        throw abortError(
          typeof signal?.reason === 'string'
            ? signal.reason
            : err?.message || 'user stop',
        );
      }
      if (attempt >= attempts || !isRetryableProviderError(err)) break;
      const backoff = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      const wait = backoff + Math.floor(Math.random() * 250);
      console.warn(
        `agl: provider call failed (${err?.name || 'Error'}: ${err?.message || err}); ` +
        `retry ${attempt}/${attempts - 1} in ${wait}ms`,
      );
      debug('agl provider retry.', { attempt, wait, error: String(err?.message || err) });
      await _sleep(wait);
    } finally {
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }
  throw lastErr;
}
let _runActive = 0;
const _runWaiters = [];
function _concurrencyLimit() {
  const n = Number(Agent.default.concurrency);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}
function _drainWaiters() {
  while (_runWaiters.length && _runActive < _concurrencyLimit()) {
    _runActive++;
    const next = _runWaiters.shift();
    next();
  }
}
function _acquireRunSlot() {
  if (_runActive < _concurrencyLimit()) {
    _runActive++;
    return Promise.resolve();
  }
  return new Promise((resolve) => _runWaiters.push(resolve));
}
function _releaseRunSlot() {
  _runActive = Math.max(0, _runActive - 1);
  _drainWaiters();
}
function _newCtxId() {
  return `cw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}
export const IMAGE_BUDGET_MAX = 1000;
export const IMAGE_OMITTED_NOTICE =
  '[Older image omitted from this request to stay within the image budget; original remains in session history. Reread or reattach it if needed.]';
function _isImageBlock(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.type === 'image') return true;
  if (block.type === 'image_url' && block.image_url != null) return true;
  return false;
}
export function pruneImageBlocks(messages, keep) {
  const n =
    keep != null && Number.isFinite(Number(keep))
      ? Math.max(0, Math.floor(Number(keep)))
      : null;
  if (n == null) return messages;
  let total = 0;
  for (const m of messages || []) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.content)) continue;
    for (const block of m.content) if (_isImageBlock(block)) total++;
  }
  const over = total - Math.min(n, IMAGE_BUDGET_MAX);
  if (over <= 0) return messages;
  let remaining = over;
  return (messages || []).map((m) => {
    if (remaining <= 0 || !m || typeof m !== 'object' || !Array.isArray(m.content))
      return m;
    let changed = false;
    const content = m.content.map((block) => {
      if (remaining > 0 && _isImageBlock(block)) {
        remaining--;
        changed = true;
        return { type: 'text', text: IMAGE_OMITTED_NOTICE };
      }
      return block;
    });
    return changed ? { ...m, content } : m;
  });
}
function _toProviderMessage(m) {
  if (!m || typeof m !== 'object') {
    return { role: 'user', content: '' };
  }
  const role = m.role;
  if (role === 'system' || role === 'user') {
    return { role, content: m.content != null ? m.content : '' };
  }
  if (role === 'assistant') {
    const row = { role: 'assistant' };
    const hasTc = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (hasTc) {
      const text = m.content != null ? String(m.content) : '';
      row.content = text.trim() ? text : null;
      row.tool_calls = m.tool_calls.map((tc) => {
        const fn = tc?.function || {};
        const args = fn.arguments;
        return {
          id: tc?.id || '',
          type: tc?.type || 'function',
          function: {
            name: fn.name || '',
            arguments:
              typeof args === 'string'
                ? args
                : JSON.stringify(args ?? {}),
          },
        };
      });
    } else {
      row.content = m.content != null ? m.content : '';
    }
    return row;
  }
  if (role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: m.tool_call_id || '',
      content: m.content != null ? m.content : '',
    };
  }
  return { role: role || 'user', content: m.content != null ? m.content : '' };
}
export default class Agent {
  static chatCompletions = chatCompletions;
  static listModels = listModels;
  static embeddings = embeddingsRequest;
  static default = {
    model: FALLBACK_DEFAULT_MODEL,
    context_window: null,
    context_window_size: null,
    MAX_CTX_LEN: null,
    WIDE_MODEL: null,
    reasoning_effort: null,
    embed_model: null,
    concurrency: 1,
    max_turns: 5,
  };
  tools = {};
  Tool(name, description, properties, required, fn) {
    if (typeof name === 'function') {
      fn = name;
      name = fn.name;
      description = fn.description;
      properties = fn.parameters;
      required = fn.required;
    }
    if (typeof name !== 'string' || !name) {
      throw new Error('Tool: first argument must be a name string or a named function');
    }
    if (typeof fn !== 'function') {
      throw new Error(`Tool ${name}: handler is not a function`);
    }
    const maxTools = this.max_tools ?? 256;
    if (!Number.isSafeInteger(maxTools) || maxTools < 1) throw new Error('max_tools must be a positive integer');
    if (!Object.hasOwn(this.tools, name) && Object.keys(this.tools).length >= maxTools) {
      throw new Error(`Tool limit exceeded: maximum ${maxTools} tools allowed`);
    }
    fn._name = name;
    fn._description = description || '';
    fn._properties = properties || {};
    fn._required = required || [];
    this.tools[name] = fn;
  }
  _renderTools() {
    const tools = [];
    for (const name in this.tools) {
      const tool = this.tools[name];
      tools.push({
        type: 'function',
        function: {
          name: tool._name,
          description: tool._description,
          parameters: {
            type: 'object',
            properties: tool._properties,
            required: tool._required,
          }
        }
      });
    }
    return tools;
  }
  _outputToolSignature() {
    const name = this.output_tool_name;
    if (!name || !this.tools[name]) {
      return `${name || 'final_result'}(…unknown schema…)`;
    }
    const fn = this.tools[name];
    const props = fn._properties || {};
    const required = new Set(fn._required || []);
    const params = Object.keys(props).map((k) => {
      const p = props[k] || {};
      const t = p.type || 'any';
      const req = required.has(k) ? '' : '?';
      return `${k}${req}: ${t}`;
    });
    const desc = (fn._description || '').trim();
    const sig = `${name}({ ${params.join(', ')} })`;
    return desc ? `${sig}\n  // ${desc}` : sig;
  }
  _assessMissingOutputTool(assistantMsg) {
    const name = this.output_tool_name || 'final_result';
    const content =
      assistantMsg?.content != null ? String(assistantMsg.content) : '';
    const finish = assistantMsg?.finish_reason;
    const hasContent = content.trim().length > 0;
    const hasTc =
      Array.isArray(assistantMsg?.tool_calls) &&
      assistantMsg.tool_calls.length > 0;
    const expected = [
      `Exactly one tool call to \`${name}\` (the registered output tool)`,
      'No freeform-only answer — the user ignores assistant prose as the final answer',
      `Arguments matching the output tool schema: ${this._outputToolSignature()}`,
    ];
    const observed = [];
    if (!hasTc) {
      observed.push('No tool_calls on the assistant message (empty / missing)');
    } else {
      const names = assistantMsg.tool_calls
        .map((c) => c?.function?.name || '(unnamed)')
        .join(', ');
      observed.push(`tool_calls present but not treated as output completion: ${names}`);
    }
    if (hasContent) {
      const preview = content.replace(/\s+/g, ' ').trim().slice(0, 280);
      observed.push(
        `Freeform assistant content was returned (${content.trim().length} chars): "${preview}${content.trim().length > 280 ? '…' : ''}"`,
      );
    } else {
      observed.push('Assistant content empty or null (and no usable output tool call)');
    }
    if (finish) observed.push(`finish_reason=${finish}`);
    const summary = hasContent
      ? 'Model produced prose (or empty tool payload) instead of invoking the required output tool.'
      : 'Model stopped without invoking the required output tool.';
    return { expected, observed, summary };
  }
  _buildOutputToolNudge(opts = {}) {
    const name = this.output_tool_name || 'final_result';
    const failedAttempts = Number(opts.failedAttempts) || 1;
    const remainingTurns = Math.max(0, Number(opts.remainingTurns) || 0);
    const maxTurns = Number(opts.maxTurns) || this.max_turns || 5;
    const assistantMsg = opts.assistantMsg || null;
    if (assistantMsg && opts.finishReason && !assistantMsg.finish_reason) {
      assistantMsg.finish_reason = opts.finishReason;
    }
    const sig = this._outputToolSignature();
    const assessment = this._assessMissingOutputTool(assistantMsg);
    const lines = [];
    lines.push('═══ PROTOCOL VIOLATION — OUTPUT TOOL REQUIRED ═══');
    lines.push('');
    lines.push('FACTS (non-negotiable):');
    lines.push(
      '1. The user will NOT accept any outcome other than a tool call to the output tool.',
    );
    lines.push(
      '2. The user will NOT read (and will discard) any assistant freeform text as the final answer — prose alone is a failed turn.',
    );
    lines.push(
      `3. To succeed and satisfy the user you MUST call the output tool named \`${name}\`. That is the only successful terminal action.`,
    );
    lines.push('');
    lines.push('REQUIRED TOOL — name and signature:');
    lines.push(`  name: ${name}`);
    lines.push(`  signature: ${sig}`);
    lines.push('');
    if (failedAttempts <= 1) {
      lines.push(
        'Your previous response did not call this tool. Call it now with a complete argument object.',
      );
    } else {
      lines.push('ASSESSMENT OF YOUR LAST FAILED RESPONSE:');
      lines.push(`  Summary: ${assessment.summary}`);
      lines.push('  Expected:');
      for (const e of assessment.expected) lines.push(`    ✓ ${e}`);
      lines.push('  Observed:');
      for (const o of assessment.observed) lines.push(`    ✗ ${o}`);
      lines.push('');
      lines.push(
        `Failed attempts so far: ${failedAttempts}. Turns remaining (including your next reply): ${remainingTurns} of max ${maxTurns}.`,
      );
      lines.push(
        'Do NOT repeat the same mistake (freeform answer, wrong tool name, or empty tool_calls).',
      );
      lines.push(
        'Think carefully before your next action. Prefer high-reasoning: plan the exact tool call, then emit only that tool call.',
      );
      lines.push(
        'WARNING: If you exhaust remaining turns without a successful call to the output tool, this run will be ABORTED and scored as a FAILURE.',
      );
    }
    if (opts.judgeFeedback && String(opts.judgeFeedback).trim()) {
      lines.push('');
      lines.push('═══ LAST-CHANCE JUDGE FEEDBACK (one turn remaining) ═══');
      lines.push(String(opts.judgeFeedback).trim());
      lines.push('');
      lines.push(
        `This is your FINAL opportunity. Call \`${name}\` now with correct arguments. Freeform text will fail the run.`,
      );
    }
    lines.push('');
    lines.push(
      `NEXT ACTION: Invoke tool \`${name}\` exactly once with all required parameters filled.`,
    );
    return lines.join('\n');
  }
  async _judgeMissingOutputTool({
    assistantMsg,
    failedAttempts,
    maxTurns,
    remainingTurns,
    finishReason,
  }) {
    const name = this.output_tool_name || 'final_result';
    const sig = this._outputToolSignature();
    const assessment = this._assessMissingOutputTool({
      ...(assistantMsg || {}),
      finish_reason: finishReason || assistantMsg?.finish_reason,
    });
    const lastContent =
      assistantMsg?.content != null ? String(assistantMsg.content) : '';
    const lastTc = Array.isArray(assistantMsg?.tool_calls)
      ? JSON.stringify(assistantMsg.tool_calls).slice(0, 2000)
      : '(none)';
    const modelSpec = `${this.provider}:${this.model}`;
    let feedback = '';
    try {
      const judge = await Agent.factory({
        model: modelSpec,
        max_turns: 1,
        retain_history: false,
        retries: 0,
        system_prompt: `You are a strict protocol judge for a tool-calling agent.
Your job is NOT to answer the original user task. You only diagnose why the agent failed
to call its required output tool, and coach the next (final) attempt.
Write concise, high-signal coaching for the failing agent:
- Describe the failure clearly
- Describe the desired behavior
- Give one concrete example of a correct tool invocation (name + JSON arguments shape)
Do not call tools yourself. Plain text only.`,
      });
      const result = await judge.run({
        prompt: `<task>
Diagnose the agent's failed turn and write recovery coaching for its LAST remaining attempt.
</task>
<required-output-tool>
name: ${name}
signature:
${sig}
</required-output-tool>
<budget>
failed_attempts: ${failedAttempts}
max_turns: ${maxTurns}
remaining_turns: ${remainingTurns}
</budget>
<assessment>
summary: ${assessment.summary}
expected:
${assessment.expected.map((e) => `- ${e}`).join('\n')}
observed:
${assessment.observed.map((o) => `- ${o}`).join('\n')}
</assessment>
<last-assistant-content>
${lastContent.slice(0, 4000) || '(empty)'}
</last-assistant-content>
<last-assistant-tool-calls>
${lastTc}
</last-assistant-tool-calls>
Respond with:
1) Failure description
2) Desired behavior
3) Example tool call for \`${name}\` (illustrative JSON args)
`,
      });
      feedback =
        Agent.lastAssistantResponse(result) ||
        (typeof result === 'string' ? result : '') ||
        '';
    } catch (err) {
      debug('Agent output-tool judge failed.', err);
      feedback = [
        'Judge unavailable; static recovery brief:',
        assessment.summary,
        `You must call \`${name}\` with schema: ${sig}`,
        'Do not answer in prose. Emit only the required tool call.',
      ].join('\n');
    }
    return String(feedback || '').trim();
  }
  async _bindModel(spec) {
    let resolvedModel = String(spec || '').trim();
    if (resolvedModel === 'default') {
      const sub = await resolveDefaultModel();
      if (!sub || String(sub).trim() === 'default') {
        throw new Error(
          `The bare model word "default" requires a concrete ${userConfigPath()} default_model (e.g. default_model: local:default); the file's default_model may not itself be the word "default".`,
        );
      }
      resolvedModel = String(sub).trim();
    }
    if (!resolvedModel) {
      throw new Error(
        `Agent.factory requires model or ${userConfigPath()} default_model`,
      );
    }
    const idx = resolvedModel.indexOf(':');
    if (idx <= 0 || idx >= resolvedModel.length - 1) {
      throw new Error(`Invalid model format: ${resolvedModel}. Expected "provider:model" (or the bare word "default").`);
    }
    this.provider = _normalizeGatewayProvider(resolvedModel.slice(0, idx));
    this.model = resolvedModel.slice(idx + 1);
    this._boundSpec = `${this.provider}:${this.model}`;
    this.base_url = this._factoryBaseUrl;
    this.api_key = this._factoryApiKey;
    this.api = 'openai-completions';
    this.compat = null;
    this.upstreamModel = null;
    this.endpoint_quirks = null;
    if (this.proxy && this.base_url == null) this.base_url = this.proxy;
    if (this.proxy) {
      this.client = PROVIDERS.generic;
      this.model = resolvedModel;
      this.upstreamModel = resolvedModel;
    } else {
      const entry = (await readUserProviders())[this.provider];
      if (entry) {
        const modelEntry = _resolveModelEntry(entry, this.model);
        this.client = PROVIDERS.generic;
        const url = modelEntry?.baseUrl ?? entry.baseUrl;
        if (this.base_url == null && url) {
          this.base_url = _templateEndpoint(url, this.model);
        }
        if (this.api_key == null) this.api_key = entry.apiKey ?? '';
        if (!this.ca_file && entry.caFile) this.ca_file = entry.caFile;
        this.api = modelEntry?.api ?? entry.api ?? 'openai-completions';
        this.compat = _mergeCompat(entry.compat, modelEntry?.compat) ?? null;
        this.endpoint_quirks = entry.quirks ?? modelEntry?.quirks ?? null;
        this.upstreamModel = modelEntry?.id ?? this.model;
        if (!modelEntry) {
          throw new Error(
            `Unknown model "${this.model}" for provider "${this.provider}". Available: ${entry.models.map((m) => m.id).join(', ') || '(none)'} — add it to the \`providers\` map in ${userConfigPath()}.`,
          );
        }
      } else {
        const ep = (await readUserEndpoints())[this.provider];
        if (ep) {
          this.client = PROVIDERS.generic;
          if (this.base_url == null) {
            const url = typeof ep === 'string' ? ep : ep.url;
            this.base_url = _templateEndpoint(url, this.model);
          }
          if (this.api_key == null) {
            const stem = _envStem(this.provider);
            const kFromMap =
              typeof ep === 'object' && typeof ep.api_key === 'string'
                ? ep.api_key
                : null;
            this.api_key =
              kFromMap !== null ? kFromMap : process.env[`${stem}_API_KEY`] || '';
          }
          if (!this.ca_file) {
            const stem = _envStem(this.provider);
            const cf =
              (typeof ep === 'object' && ep.ca_file) ||
              process.env[`${stem}_CA_FILE`] ||
              null;
            if (cf) this.ca_file = String(cf);
          }
          this.endpoint_quirks =
            _quirksFromEntry(ep) ?? _builtinEndpoint(this.provider)?.quirks ?? null;
          this.upstreamModel = this.model;
        } else {
          this.client = providerModule(this.provider);
          if (!this.client) {
            throw new Error(
              `Unknown AI provider: ${this.provider}. Known: ${knownProviderIds().join(', ')} — or add it to the \`providers\` map in ${userConfigPath()}.`,
            );
          }
          const builtin = _builtinEndpoint(this.provider);
          if (builtin) {
            if (this.base_url == null && builtin.base_url != null) {
              this.base_url = builtin.base_url;
            }
            if (this.api_key == null && builtin.api_key != null) {
              this.api_key = builtin.api_key;
            }
            this.endpoint_quirks = builtin.quirks ?? null;
          }
          this.upstreamModel = this.model;
        }
      }
    }
    await this.client.init({
      base_url: this.base_url,
      api_key: this.api_key,
      ca_file: this.ca_file,
      api: this.api,
      compat: this.compat,
    });
    const wideModelSpec = Agent.default.WIDE_MODEL;
    if (wideModelSpec) {
      if (this.proxy) {
        this._wideModel = wideModelSpec;
        this._wideClient = this.client;
      } else {
        const widx = wideModelSpec.indexOf(':');
        const wideProvider =
          widx > 0 && widx < wideModelSpec.length - 1
            ? _normalizeGatewayProvider(wideModelSpec.slice(0, widx))
            : null;
        this._wideModel = wideProvider ? wideModelSpec.slice(widx + 1) : wideModelSpec;
        this._wideClient = wideProvider ? providerModule(wideProvider) : this.client;
        if (this._wideClient && this._wideClient !== this.client) {
          await this._wideClient.init({
            base_url: this.base_url,
            api_key: this.api_key,
            ca_file: this.ca_file,
            api: this.api,
            compat: this.compat,
          });
        }
      }
    }
  }
  async _bindDefaultModel() {
    const spec = await resolveDefaultModel();
    if (spec === this._boundSpec && this.client) return;
    await this._bindModel(spec);
  }
  async _bindDecisionModel(spec) {
    const resolved = String(spec || '').trim();
    const idx = resolved.indexOf(':');
    if (idx <= 0 || idx >= resolved.length - 1) {
      throw new Error(
        `Invalid decision_model format: ${resolved}. Expected "provider:model" (e.g. systemone:default).`,
      );
    }
    const provider = _normalizeGatewayProvider(resolved.slice(0, idx));
    const model = resolved.slice(idx + 1);
    const client = providerModule(provider);
    if (!client) {
      throw new Error(
        `Unknown decision provider: ${provider}. Known: ${knownProviderIds().join(', ')} — or add it to the \`providers\` map in ${userConfigPath()}.`,
      );
    }
    if (typeof client.decisions !== 'function') {
      throw new Error(
        `Provider ${provider} has no decision endpoint. decision_model needs an ` +
          'OpenAI-compatible server that also serves POST /v1/systemone.',
      );
    }
    const extra = _endpointExtra(provider, model);
    this.decision_provider = provider;
    this.decision_model = model;
    this.decision_spec = `${provider}:${model}`;
    this.decision_client = client;
    this.decision_base_url = extra.base_url ?? null;
    this.decision_api_key = extra.api_key ?? null;
    this.decision_ca_file = extra.ca_file ?? null;
    this.decision_api = extra.api ?? 'openai-completions';
    this.decision_compat = extra.compat ?? null;
    this.decision_upstream = extra.upstreamModel ?? model;
    if (!this.decision_base_url) {
      throw new Error(
        `No endpoint for decision provider "${provider}" — add it to the \`providers\` map in ${userConfigPath()} ` +
          '(e.g. `systemone: http://127.0.0.1:1237`) or set SYSTEMONE_URL.',
      );
    }
  }
  async _decide({ state, questions, signal }) {
    if (!this.decision_client) {
      throw new Error(
        'agent.switch() needs a decision model — pass decision_model to Agent.factory() ' +
          '(e.g. decision_model: "systemone:default").',
      );
    }
    return await withProviderRetry(
      (attempt) => this.decision_client.decisions({
        model: this.decision_upstream ?? this.decision_model,
        state,
        questions,
        signal: attempt?.signal ?? signal ?? undefined,
        base_url: this.decision_base_url,
        ...(this.decision_api_key != null ? { api_key: this.decision_api_key } : {}),
        ...(this.decision_ca_file ? { ca_file: this.decision_ca_file } : {}),
      }),
      {
        ...(this.timeout_ms != null ? { timeoutMs: this.timeout_ms } : {}),
        ...(signal ? { signal } : {}),
        ...(this.retry_attempts != null ? { attempts: this.retry_attempts } : {}),
      },
    );
  }
  async switch({
    domain,
    input,
    state,
    replay = null,
    fork = null,
    trace = null,
    bool_threshold = 0.5,
    signal = null,
  } = {}) {
    const needsModel = !replay || fork != null;
    if (needsModel && !this.decision_client) {
      throw new Error(
        'agent.switch() needs a decision model — pass decision_model to Agent.factory() ' +
          '(e.g. decision_model: "systemone:default").',
      );
    }
    let replaySource = replay;
    if (typeof replay === 'string' && !replay.includes('\n')) {
      const { readFile } = await import('fs/promises');
      replaySource = await readFile(replay, 'utf8');
    }
    const result = await runSwitch({
      domain,
      input,
      state,
      replay: replaySource,
      fork,
      describe: this.decision_spec ?? null,
      bool_threshold,
      signal: signal ?? undefined,
      decide: needsModel
        ? (args) => this._decide({ ...args, signal: signal ?? undefined })
        : undefined,
    });
    if (trace) {
      const { writeFile, mkdir } = await import('fs/promises');
      const { dirname } = await import('path');
      await mkdir(dirname(trace), { recursive: true });
      await writeFile(trace, formatTrace(result.trace), 'utf8');
    }
    return result;
  }
  static async factory({
    model,
    decision_model,
    system_prompt,
    locals,
    output_tool,
    tool_choice,
    context_window,
    context_window_size,
    parallel_tools,
    reasoning_effort,
    max_tokens,
    temperature,
    chat_template_kwargs,
    stream,
    on_delta,
    retain_history,
    max_turns,
    retries,
    max_images,
    timeout_ms,
    base_url,
    api_key,
    ca_file,
    proxy,
  } = {}) {
    const inst = new Agent();
    const explicit = _blankModel(model) ? '' : String(model).trim();
    inst._liveDefault = !explicit;
    if (retries != null && Number.isFinite(Number(retries))) {
      inst.retry_attempts = Math.max(1, Math.floor(Number(retries)) + 1);
    } else {
      inst.retry_attempts = null;
    }
    {
      const mt =
        max_turns != null
          ? Number(max_turns)
          : Number(Agent.default.max_turns ?? 5);
      inst.max_turns =
        Number.isFinite(mt) && mt >= 1 ? Math.floor(mt) : 5;
    }
    {
      const raw = max_images ?? Agent.default.max_images ?? null;
      const mi = raw == null ? null : Number(raw);
      inst.max_images =
        mi == null || !Number.isFinite(mi)
          ? null
          : Math.max(0, Math.min(IMAGE_BUDGET_MAX, Math.floor(mi)));
    }
    let size =
      context_window_size ??
      Agent.default.context_window_size ??
      null;
    if (size == null && typeof context_window === 'number') {
      size = context_window;
    } else if (
      size == null &&
      context_window != null &&
      typeof context_window === 'object' &&
      !Array.isArray(context_window)
    ) {
    } else if (size == null) {
      size = Agent.default.context_window;
    }
    inst.context_window_size =
      size != null && Number.isFinite(Number(size)) ? Number(size) : null;
    if (Array.isArray(context_window)) {
      inst.context_window = context_window.map((m) => ({
        visible: true,
        id: m.id || _newCtxId(),
        ...m,
      }));
    } else {
      inst.context_window = [];
    }
    inst.parallel_tools = parallel_tools ?? false;
    {
      const trimmed =
        reasoning_effort == null ? '' : String(reasoning_effort).trim();
      const fromDefault =
        Agent.default.reasoning_effort == null
          ? ''
          : String(Agent.default.reasoning_effort).trim();
      inst.reasoning_effort = trimmed || fromDefault || null;
    }
    inst.max_tokens = max_tokens ?? null;
    inst.temperature = temperature ?? null;
    inst.chat_template_kwargs = chat_template_kwargs ?? null;
    inst.timeout_ms = timeout_ms ?? null;
    inst._factoryBaseUrl = base_url ?? null;
    inst._factoryApiKey = api_key ?? null;
    inst.base_url = inst._factoryBaseUrl;
    inst.api_key = inst._factoryApiKey;
    inst.ca_file = ca_file ?? null;
    const proxyUrl = normalizeProxy(proxy);
    inst.proxy = proxyUrl || null;
    if (proxyUrl && inst.base_url == null) inst.base_url = proxyUrl;
    inst.stream = stream ?? false;
    inst.on_delta = on_delta ?? null;
    inst.retain_history = retain_history ?? false;
    inst.last_prompt_tokens = null;
    inst.last_completion_tokens = null;
    inst.last_total_tokens = null;
    const resolvedModel = explicit || (await resolveDefaultModel());
    await inst._bindModel(resolvedModel);
    inst.system_prompt = applyLocals(system_prompt, locals);
    inst.tool_choice = tool_choice;
    if (output_tool) {
      inst.last_output = null;
      inst.output_tool_name = output_tool?.name || 'final_result';
      const userOutFn = output_tool?.fn;
      const outFn = async (ctx, args) => {
        let result;
        if (userOutFn) {
          result =
            userOutFn.length <= 1
              ? await userOutFn(args)
              : await userOutFn(ctx, args);
          inst.last_output = result !== undefined ? result : args;
        } else {
          inst.last_output = Object.prototype.hasOwnProperty.call(args, 'output')
            ? args.output
            : args;
          result = inst.last_output;
        }
        return result;
      };
      inst.Tool(
        inst.output_tool_name,
        output_tool?.description || 'Report the final result.',
        output_tool?.parameters || { output: { type: output_tool?.type } },
        output_tool?.required || ['output'],
        outFn);
    }
    if (decision_model) {
      await inst._bindDecisionModel(decision_model);
    }
    return inst;
  }
  async run(args) {
    this.aborted = false;
    this._abortReason = null;
    this._runAbort = new AbortController();
    const runSignal = this._runAbort.signal;
    await _acquireRunSlot();
    try {
      if (this.aborted || runSignal.aborted) {
        throw abortError(this._abortReason || 'user stop');
      }
      return await this._runGated(args, runSignal);
    } finally {
      _releaseRunSlot();
    }
  }
  abort(reason = 'aborted') {
    this.aborted = true;
    this._abortReason = reason || 'aborted';
    const ac = this._runAbort;
    if (ac && !ac.signal.aborted) {
      try {
        ac.abort(reason || 'aborted');
      } catch {
      }
    }
  }
  clearHistory() {
    this.context_window = [];
  }
  get history() {
    return this.context_window;
  }
  set history(v) {
    this.context_window = Array.isArray(v) ? v : [];
  }
  messagesForProvider() {
    const out = [];
    if (this.system_prompt != null && this.system_prompt !== '') {
      out.push({ role: 'system', content: this.system_prompt });
    }
    if (!Array.isArray(this.context_window)) return out;
    for (const m of this.context_window) {
      if (!m || typeof m !== 'object') continue;
      if (m.visible === false) continue;
      if (m.role === 'system') continue;
      if (m.role === 'reasoning') continue;
      const row = _toProviderMessage(m);
      if (
        row.role === 'assistant' &&
        Array.isArray(row.tool_calls) &&
        row.tool_calls.length &&
        (row.content == null || !String(row.content).trim())
      ) {
        const prev = out[out.length - 1];
        if (
          prev &&
          prev.role === 'assistant' &&
          Array.isArray(prev.tool_calls) &&
          prev.tool_calls.length &&
          (prev.content == null || !String(prev.content).trim())
        ) {
          prev.tool_calls = prev.tool_calls.concat(row.tool_calls);
          continue;
        }
      }
      out.push(row);
    }
    if (this.max_images != null) return pruneImageBlocks(out, this.max_images);
    return out;
  }
  pushContext(item) {
    if (!Array.isArray(this.context_window)) this.context_window = [];
    const row = {
      visible: true,
      id: item?.id || _newCtxId(),
      ...item,
    };
    if (row.visible === undefined) row.visible = true;
    this.context_window.push(row);
    return row;
  }
  enqueueUserAfterTools(content) {
    const t = String(content ?? '').trim();
    if (!t) return;
    if (!Array.isArray(this._pendingUserAfterTools)) {
      this._pendingUserAfterTools = [];
    }
    this._pendingUserAfterTools.push(t);
  }
  _flushPendingUserAfterTools(retain, oneshot) {
    const pending = this._pendingUserAfterTools;
    this._pendingUserAfterTools = [];
    if (!pending?.length) return;
    for (const text of pending) {
      const t = String(text || '').trim();
      if (!t) continue;
      if (retain) {
        this.pushContext({ role: 'user', content: t, visible: true });
      } else if (Array.isArray(oneshot)) {
        oneshot.push({ role: 'user', content: t });
      }
    }
  }
  setContextVisible(id, visible) {
    if (!Array.isArray(this.context_window) || id == null) return false;
    let n = 0;
    for (const m of this.context_window) {
      if (m.id === id || (Array.isArray(m.ids) && m.ids.includes(id))) {
        m.visible = Boolean(visible);
        n++;
      }
    }
    return n > 0;
  }
  async _runGated({
    prompt,
    skip_user_append = false,
    user_id = null,
    ...ctx
  } = {}, runSignal = null) {
    if (!runSignal) {
      this.aborted = false;
      this._abortReason = null;
      this._runAbort = new AbortController();
      runSignal = this._runAbort.signal;
    }
    if (this.aborted || runSignal.aborted) {
      throw abortError(this._abortReason || 'user stop');
    }
    if (this._liveDefault) {
      await this._bindDefaultModel();
    }
    if (!Array.isArray(this.context_window)) this.context_window = [];
    const retain = Boolean(this.retain_history);
    if (retain && !skip_user_append) {
      this.pushContext({
        role: 'user',
        content: prompt,
        ...(user_id ? { id: user_id } : {}),
      });
    }
    const hasTools = Object.keys(this.tools).length > 0;
    let oneshot = null;
    if (!retain) {
      oneshot = [
        ...(this.system_prompt
          ? [{ role: 'system', content: this.system_prompt }]
          : []),
        { role: 'user', content: prompt },
      ];
    }
    const providerMessages = () =>
      retain ? this.messagesForProvider() : oneshot;
    const maxTurns = Math.max(1, Number(this.max_turns) || 5);
    let done = false;
    let turnsUsed = 0;
    let outputToolFailures = 0;
    while (true) {
      if (this.aborted) {
        throw new Error(this._abortReason || 'agent aborted');
      }
      if (done) {
        return this.last_output;
      }
      if (turnsUsed >= maxTurns) {
        const name = this.output_tool_name || 'final_result';
        throw new Error(
          `agent exceeded max_turns=${maxTurns} without a successful ` +
            `output tool call (\`${name}\`); aborting as failure ` +
            `(output_tool_failures=${outputToolFailures})`,
        );
      }
      turnsUsed += 1;
      const messages = providerMessages();
      let activeModel = this.upstreamModel ?? this.model;
      let activeClient = this.client;
      if (Agent.default.MAX_CTX_LEN && this._wideModel) {
        let chars = 0;
        for (const m of messages) {
          chars += String(m.content || '').length;
          if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
        }
        if (chars > Agent.default.MAX_CTX_LEN) {
          activeModel = this._wideModel;
          activeClient = this._wideClient;
        }
      }
      const req = { model: activeModel, messages };
      if (hasTools) req.tools = this._renderTools();
      if (this.tool_choice) req.tool_choice = this.tool_choice;
      const quirks = this.endpoint_quirks;
      if (quirks?.tool_choice !== undefined && (hasTools || req.tool_choice !== undefined)) {
        req.tool_choice = quirks.tool_choice;
      }
      if (this.reasoning_effort) req.reasoning_effort = this.reasoning_effort;
      if (this.context_window_size) {
        req.context_window = this.context_window_size;
      }
      if (this.max_tokens) req.max_tokens = this.max_tokens;
      if (this.temperature != null) req.temperature = this.temperature;
      if (this.chat_template_kwargs) req.chat_template_kwargs = this.chat_template_kwargs;
      if (this.base_url) req.base_url = this.base_url;
      if (this.api_key != null) req.api_key = this.api_key;
      if (this.ca_file) req.ca_file = this.ca_file;
      if (this.api) req.api = this.api;
      if (this.compat) req.compat = this.compat;
      const mayStream = quirks?.stream === false ? false : Boolean(this.stream);
      if (mayStream) req.stream = this.stream;
      if (mayStream && this.on_delta) req.on_delta = this.on_delta;
      req.signal = runSignal;
      let result;
      try {
        result = await withProviderRetry(
          (attempt) => activeClient.inference({
            ...req,
            signal: attempt?.signal ?? runSignal,
          }),
          {
            ...(this.stream ? { timeoutMs: 0 } : {}),
            ...(this.timeout_ms != null ? { timeoutMs: this.timeout_ms } : {}),
            signal: runSignal,
            ...(this.retry_attempts != null ? { attempts: this.retry_attempts } : {}),
          },
        );
      } catch (err) {
        if (this.aborted || runSignal.aborted || err?.aborted || err?.userAbort) {
          throw abortError(this._abortReason || err?.message || 'user stop');
        }
        throw err;
      }
      if (this.aborted || runSignal.aborted) {
        throw abortError(this._abortReason || 'user stop');
      }
      debug('Agent.run result.', result);
      const usage = result?.usage || result?.Usage;
      if (usage && typeof usage === 'object') {
        const pt = Number(
          usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens,
        );
        const ct = Number(
          usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens,
        );
        const tt = Number(usage.total_tokens ?? usage.totalTokens);
        if (Number.isFinite(pt) && pt >= 0) this.last_prompt_tokens = pt;
        if (Number.isFinite(ct) && ct >= 0) this.last_completion_tokens = ct;
        if (Number.isFinite(tt) && tt >= 0) this.last_total_tokens = tt;
        else if (
          Number.isFinite(this.last_prompt_tokens) &&
          Number.isFinite(this.last_completion_tokens)
        ) {
          this.last_total_tokens =
            this.last_prompt_tokens + this.last_completion_tokens;
        }
      }
      const toolCallChoices = (result.choices || []).filter((choice) => {
        const calls = choice?.message?.tool_calls;
        return Array.isArray(calls) && calls.length > 0;
      });
      if (toolCallChoices.length === 0) {
        if (this.output_tool_name && !done) {
          outputToolFailures += 1;
          const choice0 = result.choices?.[0];
          const assistantMsg = choice0?.message || null;
          const finishReason = choice0?.finish_reason ?? null;
          if (assistantMsg) {
            if (retain) {
              this.pushContext({
                role: 'assistant',
                content: assistantMsg.content ?? '',
                ...(assistantMsg.tool_calls
                  ? { tool_calls: assistantMsg.tool_calls }
                  : {}),
              });
            } else {
              oneshot.push(assistantMsg);
            }
          }
          const remainingTurns = maxTurns - turnsUsed;
          if (remainingTurns <= 0) {
            throw new Error(
              `agent failed to call output tool \`${this.output_tool_name}\` ` +
                `within max_turns=${maxTurns} ` +
                `(output_tool_failures=${outputToolFailures})`,
            );
          }
          let judgeFeedback = null;
          if (remainingTurns === 1) {
            debug('Agent invoking output-tool judge (last turn).', {
              outputToolFailures,
              maxTurns,
            });
            judgeFeedback = await this._judgeMissingOutputTool({
              assistantMsg,
              failedAttempts: outputToolFailures,
              maxTurns,
              remainingTurns,
              finishReason,
            });
          }
          const nudge = {
            role: 'user',
            content: this._buildOutputToolNudge({
              failedAttempts: outputToolFailures,
              remainingTurns,
              maxTurns,
              assistantMsg,
              finishReason,
              judgeFeedback,
            }),
          };
          if (retain) this.pushContext(nudge);
          else oneshot.push(nudge);
          debug('Agent nudging model to call output tool.', {
            tool: this.output_tool_name,
            outputToolFailures,
            remainingTurns,
            hasJudge: Boolean(judgeFeedback),
          });
          continue;
        }
        if (retain) {
          const assistantMsg = result.choices?.[0]?.message;
          if (assistantMsg) {
            this.pushContext({
              role: 'assistant',
              content: assistantMsg.content ?? '',
              ...(assistantMsg.tool_calls
                ? { tool_calls: assistantMsg.tool_calls }
                : {}),
            });
          }
        }
        return result;
      }
      const allCalls = toolCallChoices.flatMap(
        (choice) => choice.message.tool_calls || [],
      );
      for (const call of allCalls) {
        if (retain) {
          this.pushContext({
            role: 'assistant',
            content: '',
            tool_calls: [call],
          });
        } else {
          oneshot.push({
            role: 'assistant',
            content: '',
            tool_calls: [call],
          });
        }
      }
      const runOneTool = async (call) => {
        const name = call?.function?.name || '';
        const rawArgs = call?.function?.arguments ?? '{}';
        let args;
        try {
          args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : rawArgs;
        } catch (e) {
          return {
            call,
            args: {},
            content: JSON.stringify({
              error: `invalid tool arguments (possibly truncated): ${e.message}`,
              raw: String(rawArgs).slice(0, 400),
            }),
          };
        }
        debug('Agent tool call.', { name, args });
        const fn = this.tools[name];
        if (!fn) {
          return {
            call,
            args,
            content: JSON.stringify({
              error: `unknown tool: ${name}`,
              hint: this.output_tool_name
                ? `Registered tools: ${Object.keys(this.tools).join(', ')}. ` +
                  `To finish you must call \`${this.output_tool_name}\`.`
                : `Registered tools: ${Object.keys(this.tools).join(', ')}.`,
            }),
          };
        }
        try {
          const result = await fn(ctx, args);
          return {
            call,
            args,
            content:
              typeof result === 'string' || Array.isArray(result)
                ? result
                : JSON.stringify(result),
          };
        } catch (e) {
          return {
            call,
            args,
            content: JSON.stringify({ error: e?.message || String(e) }),
          };
        }
      };
      if (this.parallel_tools) {
        const settled = await Promise.all(allCalls.map(runOneTool));
        for (const { call, args, content } of settled) {
          debug('Agent tool response.', {
            name: call?.function?.name,
            args,
            content,
          });
          if (
            this.output_tool_name &&
            this.output_tool_name == call?.function?.name
          ) {
            done = true;
          }
          const toolMsg = {
            role: 'tool',
            tool_call_id: call.id,
            content,
          };
          if (retain) this.pushContext(toolMsg);
          else oneshot.push(toolMsg);
        }
        this._flushPendingUserAfterTools(retain, oneshot);
      } else {
        for (const call of allCalls) {
          const { args, content } = await runOneTool(call);
          debug('Agent tool response.', {
            name: call?.function?.name,
            args,
            content,
          });
          if (
            this.output_tool_name &&
            this.output_tool_name == call?.function?.name
          ) {
            done = true;
          }
          const toolMsg = {
            role: 'tool',
            tool_call_id: call.id,
            content,
          };
          if (retain) this.pushContext(toolMsg);
          else oneshot.push(toolMsg);
        }
        this._flushPendingUserAfterTools(retain, oneshot);
      }
    }
  }
  static async embed({ model, input } = {}) {
    const resolved = model || Agent.default.embed_model;
    if (!resolved) {
      throw new Error('Agent.embed requires model or Agent.default.embed_model');
    }
    const idx = resolved.indexOf(':');
    if (idx <= 0 || idx >= resolved.length - 1) {
      throw new Error(`Invalid model format: ${resolved}. Expected "provider:model".`);
    }
    const provider = resolved.slice(0, idx);
    const modelId = resolved.slice(idx + 1);
    const client = providerModule(provider);
    if (!client) throw new Error(`Unknown provider: ${provider}`);
    if (typeof client.embeddings !== 'function') {
      throw new Error(`Provider ${provider} does not support embeddings`);
    }
    await client.init();
    return await withProviderRetry(() => client.embeddings({ model: modelId, input }));
  }
  static lastAssistantResponse(result) {    const choices = result?.choices || [];
    for (let i = choices.length - 1; i >= 0; i--) {
      const msg = choices[i]?.message;
      if (msg?.role === 'assistant' && msg?.content) {
        return msg.content;
      }
    }
    return null;
  }
}
