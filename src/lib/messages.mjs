export function blankModel(model) {
  return model == null || String(model).trim() === '';
}

export function toProviderMessage(m) {
  if (!m || typeof m !== 'object') return { role: 'user', content: '' };
  const role = m.role;
  if (role === 'system' || role === 'user') {
    return { role, content: m.content != null ? m.content : '' };
  }
  if (role === 'assistant') {
    const row = { role: 'assistant' };
    const hasTc = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (hasTc) {
      const text = m.content != null ? String(m.content) : '';
      row.content = text.trim() ? text : null;
      row.tool_calls = m.tool_calls.map((tc) => {
        const fn = tc?.function || {};
        const args = fn.arguments;
        return {
          id: tc?.id || '',
          type: tc?.type || 'function',
          function: {
            name: fn.name || '',
            arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          },
        };
      });
    } else {
      row.content = m.content != null ? m.content : '';
    }
    return row;
  }
  if (role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: m.tool_call_id || '',
      content: m.content != null ? m.content : '',
    };
  }
  return { role: role || 'user', content: m.content != null ? m.content : '' };
}