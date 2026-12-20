# AGL implementation notes

## Runtime and gateway

- Runtime: Bun (ES modules, no dependencies).
- Gateway: [aigw](https://github.com/mikesmullin/aigw). AGL is a thin client; provider routing, model catalog and API keys live in the gateway.
- Environment: `AIGW` (destination as `host:port` or full URL, default `localhost:1234`) and `AIGW_KEY` (bearer token, default none).
- A schemeless `AIGW` becomes `https://`; trailing `/` and `/v1` are stripped. HTTPS skips hostname verification but still verifies the chain against the system trust store or a `ca_file`.
- Endpoints: `POST /v1/chat/completions` for `Agent.run()` / `inference()` and `POST /v1/systemone` for `Agent.switch()` / `decisions()`.
- Per-agent overrides: `base_url`, `api_key` and `ca_file` on `Agent.factory()`.

## Agent

`Agent.factory()` accepts: `model`, `decision_model`, `system_prompt`, `locals`, `output_tool`, `tool_choice`, `parallel_tools`, `reasoning_effort`, `max_tokens`, `temperature`, `chat_template_kwargs`, `stream`, `on_delta`, `retain_history`, `max_turns`, `retries`, `timeout_ms`, `base_url`, `api_key` and `ca_file`.

Model strings pass through verbatim: `default`, `local:<alias>` or `<provider>:<alias>`. Omitted or blank `model` sends the bare word `default`, which the gateway resolves through its own default.

- `output_tool` registers a typed final-output tool. `agent.run()` returns its arguments directly when called, nudges the model when it replies in prose and can ask a judge model for recovery coaching on the last turn.
- `Tool(name, description, properties, required, fn)` registers a JSON-schema function tool, or accepts a named function carrying `description`, `parameters` and `required`. The default limit is 256 tools.
- Tool handlers receive `(ctx, args)`, where `ctx` is the object passed to `run()`. String and array results are returned verbatim; other values are JSON-stringified.
- `run({ prompt, skip_user_append?, user_id?, ...ctx })` appends the prompt to retained history when `retain_history` is enabled.
- `locals` is optional. A plain object compiles `system_prompt` with the Handlebars-like engine in `src/lib/mini-handlebars.mjs` (`{{path}}`, `#if`, `#unless`, `#each`, `#with`, `{{else if}}`, `@index`, `@key`, `@first`, `@last`, `this`, `./`, `../`, `~` whitespace control and escaped `\{{...}}`).
- Streaming uses SSE and calls `on_delta(text, { channel })` with `channel` set to `content` or `reasoning`. Reasoning aliases are `reasoning_content`, `reasoning`, `reasoning_text` and `thinking`.
- Retry policy defaults to 5 attempts, 1s exponential backoff up to 30s and a 180s timeout. `retries` adds attempts and `timeout_ms` overrides the per-call limit (disabled while streaming). Network errors, 408, 409, 425, 429 and 5xx responses are retryable; user aborts are not.
- `abort(reason)` rejects the active run with an `AbortError`.
- Retained history lives in `agent.context_window`; `messagesForProvider()` hides invisible, system and reasoning rows and merges consecutive tool-call-only assistant rows. Helpers: `pushContext`, `setContextVisible`, `clearHistory`, `enqueueUserAfterTools`, `history` getter/setter.

## Decider

`Agent.switch()` uses `src/decider.mjs`. It is driven by `POST /v1/systemone`: one request answers every question at a state, each answer carries a probability distribution and no tokens are generated.

Domain contract:

- `name`, `version`: trace metadata.
- `limits.steps`: maximum iterations (default 20).
- `initial(input)`: starting state for a fresh run (optional).
- `questions(state)`: map of question id to question; an empty map ends the run. May be async.
- `transition(state, answers)`: returns the next state; throwing marks the run failed. May be async.
- `view(state)`: what the model sees; defaults to the whole state.

Question types:

| Question | Answer |
|---|---|
| `{ type: 'choice', instructions, criteria: { key: desc } }` | `{ choice, probabilities, probability, confidence, option?, source }` |
| `{ type: 'score', instructions, criteria: [lowest, ..., highest] }` | `{ score, legend, probabilities, confidence, source }` |
| `{ type: 'noul' }` (alias `bool`) | `{ noul, value, bool_threshold, source }` |

`pick(options, { instructions })` builds a `choice` question from `{ key, text, priority? }` options; higher priority sorts first.

Every answer carries `source` (`systemone` or `trace`). Confidence is a 0-1 spread measure, not a probability of correctness. The decision server probabilities use the temperatures stored in the model file and are not guaranteed to be calibrated. A `noul` answer is the probability that the answer is true; the boolean is derived at `bool_threshold` (default 0.5) and the raw probability is kept.

Trace format: JSONL with a `meta` row, one `step` row per decision (`state`, `view`, `questions`, `answers` and live `ms`), optional `drift` / `error` rows and an `end` row. `ended` is one of `done`, `step limit`, `failed`, `drift`, `aborted` or `trace exhausted`.

Replay re-runs `questions()` and `transition()` from each recorded state and checks the recorded questions still match. A domain changed since the trace was written ends `drift` with expected and actual questions. `fork: N` replays N steps and then continues live. Replay needs no decision endpoint.

## Investigator benchmark

`demo/investigator.mjs` combines the loops per incident snapshot:

1. `assess` classifies severity using `demo/fixtures/severity-rubric.md` (SEV1-SEV5).
2. `pick_source` selects an evidence source (logs, metrics, traces or recent changes). Evidence is revealed, then an LLM (`Agent.run()` with an output tool) reads evidence plus the runbook and returns structured JSON `{ summary, possible_causes }`.
3. `diagnose` chooses a root cause from the LLM `possible_causes` or `unknown` to gather more evidence.
4. `mitigate` selects a runbook SOP. `applySop()` in `demo/libs/environment.mjs` marks the environment healthy only for the runbook known-good SOP.
5. `verify` selects a recovery check; a failed check loops back to `mitigate` with tried SOPs excluded and marked.
6. `comms` follows the incident policy and `close` schedules a postmortem.

Fixtures live in `demo/fixtures/incidents/*.json` and `demo/fixtures/runbooks/*.md`. `INCIDENT=INC-2047` pins a scenario; `LLM_MODEL` defaults to `default` and `DECISION_MODEL` defaults to `local:h2o-lightning-4b`.

## Layout

- `src/agent.mjs`: public `Agent` class and re-exports.
- `src/decider.mjs`: `Decider` class.
- `src/lib/`: gateway client, run loop, output-tool handling, tools, decide, retry, messages, questions, trace and mini-handlebars.
- `src/agents/home.mjs`: example home-assistant agent.
- `demo/`: investigator demo, fixtures, runbooks, severity rubric and supporting libs.
- `docs/index.html`: full HTML documentation.
- `docs/MICROAGENT.md`: microagent contract.
