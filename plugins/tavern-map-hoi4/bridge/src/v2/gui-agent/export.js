'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { gunzipSync, gzipSync } = require('node:zlib');
const { parseScript, scalarValue } = require('../script');

const RANGE_KEY = 'io.github.klimpaskov/hoi4-agent-tools.artifact-byte-range';

function failure(reason, details) {
  return Object.assign(new Error(reason), { reason, details });
}

function limitEnvironment(pkg, nodes, { fontBytes, controls, indexLookups } = {}) {
  const env = { ...process.env };
  delete env.HOI4_BRIDGE_TOKEN;
  for (const [limit, file, urlVar, limitVar] of [
    [nodes, 'gui/inspection-artifact.js', 'AGENT_GRAPH_MODULE_URL', 'AGENT_FULL_GRAPH_NODES'],
    [fontBytes, 'gui/limits.js', 'AGENT_FONT_MODULE_URL', 'AGENT_FONT_MAX_BYTES'],
    [controls, 'core/condition-schema.js', 'AGENT_CONTROLS_MODULE_URL', 'AGENT_MAX_CONTROLS'],
  ]) {
    if (!limit) continue;
    const modulePath = path.join(pkg, 'dist/hoi4_agent_tools', file);
    if (!fs.existsSync(modulePath)) throw failure('agent_tools_limit_hook_failed', { module: file });
    env[urlVar] = pathToFileURL(modulePath).href;
    env[limitVar] = String(limit);
  }
  if (indexLookups) env.AGENT_LOOKUP_MODULE_URL = pathToFileURL(path.join(pkg, 'dist/hoi4_agent_tools/gui/scenario-generator.js')).href;
  return env;
}

function session(pkg, config, nodes, limits) {
  const hook = pathToFileURL(path.join(__dirname, 'register.mjs')).href;
  const env = limitEnvironment(pkg, nodes, limits);
  if (nodes || limits) env.NODE_OPTIONS = [env.NODE_OPTIONS, '--import=' + hook].filter(Boolean).join(' ');
  const child = spawn(process.execPath, [...process.execArgv, path.join(pkg, 'dist/bin/stdio.js'), '--config', config], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  let nextId = 1;
  let ended = null;
  let hookFailed = false;
  const pending = new Map();
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const stop = (error) => {
    ended = error;
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  };
  child.stderr.setEncoding('utf8');
  let recentStderr = '';
  child.stderr.on('data', (chunk) => {
    recentStderr = (recentStderr + chunk).slice(-4096);
    hookFailed ||= recentStderr.includes('agent_tools_limit_hook_failed');
  });
  child.stdin.on('error', () => {}); // 子进程关闭时统一由 close 报错。
  child.on('error', () => stop(failure('agent_tools_could_not_start')));
  child.on('close', (exitCode) => {
    stop(failure(hookFailed ? 'agent_tools_limit_hook_failed' : 'agent_tools_exited', { exitCode }));
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch {
      stop(failure('agent_tools_invalid_mcp_response'));
      child.kill();
      return;
    }
    if (message.method && message.id != null) {
      send({ id: message.id, result: message.method === 'roots/list' ? { roots: [] } : {} });
      return;
    }
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (message.error) task.reject(failure('agent_tools_mcp_error', { code: message.error.code, method: task.method }));
    else task.resolve(message.result);
  });
  return {
    child, send, stop,
    request(method, params) {
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { method, resolve, reject });
        send({ id, method, params });
      });
    },
  };
}

async function readArtifact(connection, artifact) {
  let uri = artifact.uri;
  let offset = 0;
  let pages = 0;
  const parts = [];
  while (uri) {
    const resource = (await connection.request('resources/read', { uri })).contents?.[0];
    const range = resource?._meta?.[RANGE_KEY];
    const bytes = typeof resource?.blob === 'string' ? Buffer.from(resource.blob, 'base64')
      : typeof resource?.text === 'string' ? Buffer.from(resource.text, 'utf8') : null;
    const next = offset + (bytes?.length || 0);
    if (!bytes?.length || range?.returnedRange?.offset !== offset || range.returnedRange.length !== bytes.length
        || range.returnedRange.endExclusive !== next || range.totalSize !== artifact.size
        || Boolean(range.continuationUri) !== (next < artifact.size)) {
      throw failure('agent_tools_artifact_range_invalid', { offset });
    }
    parts.push(bytes);
    offset = next;
    pages += 1;
    // complete 只表示单页覆盖整件制品。多页到最后时用总长度判断。
    uri = range.continuationUri;
  }
  const payload = Buffer.concat(parts, offset);
  const sha = createHash('sha256').update(payload).digest('hex');
  if (offset !== artifact.size || sha !== new URL(artifact.uri).pathname.split('/')[3]) {
    throw failure('agent_tools_artifact_incomplete', { bytes: offset, expectedBytes: artifact.size });
  }
  return { payload, pages };
}

function listProperties(list) {
  // 4.21 的结构树只给 entryContainer。change_scope 和自定义游标名从同一条原文用现有读法取。
  const body = list.rawSource ? parseScript(list.rawSource).entries[0]?.value : null;
  const entries = new Map((body?.entries || []).filter((entry) => entry.value?.type === 'scalar')
    .map((entry) => [entry.key.toLowerCase(), scalarValue(entry)]));
  return {
    name: list.name,
    entryContainer: list.entryContainer,
    countryScopeEntryContainer: list.countryScopeEntryContainer ?? entries.get('country_scope_entry_container'),
    stateScopeEntryContainer: entries.get('state_scope_entry_container'),
    changeScope: /^(?:yes|true)$/i.test(String(entries.get('change_scope'))),
    index: entries.get('index'),
    value: entries.get('value'),
  };
}

