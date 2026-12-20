# Another Generative Language (AnGeL) 👼

A minimalist agent library in Bun JavaScript — a thin client over an
[aigw](https://github.com/mikesmullin/aigw) gateway.

Provider routing, the model catalog and API keys all live in **aigw**. agl no
longer reads a provider map or stores credentials: every `agent.run()` request
is an OpenAI-shaped POST to the gateway, and every `agent.switch()` decision
call is a POST to its `/v1/systemone`. What's left in agl is the `Agent` class
(`factory()` / `run()` / `Tool()` / `switch()`) and the decision loop.

## Requirements

- [Bun](https://bun.sh/) runtime
- A running [aigw](https://github.com/mikesmullin/aigw) gateway

## Configuration

Two environment variables point agl at the gateway:

| Var | Meaning | Default |
|-----|---------|---------|
| `AIGW` | destination — `host:port` or a full URL | `localhost:1234` |
| `AIGW_KEY` | bearer token sent as `Authorization` | *(none)* |

A schemeless `AIGW` becomes `https://` (aigw redirects plain HTTP to TLS when a
cert is configured). Hostname verification is skipped for https so a
`localhost` destination works against a cert that names an IP or hostname; the
chain is still verified against the system trust store. Pass `ca_file` to
`Agent.factory()` to trust a specific CA.

```sh
AIGW=localhost:1234 bun src/agents/home.mjs 'turn off desk light'
AIGW=10.1.10.49:1234 AIGW_KEY=$AIGW_LAN_KEY bun src/agents/home.mjs 'turn on my desk light'
```

## Usage

Model strings are passed through to aigw verbatim — `default`, `local:<alias>`,
or `<provider>:<alias>`. Omit `model` (or pass `null` / `''`) to use the bare
word `default`, which aigw resolves to its own `default_model`.

```js
import Agent from 'agl-ai';

// Uses aigw's default model.
const agent = await Agent.factory({
  system_prompt: 'You are a helpful assistant.',
});

// Or name a model the gateway knows about.
const grok = await Agent.factory({
  model: 'local:qwen4-35b-a3b-gsq-basalt',
  system_prompt: 'You are a helpful assistant. The date is {{date}}.',
  locals: { date: new Date().toLocaleString() }, // optional Handlebars-like substitution
  reasoning_effort: 'high', // optional; omitted/blank → server default
});
const result = await grok.run({ prompt: 'What is 2+2?' });

// Tool calling
const agent = await Agent.factory({
  model: 'default',
  system_prompt: 'Use the roulette_wheel function to check if the customer won.',
  output_tool: { type: 'boolean' },
  parallel_tools: true, // execute multiple tool calls concurrently (default: false)
  max_turns: 5, // cap provider rounds when output_tool is required (default 5)
});

agent.Tool('roulette_wheel', 'check if the square is a winner', {
  v1: { type: 'integer' },
}, ['v1'], async (ctx, { v1 }) => {
  return ctx.magic_num == v1 ? 'winner' : 'loser';
});

const result = await agent.run({ prompt: 'Put my money on square eighteen', magic_num: 18 });
// => true
```

`locals` is optional. When it is a plain object, `system_prompt` is compiled as
a Handlebars-like template (`{{name}}`, `{{#if}}` / `{{#unless}}` / `{{#each}}` /
`{{#with}}`, whitespace `~`, `\{{escape}}`) against those values, once at
factory time. Omit `locals` and the prompt is unchanged — including any literal
`{{...}}`. Implementation: [src/lib/mini-handlebars.mjs](src/lib/mini-handlebars.mjs)
(no extra dependency).

### Factory options

`model`, `decision_model`, `system_prompt`, `locals`, `output_tool`,
`tool_choice`, `parallel_tools`, `reasoning_effort`, `max_tokens`,
`temperature`, `chat_template_kwargs`, `stream`, `on_delta`, `retain_history`,
`max_turns`, `retries`, `timeout_ms`, `base_url`, `api_key`, `ca_file`.

`base_url` / `api_key` / `ca_file` override `AIGW` / `AIGW_KEY` for a single
agent. `retries` sets extra retry attempts (default 5 total, exponential
backoff with jitter). `timeout_ms` caps a single provider call (default
180000; disabled while streaming).

## Decision loops — `agent.switch()`

A second loop shape, for **System One** (decision) models. `agent.run()` is
"the model decides, AGL executes". `agent.switch()` is the inverse: **your
code offers a short list of typed questions, the model picks, your code
transitions, and the run ends when there are no questions left.**

It is driven by the gateway's native decision endpoint (`POST /v1/systemone`),
not by chat completions. One request answers every question at a state, each
answer carries a probability distribution, and **no tokens are generated**
(`output_tokens` is always 0), so a step costs prefill only. The decision model
must be a `local:<alias>` target that aigw can route to a decision server.

```js
import Agent, { pick } from 'agl-ai';

const domain = {
  name: 'triage',
  version: '0.1.0',
  limits: { steps: 8 },

  initial: ({ ticket }) => ({ ticket, read: [], team: null }),

  // `{}` ENDS the run
  questions: (s) => {
    if (s.team) return {};
    return {
      next: pick([
        ...unread(s).map((l) => ({ key: l, text: `Read ${l}` })),
        { key: 'stop', text: 'Stop: enough evidence', priority: -1 },
      ], { instructions: 'Which log should be read next?' }),
      enough: { type: 'bool', instructions: 'Enough evidence to assign a team?' },
      team: {
        type: 'choice',
        instructions: 'Which team should own this ticket?',
        criteria: { billing: 'Billing and payments', infra: 'Infrastructure' },
      },
      urgency: {
        type: 'score',
        instructions: 'How urgent is this?',
        criteria: ['can wait', 'this week', 'today', 'right now'],
      },
    };
  },

  transition: (s, a) =>
    a.next.choice === 'stop' || a.enough.value
      ? { ...s, team: a.team.choice, urgency: a.urgency.score }
      : { ...s, read: [...s.read, { log: a.next.choice, text: LOGS[a.next.choice] }] },

  view: (s) => ({ ticket: s.ticket, read: s.read }), // what the model reads
};

const agent = await Agent.factory({
  decision_model: 'local:h2o-lightning-4b', // System One (decision) via aigw
});

const out = await agent.switch({
  domain,
  input: { ticket: 'Card declined at checkout and the customer was charged twice.' },
  trace: './runs/t1.jsonl',
});
// → { state, answers, trace, steps, ended, usage }
//   ended: 'done' | 'step limit' | 'failed' | 'drift' | 'aborted'
```

### Question and answer types

| Question | Answer |
|---|---|
| `{type:'choice', instructions, criteria:{key:desc}}` | `{choice, probabilities, probability, confidence, option?, source}` |
| `{type:'score', instructions, criteria:[lowest,…,highest]}` | `{score, legend, probabilities, confidence, source}` |
| `{type:'noul'` (alias `'bool'`)`, instructions}` | `{noul, value, bool_threshold, source}` |

`pick(options, { instructions })` turns a list of `{key, text, priority?}` into
a `choice` question; higher `priority` sorts first, so a terminal option goes
last with a negative one. The chosen option object comes back on the answer as
`option`.

### What the numbers mean

Every answer carries a `source`, because the sources are **not the same kind
of evidence**:

| `source` | Meaning |
|---|---|
| `systemone` | a distribution measured by the decision model |
| `trace` | replayed from a recorded run — no model involved |

The decision server's own caveat is carried, not papered over: *"The
probabilities are scaled with the temperatures stored in the model file. They
are not guaranteed to be calibrated for your data."* So these are **measured
probabilities under the model's own temperature, not calibrated ones**.

`confidence` is the endpoint's 0–1 spread measure (0 = all options equally
likely) — it is **not** a probability of being correct.

A `noul` answer is only *the probability that the answer is true*. Collapsing
it to a boolean is AGL's decision, not the model's, so the threshold is
explicit (`bool_threshold`, default `0.5`) and the raw number is kept
alongside the derived `value`.

### Trace, replay, fork

```jsonl
{"v":1,"type":"meta","domain":"triage","version":"0.1.0","decision_model":"local:h2o-lightning-4b","mode":"run","started":"…"}
{"v":1,"type":"step","step":0,"source":"systemone","state":{…},"view":{…},"questions":{…},"answers":{…}}
{"v":1,"type":"end","ended":"done","steps":4,"state":{…}}
```

```js
await agent.switch({ domain, replay: './runs/t1.jsonl' }); // zero requests, free
await agent.switch({ domain, replay: jsonlString });       // content also accepted
await agent.switch({ domain, replay: trace, fork: 3 });    // replay 3 steps, then go live
```

A replay needs **no endpoint at all** — `decision_model` is only required for
a live run or a fork.

Replay does not merely read the answers back. It **re-runs `questions()` and
`transition()` from each recorded state and checks the recorded questions still
match**. If the domain changed since the trace was written, the run ends
`'drift'` and names the divergence instead of silently producing a different
answer. The trace is *evidence*; the verdict is re-derived from it.

## Running

```sh
bun src/agents/home.mjs turn on my desk light     # run an agent via aigw
DEBUG=1 bun src/agents/home.mjs set lights red    # with debug logging
```

## Related

- [aigw](https://github.com/mikesmullin/aigw) — the gateway agl talks to (provider routing, keys, model catalog).
- [agl-agents](https://github.com/mikesmullin/agl-agents) — example agent implementations.
- [agl-rs](https://github.com/mikesmullin/agl) — the Rust port of this library.