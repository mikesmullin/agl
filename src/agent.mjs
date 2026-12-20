// Usage example: creates an Agent with a weather tool and asks it for the weather in Paris.
//
//   import Agent from 'agl-ai';
//
//   const agent = await Agent.factory({
//     model: 'default',
//     system_prompt: 'You are a helpful assistant.',
//   });
//
//   agent.Tool('get_weather', 'Look up the weather', {
//     city: { type: 'string' },
//   }, ['city'], async (ctx, { city }) => {
//     return `${city}: sunny, 22C`;
//   });
//
//   const result = await agent.run({ prompt: 'What is the weather in Paris?' });
//   const text = Agent.lastAssistantResponse(result);

import { writeFile, mkdir, readFile } from 'fs/promises';
import { dirname } from 'path';
import { applyLocals } from './lib/mini-handlebars.mjs';
import Decider from './decider.mjs';
import { formatTrace } from './lib/trace.mjs';
import { blankModel, toProviderMessage } from './lib/messages.mjs';
import { runLoop } from './lib/run-loop.mjs';
import { decide } from './lib/decide.mjs';

export { aigwUrl, aigwKey, inference, decisions } from './lib/aigw.mjs';
export { isRetryableProviderError, abortError, withProviderRetry } from './lib/retry.mjs';
export { pick } from './lib/questions.mjs';
export { formatTrace, parseTrace } from './lib/trace.mjs';
export { Decider };

// The Agent class — the public entry point of agl.
//
// Instance methods:
//   Tool(name, description, properties, required, fn)  register a tool
//   run({ prompt, ...ctx })                           run the generative tool loop
//   abort(reason)                                     cancel an in-flight run
//   clearHistory() / history getter+setter            manage retained context rows
//   messagesForProvider()                             shape context into provider messages
//   pushContext(item)                                 append a context row
//   setContextVisible(id, visible)                    show/hide context rows
//   enqueueUserAfterTools(content)                    queue user text after tool results
//   switch({ domain, input, replay, fork, trace, ... }) run the System One decision loop
//
// Static methods:
//   factory({ ...options })     construct and configure an Agent
//   lastAssistantResponse(res)  last assistant text in a completion, or null
//
// Module exports: Agent (default), Decider, pick, formatTrace, parseTrace,
// aigwUrl, aigwKey, inference, decisions, isRetryableProviderError, abortError,
// withProviderRetry.
export default class Agent {
  static default = { max_turns: 5 };

  tools = {};

  // Register a tool. Accepts either (name, description, properties, required, fn)
  // or a named function carrying fn.description / fn.parameters / fn.required.
  //
  // @param name        tool name, or a named handler function
  // @param description human-readable tool description
  // @param properties  JSON-schema properties object
  // @param required    array of required property names
  // @param fn          async (ctx, args) => result handler (ctx = run() args)
  Tool(name, description, properties, required, fn) {
    if (typeof name === 'function') {
      fn = name;
      name = fn.name;
      description = fn.description;
      properties = fn.parameters;
      required = fn.required;
    }
    if (typeof name !== 'string' || !name) {
      throw new Error('Tool: first argument must be a name string or a named function');
    }
    if (typeof fn !== 'function') {
      throw new Error(`Tool ${name}: handler is not a function`);
    }
    const maxTools = this.max_tools ?? 256;
    if (!Number.isSafeInteger(maxTools) || maxTools < 1) throw new Error('max_tools must be a positive integer');
    if (!Object.hasOwn(this.tools, name) && Object.keys(this.tools).length >= maxTools) {
      throw new Error(`Tool limit exceeded: maximum ${maxTools} tools allowed`);
    }
    fn._name = name;
    fn._description = description || '';
    fn._properties = properties || {};
    fn._required = required || [];
    this.tools[name] = fn;
  }

