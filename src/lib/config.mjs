import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
export function parseYaml(text) {
  try {
    const v = Bun.YAML.parse(String(text || ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
export function userConfigPath() {
  const override = process.env.AGL_CONFIG_PATH;
  if (override && String(override).trim()) return String(override).trim();
  return join(homedir(), '.config', 'agl', 'config.yaml');
}
export async function readUserConfig() {
  try {
    const text = await readFile(userConfigPath(), 'utf8');
    return parseYaml(text);
  } catch {
    return {};
  }
}
export function readUserConfigSync() {
  try {
    const text = readFileSync(userConfigPath(), 'utf8');
    return parseYaml(text);
  } catch {
    return {};
  }
}
export async function readUserDefaultModel() {
  const v = (await readUserConfig()).default_model;
  const s = v == null ? '' : String(v).trim();
  return s || null;
}
export async function readUserEndpoints() {
  return _endpointsOf(await readUserConfig());
}
export function readUserEndpointsSync() {
  return _endpointsOf(readUserConfigSync());
}
function _endpointsOf(cfg) {
  const e = cfg?.endpoints;
  return e && typeof e === 'object' && !Array.isArray(e) ? e : {};
}
export async function readUserProviders() {
  return _providersOf(await readUserConfig());
}
export function readUserProvidersSync() {
  return _providersOf(readUserConfigSync());
}
function _providersOf(cfg) {
  const p = cfg?.providers;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return {};
  const out = {};
  for (const [name, entry] of Object.entries(p)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const modelsRaw = entry.models;
    const models = Array.isArray(modelsRaw)
      ? modelsRaw
          .filter((m) => m && typeof m === 'object' && !Array.isArray(m) && typeof m.id === 'string' && m.id.trim())
          .map((m) => normalizeModelEntry(m))
      : [];
    out[name] = {
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : name,
      baseUrl: stringOrNull(entry.baseUrl ?? entry.base_url),
      api: stringOrNull(entry.api) || 'openai-completions',
      apiKey: resolveApiKey(entry.apiKey ?? entry.api_key),
      caFile: stringOrNull(entry.ca_file ?? entry.caFile),
      compat: entry.compat && typeof entry.compat === 'object' && !Array.isArray(entry.compat) ? entry.compat : null,
      quirks: quirksOf(entry.quirks),
      models,
    };
  }
  return out;
}
function normalizeModelEntry(m) {
  const out = { ...m };
  out.id = String(m.id).trim();
  if (m.name != null) out.name = String(m.name);
  if (m.reasoning != null) out.reasoning = Boolean(m.reasoning);
  if (m.input != null) out.input = Array.isArray(m.input) ? m.input.map((x) => String(x)) : null;
  const cw = Number(m.contextWindow ?? m.context_window);
  out.contextWindow = Number.isFinite(cw) && cw > 0 ? cw : null;
  if (m.maxTokens != null) {
    const mt = Number(m.maxTokens);
    out.maxTokens = Number.isFinite(mt) && mt > 0 ? mt : null;
  }
  if (m.compat != null && typeof m.compat === 'object' && !Array.isArray(m.compat)) out.compat = m.compat;
  if (m.baseUrl != null) out.baseUrl = String(m.baseUrl);
  if (m.api != null) out.api = String(m.api);
  return out;
}
function quirksOf(q) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
  const out = {};
  if (q.tool_choice != null) out.tool_choice = String(q.tool_choice);
  if (q.stream != null) out.stream = Boolean(q.stream);
  if (q.decisions != null) out.decisions = Boolean(q.decisions);
  if (q.tool_images != null) out.tool_images = Boolean(q.tool_images);
  return Object.keys(out).length ? out : null;
}
function stringOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}
function resolveApiKey(v) {
  const s = stringOrNull(v);
  if (!s) return null;
  if (s.startsWith('$')) {
    const val = process.env[s.slice(1)];
    return val != null && String(val).trim() ? String(val) : null;
  }
  return s;
}
export async function read(var_name) {
  return process.env[var_name] || null;
}
