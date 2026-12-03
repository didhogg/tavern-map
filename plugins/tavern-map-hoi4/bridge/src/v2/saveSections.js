'use strict';

// 存档里真实存在的大段。未挂上游戏窗口的字段仍可按自己的原始出处取尽。
function saveSection(fieldId) {
  const parts = String(fieldId).split('.');
  if (['game', 'save'].includes(parts[0])) return { id: parts[0], name: parts[0] === 'game' ? '战役信息' : '存档信息' };
  const key = (parts[1] || parts[0]).replace(/@[^.]*$/, '');
  return { id: parts[0] + '.' + key, name: key.replaceAll('_', ' ') };
}

function sectionFilter(section) {
  if (!section || section.includes('\u0000')) return null;
  return { sql: "(field_id = ? OR instr(field_id, ? || '.') = 1 OR instr(field_id, ? || '@') = 1)",
    args: [section, section, section] };
}

module.exports = { saveSection, sectionFilter };
