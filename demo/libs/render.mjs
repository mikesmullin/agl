// Terminal renderer for demo output: 24-bit ANSI colours + emoji.

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const rgb = (r, g, b) => `\x1b[38;2;${r};${g};${b}m`;

const C = {
  cyan: rgb(85, 210, 255),
  green: rgb(115, 235, 150),
  yellow: rgb(255, 210, 90),
  orange: rgb(255, 150, 70),
  magenta: rgb(225, 130, 255),
  red: rgb(255, 105, 105),
  blue: rgb(120, 160, 255),
  gray: rgb(140, 150, 165),
  dimGray: rgb(90, 100, 115),
  white: rgb(235, 240, 245),
};

const paint = (color, text) => `${color}${text}${RESET}`;
const bold = (text) => `${BOLD}${text}${RESET}`;

function bar(value, width, color) {
  const filled = Math.max(0, Math.min(width, Math.round((Number(value) || 0) * width)));
  const cells = '█'.repeat(filled) + paint(C.dimGray, '░'.repeat(width - filled));
  return `${color}${cells}${RESET}`;
}

function gradient(text) {
  const stops = [
    [85, 210, 255],
    [115, 235, 150],
    [255, 210, 90],
    [225, 130, 255],
  ];
  const chars = [...text];
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const t = chars.length <= 1 ? 0 : (i / (chars.length - 1)) * (stops.length - 1);
    const a = stops[Math.floor(t)];
    const b = stops[Math.min(stops.length - 1, Math.ceil(t))];
    const f = t - Math.floor(t);
    const mix = a.map((v, k) => Math.round(v + (b[k] - v) * f));
    out += rgb(...mix) + chars[i];
  }
  return out + RESET;
}

function pct(v) {
  return (Number(v) * 100).toFixed(1).padStart(5) + '%';
}

function wrapLines(text, width = 86) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= width) cur += ' ' + w;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}

function pushWrapped(out, icon, label, text, color) {
  const wrapped = wrapLines(text);
  if (!wrapped.length) return;
  out.push(`     ${icon} ${paint(C.gray, label)} ${paint(color, wrapped[0])}`);
  for (const line of wrapped.slice(1)) out.push(`       ${paint(color, line)}`);
}

function pushBullet(out, icon, key, text, color, extra = '') {
  const wrapped = wrapLines(text, 76);
  out.push(`       ${paint(C.gray, '•')} ${paint(color, key)}${extra}${wrapped[0] ? ' — ' + paint(C.white, wrapped[0]) : ''}`);
  for (const line of wrapped.slice(1)) out.push(`         ${paint(C.white, line)}`);
}

function prettyAnswers(step) {
  const answers = step.answers || {};
  const entries = Object.entries(answers);
  if (!entries.length) return paint(C.gray, '  (no answers)');
  const lines = [];
  for (const [id, ans] of entries) {
    if (ans.type === 'choice') {
      lines.push(`    ${paint(C.white, id)} ${paint(C.gray, '→')} ${paint(C.green, bold(ans.choice))}`);
      const probs = ans.probabilities || {};
      const sorted = Object.entries(probs).sort((a, b) => b[1] - a[1]);
      for (const [key, p] of sorted) {
        const chosen = key === ans.choice;
        const color = chosen ? C.green : C.dimGray;
        const mark = chosen ? '👉' : '  ';
        lines.push(`      ${mark} ${paint(color, key.padEnd(16))} ${bar(p, 22, chosen ? C.green : C.blue)} ${paint(C.gray, pct(p))}`);
      }
      if (ans.confidence != null) {
        const timing = step.ms != null ? `  ${paint(C.cyan, '⏱️ ')}${paint(C.cyan, `${step.ms}ms`)}` : '';
        lines.push(`      ${paint(C.dimGray, 'confidence')} ${paint(C.yellow, String(Number(ans.confidence).toFixed(3)))}${timing}`);
      }
    } else if (ans.type === 'noul') {
      const p = Number(ans.noul ?? 0);
      const color = p >= 0.5 ? C.green : C.orange;
      const label = `${(p * 100).toFixed(1)}%`;
      lines.push(`    ${paint(C.white, id)} ${paint(C.gray, '→')} ${paint(color, bold(label))} ${bar(p, 22, color)} ${paint(C.dimGray, 'p(true)')}`);
    } else if (ans.type === 'score') {
      lines.push(`    ${paint(C.white, id)} ${paint(C.gray, '→')} ${paint(C.magenta, bold(String(ans.score)))}`);
      if (ans.probabilities) {
        for (const [key, p] of Object.entries(ans.probabilities)) {
          lines.push(`      ${paint(C.magenta, key.padEnd(12))} ${bar(p, 22, C.magenta)} ${paint(C.gray, pct(p))}`);
        }
      }
    } else {
      lines.push(`    ${paint(C.white, id)} ${paint(C.gray, '→')} ${paint(C.yellow, JSON.stringify(ans))}`);
    }
  }
  return lines.join('\n');
}

