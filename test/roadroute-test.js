// The nether road as a way to walk (roadroute.js + core/movement.js startGoto): far in the nether, the walk follows the
// road on the whole-world map (its road layer) instead of heading straight at the goal. Run: node test/roadroute-test.js
const fs = require('fs'); const path = require('path')
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18301 })
const { check, done } = tester(m.print)
const { WorldMap } = require('../worldmap')
const { roadRoute } = require('../roadroute')

// an L of road: z 0 from x 0 to 80, x 80 from z 0 to -100, z -100 from x 80 back to 0 — straight north from (2, 0) to
// (2, -100) is solid rock
const ROAD = (x, z) => (z === 0 && x >= 0 && x <= 80) || (x === 80 && z <= 0 && z >= -100) || (z === -100 && x >= 0 && x <= 80)
function roadMap (key, dir) {
  const map = new WorldMap(key, path.join(dir, 'x.wmap'))
  if (dir) map.file = WorldMap.load(key, dir).file
  const road = map.paletteIndex('cobblestone'); const rock = map.paletteIndex('netherrack')
  for (let cx = -1; cx <= 5; cx++) {
    for (let cz = -8; cz <= 0; cz++) {
      const buf = Buffer.alloc(512)
      for (let i = 0; i < 256; i++) {
        const x = cx * 16 + (i & 15); const z = cz * 16 + (i >> 4)
        if (ROAD(x, z)) { buf[i] = road; buf[256 + i] = 14 + 64 } else { buf[i] = rock; buf[256 + i] = 255 }
      }
      map.setChunk(3, cx, cz, buf)
    }
  }
  map.dirty = true // (setChunk alone doesn't: save() writes only a changed map)
  return map
}

;(async () => {
  { // the route itself
    const map = roadMap('t', '')
    const r = roadRoute(map, { x: 2.5, z: 0.5 }, { x: 2, z: -100 })
    const xs = (r?.points || []).map(p => p.x)
    check('road route: round the L (east, north, west), ends at the road\'s end by the goal', !!r && Math.max(...xs) >= 79 && Math.abs(r.points.at(-1).x - 2.5) < 1 && Math.abs(r.points.at(-1).z + 99.5) < 1 && r.points.every(p => p.y === 15), JSON.stringify(r && { length: r.length, last: r.points.at(-1) }))
    check('… none when we are far from the road', roadRoute(map, { x: 40, z: -50 }, { x: 2, z: -100 }) === null)
    check('… none when the road takes us no nearer', roadRoute(map, { x: 2.5, z: 0.5 }, { x: 2, z: 60 }) === null)
  }

  await m.spawn()
  await m.chatAll()
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  // the nether: netherrack everywhere but the road's tunnel (floor y 14, open at 15 and 16)
  const nether = (x, z) => ROAD(x, z)
    ? [{ y: 14, name: 'cobblestone' }, { y: 17, name: 'netherrack' }]
    : [14, 15, 16, 17].map(y => ({ y, name: 'netherrack' }))
  m.client.emit('change_dimension', { dimension: 1, position: { x: 2.5, y: 15, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.sendTerrain(-1, -8, 5, 0, nether)
  await m.waitFor(() => !m.botState().dimChange && m.botState().world.dimension === 'nether', 20000)

  { // no saved map yet: no road route (walks as before)
    const n = m.logs.length
    m.say('Eking The God', '!goto 2 15 -100')
    await m.wait(1500)
    check('no saved map: no road route', !m.logs.slice(n).some(l => l.includes('지옥 도로를 따라가요')), m.logs.slice(n).filter(l => l.includes('[move]')).slice(0, 3).join(' | '))
    m.say('Eking The God', '!stop'); await m.wait(500)
  }
  { // with the saved map: along the road, round the L, to the goal
    roadMap('host|world', process.env.BOT_MAP_DIR).save()
    const n = m.logs.length; let maxX = -Infinity
    const watch = setInterval(() => { const p = m.botState().me.pos; if (p) maxX = Math.max(maxX, p.x) }, 200)
    m.say('Eking The God', '!goto 2 15 -100')
    const arrived = await m.waitFor(() => m.logs.slice(n).some(l => l.includes('좌표 도착') || l.includes('길 찾기 실패')), 150000)
    clearInterval(watch)
    const log = m.logs.slice(n)
    check('saved map: walks the nether road', log.some(l => l.includes('지옥 도로를 따라가요')), log.filter(l => l.includes('[move]')).slice(0, 3).join(' | '))
    check('… round the L (went as far east as x 79) and got there', !!arrived && log.some(l => l.includes('좌표 도착')) && maxX >= 78, `maxX ${maxX.toFixed(1)} | ${log.filter(l => /도로|도착|실패/.test(l)).map(l => l.split('] ').pop()).join(' | ')}`)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