  // Create a configured Agent. All options are optional; model defaults to the
  // bare word `default`, which the aigw gateway resolves to its own default.
  //
  // @param model                  gateway model spec (default: `default`)
  // @param decision_model         System One decision model (`provider:model`)
  // @param system_prompt          system prompt; compiled when `locals` is set
  // @param locals                 object of template values for system_prompt
  // @param output_tool            final-output tool spec (`{type, parameters, required, description, name, fn}`)
  // @param tool_choice            provider tool_choice value passed through
  // @param parallel_tools         run multiple tool calls concurrently (default: false)
  // @param reasoning_effort       reasoning effort hint (default: unset)
  // @param max_tokens             provider max_tokens (default: unset)
  // @param temperature            sampling temperature (default: unset)
  // @param chat_template_kwargs   extra chat template kwargs (default: unset)
  // @param stream                 stream responses and invoke on_delta (default: false)
  // @param on_delta               (text, {channel}) => void streaming callback
  // @param retain_history         keep the context window across runs (default: false)
  // @param max_turns              max provider rounds in a run (default: 5)
  // @param retries                extra retry attempts beyond the first
  // @param timeout_ms             per-request timeout in milliseconds
  // @param base_url               override AIGW destination for this agent
  // @param api_key                override AIGW_KEY for this agent
  // @param ca_file                PEM CA certificate file for https
  static async factory({
    model,
    decision_model,
    system_prompt,
    locals,
    output_tool,
    tool_choice,
    parallel_tools,
    reasoning_effort,
    max_tokens,
    temperature,
    chat_template_kwargs,
    stream,
    on_delta,
    retain_history,
    max_turns,
    retries,
    timeout_ms,
    base_url,
    api_key,
    ca_file,
  } = {}) {
    const inst = new Agent();
    // No model → the bare word `default`, which aigw resolves to its own
    // default_model. Model strings are passed through to the gateway verbatim
    // (`default`, `local:<alias>`, `<provider>:<alias>`).
    inst.model = blankModel(model) ? 'default' : String(model).trim();
    inst.decision_model = decision_model ? String(decision_model).trim() : null;
    inst.base_url = base_url ?? null;
    inst.api_key = api_key ?? null;
    inst.ca_file = ca_file ?? null;
    if (retries != null && Number.isFinite(Number(retries))) {
      inst.retry_attempts = Math.max(1, Math.floor(Number(retries)) + 1);
    } else {
      inst.retry_attempts = null;
    }
    const mt = max_turns != null ? Number(max_turns) : Number(Agent.default.max_turns ?? 5);
    inst.max_turns = Number.isFinite(mt) && mt >= 1 ? Math.floor(mt) : 5;
    inst.parallel_tools = parallel_tools ?? false;
    inst.reasoning_effort = reasoning_effort == null ? '' : String(reasoning_effort).trim() || null;
    inst.max_tokens = max_tokens ?? null;
    inst.temperature = temperature ?? null;
    inst.chat_template_kwargs = chat_template_kwargs ?? null;
    inst.timeout_ms = timeout_ms ?? null;
    inst.stream = stream ?? false;
    inst.on_delta = on_delta ?? null;
    inst.retain_history = retain_history ?? false;
    inst.tool_choice = tool_choice;
    inst.context_window = [];
    inst.last_prompt_tokens = null;
    inst.last_completion_tokens = null;
    inst.last_total_tokens = null;
    inst.system_prompt = applyLocals(system_prompt, locals);
    if (output_tool) {
      inst.last_output = null;
      inst.output_tool_name = output_tool?.name || 'final_result';
      const userOutFn = output_tool?.fn;
      const outFn = async (ctx, args) => {
        let result;
        if (userOutFn) {
          result = userOutFn.length <= 1 ? await userOutFn(args) : await userOutFn(ctx, args);
          inst.last_output = result !== undefined ? result : args;
        } else {
          inst.last_output = Object.prototype.hasOwnProperty.call(args, 'output') ? args.output : args;
          result = inst.last_output;
        }
        return result;
      };
      inst.Tool(
        inst.output_tool_name,
        output_tool?.description || 'Report the final result.',
        output_tool?.parameters || { output: { type: output_tool?.type } },
        output_tool?.required || ['output'],
        outFn,
      );
    }
    return inst;
  }

  // Run the generative tool loop for one prompt and return the provider
  // completion object (or the output tool's value when one is configured).
  //
  // @param args           `{ prompt, skip_user_append?, user_id?, ...ctx }`;
  //                       extra fields are passed to tool handlers as `ctx`
  // @param args.prompt    the user prompt string
  // @param args.skip_user_append  do not append the prompt to retained history
  // @param args.user_id  id assigned to the retained user row when appended
  async run(args) {
    this.aborted = false;
    this._abortReason = null;
    this._runAbort = new AbortController();
    const runSignal = this._runAbort.signal;
    return await runLoop(this, args, runSignal);
  }

  // Abort an in-flight run; the aborted run rejects with an AbortError.
  //
  // @param reason  abort message attached to the error (default: 'aborted')
  abort(reason = 'aborted') {
    this.aborted = true;
    this._abortReason = reason || 'aborted';
    const ac = this._runAbort;
    if (ac && !ac.signal.aborted) {
      try {
        ac.abort(reason || 'aborted');
      } catch {}
    }
  }

  // Clear every row from the persistent context window.
  clearHistory() {
    this.context_window = [];
  }

  // Get the persistent context window rows.
  get history() {
    return this.context_window;
  }

