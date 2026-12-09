// !portal against a fake server: walk to a nether portal, step in, get sent to the nether (change_dimension), ack it,
// step out of the portal there — run by the Brain as a PortalJob. Also !stop on the way. Run: node test/portal-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18117 })
const { check, done } = tester(m.print)
const ask = async (cmd, words, ms = 30000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
// a portal 2 wide × 3 high at x 6, z 0..1, y 64..66, in an obsidian frame; grass floor at y 63
const PORTAL = (x, z) => x === 6 && (z === 0 || z === 1)
const FRAME = (x, z) => x === 6 && (z === -1 || z === 2)
const world = (x, z) => [
  { y: 63, name: x === 6 && z >= -1 && z <= 2 ? 'obsidian' : 'grass_block' },
  ...(PORTAL(x, z) ? [64, 65, 66].map(y => ({ y, name: 'portal' })) : []),
  ...(FRAME(x, z) ? [64, 65, 66].map(y => ({ y, name: 'obsidian' })) : []),
  ...(x === 6 && z >= -1 && z <= 2 ? [{ y: 67, name: 'obsidian' }] : [])
]
let inPortalSince = 0; let sent = false; let acks = 0
m.hooks.push((name, p) => {
  if (name === 'player_auth_input' && !sent) {
    const inside = Math.floor(p.position.x) === 6 && [0, 1].includes(Math.floor(p.position.z))
    if (!inside) { inPortalSince = 0; return }
    if (!inPortalSince) inPortalSince = Date.now()
    if (Date.now() - inPortalSince > 1000) { // the server sends us over (live: ~4s)
      sent = true
      m.client.emit('change_dimension', { dimension: 1, position: { x: 6.5, y: 64, z: 0.5 }, respawn: false, loading_screen_id: 7 })
      setTimeout(() => m.sendTerrain(-1, -1, 0, 0, world), 50) // the nether side: a portal in the same place
    }
  }
  if (name === 'player_action' && p.action === 'dimension_change_ack') acks++
})

;(async () => {
  await m.spawn()
  await m.sendTerrain(-1, -1, 0, 0, world)
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])

  { // !stop on the way: the job is cancelled, nothing left behind
    const r = await ask('!portal', ['갈게요'], 3000)
    await m.waitFor(() => m.botState().portalTrip, 2000)
    const had = !!m.botState().portalTrip
    await ask('!stop', ['멈췄어요'], 3000)
    check('!portal then !stop: trip gone', had && r.includes('지옥') && !m.botState().portalTrip && !m.botState().stepIn)
    check('… the Brain cancelled it', m.logs.some(l => l.includes('[brain] 작업 취소: 지옥문 이동')) && m.logs.some(l => l.includes('지옥문 이동 중지')))
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  }

  { // the whole trip
    const r = await ask('!portal', ['에 왔어요', '못 갔어요'], 40000)
    check('!portal: in the nether', r.startsWith('지옥에 왔어요') && m.botState().world.dimension === 'nether', r)
    check('… the server was told we arrived (dimension_change_ack)', acks === 1, `acks ${acks}`)
    const f = m.botState().me.pos
    check('… stepped out of the portal on the other side', !(Math.floor(f.x) === 6 && [0, 1].includes(Math.floor(f.z))), JSON.stringify(f))
    const steps = m.logs.filter(l => l.includes('[brain]') && l.includes('지옥문'))
    check('… run by the Brain: walk → in → out, ended done', ['작업 시작: 지옥문 이동', 'walk → in', 'in → out', '작업 끝: 지옥문 이동'].every(w => steps.some(l => l.includes(w))), steps.map(l => l.split('] ').pop()).join(' | '))
    check('… nothing left running', !m.botState().portalTrip && !m.botState().stepIn)
  }

  { // no portal close by
    m.client.emit('change_dimension', { dimension: 0, position: { x: 40.5, y: 64, z: 40.5 }, respawn: false })
    await m.sendTerrain(2, 2, 3, 3, () => [{ y: 63, name: 'grass_block' }])
    await m.waitFor(() => !m.botState().dimChange, 20000)
    const r = await ask('!portal', ['못 갔어요', '에 왔어요'], 5000)
    check('no portal near: says so', r.includes('못 갔어요'), r)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
