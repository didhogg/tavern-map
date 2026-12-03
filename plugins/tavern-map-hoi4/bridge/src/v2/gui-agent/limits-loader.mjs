export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url !== process.env.AGENT_GRAPH_MODULE_URL) return result;
  const source = String(result.source);
  const limit = Number(process.env.AGENT_FULL_GRAPH_NODES);
  const declaration = /\bGUI_INSPECTION_FULL_GRAPH_NODE_LIMIT\s*=\s*[\d_]+\s*;/g;
  if (!Number.isSafeInteger(limit) || limit <= 0 || [...source.matchAll(declaration)].length !== 1) {
    throw new Error('agent_tools_limit_hook_failed');
  }
  return { ...result, source: source.replace(declaration, 'GUI_INSPECTION_FULL_GRAPH_NODE_LIMIT = ' + limit + ';') };
}
