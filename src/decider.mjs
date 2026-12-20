// Most agent loops invert the ordinary pattern: a language model is given a
// prompt and emits free text, then code tries to parse an answer out of it.
//
// In a decision loop, deterministic code owns the state and asks a short list
// of typed questions; the model only chooses among the offered options (or
// returns a probability/score) and generates no prose. That makes each step
// cheap (prefill only, no decode tokens), structured by construction, and
// auditable: every step records the state, view, questions, and answers.
//
// Because the caller controls the question set and the transition function,
// the loop is also deterministic around the model's judgments, and a recorded trace
// can be replayed with zero requests, forked to explore a different branch,
// or checked for drift when the domain changes.
//
// See demo/investigate.mjs for a runnable multi-step FSM example.
//
import {
  DEFAULT_STEP_LIMIT,
  toWireQuestions,
  normalizeAnswers,
  rawForTrace,
  validateDomain,
} from './lib/questions.mjs';
import { stableStringify, parseTrace } from './lib/trace.mjs';

// The Decider class — the System One decision loop.
//
// Constructor:
//   new Decider({ domain, decide, describe, bool_threshold, signal })
//
// Methods:
//   run({ input, state, replay, fork })  run the decision loop
//
// Module exports: Decider (default).
export default class Decider {
  // Create a decision-loop runner.
  //
  // @param domain          object with questions(), transition(), optional
  //                       initial(), view(), name, version, limits
  // @param decide          async ({ state, questions, signal }) => decision
  //                       response; required for live runs, omitted for replay
  // @param describe        decision model label recorded in the trace meta
  // @param bool_threshold  threshold for noul/bool answers (default: 0.5)
  // @param signal          AbortSignal for cancellation
  constructor({ domain, decide = null, describe = null, bool_threshold = 0.5, signal = null } = {}) {
    this.domain = domain;
    this.decide = decide;
    this.describe = describe;
    this.bool_threshold = bool_threshold;
    this.signal = signal;
  }

  // Run the decision loop until the domain returns no questions, the step
  // limit is reached, the run is aborted, or replay drifts/exhausts.
  //
  // @param input   domain input passed to initial() on a fresh run
  // @param state   explicit starting state (overrides initial())
  // @param replay  JSONL trace string or array of trace rows to replay
  // @param fork    replay this many steps, then continue live
  // @returns       { state, answers, trace, steps, ended, usage }
  async run({ input, state: startState, replay = null, fork = null } = {}) {
    const { domain, decide, describe, bool_threshold, signal } = this;
    validateDomain(domain);
    const replayRows = replay ? parseTrace(replay) : null;
    const replaySteps = replayRows ? replayRows.filter((r) => r?.type === 'step') : null;
    const replayUpTo = replayRows
      ? fork == null
        ? replaySteps.length
        : Math.max(0, Math.min(Number(fork), replaySteps.length))
      : 0;
    const live = !replayRows || replayUpTo < replaySteps.length || fork != null;
    if (!replayRows && typeof decide !== 'function') {
      throw new Error('switch: a `decide` function is required for a live run');
    }
    const stepLimit = Math.max(1, Number(domain.limits?.steps) || DEFAULT_STEP_LIMIT);
    let state;
    if (startState !== undefined) state = startState;
    else if (replayRows && replaySteps.length) state = replaySteps[0].state;
    else if (typeof domain.initial === 'function') state = domain.initial(input);
    else state = input ?? {};
    const trace = [
      {
        v: 1,
        type: 'meta',
        domain: domain.name ?? null,
        version: domain.version ?? null,
        decision_model: describe,
        mode: replayRows ? (fork == null ? 'replay' : `fork:${replayUpTo}`) : 'run',
        started: new Date().toISOString(),
      },
    ];
    let steps = 0;
    let ended = 'done';
    let lastAnswers = null;
    const usage = { input_tokens: 0, output_tokens: 0, requests: 0 };
    while (true) {
      if (signal?.aborted) {
        ended = 'aborted';
        break;
      }
      if (steps >= stepLimit) {
        ended = 'step limit';
        break;
      }
      const questions = await domain.questions(state);
      if (!questions || Object.keys(questions).length === 0) break;
      const wire = toWireQuestions(questions);
      const view = typeof domain.view === 'function' ? domain.view(state) : state;
      let answers;
      let source;
      let ms = null;
      const recorded = replaySteps?.[steps];
      const useRecorded = recorded && steps < replayUpTo;
      if (useRecorded) {
        if (stableStringify(recorded.questions) !== stableStringify(wire)) {
          trace.push({
            v: 1,
            type: 'drift',
            step: steps,
            expected: recorded.questions,
            actual: wire,
          });
          ended = 'drift';
          break;
        }
        answers = normalizeAnswers(recorded.answers, questions, {
          source: 'trace',
          boolThreshold: bool_threshold,
        });
        source = 'trace';
      } else {
        if (!live || typeof decide !== 'function') {
          ended = 'trace exhausted';
          break;
        }
        const started = Date.now();
        const raw = await decide({ state: view, questions: wire, signal });
        ms = Date.now() - started;
        answers = normalizeAnswers(raw?.answers, questions, {
          source: 'systemone',
          boolThreshold: bool_threshold,
        });
        source = 'systemone';
        const u = raw?.usage || {};
        usage.input_tokens += Number(u.input_tokens) || 0;
        usage.output_tokens += Number(u.output_tokens) || 0;
        usage.requests += 1;
      }
      trace.push({
        v: 1,
        type: 'step',
        step: steps,
        source,
        state,
        view,
        questions: wire,
        answers: rawForTrace(answers),
        ...(ms != null ? { ms } : {}),
      });
      lastAnswers = answers;
      steps += 1;
      let next;
      try {
        next = await domain.transition(state, answers);
      } catch (err) {
        trace.push({ v: 1, type: 'error', step: steps - 1, message: String(err?.message || err) });
        ended = 'failed';
        break;
      }
      if (next === undefined) {
        ended = 'failed';
        trace.push({
          v: 1,
          type: 'error',
          step: steps - 1,
          message: 'domain.transition returned undefined',
        });
        break;
      }
      state = next;
    }
    trace.push({ v: 1, type: 'end', ended, steps, state });
    return { state, answers: lastAnswers, trace, steps, ended, usage };
  }
}