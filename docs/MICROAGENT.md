# Microagents

> **Agent (superset) vs. microagent (subset).** An *agent* is any AGL agent — any
> `Agent.factory` workflow, including conversational, multi-tool, multi-turn agents
> (e.g. a chat assistant). A *microagent* is the **focused subset** of agents defined
> below. The rules in this document apply to **microagents**, not to agents in general.
> Conversational/multi-decision agents are legitimate; they simply are not microagents
> and are not held to this contract.

A microagent is a small, **focused** decision unit that mixes naturally with deterministic
script code. Its simplicity is about **focus, not size**: it brings the model's full
attention to bear on answering exactly one question.

## General Shape

- A function wraps one microagent workflow.
- Inside that function:
  - Call `Agent.factory(...)` once.
  - Register zero or more tools with `microagent.Tool(...)`.
  - Call `microagent.run(...)` once.
  - Return one result.
- In this codebase, prefer assigning the wrapper directly onto `_G` when the module exists only to register shared behavior.

## Core Definition

- A microagent exists to answer **one question** — to make exactly one subjective decision.
- That answer is delivered as **exactly one final tool call** (the output tool). Multiple
  output parameters are fine: they are parts of one answer, not multiple decisions.
- The output should be structured and strongly typed via tool-call schema, so deterministic
  code can consume it reliably.
- If you find yourself needing two *independent* decisions, split that into multiple microagents.
- If a branch can be handled with a cheap deterministic rule, regex, lookup, or parser, do that instead of creating a microagent.

## Prompt And Schema Responsibilities

- **Focus, not size.** A microagent's system prompt may be arbitrarily large — it can load
  whole migration guides, rulebooks, linter findings, or other files from disk. Length is
  not a defect. What matters is that *all* of that context is aimed at answering the single
  question. There is **no** minimal-prompt requirement.
- System prompts should focus on decision intent, constraints, and the quality bar — but
  may include as much domain knowledge as the one decision genuinely needs.
- Pushing detailed field semantics into the output schema descriptions is good practice, but
  it is fine for the prompt to also carry the domain rules required to make the decision.
- Prefer schema names that match the domain language used by the caller, such as `headline`, `description`, `applies_if`, `formatting_instructions`, and `action_taken`.

## Duplication (a discipline, not a hard rule)

These keep a prompt lean when leanness helps, but are **not** requirements — a focused
microagent may legitimately restate context in the prompt when that sharpens the decision:

- Prefer to let output tool parameter types/descriptions carry return-shape semantics.
- Prefer to let `microagent.Tool(...)` definitions carry tool behavior.
- Prefer to assemble final display strings in deterministic code rather than the prompt.

## Input Style

- User prompts should pass runtime values in explicit XML-style tags.
- Keep tag payloads deterministic and clean: preprocessed text, selected context, IDs, and similar inputs.
- Prefer tag names that describe meaning, not implementation history, such as `email-content`, `user-instruction`, `rule-logic`, and `execution-outcome`.
- Only pass context the model actually needs for the decision. Remove stale or derived inputs that deterministic code already knows.

## Architectural Role

- Deterministic code handles I/O, shell commands, parsing, retries, validation, and side effects.
- Microagents handle subjective interpretation: classification, recommendation, intent mapping, and relevance checks.
- Deterministic code executes the chosen action and persists state.
- Deterministic code should also normalize final presentation for humans, such as building the final summary string or selecting which fields to persist.
- Tool-backed microagents should expose domain actions with small, literal names that mirror the real operations being executed.

## Practical Quality Checks

The three load-bearing invariants of a microagent:

- **Single decision** — one question, one `Agent.factory`, one `run`, one final output tool
  call. (Multiple output parameters are fine.)
- **Typed output** — a clear, strongly-typed output schema the caller can consume directly.
- **Deterministic boundary** — I/O, parsing, formatting, persistence, and retries live in the
  calling deterministic code, not inside the model.

Supporting good practices (not pass/fail):

- Return the model result in a shape the caller can use directly, with any final string formatting handled outside the model.
- Remove incidental logging, adapter code, and legacy wrapper exports when they do not improve correctness.
- Prefer simplification that reduces moving parts across the boundary: fewer aliases, fewer compatibility shapes, fewer invented abstractions.

## Qualities Seen In Retrospect

- The better microagents became narrower: they classify, extract, recommend, or summarize one thing and stop there.
- The better prompts became more *focused* — every line, however long the prompt, serving the single decision; the schema descriptions carried the precision.
- The better interfaces became more explicit: XML-tagged inputs in, typed fields out.
- The better implementations left operational work in deterministic code and kept the model on judgment tasks.
- The better refactors removed unnecessary microagents entirely when plain code was both cheaper and more reliable.

---

## Appendix: Cloudflare Clairic (System One extraction) compared

*Research note, appended 2026-12-19. Cloudflare Clairic is a different rung of
the same ladder, not a competitor to microagents.*

### What Clairic is

