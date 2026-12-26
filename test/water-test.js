// Standing on the bottom of a pond with nothing to walk to: paddle up to the surface. The server takes the position
// we send, so pressing jump without rising kept a bot on the bottom (live 2026-12-25, drowned in a wither fight).
// Run: node test/water-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18309 })
const { check, done } = tester(m.print)
;(async () => {
  await m.waitFor(() => m.client && m.botState()); await m.spawn()
  // stone floor at 59, water 60–63, open air above
  await m.sendTerrain(-1, -1, 1, 1, () => [{ y: 59, name: 'stone' }, ...[60, 61, 62, 63].map(y => ({ y, name: 'water' }))])
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 61.62, z: 0.5 }, mode: 'teleport' })
  await m.wait(300)
  const s = m.botState(); const y0 = s.me.pos.y
  await m.waitFor(() => s.me.pos.y >= 64, 6000)
  check('on the bottom of a pond, nothing to do: swims up until its head is out', s.me.pos.y >= 64, `eyes ${y0.toFixed(1)} → ${s.me.pos.y.toFixed(1)}`)
  await m.wait(1500)
  check('… and stays there, not flying off', s.me.pos.y < 65.5, `eyes ${s.me.pos.y.toFixed(1)}`)
  m.cleanup(); process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
