// A slow server: its corrections say where we were 0.7 s ago, not where we are. Taken as "now" they threw us 2-4 blocks
// back, and on a ladder we let go and slid down (live 2026-12-31, bot_1 in the shop: 35 s on the first rungs).
// Run: node test/lag-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18145 })
const { check, done } = tester(m.print)
const LAG = 14; const TOP = 78 // (ticks; feet height on top of the block)
// what the server makes of our input: where we say we are doesn't count. Walking 0.215 a tick (sprinting 0.28); up the
// ladder 0.2 a tick while we jump on it or walk against its wall, down 0.15 when we don't (measured in bot_test)
let at = null; let track = []; const late = []
const ladder = p => Math.floor(p.x) === 4 && Math.floor(p.z) === 0
const block = p => p.x > 4.7 && p.x < 11 && Math.abs(p.z) < 4 && p.y < TOP - 0.01
m.hooks.push((name, p) => {
  if (name !== 'player_auth_input' || !at) return
  const v = p.move_vector.z * (p.input_data.includes('sprinting') ? 0.28 : 0.215); const a = -p.yaw * Math.PI / 180
  const to = { x: at.x + Math.sin(a) * v, y: at.y, z: at.z + Math.cos(a) * v }
  const push = v && block(to); if (!push) at = to
  const onRim = at.y >= TOP - 0.01 && at.x > 4.51 // (the ladder is a plate 0.19 thick against its wall: the body's edge stands on it)
  if (ladder(at) && onRim) at.y = TOP
  else if (ladder(at)) at.y = push || (p.input_data.includes('jump_down') && v) ? Math.min(TOP, at.y + 0.2) : Math.max(64, at.y - 0.15)
  else at.y = Math.max(at.x > 5 && at.x < 11 ? TOP : 64, at.y - 0.4)
  track.push({ ...at, sent: { ...p.position } })
  late.push({ pos: { x: at.x, y: at.y + 1.62, z: at.z }, tick: p.tick })
  if (late.length > LAG) { const c = late.shift(); if (Number(c.tick) % 8 === 0) setImmediate(() => m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: c.pos, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: c.tick })) }
})
const go = async (cmd, ms = 25000) => { const n = m.chats().length; const t = Date.now(); track = []; m.say('Eking The God', cmd); const r = (await m.waitFor(() => m.replyAfter(n + 1, '도착', '그쪽으로', '시간 안에'), ms)) || '(답 없음)'; return { r, s: (Date.now() - t) / 1000 } }
// the most it lost again after gaining it (dir 1: going up / forward, -1: down)
const lost = (v, dir) => { let best = -Infinity; let worst = 0; for (const p of track) { const x = v(p) * dir; best = Math.max(best, x); worst = Math.max(worst, best - x) } return worst }

;(async () => {
  await m.spawn(); await m.chatAll()
  await m.sendTerrain(-3, -1, 2, 1, (x, z) => [{ y: 63, name: 'grass_block' },
    ...(x >= 5 && x <= 10 && Math.abs(z) <= 3 ? Array.from({ length: TOP - 64 }, (_, i) => ({ y: 64 + i, name: 'stone' })) : []),
    ...(x === 4 && z === 0 ? Array.from({ length: TOP - 64 }, (_, i) => ({ y: 64 + i, name: 'ladder', states: { facing_direction: 4 } })) : [])])
  m.client.emit('move_player', { runtime_id: 1n, position: { x: -30.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(100)
  at = { x: -30.5, y: 64, z: 0.5 }
  let g = await go('!goto -4 64 0')
  check('open ground, a slow server: walks on without being thrown back', g.r.startsWith('도착') && lost(p => p.sent.x, 1) < 0.5 && g.s < 9, `${g.s.toFixed(1)} s, back ${lost(p => p.sent.x, 1).toFixed(1)}`)
  g = await go('!goto 5 78 0') // (whole numbers: 0.7 from the ladder's middle)
  await m.wait(1500)
  check('up a ladder in one go', lost(p => p.y, 1) < 0.5 && g.s < 9, `${g.r}: ${g.s.toFixed(1)} s, slid back ${lost(p => p.y, 1).toFixed(1)}`)
  check('… and only there once off the ladder, not walked on past it', at.y > TOP - 0.1 && !ladder(at) && at.x < 7.5, JSON.stringify(at))
  if (at.y < TOP - 0.1) { at = { x: 7.5, y: TOP, z: 0.5 }; late.length = 0; m.client.emit('move_player', { runtime_id: 1n, position: { x: 7.5, y: TOP + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200) }
  g = await go('!goto -2 64 0')
  check('down again in one go', g.r.startsWith('도착') && lost(p => p.y, -1) < 0.5 && g.s < 10, `${g.r}: ${g.s.toFixed(1)} s, back up ${lost(p => p.y, -1).toFixed(1)}`)
  const failed = done(); m.cleanup(); process.exit(failed ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