A model from Cloudflare's Workers AI team — preview 19 Oct 2026, open weights
(Apache 2.0) 18 Nov 2026 — billed as the first **"System One *extraction*"
model**. You send a `state` (text + optional images/PDFs) plus a schema of
**typed fields**, and it returns one typed value per field: extracted verbatim
(with character spans), computed, estimated within your `min`/`max` (median +
p10–p90), or forecasted up to 64 steps. No prose generation, input-tokens-only
billing, sub-second answers, and every answer carries `p_null` + confidence.
Cloudflare frames the family as a cascade: *"Extraction models turn raw input
into typed values, decision models turn values into decisions, and LLMs turn
decisions into words."* Clairic is the **extract** rung; Jev/Clef are the
**decide** rung; LLMs write the words.

### Clairic vs. the MICROAGENT concept

| Dimension | MICROAGENT (this doc) | Cloudflare Clairic |
|---|---|---|
| **What it is** | A *discipline* for structuring LLM agent code | A *specific model* with a fixed API |
| **Model class** | System Two — generative LLM via `Agent.factory`/`run` | System One — extraction, one parallel pass, no token generation |
| **Unit of work** | **One subjective decision** (classify, recommend, map intent, relevance) | **One request = many typed fields** (extract, compute, estimate, forecast) |
| **Output contract** | Exactly one final tool call, typed via JSON schema | One typed value per field, always a valid value of the declared type **or `null`** |
| **Uncertainty** | Not in the contract (you'd bolt on a field) | Built-in: `p_null`, confidence, intervals, spans, per-field `null_threshold` |
| **Deterministic boundary** | Core invariant — code does I/O, parsing, retries, formatting | Same philosophy, stated bluntly: *"extract inputs with Clairic, do the math in code"* |
| **Focus** | One question, full attention; split independent decisions into separate microagents | Many fields per request (split across parallel passes); focus is per-field, not per-request |
| **Cost / latency** | LLM tokens, slower, output-token cost | Input-tokens-only, p50 ≈ 155–358 ms, no output-token charge |
| **Guarantee** | Typed *shape* (you still validate) | **Format** guaranteed, truth not — *"well formed, not necessarily correct"* |
| **Grounding** | — | Character spans back to the source text |

### What this means for this stack

**They are different rungs of the same ladder.** The existing taxonomy already
matches Cloudflare's: agl's `run()` is System Two (generative), and agl's
`switch()`/`/v1/systemone` is System One **decide** (Jev-like Choice/Score/Noul).
Clairic is the System One **extract** rung agl does not have yet. It answers no
Choice/Score/Noul questions — it is not Jev-compatible — so it would not replace
`switch()`; it would sit beside it.

**Where they genuinely overlap:** both enforce the two invariants this doc calls
load-bearing — *typed output* and *deterministic boundary*. Clairic is
essentially the microagent contract productized into a model, but for extraction
rather than judgment. Its `p_null`/confidence/intervals are a richer uncertainty
story than the output-tool contract (which has no built-in confidence), and its
spans give the auditability this doc wants deterministic code to preserve.

**Where they diverge, and why it matters:**

- **One decision vs. many fields.** This doc insists on *one* subjective decision
  per microagent and says to split independent ones. Clairic batches a whole
  schema in one pass. That is fine because they answer different question
  shapes — a microagent asks "which category / should we / is this relevant?"
  (judgment, no ground truth in the input); Clairic asks "what's the total? when
  was it delivered?" (a value the input determines or does not).
- **Generative vs. parallel-pass.** A microagent spends output tokens to emit a
  typed answer; Clairic reads the input once and decodes under type constraints.
  For the structured-output-call workload many microagents reduce to, Clairic is
  dramatically cheaper and faster.
- **The judgment floor.** The genuinely *subjective* microagents —
  recommendation, intent mapping, relevance where the input does not contain the
  answer — still need System Two (or a decide model like Jev/`switch()`).
  Clairic cannot do those.

**The natural extension of this doc's own rule:** *"if a branch can be handled
with a cheap deterministic rule, regex, lookup, or parser, do that instead of
creating a microagent."* Clairic is the model-shaped continuation of that
principle: when the answer is a **typed value** rather than a **judgment**, reach
for an extraction model instead of an LLM. Many microagents in practice are
extraction tasks dressed as decisions ("pull the invoice total," "classify into
these labels") — those are Clairic-shaped and would be cheaper, faster, and more
type-safe served by it. The ones that remain genuinely subjective stay as LLM
microagents (or move to the `switch()` decide loop).

**If Clairic were wired in:** it would be a third loop shape alongside `run()`
and `switch()` — an `extract()` that POSTs `{state, fields}` and gets typed
values + `p_null`/confidence/spans back. aigw could route it as another model
class. It complements rather than replaces the existing two loops.

**Caveat:** Clairic's accuracy claims are Cloudflare's own self-reported evals
against competitors they chose; there are no public extraction benchmarks, and
the docs disagree on input limits (4 vs. 32 images) and on whether it "generates
no tokens" (launch) vs. "generates output tokens but we absorb the cost"
(November rebuild). Worth a hands-on test before betting a microagent class on
it.
