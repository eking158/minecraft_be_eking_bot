// !goto from down in a diamond mine to a place above ground (live 2027-01-01: bot_main ran up and down the lanes for 12
// minutes, each time to the dead end nearest the goal; the stairs out were 100 blocks the other way).
// Run: node test/mine-goto-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18347 })
const { check, done } = tester(m.print)
// the lane: feet y 64, x -40..40; its stairs go up west from x -40 to the ground (feet y 85) at x -61
const TOP = 85; const START = -61; const FOOT = -40; const END = 40
const stepY = x => (x >= FOOT ? 64 : 64 + FOOT - x)
const build = (x, z) => {
  const out = []
  for (let y = 62; y < TOP; y++) {
    if ((z === 0 || z === 1) && x >= START && x <= END && y >= stepY(x) && y <= stepY(x) + 3) continue
    if (x >= -34 && x <= -30 && z >= 0 && z <= 10 && y >= 64 && y <= 67) continue // (a room we walked round the edge of)
    out.push({ y, name: 'stone' })
  }
  return out
}
;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  await m.sendTerrain(-2, -1, 3, 1, build) // (the stairs aren't in yet: too far off)
  const key = global.__botKit.shared.worldKey
  const trail = []
  for (let x = END; x >= START; x--) if (x >= -30 || x <= -34) trail.push(`${x},${stepY(x)},0`)
  for (let z = 1; z <= 10; z++) trail.push(`-30,64,${z}`, `-34,64,${z}`)
  trail.push('-31,64,10', '-32,64,10', '-33,64,10')
  // an older way up beside it, filled in since (live: a few cells shorter than the stairs, and the bot went up it to where it was shut)
  for (let z = 1; z <= 8; z++) trail.push(`-20,64,${-z}`, `${START},${TOP},${-z}`)
  for (let x = -21; x > START; x--) trail.push(`${x},${Math.min(TOP, 64 - 20 - x)},-8`)
  global.__botData.roadTrails = { [`${key}:overworld`]: trail }
  global.__botData.mine = { kind: 'diamond', worldKey: key, want: 64, laneLen: 81, ls: 1, d0: 1, la: 'x', a0: FOOT, start: { x: START, y: TOP, z: 0 }, approach: false, floor: 64, lane: 1, laneLat: 0, laneLat0: 0, laneDir: 1, y: 64, axis: 'x', dir: 1, sx: FOOT, sz: 0, lat: 0, len: 81, done: 81, active: false, startedAt: Date.now(), stats: {}, slope: 0, foot: { x: FOOT, y: 64, z: 0 } }
  let sent = false
  const near = setInterval(() => { if (!sent && m.botState().me.pos?.x < -12) { sent = true; m.sendTerrain(-6, -1, -3, 1, build) } }, 200)

  const go = async cmd => {
    const n = m.logs.length
    m.say('Eking The God', cmd)
    await m.waitFor(() => m.logs.slice(n).some(l => l.includes('좌표 도착') || l.includes('길 찾기 실패')), 90000)
    return m.logs.slice(n).filter(l => /발자취|도착|실패|끝:|못 가서/.test(l)).map(l => l.split('] ').pop())
  }
  const inside = await go('!goto 20 64 0')
  check('to a spot in the lane: straight there', inside.some(l => l.includes('좌표 도착')) && !inside.some(l => l.includes('발자취')), inside.join(' | '))
  const out = await go(`!goto 44 ${TOP} 0`)
  const p = m.botState().me.pos
  check('to a spot above ground: out by the way we made', out.some(l => l.includes('발자취')) && !out.some(l => l.includes('못 가서')), out.join(' | '))
  check('… and there', out.some(l => l.includes('좌표 도착')) && Math.abs(p.x - 44) < 2 && Math.abs(p.y - 1.62 - TOP) < 1, `${JSON.stringify(p)} ${out.join(' | ')}`)
  { // the way round through the tunnels longer than over the old way up and down the stairs: still through the tunnels
    const round = []; for (let z = 11; z <= 80; z++) round.push(`-30,64,${z}`, `-34,64,${z}`)
    global.__botData.roadTrails[`${key}:overworld`] = [...trail.filter(k => !/^-3[123],64,10$/.test(k)), ...round, '-31,64,80', '-32,64,80', '-33,64,80']
    const at = m.botState().me.pos; m.botState().trail = null; m.botState().me.pos = { x: 20.5, y: 65.62, z: 0.5 }
    const w = global.__botKit.wayOut({ x: 44, y: TOP, z: 0 }); m.botState().me.pos = at; m.botState().trail = null
    check('… never over the old way up, however long the tunnels', !!w && !w.some(c => c.z < 0) && w.length > 200, w && `${w.length}, ${w.filter(c => c.z < 0).length} on the old way`)
  }
  const above = await go(`!goto 30 ${TOP} 5`)
  check('already above ground: straight there', above.some(l => l.includes('좌표 도착')) && !above.some(l => l.includes('발자취')), above.join(' | '))

  clearInterval(near)

  // the nether: from the debris mine to a spot on our trail (bot_2, the same day: no way to the portal it always took).
  // Lanes at z 0 and z 20, joined at their west end only
  const open = (x, z) => x >= -30 && x <= 66 && (z === 0 || z === 20 || (x === -30 && z > 0 && z < 20))
  const nether = (x, z) => [13, 14, 15, 16, 17].filter(y => !(open(x, z) && y >= 14 && y <= 16)).map(y => ({ y, name: 'netherrack' }))
  m.client.emit('change_dimension', { dimension: 1, position: { x: -4.5, y: 14, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.wait(50); await m.sendTerrain(-1, 0, 4, 1, nether)
  await m.waitFor(() => !m.botState().dimChange && m.botState().world.dimension === 'nether', 20000)
  const cells = []
  for (let x = 66; x >= -30; x--) cells.push(`${x},14,0`)
  for (let z = 1; z < 20; z++) cells.push(`-30,14,${z}`)
  for (let x = -30; x <= 66; x++) cells.push(`${x},14,20`)
  global.__botData.roadTrails = { [`${key}:nether`]: cells }; m.botState().trail = null
  global.__botData.mine = { kind: 'debris', worldKey: key, want: 64, laneLen: 97, ls: 1, d0: 1, la: 'x', a0: -30, start: { x: 66, y: 14, z: 20 }, lane: 4, laneLat: 0, laneDir: 1, y: 14, axis: 'x', dir: 1, sx: -30, sz: 0, lat: 0, len: 97, done: 97, active: false, startedAt: Date.now(), stats: {} }
  let west = false
  const late = setInterval(() => { if (!west && m.botState().me.pos?.x < -8) { west = true; m.sendTerrain(-3, 0, -2, 1, nether) } }, 200)
  const back = await go('!goto 66 14 20')
  clearInterval(late)
  check('debris mine: to the far end of our trail', back.some(l => l.includes('발자취')) && back.some(l => l.includes('좌표 도착')), back.join(' | '))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