function prettyState(state) {
  if (!state || typeof state !== 'object') return paint(C.gray, String(state));
  const skip = new Set(['stopped', 'analysis', 'analysis_ms', 'analysis_model', 'possible_causes']);
  const bits = [];
  for (const key of Object.keys(state)) {
    if (skip.has(key)) continue;
    const value = state[key];
    if (value === undefined) continue;
    const k = paint(C.dimGray, key);
    let v;
    if (value === null) v = paint(C.dimGray, '∅');
    else if (key === 'node') v = paint(C.cyan, bold(String(value)));
    else if (key === 'severity') v = paint(C.red, bold(String(value)));
    else if (key === 'root_cause') v = paint(C.magenta, bold(String(value)));
    else if (key === 'action' || key === 'check' || key === 'comm' || key === 'closeout') {
      v = paint(C.green, String(value));
    } else if (typeof value === 'boolean') {
      v = value ? paint(C.green, bold('true')) : paint(C.red, bold('false'));
    } else if (Array.isArray(value)) v = paint(C.yellow, `[${value.join(', ')}]`);
    else if (typeof value === 'object') v = paint(C.gray, JSON.stringify(value).slice(0, 80));
    else v = paint(C.white, String(value));
    bits.push(`${k} ${v}`);
  }
  return bits.join(paint(C.dimGray, '  ·  '));
}

const STEP_ICONS = {
  assess: '🚨',
  pick_source: '🔎',
  diagnose: '🧠',
  mitigate: '🛠️ ',
  verify: '✅',
  comms: '📣',
  close: '🏁',
  escalate: '⤴️ ',
  monitor: '👀',
};

function stepIcon(step) {
  const id = Object.keys(step.answers || {})[0] || '';
  return STEP_ICONS[id] || '▸';
}

function systemtwoLines(step) {
  const out = [];
  if (step.state?.analysis) pushWrapped(out, '🤖', 'analysis', step.state.analysis, C.blue);
  const causes = step.state?.possible_causes || [];
  if (causes.length) {
    out.push(`     ${paint(C.magenta, '📋')} ${paint(C.gray, 'possible_causes')} ${paint(C.dimGray, '(llm from runbook)')}`);
    for (const c of causes) pushBullet(out, '  ', c.key, c.text, C.magenta);
  }
  return out;
}

// Information shown BEFORE the decision: what the decider is looking at.
function revealBefore(step, context) {
  const { incident, runbook, rubric } = context || {};
  const id = Object.keys(step.questions || step.answers || {})[0];
  const out = [];

  if (id === 'assess' && rubric?.levels?.length) {
    out.push(`     ${paint(C.cyan, '📋')} ${paint(C.gray, 'severity rubric')} ${paint(C.dimGray, '(GNOC)')}`);
    for (const lvl of rubric.levels) {
      const prefix = `${lvl.key.toUpperCase()} — `;
      const desc = lvl.text.startsWith(prefix) ? lvl.text.slice(prefix.length) : lvl.text;
      const wrapped = wrapLines(desc, 76);
      out.push(`       ${paint(C.gray, '•')} ${paint(C.yellow, lvl.key.toUpperCase())}${wrapped[0] ? ' — ' + paint(C.white, wrapped[0]) : ''}`);
      for (const line of wrapped.slice(1)) out.push(`         ${paint(C.white, line)}`);
    }
  } else if (id === 'mitigate' && runbook) {
    out.push(`     ${paint(C.green, '📖')} ${paint(C.gray, 'runbook')} ${paint(C.white, `${incident?.id?.toLowerCase() ?? 'runbook'}.md SOPs`)}`);
    const applied = step.state?.applied_sops || [];
    for (const sop of runbook.sops) {
      const tried = applied.includes(sop.id);
      const extra = tried ? ` ${paint(C.red, '(already tried)')}` : '';
      pushBullet(out, '  ', sop.id, sop.title, tried ? C.dimGray : C.green, extra);
      const riskWrapped = wrapLines(sop.risk, 74);
      if (riskWrapped.length) {
        out.push(`         ${paint(C.dimGray, 'risk:')} ${paint(C.orange, riskWrapped[0])}`);
        for (const line of riskWrapped.slice(1)) out.push(`               ${paint(C.orange, line)}`);
      }
    }
  } else if (id === 'verify' && incident?.checks) {
    out.push(`     ${paint(C.green, '✅')} ${paint(C.gray, 'recovery checks')}`);
    for (const [key, desc] of Object.entries(incident.checks)) {
      pushBullet(out, '  ', key, desc, C.green);
    }
  }
  return out;
}

