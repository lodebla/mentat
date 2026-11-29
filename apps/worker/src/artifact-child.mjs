import { parse, render } from 'pele';
import { validateFixedChart, validateInteractiveChart } from '../../../packages/artifacts/src/chart-runtime.ts';

function diagram(source, limits) {
  const started = performance.now();
  const model = parse(source, { limit: limits.maxCharacters, maxEdges: limits.maxEdges });
  let nodes = 0;
  let edges = 0;
  let messages = 0;
  switch (model.type) {
    case 'flowchart': nodes = model.nodes.size + model.subgraphs.length; edges = model.edges.length; break;
    case 'sequence': nodes = model.actors.size; messages = model.messages.filter((message) => message.from && message.to).length; edges = messages; break;
    case 'state': nodes = model.states.size; edges = model.relations.length; break;
    case 'class': nodes = model.classes.size; edges = model.relations.length; break;
    case 'er': nodes = model.entities.size; edges = model.relationships.length; break;
    default: throw new Error('type_not_allowed');
  }
  if (nodes > limits.maxNodes) throw new Error('too_many_nodes');
  if (edges > limits.maxEdges) throw new Error('too_many_edges');
  if (messages > limits.maxMessages) throw new Error('too_many_messages');
  const visit = (value, key = '') => {
    if (value instanceof Map) { for (const item of value.values()) visit(item); return; }
    if (Array.isArray(value)) { for (const item of value) visit(item, key); return; }
    if (value && typeof value === 'object') {
      for (const [name, child] of Object.entries(value)) {
        if (['link', 'img', 'icon', 'url'].includes(name) && child) throw new Error('external_capability');
        if (['styles', 'textStyles', 'cssStyles', 'style'].includes(name) && child?.length) throw new Error('custom_style');
        visit(child, name);
      }
    } else if (typeof value === 'string' && ['text', 'label', 'description', 'message', 'relationTitle', 'roleA', 'title', 'name'].includes(key)) {
      if (value.length > limits.maxLabelCharacters) throw new Error('label_too_long');
    }
  };
  visit(model);
  const parsedAt = performance.now();
  const options = { links: false, images: false, limit: limits.maxCharacters, maxEdges: limits.maxEdges, responsive: true };
  const normal = render(model, { ...options, maxWidth: 720 });
  const narrow = render(model, { ...options, maxWidth: 360 });
  if (!Number.isFinite(narrow.width) || narrow.width > 720) throw new Error('too_wide');
  for (const result of [normal, narrow]) {
    if (/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(result.svg)) throw new Error('unsafe_svg');
  }
  return { svg: narrow.svg, states: 2, nodes, edges, parseMs: Math.round(parsedAt - started), renderMs: Math.round(performance.now() - parsedAt) };
}

process.once('message', async (input) => {
  try {
    if (typeof input?.source !== 'string') throw new Error('Invalid artifact source.');
    const result = input.type === 'chart' ? await validateFixedChart(JSON.parse(input.source), input.chartLimits, input.maxCalculatedRows)
      : input.type === 'interactive_chart' ? await validateInteractiveChart(JSON.parse(input.source), input.chartLimits, input.maxCalculatedRows)
        : diagram(input.source, input.limits);
    process.send?.(result, () => process.exit(0));
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : 'Rendering failed.' }, () => process.exit(1));
  }
});
process.send?.({ ready: true });
