import { debug } from './debug.mjs';
import { abortError, withProviderRetry } from './retry.mjs';
import { inference } from './aigw.mjs';
import { renderTools } from './tools.mjs';
import { buildOutputToolNudge, judgeMissingOutputTool } from './output-tool.mjs';

function flushPendingUserAfterTools(agent, retain, oneshot) {
  const pending = agent._pendingUserAfterTools;
  agent._pendingUserAfterTools = [];
  if (!pending?.length) return;
  for (const text of pending) {
    const t = String(text || '').trim();
    if (!t) continue;
    if (retain) {
      agent.pushContext({ role: 'user', content: t, visible: true });
    } else if (Array.isArray(oneshot)) {
      oneshot.push({ role: 'user', content: t });
    }
  }
}

export async function runLoop(agent, { prompt, skip_user_append = false, user_id = null, ...ctx } = {}, runSignal = null) {
  if (!runSignal) {
    agent.aborted = false;
    agent._abortReason = null;
    agent._runAbort = new AbortController();
    runSignal = agent._runAbort.signal;
  }
  if (agent.aborted || runSignal.aborted) {
    throw abortError(agent._abortReason || 'user stop');
  }
  if (!Array.isArray(agent.context_window)) agent.context_window = [];
  const retain = Boolean(agent.retain_history);
  if (retain && !skip_user_append) {
    agent.pushContext({ role: 'user', content: prompt, ...(user_id ? { id: user_id } : {}) });
  }
  const hasTools = Object.keys(agent.tools).length > 0;
  let oneshot = null;
  if (!retain) {
    oneshot = [
      ...(agent.system_prompt ? [{ role: 'system', content: agent.system_prompt }] : []),
      { role: 'user', content: prompt },
    ];
  }
  const providerMessages = () => (retain ? agent.messagesForProvider() : oneshot);
  const maxTurns = Math.max(1, Number(agent.max_turns) || 5);
  let done = false;
  let turnsUsed = 0;
  let outputToolFailures = 0;

  while (true) {
    if (agent.aborted) throw new Error(agent._abortReason || 'agent aborted');
    if (done) return agent.last_output;
    if (turnsUsed >= maxTurns) {
      const name = agent.output_tool_name || 'final_result';
      throw new Error(
        `agent exceeded max_turns=${maxTurns} without a successful ` +
          `output tool call (\`${name}\`); aborting as failure ` +
          `(output_tool_failures=${outputToolFailures})`,
      );
    }
    turnsUsed += 1;
    const messages = providerMessages();
    const req = { model: agent.model, messages };
    if (hasTools) req.tools = renderTools(agent.tools);
    if (agent.tool_choice) req.tool_choice = agent.tool_choice;
    if (agent.reasoning_effort) req.reasoning_effort = agent.reasoning_effort;
    if (agent.max_tokens) req.max_tokens = agent.max_tokens;
    if (agent.temperature != null) req.temperature = agent.temperature;
    if (agent.chat_template_kwargs) req.chat_template_kwargs = agent.chat_template_kwargs;
    if (agent.stream) {
      req.stream = agent.stream;
      if (agent.on_delta) req.on_delta = agent.on_delta;
    }
    req.signal = runSignal;

    let result;
    try {
      result = await withProviderRetry(
        (attempt) =>
          inference({
            ...req,
            signal: attempt?.signal ?? runSignal,
            base_url: agent.base_url,
            api_key: agent.api_key,
            ca_file: agent.ca_file,
          }),
        {
          ...(agent.stream ? { timeoutMs: 0 } : {}),
          ...(agent.timeout_ms != null ? { timeoutMs: agent.timeout_ms } : {}),
          signal: runSignal,
          ...(agent.retry_attempts != null ? { attempts: agent.retry_attempts } : {}),
        },
      );
    } catch (err) {
      if (agent.aborted || runSignal.aborted || err?.aborted || err?.userAbort) {
        throw abortError(agent._abortReason || err?.message || 'user stop');
      }
      throw err;
    }
    if (agent.aborted || runSignal.aborted) {
      throw abortError(agent._abortReason || 'user stop');
    }
    debug('Agent.run result.', result);

    const usage = result?.usage || result?.Usage;
    if (usage && typeof usage === 'object') {
      const pt = Number(usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens);
      const ct = Number(usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens);
      const tt = Number(usage.total_tokens ?? usage.totalTokens);
      if (Number.isFinite(pt) && pt >= 0) agent.last_prompt_tokens = pt;
      if (Number.isFinite(ct) && ct >= 0) agent.last_completion_tokens = ct;
      if (Number.isFinite(tt) && tt >= 0) agent.last_total_tokens = tt;
      else if (Number.isFinite(agent.last_prompt_tokens) && Number.isFinite(agent.last_completion_tokens)) {
        agent.last_total_tokens = agent.last_prompt_tokens + agent.last_completion_tokens;
      }
    }

    const toolCallChoices = (result.choices || []).filter((choice) => {
      const calls = choice?.message?.tool_calls;
      return Array.isArray(calls) && calls.length > 0;
    });

    if (toolCallChoices.length === 0) {
      if (agent.output_tool_name && !done) {
        outputToolFailures += 1;
        const choice0 = result.choices?.[0];
        const assistantMsg = choice0?.message || null;
        const finishReason = choice0?.finish_reason ?? null;
        if (assistantMsg) {
          if (retain) {
            agent.pushContext({
              role: 'assistant',
              content: assistantMsg.content ?? '',
              ...(assistantMsg.tool_calls ? { tool_calls: assistantMsg.tool_calls } : {}),
            });
          } else {
            oneshot.push(assistantMsg);
          }
        }
        const remainingTurns = maxTurns - turnsUsed;
        if (remainingTurns <= 0) {
          throw new Error(
            `agent failed to call output tool \`${agent.output_tool_name}\` ` +
              `within max_turns=${maxTurns} (output_tool_failures=${outputToolFailures})`,
          );
        }
        let judgeFeedback = null;
        if (remainingTurns === 1) {
          debug('Agent invoking output-tool judge (last turn).', {
            outputToolFailures,
            maxTurns,
          });
          judgeFeedback = await judgeMissingOutputTool(agent, {
            assistantMsg,
            failedAttempts: outputToolFailures,
            maxTurns,
            remainingTurns,
            finishReason,
          });
        }
        const nudge = {
          role: 'user',
          content: buildOutputToolNudge(agent, {
            failedAttempts: outputToolFailures,
            remainingTurns,
            maxTurns,
            assistantMsg,
            finishReason,
            judgeFeedback,
          }),
        };
        if (retain) agent.pushContext(nudge);
        else oneshot.push(nudge);
        debug('Agent nudging model to call output tool.', {
          tool: agent.output_tool_name,
          outputToolFailures,
          hasJudge: Boolean(judgeFeedback),
        });
        continue;
      }
      if (retain) {
        const assistantMsg = result.choices?.[0]?.message;
        if (assistantMsg) {
          agent.pushContext({
            role: 'assistant',
            content: assistantMsg.content ?? '',
            ...(assistantMsg.tool_calls ? { tool_calls: assistantMsg.tool_calls } : {}),
          });
        }
      }
      return result;
    }

    const allCalls = toolCallChoices.flatMap((choice) => choice.message.tool_calls || []);
    for (const call of allCalls) {
      if (retain) {
        agent.pushContext({ role: 'assistant', content: '', tool_calls: [call] });
      } else {
        oneshot.push({ role: 'assistant', content: '', tool_calls: [call] });
      }
    }

    const runOneTool = async (call) => {
      const name = call?.function?.name || '';
      const rawArgs = call?.function?.arguments ?? '{}';
      let args;
      try {
        args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : rawArgs;
      } catch (e) {
        return {
          call,
          args: {},
          content: JSON.stringify({
            error: `invalid tool arguments (possibly truncated): ${e.message}`,
            raw: String(rawArgs).slice(0, 400),
          }),
        };
      }
      debug('Agent tool call.', { name, args });
      const fn = agent.tools[name];
      if (!fn) {
        return {
          call,
          args,
          content: JSON.stringify({
            error: `unknown tool: ${name}`,
            hint: agent.output_tool_name
              ? `Registered tools: ${Object.keys(agent.tools).join(', ')}. ` +
                `To finish you must call \`${agent.output_tool_name}\`.`
              : `Registered tools: ${Object.keys(agent.tools).join(', ')}.`,
          }),
        };
      }
      try {
        const result = await fn(ctx, args);
        return {
          call,
          args,
          content:
            typeof result === 'string' || Array.isArray(result) ? result : JSON.stringify(result),
        };
      } catch (e) {
        return { call, args, content: JSON.stringify({ error: e?.message || String(e) }) };
      }
    };

    if (agent.parallel_tools) {
      const settled = await Promise.all(allCalls.map(runOneTool));
      for (const { call, content } of settled) {
        debug('Agent tool response.', { name: call?.function?.name, content });
        if (agent.output_tool_name && agent.output_tool_name == call?.function?.name) done = true;
        const toolMsg = { role: 'tool', tool_call_id: call.id, content };
        if (retain) agent.pushContext(toolMsg);
        else oneshot.push(toolMsg);
      }
      flushPendingUserAfterTools(agent, retain, oneshot);
    } else {
      for (const call of allCalls) {
        const { content } = await runOneTool(call);
        debug('Agent tool response.', { name: call?.function?.name, content });
        if (agent.output_tool_name && agent.output_tool_name == call?.function?.name) done = true;
        const toolMsg = { role: 'tool', tool_call_id: call.id, content };
        if (retain) agent.pushContext(toolMsg);
        else oneshot.push(toolMsg);
      }
      flushPendingUserAfterTools(agent, retain, oneshot);
    }
  }
}