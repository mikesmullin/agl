const WIRE_TYPES = new Set(['choice', 'score', 'noul']);
const TYPE_ALIASES = { bool: 'noul', boolean: 'noul' };
export const DEFAULT_STEP_LIMIT = 20;

export function pick(options, { instructions } = {}) {
  if (!Array.isArray(options) || options.length === 0) {
    throw new Error('pick: needs a non-empty array of options');
  }
  const sorted = [...options].sort((a, b) => (b?.priority ?? 0) - (a?.priority ?? 0));
  const criteria = {};
  const byKey = {};
  for (const o of sorted) {
    const key = String(o?.key ?? '');
    if (!key) throw new Error('pick: every option needs a non-empty `key`');
    if (Object.prototype.hasOwnProperty.call(criteria, key)) {
      throw new Error(`pick: duplicate option key "${key}"`);
    }
    criteria[key] = o.text ?? null;
    byKey[key] = o;
  }
  return {
    type: 'choice',
    ...(instructions ? { instructions } : {}),
    criteria,
    _options: byKey,
  };
}

export function toWireQuestions(questions) {
  const out = {};
  for (const [id, q] of Object.entries(questions)) {
    if (!q || typeof q !== 'object') {
      throw new Error(`switch: question "${id}" must be an object`);
    }
    const type = TYPE_ALIASES[q.type] ?? q.type ?? 'choice';
    if (!WIRE_TYPES.has(type)) {
      throw new Error(
        `switch: question "${id}" has unsupported type "${q.type}" ` +
          `(expected choice, score, or noul/bool)`,
      );
    }
    const wire = { type };
    if (q.instructions !== undefined) wire.instructions = q.instructions;
    if (q.criteria !== undefined) wire.criteria = q.criteria;
    out[id] = wire;
  }
  return out;
}

export function normalizeAnswers(raw, questions, { source, boolThreshold }) {
  const out = {};
  for (const [id, q] of Object.entries(questions)) {
    const a = raw?.[id];
    if (a == null) throw new Error(`switch: endpoint returned no answer for question "${id}"`);
    const type = TYPE_ALIASES[q.type] ?? q.type ?? 'choice';
    if (type === 'choice') {
      const choice = a.choice;
      out[id] = {
        type: 'choice',
        choice,
        probabilities: a.probabilities ?? null,
        confidence: a.confidence ?? null,
        probability: a.probabilities?.[choice] ?? null,
        ...(q._options?.[choice] !== undefined ? { option: q._options[choice] } : {}),
        source,
      };
    } else if (type === 'score') {
      out[id] = {
        type: 'score',
        score: a.score ?? null,
        legend: a.legend ?? null,
        probabilities: a.probabilities ?? null,
        confidence: a.confidence ?? null,
        source,
      };
    } else {
      const p = a.noul ?? null;
      out[id] = {
        type: 'noul',
        noul: p,
        value: p == null ? null : p >= boolThreshold,
        bool_threshold: boolThreshold,
        source,
      };
    }
  }
  return out;
}

export function rawForTrace(answers) {
  const out = {};
  for (const [id, a] of Object.entries(answers)) {
    if (a.type === 'choice') {
      out[id] = {
        type: 'choice',
        choice: a.choice,
        ...(a.probabilities ? { probabilities: a.probabilities } : {}),
        ...(a.confidence != null ? { confidence: a.confidence } : {}),
      };
    } else if (a.type === 'score') {
      out[id] = {
        type: 'score',
        score: a.score,
        ...(a.legend ? { legend: a.legend } : {}),
        ...(a.probabilities ? { probabilities: a.probabilities } : {}),
        ...(a.confidence != null ? { confidence: a.confidence } : {}),
      };
    } else {
      out[id] = { type: 'noul', noul: a.noul };
    }
  }
  return out;
}

export function validateDomain(domain) {
  if (!domain || typeof domain !== 'object') throw new Error('switch: `domain` is required');
  for (const fn of ['questions', 'transition']) {
    if (typeof domain[fn] !== 'function') {
      throw new Error(`switch: domain.${fn} must be a function`);
    }
  }
  if (domain.initial !== undefined && typeof domain.initial !== 'function') {
    throw new Error('switch: domain.initial must be a function when present');
  }
  if (domain.view !== undefined && typeof domain.view !== 'function') {
    throw new Error('switch: domain.view must be a function when present');
  }
}