  // Replace the persistent context window rows.
  //
  // @param v  array of context rows (non-array values clear the history)
  set history(v) {
    this.context_window = Array.isArray(v) ? v : [];
  }

  // Build the OpenAI-shaped messages sent to aigw: system prompt, visible
  // non-system/reasoning rows, and merged consecutive tool-call-only turns.
  messagesForProvider() {
    const out = [];
    if (this.system_prompt != null && this.system_prompt !== '') {
      out.push({ role: 'system', content: this.system_prompt });
    }
    if (!Array.isArray(this.context_window)) return out;
    for (const m of this.context_window) {
      if (!m || typeof m !== 'object') continue;
      if (m.visible === false) continue;
      if (m.role === 'system') continue;
      if (m.role === 'reasoning') continue;
      const row = toProviderMessage(m);
      if (
        row.role === 'assistant' &&
        Array.isArray(row.tool_calls) &&
        row.tool_calls.length &&
        (row.content == null || !String(row.content).trim())
      ) {
        const prev = out[out.length - 1];
        if (
          prev &&
          prev.role === 'assistant' &&
          Array.isArray(prev.tool_calls) &&
          prev.tool_calls.length &&
          (prev.content == null || !String(prev.content).trim())
        ) {
          prev.tool_calls = prev.tool_calls.concat(row.tool_calls);
          continue;
        }
      }
      out.push(row);
    }
    return out;
  }

  // Append a row to the persistent context window and return the stored row.
  //
  // @param item  context row object (e.g. `{ role, content, visible?, id? }`)
  pushContext(item) {
    if (!Array.isArray(this.context_window)) this.context_window = [];
    const row = { visible: true, ...item };
    if (row.visible === undefined) row.visible = true;
    this.context_window.push(row);
    return row;
  }

  // Show or hide context rows by id (or any id in a row's `ids` array).
  //
  // @param id       row id (or id appearing in a row's `ids` array)
  // @param visible  true to show, false to hide
  // @returns        true if at least one row was matched
  setContextVisible(id, visible) {
    if (!Array.isArray(this.context_window) || id == null) return false;
    let n = 0;
    for (const m of this.context_window) {
      if (m.id === id || (Array.isArray(m.ids) && m.ids.includes(id))) {
        m.visible = Boolean(visible);
        n++;
      }
    }
    return n > 0;
  }

  // Queue a user message to be appended after the next tool results.
  //
  // @param content  text to inject (blank strings are ignored)
  enqueueUserAfterTools(content) {
    const t = String(content ?? '').trim();
    if (!t) return;
    if (!Array.isArray(this._pendingUserAfterTools)) this._pendingUserAfterTools = [];
    this._pendingUserAfterTools.push(t);
  }

  // Return the last assistant text from a provider completion, or null.
  //
  // @param result  provider completion object with a `choices` array
  static lastAssistantResponse(result) {
    const choices = result?.choices || [];
    for (let i = choices.length - 1; i >= 0; i--) {
      const msg = choices[i]?.message;
      if (msg?.role === 'assistant' && msg?.content) return msg.content;
    }
    return null;
  }

  // Run the System One decision loop against `domain`. Supports live runs,
  // trace replay (no endpoint needed), and forking a trace at a given step.
  //
  // @param domain         object with questions(), transition(), optional
  //                       initial(), view(), name, version, limits
  // @param input          domain input passed to initial() on a fresh run
  // @param state          explicit starting state (overrides initial())
  // @param replay         JSONL trace string or file path to replay
  // @param fork           replay this many steps, then continue live
  // @param trace          file path to write the resulting trace JSONL to
  // @param bool_threshold threshold for noul/bool answers (default: 0.5)
  // @param signal         AbortSignal for cancellation
  async switch({
    domain,
    input,
    state,
    replay = null,
    fork = null,
    trace = null,
    bool_threshold = 0.5,
    signal = null,
  } = {}) {
    const needsModel = !replay || fork != null;
    if (needsModel && !this.decision_model) {
      throw new Error(
        'agent.switch() needs a decision_model — pass decision_model to Agent.factory() ' +
          '(e.g. "local:h2o-lightning-4b").',
      );
    }
    let replaySource = replay;
    if (typeof replay === 'string' && !replay.includes('\n')) {
      replaySource = await readFile(replay, 'utf8');
    }
    const result = await new Decider({
      domain,
      decide: needsModel ? (args) => decide(this, { ...args, signal: signal ?? undefined }) : undefined,
      describe: this.decision_model,
      bool_threshold,
      signal,
    }).run({
      input,
      state,
      replay: replaySource,
      fork,
    });
    if (trace) {
      await mkdir(dirname(trace), { recursive: true });
      await writeFile(trace, formatTrace(result.trace), 'utf8');
    }
    return result;
  }
}