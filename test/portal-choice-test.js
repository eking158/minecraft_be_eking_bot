// Which portal a trip takes when we know where we're going on the other side (a supply chest): the way to the portal
// and the way from where it comes out. Live 2026-12-31: bot_2 went out of the nearest one and walked 1300 blocks to the
// chests, eight times, while another came out next to them. Run: node test/portal-choice-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18109 })
const { check, done } = tester(m.print)
// portals 2 wide × 3 high along z 0..1, y 64..66, in obsidian frames, at these x; grass floor at y 63
const PORTALS = [6, -30, -90]
const world = (x, z) => {
  const at = PORTALS.includes(x); const frame = at && (z === -1 || z === 2); const door = at && (z === 0 || z === 1)
  return [
    { y: 63, name: frame || door ? 'obsidian' : 'grass_block' },
    ...(frame || door ? [64, 65, 66].map(y => ({ y, name: door ? 'portal' : 'obsidian' })) : []),
    ...(frame || door ? [{ y: 67, name: 'obsidian' }] : [])
  ]
}
;(async () => {
  await m.spawn()
  await m.sendTerrain(-7, -1, 5, 0, world)
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  const bot = global.__botKit
  m.client.emit('change_dimension', { dimension: 1, position: { x: 0.5, y: 64, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.wait(50); await m.sendTerrain(-7, -1, 5, 0, world)
  await m.waitFor(() => !m.botState().dimChange && m.botState().world.dimension === 'nether', 20000)
  const know = (...xs) => { bot.data.portalWorlds = { [bot.shared.worldKey || '?']: xs.map(x => ({ dim: 'nether', x, y: 64, z: 0 })) } }
  const home = async () => { bot.cancelTasks(); m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(400) }
  // the x of the portal a trip starts for
  const takes = async (near, ms = 3000) => {
    await home(); const n = m.logs.length; let end = null
    bot.travelDim('overworld', r => { end = r }, near ? { near } : {})
    const l = await m.waitFor(() => m.logs.slice(n).find(l => l.includes('지옥문으로 가요:')) || end, ms)
    return Number(/지옥문으로 가요: \((-?\d+)/.exec(l || '')?.[1] ?? NaN) || `${l || '(없음)'}`
  }

  know()
  let r = await takes(null)
  check('nowhere to go on the other side: the nearest portal', r === 6, r)
  r = await takes({ x: 48, y: 64, z: 0 })
  check('the chest is by the nearest one\'s other side: that one', r === 6, r)
  r = await takes({ x: -240, y: 64, z: 0 })
  check('the chest is by the other one\'s other side: the farther portal', r === -30, r)

  know(6, -90)
  r = await takes({ x: -720, y: 64, z: 0 }, 40000)
  check('one we know, out of sight: walks past the ones close by to it', r === -90, r)

  know(6, 75) // (none stands at 75 any more)
  r = await takes({ x: 600, y: 64, z: 0 }, 60000)
  check('the one we wanted is gone: back to the nearest that stands', r === 6, r)

  { // !go to a place on the other side (live 2027-01-01: bot_2 set off for the nearest one, 2900 blocks from the place)
    await home(); know()
    bot.data.bookmarks.멀리 = { x: -240, y: 64, z: 0 }
    const n = m.logs.length
    m.say('Eking The God', '!go 멀리')
    const l = await m.waitFor(() => m.logs.slice(n).find(l => l.includes('지옥문으로 가요:')), 5000)
    check('!go to a place: through the portal that comes out by it', /\(-30,/.test(l || ''), l || m.logs.slice(n).slice(-8).join('\n'))
  }

  { // the supply trip says where its chest is
    await home(); know()
    bot.data.chests = { 상자: { x: -240, y: 64, z: 0, dim: 'overworld', put: [], take: {}, jobs: { mine: 1 } } }
    const n = m.logs.length
    bot.data.mine = { kind: 'debris', worldKey: bot.shared.worldKey, want: 5, base: 0, laneLen: 20, ls: 1, d0: 1, la: 'z', a0: 0, start: { x: 0, y: 64, z: 0 }, lane: 1, laneLat: 0, laneDir: 1, turn: false, back: 0, y: 64, axis: 'z', dir: 1, sx: 0, sz: 0, lat: 0, len: 20, done: 0, active: true, startedAt: Date.now(), stats: {} }
    const l = await m.waitFor(() => m.logs.slice(n).find(l => l.includes('지옥문으로 가요')), 15000)
    check('a supply trip: through the portal that comes out by its chest', /\(-30,/.test(l || ''), l || m.logs.slice(n).filter(l => !/\[(inv|dig)\]/.test(l)).slice(-12).join('\n'))
  }
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
