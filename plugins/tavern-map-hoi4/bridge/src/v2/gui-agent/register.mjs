import { register } from 'node:module';

// 提前确认作者模块确实采用了设定值，找不到上限时让导出明确失败。
register('./limits-loader.mjs', import.meta.url);
for (const [url, name, configured] of [
  [process.env.AGENT_GRAPH_MODULE_URL, 'GUI_INSPECTION_FULL_GRAPH_NODE_LIMIT', process.env.AGENT_FULL_GRAPH_NODES],
  [process.env.AGENT_FONT_MODULE_URL, 'GUI_BMFONT_MAX_BYTES', process.env.AGENT_FONT_MAX_BYTES],
]) {
  if (url && (await import(url))[name] !== Number(configured)) throw new Error('agent_tools_limit_hook_failed');
}
if (process.env.AGENT_CONTROLS_MODULE_URL) {
  // 验证完整州表通过作者的原有字段校验。
  const { ConditionControlMapSchema } = await import(process.env.AGENT_CONTROLS_MODULE_URL);
  const count = Number(process.env.AGENT_MAX_CONTROLS);
  const controls = Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i + 1), 'AAA']));
  if (!ConditionControlMapSchema.safeParse(controls).success) throw new Error('agent_tools_limit_hook_failed');
}
