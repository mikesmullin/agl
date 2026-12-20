export function normalizePossibleCauses(rawList, parsedRunbook) {
  const out = [];
  const seen = new Set();
  const known = new Set(parsedRunbook.tsg.map((r) => r.cause_id));
  for (const item of Array.isArray(rawList) ? rawList : []) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    let key;
    let text;
    const m = /^`?([A-Za-z0-9_-]+)`?\s*[:\-—]\s*(.+)$/.exec(s);
    if (m && known.has(m[1])) {
      key = m[1];
      text = m[2].trim();
    } else {
      const hit = parsedRunbook.tsg.find((r) => s.includes(r.cause_id));
      if (hit) {
        key = hit.cause_id;
        text = s.replace(hit.cause_id, '').replace(/^[:\-—\s]+/, '').trim() || hit.cause_text;
      } else {
        key = s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'cause';
        text = s;
      }
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, text });
  }
  if (!out.length) {
    for (const row of parsedRunbook.tsg) {
      if (seen.has(row.cause_id)) continue;
      seen.add(row.cause_id);
      out.push({ key: row.cause_id, text: row.cause_text });
    }
  }
  return out;
}

export async function analyzeEvidence(analyzer, { incident, runbookMd, runbook, area, evidence }) {
  const { expected, ...snapshot } = incident;
  const prompt = `Analyze the incident evidence and report the plausible causes.

<incident>
${JSON.stringify(snapshot, null, 2)}
</incident>

<runbook>
${runbookMd}
</runbook>

<selected_evidence area="${area}">
${evidence}
</selected_evidence>
`;
  const started = Date.now();
  const result = await analyzer.run({ prompt });
  const ms = Date.now() - started;
  return {
    summary: String(result?.summary || '').trim(),
    possible_causes: normalizePossibleCauses(result?.possible_causes, runbook),
    ms,
    model: analyzer.model,
  };
}
