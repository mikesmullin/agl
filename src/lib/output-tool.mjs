import { debug } from './debug.mjs';

export function outputToolSignature(agent) {
  const name = agent.output_tool_name;
  if (!name || !agent.tools[name]) {
    return `${name || 'final_result'}(…unknown schema…)`;
  }
  const fn = agent.tools[name];
  const props = fn._properties || {};
  const required = new Set(fn._required || []);
  const params = Object.keys(props).map((k) => {
    const p = props[k] || {};
    const t = p.type || 'any';
    const req = required.has(k) ? '' : '?';
    return `${k}${req}: ${t}`;
  });
  const desc = (fn._description || '').trim();
  const sig = `${name}({ ${params.join(', ')} })`;
  return desc ? `${sig}\n  // ${desc}` : sig;
}

export function assessMissingOutputTool(agent, assistantMsg) {
  const name = agent.output_tool_name || 'final_result';
  const content = assistantMsg?.content != null ? String(assistantMsg.content) : '';
  const finish = assistantMsg?.finish_reason;
  const hasContent = content.trim().length > 0;
  const hasTc = Array.isArray(assistantMsg?.tool_calls) && assistantMsg.tool_calls.length > 0;
  const expected = [
    `Exactly one tool call to \`${name}\` (the registered output tool)`,
    'No freeform-only answer — the user ignores assistant prose as the final answer',
    `Arguments matching the output tool schema: ${outputToolSignature(agent)}`,
  ];
  const observed = [];
  if (!hasTc) {
    observed.push('No tool_calls on the assistant message (empty / missing)');
  } else {
    const names = assistantMsg.tool_calls.map((c) => c?.function?.name || '(unnamed)').join(', ');
    observed.push(`tool_calls present but not treated as output completion: ${names}`);
  }
  if (hasContent) {
    const preview = content.replace(/\s+/g, ' ').trim().slice(0, 280);
    observed.push(`Freeform assistant content was returned (${content.trim().length} chars): "${preview}${content.trim().length > 280 ? '…' : ''}"`);
  } else {
    observed.push('Assistant content empty or null (and no usable output tool call)');
  }
  if (finish) observed.push(`finish_reason=${finish}`);
  const summary = hasContent
    ? 'Model produced prose (or empty tool payload) instead of invoking the required output tool.'
    : 'Model stopped without invoking the required output tool.';
  return { expected, observed, summary };
}

export function buildOutputToolNudge(agent, opts = {}) {
  const name = agent.output_tool_name || 'final_result';
  const failedAttempts = Number(opts.failedAttempts) || 1;
  const remainingTurns = Math.max(0, Number(opts.remainingTurns) || 0);
  const maxTurns = Number(opts.maxTurns) || agent.max_turns || 5;
  const assistantMsg = opts.assistantMsg || null;
  if (assistantMsg && opts.finishReason && !assistantMsg.finish_reason) {
    assistantMsg.finish_reason = opts.finishReason;
  }
  const sig = outputToolSignature(agent);
  const assessment = assessMissingOutputTool(agent, assistantMsg);
  const lines = [];
  lines.push('═══ PROTOCOL VIOLATION — OUTPUT TOOL REQUIRED ═══');
  lines.push('');
  lines.push('FACTS (non-negotiable):');
  lines.push('1. The user will NOT accept any outcome other than a tool call to the output tool.');
  lines.push('2. The user will NOT read (and will discard) any assistant freeform text as the final answer — prose alone is a failed turn.');
  lines.push(`3. To succeed and satisfy the user you MUST call the output tool named \`${name}\`. That is the only successful terminal action.`);
  lines.push('');
  lines.push('REQUIRED TOOL — name and signature:');
  lines.push(`  name: ${name}`);
  lines.push(`  signature: ${sig}`);
  lines.push('');
  if (failedAttempts <= 1) {
    lines.push('Your previous response did not call this tool. Call it now with a complete argument object.');
  } else {
    lines.push('ASSESSMENT OF YOUR LAST FAILED RESPONSE:');
    lines.push(`  Summary: ${assessment.summary}`);
    lines.push('  Expected:');
    for (const e of assessment.expected) lines.push(`    ✓ ${e}`);
    lines.push('  Observed:');
    for (const o of assessment.observed) lines.push(`    ✗ ${o}`);
    lines.push('');
    lines.push(`Failed attempts so far: ${failedAttempts}. Turns remaining (including your next reply): ${remainingTurns} of max ${maxTurns}.`);
    lines.push('Do NOT repeat the same mistake (freeform answer, wrong tool name, or empty tool_calls).');
    lines.push('Think carefully before your next action. Prefer high-reasoning: plan the exact tool call, then emit only that tool call.');
    lines.push('WARNING: If you exhaust remaining turns without a successful call to the output tool, this run will be ABORTED and scored as a FAILURE.');
  }
  if (opts.judgeFeedback && String(opts.judgeFeedback).trim()) {
    lines.push('');
    lines.push('═══ LAST-CHANCE JUDGE FEEDBACK (one turn remaining) ═══');
    lines.push(String(opts.judgeFeedback).trim());
    lines.push('');
    lines.push(`This is your FINAL opportunity. Call \`${name}\` now with correct arguments. Freeform text will fail the run.`);
  }
  lines.push('');
  lines.push(`NEXT ACTION: Invoke tool \`${name}\` exactly once with all required parameters filled.`);
  return lines.join('\n');
}

