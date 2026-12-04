'use strict';

const { cleanText, expandText } = require('./guiText');
const { contexts } = require('./guiScopes');

const UNKNOWN = { scope: 'unknown' };
const nameKey = (name) => String(name || '').toLowerCase();
const byOrder = (a, b) => a.definitionOrder - b.definitionOrder;
const isButton = (element) => /button/i.test(element.elementType);
const isWindow = (element) => /(?:container|window|listbox|gridbox|scrollbox|overlapping)/i.test(element.elementType);

function add(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

function yOf(element) {
  const y = element.attributes.position?.y;
  return y !== '' && y != null && Number.isFinite(Number(y)) ? Number(y) : null;
}

function matchesY(row, y, tolerance) {
  return tolerance != null && y != null && row.y != null
    && Math.max(row.maxY, y) - Math.min(row.y, y) <= tolerance;
}

function withinFile(a, b) {
  return (a.location?.path || '').localeCompare(b.location?.path || '') || byOrder(a, b);
}

class GuiPanels {
  constructor(graph, loc, tolerance) {
    this.lookup = loc;
    this.tolerance = tolerance;
    this.elements = new Map(graph.elements.map((item) => [item.id, item]));
    this.byName = new Map();
    this.scriptLoc = new Map(graph.scriptedLocalisation.map((loc) => [nameKey(loc.name), loc.choices]));
    this.scriptWindows = new Map();
    this.templateWindows = new Set();
    this.layouts = [];
    this.layoutsByName = new Map();
    this.layoutsByScript = new Map();
    this.windowAttachments = new Map();
    this.stats = { missingScriptWindows: 0, ambiguousScriptWindows: 0, missingListEntries: 0, missingParents: 0, attachmentCycles: 0 };
    for (const element of graph.elements) {
      if (element.name) add(this.byName, nameKey(element.name), element);
    }
    for (const script of graph.scriptedGuis) {
      if (!script.windowName) continue;
      const candidates = (this.byName.get(nameKey(script.windowName)) || []).filter(isWindow);
      const assigned = this.targets(script, 'window', this.elements)?.filter(isWindow);
      const windows = candidates.length > 1 || !assigned?.length ? candidates : assigned;
      const roots = windows.filter((window) => !window.parentId);
      const matches = roots.length ? roots : windows;
      if (!matches.length) this.stats.missingScriptWindows += 1;
      if (matches.length > 1) this.stats.ambiguousScriptWindows += 1;
      for (const window of matches) {
        const layout = { script, window, mounts: new Map(), scripts: [], attached: false };
        this.layouts.push(layout);
        add(this.scriptWindows, window.id, layout);
        add(this.layoutsByName, nameKey(script.name), layout);
        if (script.id) add(this.layoutsByScript, script.id, layout);
      }
    }
    for (const layout of this.layouts) this.attachLayout(layout);
  }

  targets(record, kind, byId) {
    const matches = (record.links || []).filter((edge) => edge.kind === kind && byId.has(edge.id));
    return matches.length ? matches.map((edge) => byId.get(edge.id)) : null;
  }

  contains(root, element) {
    for (let node = element; node; node = this.elements.get(node.parentId)) {
      if (node.id === root.id) return true;
    }
    return false;
  }

  scopeAt(element) {
    for (let node = element; node; node = this.elements.get(node.parentId)) {
      const scopes = new Set((this.scriptWindows.get(node.id) || [])
        .map(({ script }) => contexts[nameKey(script.contextType)]?.scope).filter(Boolean));
      if (scopes.size) return scopes.size === 1;
    }
    return false;
  }

  attachLayout(layout) {
    const { window, script, mounts } = layout;
    if (script.parentScriptedGui) {
      const parents = this.targets(script, 'parent_scripted_gui', this.layoutsByScript)?.flat()
        || this.layoutsByName.get(nameKey(script.parentScriptedGui)) || [];
      for (const parent of parents) {
        parent.scripts.push(layout);
        layout.attached = true;
      }
    } else {
      const named = this.targets(script, 'parent_window', this.elements) || this.byName.get(nameKey(script.parentWindowName)) || [];
      const parents = named.filter((node) => node.id !== window.id && isWindow(node)
        && !this.contains(window, node) && this.scopeAt(node));
      const natural = this.elements.get(window.parentId);
      if (!parents.length && !script.parentWindowName && !script.parentWindowToken && natural) parents.push(natural);
      for (const parent of parents) {
        add(this.windowAttachments, parent.id, layout);
        layout.attached = true;
      }
    }
    if (!layout.attached && (script.parentScriptedGui || script.parentWindowName)) this.stats.missingParents += 1;
    for (const definition of script.dynamicListDefinitions) {
      const entryNames = new Set([definition.entryContainer, definition.countryScopeEntryContainer,
        definition.stateScopeEntryContainer].filter(Boolean));
      const hosts = (this.byName.get(nameKey(definition.name)) || []).filter((entry) => this.contains(window, entry));
      const entries = new Map();
      for (const name of entryNames) {
        const declared = (script.links || []).filter(edge => edge.kind === 'dynamic_list_template'
          && edge.dynamicList === definition.name && edge.containerName === name);
        const linked = declared.map(edge => this.elements.get(edge.id)).filter(entry => entry && isWindow(entry));
        const matches = (linked.length ? linked : this.listEntries(name)).filter(entry => !this.contains(entry, window));
        if (!matches.length) this.stats.missingListEntries += 1;
        for (const entry of matches) entries.set(entry.id, entry);
      }
      for (const entry of entries.values()) {
        this.templateWindows.add(entry.id);
        for (const host of hosts.length ? hosts : [window]) add(mounts, host.id, { entry, definition });
      }
    }
  }

  listEntries(name, seen = new Set()) {
    const key = nameKey(name);
    if (seen.has(key)) return [];
    seen.add(key);
    if (key.includes('[?')) {
      const parts = key.split(/\[\?[^\]]+\]/).map((part) => part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
      const pattern = new RegExp('^' + parts.join('[+-]?\\d+(?:\\.\\d+)?') + '$');
      return [...this.byName].filter(([candidate]) => pattern.test(candidate))
        .flatMap(([, elements]) => elements.filter(isWindow)).sort(withinFile);
    }
    if (key.startsWith('[') && key.endsWith(']')) {
      return (this.scriptLoc.get(key.slice(1, -1)) || []).filter(Boolean).flatMap((choice) => this.listEntries(choice, seen));
    }
    return (this.byName.get(key) || []).filter(isWindow).sort(withinFile);
  }

  build() {
    const roots = [];
    this.visitedLayouts = new Set();
    const ordinary = [...this.elements.values()].filter((element) => !element.parentId
      && isWindow(element) && !this.scriptWindows.has(element.id) && !this.templateWindows.has(element.id));
    const starts = [
      ...ordinary.map((element) => ({ element, layout: null })),
      ...this.layouts.filter((layout) => !layout.attached).map((layout) => ({ element: layout.window, layout })),
    ].sort((a, b) => withinFile(a.element, b.element));
    for (const { element, layout } of starts) {
      roots.push(...(layout ? this.visitLayout(layout, UNKNOWN, new Set(), true)
        : this.visit(element, UNKNOWN, null, new Set(), { root: true })).groups);
    }
    // 附着引用成环或没有走到的窗口仍要列出，避免悄悄丢一个脚本界面。
    for (const layout of this.layouts) {
      if (!this.visitedLayouts.has(layout)) roots.push(...this.visitLayout(layout, UNKNOWN, new Set(), true).groups);
    }
    return roots;
  }

  visitLayout(layout, inherited, ancestors, root = false) {
    this.visitedLayouts.add(layout);
    const context = contexts[nameKey(layout.script.contextType)] || inherited;
    return this.visit(layout.window, context, layout, ancestors, { root, scripted: layout.script });
  }

  readText(element, field, fallback) {
    const link = element.links?.find(edge => edge.kind === 'uses_localisation' && edge.field === field);
    const raw = link?.key ?? fallback;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const loc = this.lookup(raw);
    const value = loc?.raw_value ?? (link?.resolved === false ? '$' + raw + '$' : raw);
    return { raw, value, loc, element, authorWindows: this.sourceWindows(element) };
  }

  sourceWindows(element) {
    const windows = [];
    for (let node = element; node; node = this.elements.get(node.parentId)) {
      if (node.name && /^(?:container)?windowType$/i.test(node.elementType)) windows.push(node.name);
    }
    return [...new Set(windows)];
  }

  text(element) {
    const [field, literal] = Object.entries({ text: element.attributes.text,
      context_aware_text: element.attributes.contextAwareText, buttontext: element.attributes.buttonText})
      .find(([, value]) => typeof value === 'string' && value.trim()) || [];
    const text = this.readText(element, field, literal);
    if (!text || !cleanText(text.value).trim()) return null;
    if (isButton(element) && !/\[[^\]\n]+\]/.test(expandText(text.value, this.lookup))) return null;
    return text;
  }

  tip(element) {
    const carriesTip = /icon/i.test(element.elementType) || this.text(element);
    if (!carriesTip) return [];
    return ['pdx_tooltip', 'pdx_tooltip_delayed'].flatMap((property) => {
      const tip = this.readText(element, property, element.attributes[property]);
      return tip ? [{ ...tip, property, y: yOf(element) }] : [];
    });
  }

  visit(element, context, layout, ancestors, options = {}) {
    const direct = [];
    const rows = [];
    const groups = [];
    let loose = this.tip(element).map((tip) => ({ ...tip, y: null }));
    if (ancestors.has(element.id)) {
      this.stats.attachmentCycles += 1;
      return { groups, rows, loose: [] };
    }
    ancestors.add(element.id);
    const ownText = this.text(element);
    if (ownText) direct.push({ text: ownText, y: yOf(element), tips: loose.splice(0) });

    const children = (element.childIds || []).map((id) => this.elements.get(id)).filter(Boolean).sort(byOrder);
    for (const child of children) {
      if (this.scriptWindows.has(child.id) || this.templateWindows.has(child.id)) continue;
      const isBox = child.childIds?.length || layout?.mounts.has(child.id) || this.windowAttachments.has(child.id);
      if (isBox) {
        const part = this.visit(child, context, layout, ancestors, { list: options.list });
        for (const row of part.rows) rows.push({ ...row, order: child.definitionOrder });
        for (const group of part.groups) groups.push({ ...group, order: child.definitionOrder });
        for (const tip of part.loose) {
          const y = yOf(child);
          loose.push({ ...tip, y: tip.y == null ? y : y == null ? null : y + tip.y });
        }
      } else {
        const text = this.text(child);
        const tips = this.tip(child);
        if (text) direct.push({ text, y: yOf(child), tips });
        else loose.push(...tips);
      }
    }
    const localRows = [];
    for (const { text, y, tips } of direct) {
      let row = localRows.find((candidate) => matchesY(candidate, y, this.tolerance));
      if (!row) {
        row = { texts: [], tips: [], y, maxY: y, order: text.element.definitionOrder, context, list: options.list };
        localRows.push(row);
      } else {
        row.y = Math.min(row.y, y);
        row.maxY = Math.max(row.maxY, y);
      }
      row.texts.push(text);
      row.tips.push(...tips);
    }
    rows.push(...localRows);
    rows.sort((a, b) => a.order - b.order);
    if (rows.length === 1) rows[0].tips.push(...loose.splice(0));
    else if (rows.length > 1) {
      for (const tip of loose) {
        const matches = localRows.filter((row) => matchesY(row, tip.y, this.tolerance));
        if (matches.length === 1) matches[0].tips.push(tip);
      }
      loose = [];
    }

    for (const { entry, definition } of layout?.mounts.get(element.id) || []) {
      const list = new Set([String(definition.index || 'i').toLowerCase(), String(definition.value || 'v').toLowerCase()]);
      const part = this.visit(entry, definition.changeScope ? UNKNOWN : context, null, ancestors, { list });
      groups.push(...part.groups);
      // 条目的一个文本行仍跟着声明它的列表，保留条目的对象和读取范围。
      rows.push(...part.rows.map((row) => ({ ...row, order: element.definitionOrder })));
    }
    const attachments = [...(this.windowAttachments.get(element.id) || []),
      ...(element === layout?.window ? layout.scripts : [])];
    for (const attached of attachments) {
      groups.push(...this.visitLayout(attached, context, ancestors).groups);
    }
    ancestors.delete(element.id);

    const keep = options.root || options.scripted || (rows.length && (rows.length > 1 || groups.length));
    if ((rows.length || groups.length) && keep) {
      return { rows: [], loose: [], groups: [{ element, context, groups, rows, script: options.scripted,
        order: element.definitionOrder }] };
    }
    return { rows, groups, loose };
  }
}

module.exports = { GuiPanels };
