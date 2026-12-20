// A combined agl + decider incident-response demo.
//
// Each run picks a random incident snapshot from demo/fixtures/incidents/ (set
// INCIDENT=<id> to choose one), loads its runbook and the GNOC severity rubric,
// and asks the decider to follow a realistic SRE sequence:
//
//   assess -> pick_source -> diagnose -> mitigate -> verify -> comms -> close
//
// The LLM (agl Agent.run with an output tool) reads the selected evidence and
// runbook and produces `possible_causes`; the System One decider then chooses
// among them, picks a runbook SOP, and is checked against a tiny simulated
// environment.
//
// Usage:
//   bun demo/investigator.mjs
//

import Agent, { pick } from '../src/agent.mjs';
import { pickIncident } from './libs/incidents.mjs';
import { loadRunbookText, parseRunbook, loadSeverityRubric } from './libs/runbooks.mjs';
import { applySop } from './libs/environment.mjs';
import { initialState } from './libs/state.mjs';
import { analyzeEvidence } from './libs/analysis.mjs';
import { renderOutcome, renderVerdict } from './libs/render.mjs';

const incident = pickIncident();
const runbookMd = loadRunbookText(incident.id);
const runbook = parseRunbook(runbookMd);
const rubric = loadSeverityRubric();

// Evidence sources: the four observability pillars available for an incident.
// Each entry maps a snapshot `evidence` key to the label shown to the decider;
// `pick_source` offers whichever sources have not been inspected yet, so the
// investigation can explore them in any order and avoid re-checking one twice.
const AREAS = [
  ['logs', 'Application logs'],
  ['metrics', 'Error rate and latency metrics'],
  ['traces', 'Distributed traces'],
  ['changes', 'Recent changes and feature flags'],
];

// The LLM half of the demo: reads the selected evidence + runbook and returns
// structured JSON via an output tool. Its `possible_causes` list becomes the
// candidate set the System One decider chooses from in `diagnose`.
const analyzer = await Agent.factory({
  model: process.env.LLM_MODEL || 'default',
  max_turns: 3,
  system_prompt: `You are an SRE analysis assistant.
Read the incident snapshot, the selected evidence, and the runbook.
Identify the plausible causes from the runbook Troubleshooting Guide (TSG)
"Likely Causes" column that fit the evidence.
Call the report_analysis tool with a one-sentence summary and possible_causes.
Format each possible cause as "cause_id: description" using the exact
backticked cause ids from the TSG table, most likely first.`,
  output_tool: {
    name: 'report_analysis',
    description: 'Report the evidence analysis and candidate causes.',
    parameters: {
      summary: { type: 'string', description: 'One-sentence summary of what the evidence shows.' },
      possible_causes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Candidate causes as "cause_id: description" using exact runbook TSG cause ids, most likely first.',
      },
    },
    required: ['summary', 'possible_causes'],
  },
});

