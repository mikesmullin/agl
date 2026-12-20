export function renderTools(tools) {
  const out = [];
  for (const name in tools) {
    const tool = tools[name];
    out.push({
      type: 'function',
      function: {
        name: tool._name,
        description: tool._description,
        parameters: { type: 'object', properties: tool._properties, required: tool._required },
      },
    });
  }
  return out;
}