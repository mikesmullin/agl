export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

export function parseTrace(trace) {
  if (Array.isArray(trace)) return trace;
  const rows = [];
  for (const line of String(trace ?? '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    rows.push(JSON.parse(t));
  }
  return rows;
}

export function formatTrace(trace) {
  return trace.map((r) => JSON.stringify(r)).join('\n') + '\n';
}