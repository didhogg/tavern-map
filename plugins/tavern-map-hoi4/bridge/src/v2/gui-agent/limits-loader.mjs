export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url === process.env.AGENT_LOOKUP_MODULE_URL) return indexScenarioLookups(result);
  if (url === process.env.AGENT_CONTROLS_MODULE_URL) {
    const source = String(result.source);
    const limit = Number(process.env.AGENT_MAX_CONTROLS);
    const where = /Object\.keys\(value\)\.length <= ([\d_]+)(?=, 'Too many declared state controllers')/g;
    if (!Number.isSafeInteger(limit) || limit <= 0 || [...source.matchAll(where)].length !== 1) {
      throw new Error('agent_tools_limit_hook_failed');
    }
    return { ...result, source: source.replace(where, (_, old) =>
      `Object.keys(value).length <= ${Math.max(Number(old.replaceAll('_', '')), limit)}`) };
  }
  const graph = url === process.env.AGENT_GRAPH_MODULE_URL;
  const font = url === process.env.AGENT_FONT_MODULE_URL;
  if (!graph && !font) return result;
  const source = String(result.source);
  const limit = Number(graph ? process.env.AGENT_FULL_GRAPH_NODES : process.env.AGENT_FONT_MAX_BYTES);
  const name = graph ? 'GUI_INSPECTION_FULL_GRAPH_NODE_LIMIT' : 'GUI_BMFONT_MAX_BYTES';
  const declaration = new RegExp('\\b' + name + '\\s*=\\s*[\\d_]+\\s*;', 'g');
  if (!Number.isSafeInteger(limit) || limit <= 0 || [...source.matchAll(declaration)].length !== 1) {
    throw new Error('agent_tools_limit_hook_failed');
  }
  return { ...result, source: source.replace(declaration, name + ' = ' + limit + ';') };
}

// 索引保留作者代码原来的先后顺序和第一个同名翻译，条件和填字仍走作者原函数。
function indexScenarioLookups(result) {
  let source = String(result.source);
  const replacements = [
    ["const byId = new Map(graph.elements.map((element) => [element.id, element]));\n    const pending = graph.elements.filter(({ name }) => rootNames.has(name)).map(({ id }) => id);",
      'const { byId, byName } = bridgeScenarioIndex(graph);\n    const pending = [...rootNames].flatMap(name => byName.get(name) ?? []).sort((a, b) => a.order - b.order).map(entry => entry.id);'],
    ["return graph.localisation.find((entry) => entry.key === key && entry.language.toLocaleLowerCase('en-US') === normalizedLanguage)?.value;",
      'return bridgeScenarioIndex(graph).localisation.get(normalizedLanguage)?.get(key)?.[0]?.value;'],
    ["...graph.localisation\n            .filter(({ language: entryLanguage, key }) => entryLanguage.toLocaleLowerCase('en-US') === normalizedLanguage &&\n            relatedScriptedLocalisationKeys.has(key))\n            .map(({ value }) => value),",
      '...[...relatedScriptedLocalisationKeys].flatMap(key => bridgeScenarioIndex(graph).localisation.get(normalizedLanguage)?.get(key) ?? [])\n            .sort((a, b) => a.order - b.order).map(({ value }) => value),'],
    ["const relatedScriptedLocalisationKeys = new Set(graph.scriptedLocalisation\n        .filter((definition) => resolvedValues.some((value) => value.includes(`[${definition.name}]`)))\n        .flatMap(({ localisationKeys }) => localisationKeys));",
      'const relatedScriptedLocalisationKeys = bridgeScenarioLocKeys(graph, resolvedValues);'],
    ["const names = new Set(graph.scriptedLocalisation.map(({ name }) => name));",
      'const names = bridgeScenarioIndex(graph).scripted;'],
  ];
  source = source.replaceAll('\r\n', '\n');
  for (const [original, indexed] of replacements) {
    if (source.split(original).length !== 2) throw new Error('agent_tools_scenario_index_hook_failed');
    source = source.replace(original, indexed);
  }
  return { ...result, source: source + `
const bridgeScenarioIndexes = new WeakMap();
function bridgeScenarioIndex(graph) {
    let index = bridgeScenarioIndexes.get(graph);
    if (index) return index;
    const byId = new Map(), byName = new Map(), localisation = new Map(), scripted = new Map();
    graph.elements.forEach((element, order) => {
        byId.set(element.id, element);
        if (!byName.has(element.name)) byName.set(element.name, []);
        byName.get(element.name).push({ id: element.id, order });
    });
    graph.localisation.forEach(({ key, language, value }, order) => {
        const name = language.toLocaleLowerCase('en-US');
        if (!localisation.has(name)) localisation.set(name, new Map());
        const keys = localisation.get(name);
        if (!keys.has(key)) keys.set(key, []);
        keys.get(key).push({ value, order });
    });
    const unusual = [];
    for (const definition of graph.scriptedLocalisation) {
        if (!scripted.has(definition.name)) scripted.set(definition.name, []);
        scripted.get(definition.name).push(...definition.localisationKeys);
        if (definition.name.includes(']')) unusual.push(definition);
    }
    index = { byId, byName, localisation, scripted, unusual };
    bridgeScenarioIndexes.set(graph, index);
    return index;
}
function bridgeScenarioLocKeys(graph, values) {
    const { scripted, unusual } = bridgeScenarioIndex(graph);
    const keys = new Set();
    for (const value of values) {
        for (const token of value.matchAll(/\\[(?=([^\\]]*)\\])/gu)) {
            for (const key of scripted.get(token[1]) ?? []) keys.add(key);
        }
    }
    for (const definition of unusual) {
        if (values.some(value => value.includes('[' + definition.name + ']'))) {
            for (const key of definition.localisationKeys) keys.add(key);
        }
    }
    return keys;
}
` };
}