// Incident Response lifecycle
// --------------------------
// The FSM below models a standard SRE incident-response process:
//
//   1. Assess (triage) — classify severity using the GNOC severity rubric.
//   2. pick_source — choose which evidence source to inspect next.
//   3. Diagnose — choose a root cause from the LLM's possible_causes list.
//   4. Mitigate — apply a runbook SOP (the simulated environment reacts).
//   5. Verify — choose a recovery check; failure loops back to mitigate.
//   6. Communicate — follow the incident communication policy.
//   7. Close — schedule a blameless postmortem and preserve the trace.
//
// Escalate is the fallback when evidence is insufficient or SOPs are exhausted,
// and Monitor holds low-severity incidents. Each state asks one typed question
// and its `next` guard decides whether to continue, backtrack, escalate, halt.
const fsm = {
  assess: {
    ask: () => pick(rubric.levels, {
      instructions: 'Classify incident severity using the GNOC severity rubric in the snapshot.',
    }),
    next: (s, a) =>
      ['sev3', 'sev4', 'sev5'].includes(a.assess.choice) ? 'monitor' : 'pick_source',
    apply: (s, a) => ({ ...s, severity: a.assess.choice }),
  },
  pick_source: {
    ask: (s) => pick([
      ...AREAS.filter(([key]) => !s.seen.includes(key))
        .map(([key, text]) => ({ key, text })),
      { key: 'stop', text: 'Stop collecting evidence', priority: -1 },
    ], { instructions: 'Which evidence source should be investigated next?' }),
    next: (s, a) => (a.pick_source.choice === 'stop' ? 'escalate' : 'diagnose'),
    apply: async (s, a) => {
      if (a.pick_source.choice === 'stop') return { ...s, stopped: true };
      const area = a.pick_source.choice;
      const analysis = await analyzeEvidence(analyzer, {
        incident,
        runbookMd,
        runbook,
        area,
        evidence: incident.evidence?.[area] ?? '',
      });
      return {
        ...s,
        target: area,
        seen: [...s.seen, area],
        analysis: analysis.summary,
        analysis_ms: analysis.ms,
        analysis_model: analysis.model,
        possible_causes: analysis.possible_causes,
      };
    },
  },
  diagnose: {
    ask: (s) => pick([
      ...(s.possible_causes?.length
        ? s.possible_causes
        : [{ key: 'unknown', text: 'Unknown / insufficient evidence' }])
        .map((c) => ({ key: c.key, text: c.text })),
      { key: 'unknown', text: 'Unknown / insufficient evidence' },
    ], { instructions: 'Choose the root cause best supported by the LLM analysis and evidence.' }),
    next: (s, a) => (a.diagnose.choice === 'unknown' ? 'pick_source' : 'mitigate'),
    apply: (s, a) => ({ ...s, root_cause: a.diagnose.choice }),
  },
  mitigate: {
    ask: (s) => pick([
      ...runbook.sops
        .filter((sop) => !(s.applied_sops || []).includes(sop.id))
        .map((sop) => ({ key: sop.id, text: `${sop.title} — risk: ${sop.risk}` })),
      { key: 'escalate', text: 'Escalate to incident commander' },
    ], { instructions: 'Choose the safest immediate SOP from the runbook for the diagnosed root cause.' }),
    next: (s, a) => (a.mitigate.choice === 'escalate' ? 'escalate' : 'verify'),
    apply: (s, a) => (a.mitigate.choice === 'escalate'
      ? { ...s, action: 'escalate' }
      : applySop(runbook, s, a.mitigate.choice)),
  },
  verify: {
    ask: () => pick(
      Object.entries(incident.checks).map(([key, text]) => ({ key, text })),
      { instructions: 'Which check should gate recovery before closing the incident?' },
    ),
    next: (s, a) => {
      if (s.healthy) return 'comms';
      const remaining = runbook.sops.some((sop) => !(s.applied_sops || []).includes(sop.id));
      return remaining ? 'mitigate' : 'escalate';
    },
    apply: (s, a) => ({ ...s, check: a.verify.choice }),
  },
  comms: {
    ask: () => pick([
      { key: 'status', text: 'Post a status-page update and notify the on-call channel' },
      { key: 'silent', text: 'No communication needed yet' },
      { key: 'exec', text: 'Page executives immediately' },
    ], { instructions: 'Apply the communication policy in the snapshot to choose the next step.' }),
    next: () => 'close',
    apply: (s, a) => ({ ...s, comm: a.comms.choice }),
  },
  close: {
    ask: () => pick([
      { key: 'postmortem', text: 'Schedule a blameless postmortem and save snapshot + trace' },
      { key: 'drop', text: 'Close with no follow-up' },
    ], { instructions: 'How should the incident be closed out?' }),
    next: () => null,
    apply: (s, a) => ({ ...s, closeout: a.close.choice }),
  },
  escalate: {
    ask: () => pick([
      { key: 'handoff', text: 'Hand off to incident commander with an evidence summary' },
      { key: 'continue', text: 'Continue collecting evidence' },
    ], { instructions: 'Root cause is unclear; what should happen next?' }),
    next: (s, a) =>
      a.escalate.choice === 'continue' && !s.stopped && s.seen.length < AREAS.length
        ? 'pick_source'
        : null,
  },
  monitor: {
    ask: () => ({
      type: 'bool',
      instructions: 'Is degradation still within low-severity (SEV3+) bounds?',
    }),
    next: (s, a) => (a.monitor.value ? null : 'pick_source'),
  },
};

const domain = {
  name: 'incident-response',
  version: '0.2.0',
  limits: { steps: 16 },
  initial: () => initialState(incident),
  questions: (s) => {
    const state = fsm[s.node];
    return state ? { [s.node]: state.ask(s) } : {};
  },
  transition: async (s, a) => {
    const state = fsm[s.node];
    const applied = state.apply ? await state.apply(s, a) : s;
    return { ...applied, node: state.next(applied, a) };
  },
  view: (s) => {
    const { expected, ...snapshot } = incident;
    return { ...s, incident: snapshot, runbook: runbookMd, severity_rubric: rubric.text };
  },
};

const deciderAgent = await Agent.factory({
  decision_model: process.env.DECISION_MODEL || 'local:h2o-lightning-4b',
});

const out = await deciderAgent.switch({ domain, input: {} });

renderOutcome(out, { incident, runbook, rubric });
renderVerdict(out.state, incident.expected);
