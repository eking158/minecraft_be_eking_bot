// Out of a fenced field through its gate with a server a little behind us: the gate shut on us while the server still had
// us inside, and pressed against the fence every path went straight through it (live 2027-01-01, bot_1's farm).
// Run: node test/fence-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18348 })
const { check, done } = tester(m.print)
const LAG = 5 // ticks between our input and the server acting on it
// the field: x -12..4, z -8..8 inside a fence, its only gate at (5, 0)
const fence = (x, z) => (x === 5 && Math.abs(z) <= 9) || (x === -13 && Math.abs(z) <= 9) || (Math.abs(z) === 9 && x >= -13 && x <= 5)
let open = false; let opened = 0
// the server's own idea of where we are: it walks by our inputs, and our body (0.3 each side) stops at the fence (0.125)
let at = null; const late = []
const hits = (x, z) => {
  const edge = (v, c) => Math.abs(v - (c + 0.5)) < 0.424
  if (edge(x, 5) && Math.abs(z - 0.5) < 9.424) return !(open && Math.abs(z - 0.5) < 0.2)
  return (edge(x, -13) && Math.abs(z - 0.5) < 9.424) || ((edge(z, 9) || edge(z, -9)) && x > -12.925 && x < 5.925)
}
m.hooks.push((name, p) => {
  const tx = p.transaction?.transaction_data
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && tx.action_type === 'click_block' && tx.block_position.x === 5 && tx.block_position.z === 0) late.push({ click: true })
  if (name !== 'player_auth_input' || !at) return
  late.push({ yaw: p.yaw, v: p.move_vector.z * (p.input_data.includes('sprinting') ? 0.28 : 0.215), sent: { ...p.position }, tick: p.tick })
  while (late.length > LAG) {
    const i = late.shift()
    if (i.click) { open = !open; if (open) opened++; setImmediate(() => m.put(5, 64, 0, 'fence_gate', { open_bit: open ? 1 : 0, 'minecraft:cardinal_direction': 'east' })); continue }
    const a = -i.yaw * Math.PI / 180; const v = Math.min(i.v, Math.hypot(i.sent.x - at.x, i.sent.z - at.z))
    const x = at.x + Math.sin(a) * v; const z = at.z + Math.cos(a) * v
    if (!hits(x, at.z) || hits(at.x, at.z)) at.x = x
    if (!hits(at.x, z)) at.z = z
    if (Number(i.tick) % 10 === 0 && Math.hypot(i.sent.x - at.x, i.sent.z - at.z) > 0.5) { const pos = { x: at.x, y: 65.62, z: at.z }; setImmediate(() => m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: pos, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: i.tick })) }
  }
})
async function place (x, z) {
  late.length = 0; at = { x, z }
  m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 65.62, z }, mode: 'teleport' })
  await m.wait(150)
}
async function go (x, z, ms = 25000) {
  const n = m.chats().length; const t = Date.now()
  m.say('Eking The God', `!goto ${x} 64 ${z}`)
  const r = await m.waitFor(() => m.replyAfter(n + 1, '도착', '그쪽으로', '시간 안에'), ms) || '(답 없음)'
  await m.wait(500)
  return { r, s: (Date.now() - t) / 1000, there: Math.hypot(at.x - x - 0.5, at.z - z - 0.5) < 2 }
}

;(async () => {
  await m.spawn(); await m.chatAll()
  await m.sendTerrain(-2, -2, 2, 1, (x, z) => [{ y: 63, name: 'grass_block' },
    ...(x === 5 && z === 0 ? [{ y: 64, name: 'fence_gate', states: { open_bit: 0, 'minecraft:cardinal_direction': 'east' } }] : fence(x, z) ? [{ y: 64, name: 'oak_fence' }] : x === 22 && Math.abs(z) <= 3 ? [{ y: 64, name: 'stone' }, { y: 65, name: 'stone' }] : [])]) // (a wall to go round at x 22: straight up to a goal we don't sprint)
  for (const [what, x, z] of [['in the corner', 5.07, -7.57], ['along the north fence', -3.5, -7.57]]) {
    await place(x, z)
    const g = await go(20, -8)
    check(`pressed against the fence ${what}: out by the gate`, g.r.startsWith('도착') && g.there && g.s < 15, `${g.r} ${g.s.toFixed(1)} s, server ${JSON.stringify(at)}`)
  }
  await place(0.5, 0.5)
  opened = 0; const rs = []
  for (let i = 0; i < 6; i++) {
    const g = await go(i % 2 ? 0 : 14, i % 2 ? 0 : -7)
    await m.waitFor(() => !open, 4000)
    rs.push(`${g.r.slice(0, 2)}${g.there ? '' : '(서버는 아님)'} ${g.s.toFixed(1)}`)
  }
  check('six times through the gate: there each time', rs.every(r => r.startsWith('도착 ')), rs.join(' | '))
  check('… and the gate opened once each time (not shut on us)', opened === 6, `${opened}`)
  check('… and it is shut behind us', !open)
  // off at a run from the gate itself (live 2027-01-01: waiting to shut it we were out of its reach, 2 of 3 left open)
  m.say('Eking The God', '!move sprint on'); await m.wait(300)
  let left = 0
  for (let i = 0; i < 6; i++) {
    await place(2.5, 0.5)
    m.say('Eking The God', '!goto 5 64 0'); await m.waitFor(() => m.botState().me.pos.x > 4.8, 5000)
    await m.waitFor(() => Number(m.botState().tick) % 10 === (i * 2) % 10, 1000) // (the closing is looked at every few ticks)
    await go(26, 0, 12000)
    if (open || m.logs.some(l => l.includes('문을 못 닫고'))) left++
    m.logs.length = 0; if (open) { open = false; m.put(5, 64, 0, 'fence_gate', { open_bit: 0, 'minecraft:cardinal_direction': 'east' }); await m.wait(200) }
  }
  check('six runs off from the gate: shut behind us each time', left === 0, `${left} left open`)
  const failed = done(); m.cleanup(); process.exit(failed ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