// Information shown AFTER the decision: what the choice revealed / caused.
function revealAfter(step, context) {
  const { incident } = context || {};
  const id = Object.keys(step.questions || step.answers || {})[0];
  const ans = (step.answers || {})[id];
  const out = [];

  if (id === 'pick_source' && ans?.choice && ans.choice !== 'stop') {
    const ev = incident?.evidence?.[ans.choice];
    if (ev) pushWrapped(out, '🔬', `evidence[${ans.choice}]`, ev, C.cyan);
  } else if (id === 'verify') {
    const ok = step.state?.healthy;
    const checkKey = ans?.choice;
    const checkDesc = incident?.checks?.[checkKey] || checkKey;
    if (ok === true) {
      pushWrapped(out, '🌡️', 'simulated environment:', `healthy — check passed: ${checkDesc}`, C.green);
    } else if (ok === false) {
      pushWrapped(out, '🌡️', 'simulated environment:', `still degraded — check failed: ${checkDesc} (try another SOP)`, C.red);
    }
  } else if (id === 'comms' && incident?.policy) {
    pushWrapped(out, '📜', 'policy', incident.policy, C.yellow);
  }
  return out;
}

export function renderOutcome(out, context = {}) {
  const incident = context?.incident ?? context;
  const title = 'INVESTIGATOR — agl + decider incident response benchmark';
  console.log();
  console.log(`  ${gradient(title)}`);
  console.log(`  ${paint(C.dimGray, '─'.repeat(title.length + 4))}`);
  const id = incident?.id ?? String(out.state?.incident ?? '');
  const name = incident?.title ? ` — ${incident.title}` : '';
  console.log(`  ${paint(C.cyan, '🧭')} ${paint(C.gray, 'incident')} ${paint(C.white, bold(id + name))}`);
  if (incident?.service) {
    console.log(`  ${paint(C.cyan, '🛰️ ')} ${paint(C.gray, 'service')} ${paint(C.white, incident.service)}`);
  }
  if (incident?.impact) {
    console.log(`  ${paint(C.cyan, '💥')} ${paint(C.gray, 'impact')} ${paint(C.white, incident.impact)}`);
  }
  console.log();

  for (const row of out.trace || []) {
    if (row.type === 'step') {
      if (row.questions?.diagnose && row.state?.analysis) {
        const model = row.state.analysis_model ?? 'llm';
        const ms = row.state.analysis_ms != null ? ` · ${row.state.analysis_ms}ms` : '';
        console.log(`  🤖 ${paint(C.yellow, 'systemtwo')} ${paint(C.dimGray, `· analyze evidence · ${model}${ms}`)}`);
        for (const line of systemtwoLines(row)) console.log(line);
        console.log();
      }
      const icon = stepIcon(row);
      const source = row.source === 'systemone'
        ? paint(C.cyan, 'systemone')
        : paint(C.yellow, 'trace');
      const qs = Object.keys(row.questions || {}).join(', ') || '∅';
      console.log(`  ${icon} ${paint(C.gray, `step ${row.step}`)} ${paint(C.dimGray, `· ${source} · question: ${qs}`)}`);
      console.log(`     ${prettyState(row.state)}`);
      for (const line of revealBefore(row, context)) console.log(line);
      console.log(prettyAnswers(row));
      for (const line of revealAfter(row, context)) console.log(line);
      console.log();
    } else if (row.type === 'drift' || row.type === 'error') {
      console.log(`  ${paint(C.red, '⚠️  ' + row.type.toUpperCase())} ${paint(C.orange, JSON.stringify(row))}`);
    }
  }

  const endedColor = out.ended === 'done' ? C.green : (out.ended === 'failed' ? C.red : C.yellow);
  const endedIcon = out.ended === 'done' ? '🏁' : (out.ended === 'failed' ? '💥' : '⏸️ ');
  console.log(
    `  ${endedIcon} ${paint(C.gray, 'ended:')} ${paint(endedColor, bold(out.ended))}  ` +
    `${paint(C.gray, 'steps:')} ${paint(C.cyan, bold(String(out.steps)))}  ` +
    `${paint(C.gray, 'usage:')} ${paint(C.blue, `in ${out.usage?.input_tokens ?? 0} / out ${out.usage?.output_tokens ?? 0} / req ${out.usage?.requests ?? 0}`)}`,
  );
  console.log(`  ${paint(C.gray, 'final state:')} ${prettyState(out.state)}`);
  console.log();
}

export function renderVerdict(actual, expected) {
  if (!expected) return;
  const fields = Object.keys(expected);
  const mismatches = fields.filter((k) => actual?.[k] !== expected[k]);
  if (!mismatches.length) {
    console.log(`  ${paint(C.green, '✅')} ${paint(C.green, bold('expected outcome matched'))} ${paint(C.dimGray, `(${fields.join(', ')})`)}`);
    console.log();
    return;
  }
  console.log(`  ${paint(C.red, '❌')} ${paint(C.red, bold('expected outcome mismatch'))}`);
  for (const k of mismatches) {
    console.log(`     ${paint(C.gray, k)}: ${paint(C.red, String(actual?.[k]))} ${paint(C.dimGray, '!=')} ${paint(C.green, String(expected[k]))}`);
  }
  console.log();
}
