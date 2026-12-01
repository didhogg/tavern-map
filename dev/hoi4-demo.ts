import type { Plugin } from 'vite'

const page = '/__tm_hoi4_demo'
const changedAt = '2026-11-30T09:00:01Z'
const timeline = [
  { title: '北湾州传来边境事件', kind: 'mod_event', source: 'game_log', gameTime: '1936-03-11T10:00',
    stateIds: [141], countryTags: ['SWE', 'NOR'], eventKey: 'demo.1', description: '模拟模组在北湾州报告了一次边境事件。',
    option: '派出调查员', effects: [{ key: 'demo_local_alert', scope: 'state', id: 141, value: true, source: '实机日志（模拟）' }] },
  { title: '北湾州控制权由挪威转为瑞典', kind: 'state_controller_change', source: 'save_diff',
    gameTime: '1936-03-11T12:00', previousGameTime: '1936-03-10T12:00', stateIds: [141],
    countryTags: ['NOR', 'SWE'], beforeTag: 'NOR', afterTag: 'SWE' },
  { title: '瑞典完成一项国策', kind: 'player_focus', source: 'game_log', gameTime: '1936-03-11T13:00',
    stateIds: [], countryTags: ['SWE'], eventKey: 'demo.focus' },
].map((event, index) => ({ ...event, seq: index + 1, observedAt: changedAt, provinceIds: [] }))

const map = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', id: 141, properties: { stateId: 141 },
      geometry: { type: 'Polygon', coordinates: [[[17.2, 58.5], [18.9, 58.5], [18.9, 60.1], [17.2, 60.1], [17.2, 58.5]]] } },
    { type: 'Feature', id: 141, properties: { stateId: 141 }, geometry: { type: 'Point', coordinates: [18.07, 59.32] } },
  ],
}

export function hoi4DemoPlugin(): Plugin {
  return {
    name: 'tavern-map-hoi4-demo',
    apply: 'serve',
    configureServer(server) {
      let branch = 1
      let step = 0
      let offline = false
      server.middlewares.use(page, (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const reply = (code: number, body: unknown): void => {
          res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        if (req.method === 'POST' && url.pathname === '/control') {
          const command = url.searchParams.get('action')
          if (command === 'reset') { branch += 1; step = 0; offline = false }
          else if (command === 'next') step = Math.min(timeline.length, step + 1)
          else if (command === 'rewind') { branch += 1; step = 0 }
          else if (command === 'offline') offline = !offline
          else return reply(400, { error: 'unknown demo action' })
          return reply(200, { branch, step, offline })
        }
        if (req.method !== 'GET') return reply(405, {})
        if (offline) return reply(503, { error: 'simulated outage' })
        if (url.pathname === '/v1/health') return reply(200, { schemaVersion: 1, game: 'hoi4', ok: true })
        if (req.headers.authorization !== 'Bearer demo') return reply(401, {})
        if (url.pathname === '/v1/maps/demo-earth-v1/states.geojson') return reply(200, map)
        if (url.pathname !== '/v1/frame') return reply(404, {})
        const streamId = `demo-branch-${branch}`
        const requested = url.searchParams.get('streamId')
        const same = requested === streamId
        const after = same ? Number(url.searchParams.get('after') ?? 0) : 0
        const gameTime = step >= 2 ? '1936-03-11T12:00' : '1936-03-10T12:00'
        return reply(200, {
          schemaVersion: 1, game: 'hoi4', streamId, playsetId: 'demo-unmapped-mod', mapId: 'demo-earth-v1', gameVersion: '模拟样例',
          capabilities: { gameLog: 'available', saveSnapshots: 'available', earthGeometry: 'available',
            eventCoverage: ['mod_event', 'state_controller_change', 'player_focus'] },
          sourceUpdatedAt: { gameLog: step ? changedAt : null, save: changedAt },
          snapshot: { revision: step >= 2 ? 2 : 1, gameTime, playerTag: 'SWE', observedAt: changedAt,
            states: [{ id: 141, name: '北湾州', ownerTag: 'NOR', controllerTag: step >= 2 ? 'SWE' : 'NOR' },
              { id: 142, name: '无现实坐标州', ownerTag: 'SWE', controllerTag: null }] },
          telemetry: { gameTime: timeline[step - 1]?.gameTime ?? gameTime, playerTag: 'SWE', observedAt: changedAt, metrics: { politicalPower: 25 } },
          observations: [{ key: 'unknown_mod_budget_index', scope: 'country', id: 'SWE', value: 17 + step,
            source: '模拟存档变量', gameTime }, { key: 'unknown_appointment', label: '当局任命',
            scope: 'character', id: 'demo_officer', value: null, source: '来源未公开', gameTime }],
          oldestEventSeq: step ? 1 : null, nextAfter: step, gap: !!requested && !same, hasMore: false, events: timeline.slice(after, step),
        })
      })
    },
  }
}
