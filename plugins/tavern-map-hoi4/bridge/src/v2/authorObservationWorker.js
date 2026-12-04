'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { parentPort, workerData } = require('node:worker_threads');

async function start() {
  await import('./gui-agent/register.mjs');
  const { pkg, workspace, workspaceId, language } = workerData;
  const load = (file) => import(pathToFileURL(path.join(pkg, 'dist/hoi4_agent_tools', file)).href);
  const [configuration, resolver, core, studio, scenarios, localisation, inventories, clausewitz, decisions, parser, conditions] = await Promise.all([
    load('core/configuration.js'), load('core/workspace.js'), load('core/engine.js'), load('gui/studio.js'),
    load('gui/scenario.js'), load('gui/scenario-generator.js'), load('decision/source-inventory.js'),
    load('core/clausewitz-evaluation.js'), load('decision/evaluation.js'), load('core/source/index.js'),
    load('gui/scenario-conditions.js'),
  ]);
  const settings = await configuration.loadConfiguration(workspace);
  const engine = new core.CoreEngine(await resolver.WorkspaceResolver.create(settings));
  const gui = new studio.ScriptedGuiStudio(engine);
  const [source, ui] = await Promise.all([
    engine.scan(workspaceId), gui.scan(workspaceId, undefined, undefined, [language]),
  ]);
  const inventory = inventories.decisionSourceInventory(source);
  const categories = new Map();
  const categoriesByGui = new Map();
  for (const item of inventory.categories) {
    if (!categories.has(item.id)) categories.set(item.id, []);
    categories.get(item.id).push(item);
    const category = parser.assignments(item.document.root, item.id).find(entry => entry.value.type === 'block');
    for (const { value } of category ? parser.assignments(category.value, 'scripted_gui') : []) {
      if (value.type !== 'scalar') continue;
      if (!categoriesByGui.has(value.value)) categoriesByGui.set(value.value, new Set());
      categoriesByGui.get(value.value).add(item.id);
    }
  }
  const windows = new Set(ui.graph.elements.filter(element => /^(?:container)?windowType$/i.test(element.elementType))
    .map(element => element.name).filter(Boolean));
  const scriptsByWindow = new Map();
  for (const script of ui.graph.scriptedGuis) {
    const { windowName, parentWindowName } = script;
    if (windowName) windows.add(windowName);
    if (parentWindowName) windows.add(parentWindowName);
    if (!windowName) continue;
    if (!scriptsByWindow.has(windowName)) scriptsByWindow.set(windowName, []);
    scriptsByWindow.get(windowName).push(script);
  }
  const evaluation = clausewitz.ClausewitzEvaluationDefinitions.build(source);
  const sourceFiles = new Map(source.files.map(file => [file.displayPath, file]));
  const documents = new Map();
  parentPort.postMessage({ inventory: { windows: [...windows], categories: [...categories.keys()],
    categoriesByGui: [...categoriesByGui], windowsComplete: ui.graph.complete === true, categoriesComplete: inventory.complete === true } });

  function category(id, scenario) {
    const sources = categories.get(id);
    if (!sources || !source.complete || inventory.unresolvedDefinitions.some(entry => entry.id === id)) {
      return { status: 'unresolved', reason: 'author_category_source_incomplete' };
    }
    const states = {};
    for (const field of ['visible', 'allowed', 'available']) {
      const owners = sources.filter(entry => entry.fields[field].length);
      states[field] = owners.length === 0 ? { state: 'true', unresolved: [] } : owners.length === 1
        ? decisions.evaluateDecisionField(owners[0], field, scenario, evaluation)
        : { state: 'unresolved', unresolved: [{ reason: 'multiple_category_fragments' }] };
      const { state, unresolved } = states[field];
      states[field] = { state, unresolved };
    }
    return { status: Object.values(states).some(result => result.state === 'unresolved') ? 'unresolved' : 'available', ...states };
  }

  let current;
  parentPort.on('message', ({ requestId, kind, id, scenarios: supplied }) => {
    try {
      if (supplied) {
        current = { category: supplied.category };
        try {
          current.window = scenarios.parsePreviewScenario(supplied.window);
          current.conditions = conditions.guiConditionScenario(current.window);
        }
        catch (error) { current.windowReason = error.code || 'author_scenario_invalid'; }
      }
      let result;
      if (kind === 'category') result = category(id, current.category);
      else if (!current.window) result = { status: 'unresolved', reason: current.windowReason };
      else if (!ui.graph.complete || !windows.has(id)) result = { status: 'unresolved', reason: 'author_window_source_incomplete' };
      else {
        const resolved = localisation.resolveScenarioScriptedLocalisation(ui.graph, id, current.window, () => evaluation);
        const visibility = (scriptsByWindow.get(id) || []).map(script => {
          if (script.visibleExpression == null) return { name: script.name, state: 'undeclared' };
          const file = sourceFiles.get(script.sourcePath);
          if (file && !documents.has(script.sourcePath)) {
            documents.set(script.sourcePath, parser.parseClausewitz(file.bytes, file.displayPath));
          }
          const document = documents.get(script.sourcePath);
          const state = conditions.evaluateGuiCondition(script.visibleExpression, current.conditions,
            { id: script.id, provenance: [], ...(document ? { document } : {}) }, evaluation).state;
          return { name: script.name, state };
        });
        result = { status: 'available', values: resolved.values, visibility };
      }
      parentPort.postMessage({ requestId, result });
    } catch (error) {
      parentPort.postMessage({ requestId, result: { status: 'unresolved', reason: error.code || 'author_scenario_failed' } });
    }
  });
}

start().catch(error => parentPort.postMessage({ fatal: error.code || error.reason ||
  (/^agent_tools_[a-z_]+$/.test(error.message) ? error.message : 'author_runtime_start_failed') }));
