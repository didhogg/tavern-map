import { register } from 'node:module';

// 提前确认作者模块确实采用了设定值，找不到上限时让导出明确失败。
register('./limits-loader.mjs', import.meta.url);
const module = await import(process.env.AGENT_GRAPH_MODULE_URL);
if (module.GUI_INSPECTION_FULL_GRAPH_NODE_LIMIT !== Number(process.env.AGENT_FULL_GRAPH_NODES)) {
  throw new Error('agent_tools_limit_hook_failed');
}