export async function judgeMissingOutputTool(
  agent,
  { assistantMsg, failedAttempts, maxTurns, remainingTurns, finishReason },
) {
  const name = agent.output_tool_name || 'final_result';
  const sig = outputToolSignature(agent);
  const assessment = assessMissingOutputTool(agent, {
    ...(assistantMsg || {}),
    finish_reason: finishReason || assistantMsg?.finish_reason,
  });
  const lastContent = assistantMsg?.content != null ? String(assistantMsg.content) : '';
  const lastTc = assistantMsg?.tool_calls ? JSON.stringify(assistantMsg.tool_calls).slice(0, 2000) : '(none)';
  let feedback = '';
  try {
    const judge = await agent.constructor.factory({
      model: agent.model,
      max_turns: 1,
      retain_history: false,
      retries: 0,
      system_prompt: `You are a strict protocol judge for a tool-calling agent.
Your job is NOT to answer the original user task. You only diagnose why the agent failed
to call its required output tool, and coach the next (final) attempt.
Write concise, high-signal coaching for the failing agent:
- Describe the failure clearly
- Describe the desired behavior
- Give one concrete example of a correct tool invocation (name + JSON arguments shape)
Do not call tools yourself. Plain text only.`,
    });
    const result = await judge.run({
      prompt: `<task>
Diagnose the agent's failed turn and write recovery coaching for its LAST remaining attempt.
</task>
<required-output-tool>
name: ${name}
signature:
${sig}
</required-output-tool>
<budget>
failed_attempts: ${failedAttempts}
max_turns: ${maxTurns}
remaining_turns: ${remainingTurns}
</budget>
<assessment>
summary: ${assessment.summary}
expected:
${assessment.expected.map((e) => `- ${e}`).join('\n')}
observed:
${assessment.observed.map((o) => `- ${o}`).join('\n')}
</assessment>
<last-assistant-content>
${lastContent.slice(0, 4000) || '(empty)'}
</last-assistant-content>
<last-assistant-tool-calls>
${lastTc}
</last-assistant-tool-calls>
Respond with:
1) Failure description
2) Desired behavior
3) Example tool call for \`${name}\` (illustrative JSON args)
`,
    });
    feedback = agent.constructor.lastAssistantResponse(result) || '';
  } catch (err) {
    debug('Agent output-tool judge failed.', err);
    feedback = [
      'Judge unavailable; static recovery brief:',
      assessment.summary,
      `You must call \`${name}\` with schema: ${sig}`,
      'Do not answer in prose. Emit only the required tool call.',
    ].join('\n');
  }
  return String(feedback || '').trim();
}