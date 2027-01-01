// the trail (every cell walked in the mine, the way back to it): kept over a restart, and good enough a few cells short of the work
// (live, 2027-01-02: bot_2 restarted on a supply trip, the last 4 cells never saved: off to the far end of a nether road, and stopped there).
// Run: node test/trail-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18352 })
const { check, done } = tester(m.print)
;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  // the lane: feet y 14, x -10..30, open
  const nether = (x, z) => [12, 13, 14, 15, 16, 17].filter(y => !(x >= -10 && x <= 30 && z === 0 && y >= 14 && y <= 16)).map(y => ({ y, name: 'netherrack' }))
  m.client.emit('change_dimension', { dimension: 1, position: { x: 20.5, y: 14, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.wait(50); await m.sendTerrain(-1, -1, 1, 1, nether)
  await m.waitFor(() => !m.botState().dimChange && m.botState().world.dimension === 'nether', 20000)
  const key = global.__botKit.shared.worldKey; const S = m.botState()
  global.__botData.mine = { kind: 'debris', worldKey: key, want: 64, laneLen: 41, ls: 1, d0: 1, la: 'x', a0: -10, start: { x: -10, y: 14, z: 0 }, lane: 1, laneLat: 0, laneDir: 1, y: 14, axis: 'x', dir: 1, sx: -10, sz: 0, lat: 0, len: 41, done: 41, active: false, startedAt: Date.now(), stats: {} }
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 20.5, y: 15.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  const walk = async to => { // the trail from x 20 to -5; the walk a job would start
    global.__botData.roadTrails = { [`${key}:nether`]: Array.from({ length: 26 }, (_, i) => `${20 - i},14,0`) }; S.trail = null
    const n = m.logs.length; let got = null; const R = { busy: true, why: 'travel', busySince: Date.now() }; global.__botData.mine.active = true
    Object.defineProperty(S, 'road', { configurable: true, get: () => R, set () {} })
    global.__botKit.digWalkTo(to, r => { got = r }); await m.waitFor(() => got, 30000)
    global.__botData.mine.active = false; Object.defineProperty(S, 'road', { configurable: true, writable: true, value: null })
    return { got, trail: m.logs.slice(n).some(l => l.includes('발자취를 따라가요')) }
  }
  const r = await walk({ x: -9, y: 14, z: 0 })
  check('the trail ends 4 short of the work: along it, then on', r.got === 'ok' && r.trail, JSON.stringify(r))

  { // a corner of the trail in terrain that isn't here yet
    global.__botData.roadTrails = { [`${key}:nether`]: ['20,14,0', ...Array.from({ length: 200 }, (_, i) => `${21 + i},14,0`), ...Array.from({ length: 20 }, (_, i) => `${221 + i},14,1`)] }; S.trail = null
    const far = { x: 240, y: 14, z: 1 }; S.me.pos = { x: 20.5, y: 15.62, z: 0.5 }
    const w = global.__botKit.trailRoute(far, null, 16, true)
    check('a corner we cannot see yet: the trail goes on round it', !global.__botKit.trailRoute(far) && w?.length === 221, w?.length); S.trail = null
  }
  const saved = () => JSON.parse(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8')).roadTrails?.[`${key}:nether`] || []
  const stepOn = k => { global.__botKit.trailRoute({ x: 0, y: 14, z: 0 }); S.trailSaveAt = Date.now(); S.trail.set.add(k); S.trail.dirty = true } // (a new cell, right after a save)
  stepOn('1,14,1'); S.trailSaveAt = Date.now() - 31000
  check('a new trail cell: saved though no newer ones come', !!await m.waitFor(() => saved().includes('1,14,1'), 2000))
  stepOn('2,14,1'); m.client.emit('close')
  check('… and when the connection ends (a restart too)', !!await m.waitFor(() => saved().includes('2,14,1'), 1000))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
