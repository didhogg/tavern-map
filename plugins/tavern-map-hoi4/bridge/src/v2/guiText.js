'use strict';

const { fieldIdFor } = require('./readingRows');

const LOCALISATION_REF = /\$\$|\$([A-Za-z0-9_.@-]+)(?:\|[^$\n]+)?\$/g;
const VALUE_LABEL_SUFFIX = /(?:\$\$?|\+)?\[\?[^\[\]\n]+\](?:\s*(?:[KMBT]\b|[%％]))?/g;
const DISPLAY_TOKEN = /\[(\?[^[\]\n]+|[\w.:-]+(?:\|[^\[\]\n]+)?)\]|\$\$|\$([A-Za-z0-9_.@-]+)(?:\|[^$\n]+)?\$/g;

function cleanText(text) {
  return text.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    .replace(/§[^\s]|£[\w.@-]+(?:\|\d+)?£?/gu, '');
}

function expandText(text, lookup, parents = new Set()) {
  return text.replace(LOCALISATION_REF, (match, key) => {
    if (!key || parents.has(key)) return match;
    const row = lookup(key);
    if (!row) return match;
    parents.add(key);
    const value = expandText(row.raw_value, lookup, parents);
    parents.delete(key);
    return value;
  });
}

function parseToken(raw, inner, missingKey, scope, list) {
  if (missingKey) return { raw, expression: missingKey, status: 'loc_missing' };
  const [expression, format = null] = inner.replace(/^\?/, '').split('|');
  const token = { raw, expression: expression.trim(), format };
  const unresolved = (status) => ({ ...token, status });
  if (!inner.startsWith('?') || token.expression.includes('@')) return unresolved('scripted_unresolved');
  const match = /^(?:(\w+)\.)?([\p{L}\p{N}_#-]+)(?:\^([\p{L}\p{N}_-]+))?$/u.exec(token.expression);
  if (!match) return unresolved('scope_unresolved');
  const [, target, variable, index] = match;
  const context = target?.toLowerCase();
  const name = variable.toLowerCase() + (index == null ? '' : '^' + index.toLowerCase());
  if ((index != null && !/^\d+$/.test(index)) || (list && !target && list.has(name))) return unresolved('dynamic_index');
  if (context === 'global') return { ...token, fieldId: fieldIdFor('global.variables', name), subjectId: 'global', status: 'resolved' };
  if (target && context !== 'root' && context !== 'this') {
    if (/^[A-Z0-9]{3}$/.test(target)) return {
      ...token, fieldId: fieldIdFor('country.variable', name), subjectId: 'country:' + target, status: 'resolved',
    };
    return unresolved('scope_unresolved');
  }
  if (!['country', 'state'].includes(scope)) return unresolved('scope_unresolved');
  return { ...token, fieldId: fieldIdFor(scope + '.variable', name), subjectId: null, status: 'resolved' };
}

function textTokens(template, lookup, scope, list) {
  const text = cleanText(expandText(template, lookup));
  return [...text.matchAll(DISPLAY_TOKEN)].filter(([raw]) => raw !== '$$')
    .map(([raw, inner, missingKey]) => parseToken(raw, inner, missingKey, scope, list));
}

function labelText(template, lookup) {
  const text = cleanText(expandText(template, lookup));
  return text.replace(VALUE_LABEL_SUFFIX, '').replace(DISPLAY_TOKEN, (raw, variable, key) => {
    if (raw === '$$') return '$';
    return key ? raw : '';
  }).replace(/\s+/g, ' ').replace(/[:：]\s*$/, '').trim();
}

// 直接用存档里的十进制数字取整，避免 1.005 这类值经过浮点数后少进一位。
function formatNumber(raw, format) {
  const match = /^(-?)(\d*)(?:\.(\d+))?$/.exec(raw);
  if (!match || (!match[2] && !match[3])) return null;
  const [, sign, integer, fraction = ''] = match;
  const code = format || '';
  const percent = code.includes('%');
  const multiply = percent && !code.includes('%%') ? 2 : 0;
  const precision = /\d+/.exec(code);
  const compact = code.includes('*') || code.includes('^');
  const positive = code.includes('=') && /[1-9]/.test(integer + fraction) && !sign ? '+' : '';
  const suffix = percent ? '%' : '';
  if (!multiply && !precision && !compact) return positive + raw + suffix;
  const decimal = BigInt((integer || '0') + fraction);
  let places = fraction.length - multiply;
  const scale = (n) => 10n ** BigInt(n);
  const atLeast = (n) => (places < 0 ? decimal * scale(-places) : decimal) >= BigInt(n) * scale(Math.max(places, 0));
  let unit = '';
  if (compact && atLeast(1_000_000)) {
    places += 6;
    unit = 'M';
  } else if (compact && atLeast(1000)) {
    places += 3;
    unit = 'K';
  }
  const digits = precision ? Math.min(Number(precision[0]), 5) : unit ? 2 : Math.max(places, 0);
  const drop = places - digits;
  const divisor = scale(Math.max(drop, 0));
  const rounded = drop > 0 ? (decimal + divisor / 2n) / divisor : decimal * scale(-drop);
  const printed = rounded.toString().padStart(digits + 1, '0');
  const value = digits ? printed.slice(0, -digits) + '.' + printed.slice(-digits) : printed;
  return sign + positive + value + unit + suffix;
}

function fillText(template, tokens, lookup, read, readScripted) {
  const source = cleanText(expandText(template, lookup));
  const unresolved = [];
  let index = 0;
  let filled = 0;
  let scriptedFilled = 0;
  const text = source.replace(DISPLAY_TOKEN, (raw) => {
    if (raw === '$$') return '$';
    const token = tokens[index++];
    let reason = token?.status || 'scripted_unresolved';
    if (token?.status === 'resolved') {
      const result = read(token);
      const value = result.value == null ? null : formatNumber(result.value, token.format);
      if (value != null) {
        filled += 1;
        return value;
      }
      reason = result.reason || 'not_numeric';
    } else if (reason === 'scripted_unresolved' && readScripted && /^\[[\w.:-]+\]$/.test(raw)) {
      const result = readScripted(token.expression, token.authorWindows);
      if (typeof result.value === 'string' && !result.value.match(DISPLAY_TOKEN)) {
        filled += 1;
        scriptedFilled += 1;
        return cleanText(result.value);
      }
      reason = result.reason || reason;
    }
    unresolved.push({ ...token, raw, reason });
    return raw;
  }).trim();
  return { text, status: unresolved.length ? (filled ? 'partial' : 'unresolved') : tokens.length ? 'filled' : 'static', unresolved,
    ...(scriptedFilled ? { scriptedFilled } : {}) };
}

module.exports = { cleanText, expandText, textTokens, labelText, fillText, formatNumber };
