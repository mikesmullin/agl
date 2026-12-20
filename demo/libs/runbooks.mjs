import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '..', 'fixtures');
const RUNBOOK_DIR = join(FIXTURES, 'runbooks');

export function loadRunbookText(incidentId) {
  return readFileSync(join(RUNBOOK_DIR, `${incidentId.toLowerCase()}.md`), 'utf8');
}

export function parseRunbook(md) {
  const sops = [];
  let current = null;
  for (const line of md.split('\n')) {
    const m = /^###\s+SOP-\d+\s+`([^`]+)`\s+—\s+(.*)$/.exec(line.trim());
    if (m) {
      if (current) sops.push(current);
      current = { id: m[1], title: m[2].trim(), risk: '', action: '' };
      continue;
    }
    if (current) {
      const r = /^-\s+Risk:\s*(.*)$/i.exec(line.trim());
      if (r) current.risk = r[1].trim();
      const a = /^-\s+Action:\s*(.*)$/i.exec(line.trim());
      if (a) current.action = a[1].trim();
    }
  }
  if (current) sops.push(current);

  const tsg = [];
  for (const line of md.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('|')) continue;
    if (/^\|[-:| ]+\|$/.test(t)) continue;
    if (/Likely Causes/i.test(t)) continue;
    const cells = t.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 3) continue;
    const causeM = /`([^`]+)`\s*—?\s*(.*)/.exec(cells[1]);
    const sopM = /`([^`]+)`\s*—?\s*(.*)/.exec(cells[2]);
    if (!causeM) continue;
    tsg.push({
      symptom: cells[0],
      cause_id: causeM[1],
      cause_text: causeM[2].trim(),
      sop_id: sopM ? sopM[1] : '',
      sop_text: sopM ? sopM[2].trim() : '',
    });
  }
  const causeToSop = Object.fromEntries(tsg.map((r) => [r.cause_id, r.sop_id]));
  return { text: md, sops, tsg, causeToSop };
}

export function loadSeverityRubric() {
  const text = readFileSync(join(FIXTURES, 'severity-rubric.md'), 'utf8');
  const levels = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('|')) continue;
    if (/^\|[-:| ]+\|$/.test(t)) continue;
    if (/Severity/i.test(t)) continue;
    const cells = t.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length >= 2 && /^SEV\d+$/i.test(cells[0])) {
      levels.push({ key: cells[0].toLowerCase(), text: `${cells[0].toUpperCase()} — ${cells[1]}` });
    }
  }
  return { text, levels };
}
