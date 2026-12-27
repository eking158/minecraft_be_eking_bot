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
  // a flooded hole running in under the ground: rock right over our head, open sky 3 blocks to the side. Rising only
  // pressed us against the rock (live 2026-12-27: 60 s at the same spot in a wither fight, drowned)
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => {
    const col = []; const hole = x === 0 && z <= 0 && z >= -3
    for (let y = 58; y <= 66; y++) if (!hole || y < 60 || (y > 62 && z > -3)) col.push({ y, name: 'stone' }); else if (y <= 62) col.push({ y, name: 'water' })
    return col
  })
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 62.82, z: 0.5 }, mode: 'teleport' })
  await m.wait(300)
  const seen = []; const t = setInterval(() => seen.push({ ...s.me.pos }), 50)
  await m.waitFor(() => s.me.pos.z < -2 && s.me.pos.y >= 63, 8000); clearInterval(t)
  check('under a rock ceiling in a flooded hole: swims sideways to where it is open, then up', s.me.pos.z < -2 && s.me.pos.y >= 63, `eyes ${s.me.pos.x.toFixed(1)}, ${s.me.pos.y.toFixed(1)}, ${s.me.pos.z.toFixed(1)}`)
  check('… never through the rock (head no higher than the ceiling under it)', !seen.some(p => p.z > -2 && p.y + 0.18 > 63.05), `highest ${Math.max(...seen.filter(p => p.z > -2).map(p => p.y)).toFixed(2)}`)
  // a path laid over the water, our head up through it: by our own count the eyes are out in the air, the server says no
  // air (live 2026-12-27: under a village's path, 95 s at the same spot, 20 golden apples eaten, drowned)
  await m.sendTerrain(-1, -1, 1, 1, x => [{ y: 58, name: 'stone' }, { y: 59, name: 'water' }, { y: 60, name: 'water' }, { y: 61, name: 'water' }, { y: 62, name: x >= -2 && x <= 2 ? 'grass_path' : 'water' }])
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 1, y: 63.02, z: 0.3 }, mode: 'teleport' }); await m.wait(200)
  m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'flags', type: 'long', value: { breathing: false } }] }); s.me.airLostAt = Date.now() - 5000
  await m.waitFor(() => Math.abs(s.me.pos.x - 0.5) > 2.3 && s.me.pos.y >= 63, 12000)
  check('head stuck in a path over the water, the server says no air: down, out from under it and up', Math.abs(s.me.pos.x - 0.5) > 2.3 && s.me.pos.y >= 63, `eyes ${s.me.pos.x.toFixed(1)}, ${s.me.pos.y.toFixed(1)}, ${s.me.pos.z.toFixed(1)}, breathing ${s.me.breathing}`)
  m.cleanup(); process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
