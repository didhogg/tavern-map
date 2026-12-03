'use strict';

const fs = require('fs');
const { findBlockEnd } = require('../hoi4/indexer');

function buildProvinceToState(playset) {
  const map = new Map();
  const files = playset.getActiveStateFiles();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      continue;
    }
    const re = /(?:^|\n)[ \t]*state\s*=\s*\{/g;
    let m;
    while ((m = re.exec(text))) {
      const open = text.indexOf('{', m.index);
      if (open < 0) break;
      const close = findBlockEnd(text, open + 1);
      if (close < 0) break;
      const block = text.slice(open + 1, close);
      const idm = /(?:^|\n)\s*id\s*=\s*(\d+)/.exec(block);
      const pm = /provinces\s*=\s*\{([\s\S]*?)\}/.exec(block);
      if (idm && pm) {
        const stateId = Number(idm[1]);
        for (const p of pm[1].match(/\d+/g) || []) map.set(Number(p), stateId);
      }
      re.lastIndex = close + 1;
    }
  }
  return map;
}

module.exports = { buildProvinceToState };