function extract(result) {
  const graph = result.graph;
  if (result.graphProjection || !Array.isArray(graph?.elements) || !Array.isArray(graph.scriptedGuis) || !graph.sourceHashes) {
    throw failure(result.graphProjection ? 'agent_tools_node_limit' : 'agent_tools_graph_shape_changed', result.graphProjection?.fullCounts);
  }
  const linked = new Map();
  const nodes = new Map((graph.nodes || []).map((node) => [node.id, node]));
  const localisationKeys = new Set();
  const append = (id, entry) => {
    if (!linked.has(id)) linked.set(id, []);
    linked.get(id).push(entry);
  };
  for (const edge of graph.edges || []) {
    if (edge.kind === 'uses_localisation') {
      const { field, key } = edge.metadata;
      if (typeof field !== 'string' || typeof key !== 'string') continue;
      localisationKeys.add(key);
      append(edge.from, { kind: edge.kind, field: field.toLowerCase(), key, resolved: edge.resolved });
    } else if (edge.resolved && edge.kind === 'decision_category_entry') {
      append(edge.to, { kind: edge.kind, id: edge.from, key: nodes.get(edge.from)?.name });
    } else if (edge.resolved && ['window', 'parent_window', 'parent_scripted_gui', 'dynamic_list_template'].includes(edge.kind)) {
      append(edge.from, { kind: edge.kind, id: edge.to, ...edge.metadata });
    }
  }
  return {
    localisation: (graph.localisation || []).filter((item) => localisationKeys.has(item.key)),
    elements: graph.elements.map(({ id, name, elementType, parentId, childIds, definitionOrder, attributes, location }) => {
      const props = Object.fromEntries(Object.entries(attributes || {}).map(([key, val]) => [key.toLowerCase(), val]));
      const position = props.position && { y: props.position.y ?? props.position.Y };
      return { id, name, elementType, parentId, childIds, definitionOrder, location, links: linked.get(id),
        attributes: { text: props.text, buttonText: props.buttontext, pdx_tooltip: props.pdx_tooltip,
          contextAwareText: props.context_aware_text, pdx_tooltip_delayed: props.pdx_tooltip_delayed, title: props.title ?? props.titletext,
          position, orientation: props.orientation } };
    }),
    scriptedGuis: graph.scriptedGuis.map(({ id, name, windowName, contextType, parentWindowName, parentWindowToken,
      parentScriptedGui, dynamicListDefinitions, location, visibleExpression }) => ({
      id, name, windowName, contextType, parentWindowName, parentWindowToken, parentScriptedGui, location, visibleExpression, links: linked.get(id),
      dynamicListDefinitions: (dynamicListDefinitions || []).map(listProperties),
    })),
    scriptedLocalisation: (graph.scriptedLocalisation || []).map(({ name, choices }) => ({
      name, choices: (choices || []).map(({ localisationKey }) => localisationKey),
    })),
    sourceHashes: graph.sourceHashes,
    complete: graph.complete === true,
    diagnostics: (graph.diagnostics || []).map(({ code, severity, location }) => ({ code, severity, location })),
    skippedSources: graph.skippedSources || [],
  };
}

async function main() {
  const [pkg, config, output, workspaceId, nodes, timeoutMs] = process.argv.slice(2);
  const connection = session(pkg, config, nodes);
  const timer = setTimeout(() => {
    connection.stop(failure('agent_tools_timeout'));
    connection.child.kill();
  }, Number(timeoutMs));
  try {
    const started = Date.now();
    await connection.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tavern-map-bridge', version: require('../../../package.json').version },
    });
    connection.send({ method: 'notifications/initialized' });
    const reply = await connection.request('tools/call', { name: 'hoi4.gui_inspect', arguments: { workspaceId } });
    const data = reply.structuredContent;
    const artifact = data?.artifacts?.find((item) => /^gui-inspect[.-].*\.json(?:\.gz)?$/.test(item.name));
    if (reply.isError || !artifact || !Number.isSafeInteger(artifact.size)) {
      throw failure('agent_tools_export_rejected', { code: data?.code, blockers: data?.blockers?.map(({ code }) => code) });
    }
    const inspectMs = Date.now() - started;
    const { payload, pages } = await readArtifact(connection, artifact);
    const source = artifact.name.endsWith('.gz') ? gunzipSync(payload) : payload;
    const graph = extract(JSON.parse(source));
    const details = { bytes: payload.length, pages, inspectMs, exportMs: Date.now() - started };
    fs.writeFileSync(output, gzipSync(JSON.stringify({ ...graph, export: details })));
    console.log(JSON.stringify({ ok: true, details }));
  } finally {
    clearTimeout(timer);
    connection.child.stdin.end();
    setTimeout(() => connection.child.kill(), 2000).unref();
  }
}

module.exports = { session, readArtifact, failure, limitEnvironment };

if (require.main === module) main().catch((error) => {
  console.log(JSON.stringify({
    ok: false,
    reason: error.reason || (error.code === 'ERR_STRING_TOO_LONG' ? 'agent_tools_graph_exceeds_node_text_limit' : 'agent_tools_export_failed'),
    details: error.details || { code: error.code || error.name },
  }));
  process.exitCode = 1;
});
