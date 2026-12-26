// Each input once per player_auth_input: a creeper close by while a side step was under way walked twice in one tick, and
// BDS kicks for a doubled input (live 2026-12-24: 'packet_violation_warning', gone 0.5 s later, several times a fight).
// Run: node test/input-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18308 })
const { check, done } = tester(m.print)
;(async () => {
  await m.waitFor(() => m.client && m.botState()); await m.spawn()
  await m.sendTerrain(-1, -1, 1, 1, () => [{ y: 63, name: 'grass_block' }]); await m.wait(500)
  let doubled = null
  m.hooks.push((name, p) => { if (name === 'player_auth_input' && new Set(p.input_data).size !== p.input_data.length) doubled = p.input_data })
  const s = m.botState(); const x0 = s.me.pos.x
  m.client.emit('add_entity', { runtime_id: 77n, unique_id: -77n, entity_type: 'minecraft:creeper', position: { x: x0 + 3, y: 64, z: s.me.pos.z } })
  for (let i = 0; i < 40; i++) { if (!s.stepIn) s.stepIn = { to: { x: x0, y: 64, z: 4 }, since: Date.now(), done: () => {} }; await m.wait(50) }
  check('a creeper during a side step: no input twice in one packet', !doubled, String(doubled))
  check('… and it runs from the creeper', s.me.pos.x < x0 - 2, `x ${x0} → ${s.me.pos.x.toFixed(1)}`)
  m.cleanup(); process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
