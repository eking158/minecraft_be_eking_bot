// Doors on the way: the same door again and again, going through clear of its open panel, a door that won't open.
// Run: node test/door-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18110 })
const { check, done } = tester(m.print)

// a door the bot clicks opens (or closes) like on a real server, unless it's jammed
let jammed = false
m.hooks.push((name, p) => {
  if (jammed || name !== 'inventory_transaction' || p.transaction?.transaction_type !== 'item_use' || p.transaction.transaction_data.action_type !== 'click_block') return
  const b = p.transaction.transaction_data.block_position
  const st = m.botState().world.blockAt(b.x, b.y, b.z)
  if (st && /door/.test(st.name)) m.put(b.x, b.y, b.z, st.name, { ...st.properties, open_bit: st.properties.open_bit ? 0 : 1 })
})
let track = []
m.hooks.push((name, p) => { if (name === 'player_auth_input') track.push({ ...p.position }) })

// a wall at x = 5 right across the land we have, with one door in it at z = 0
const wall = []
for (let z = -16; z <= 31; z++) for (let y = 64; y <= 66; y++) wall.push({ x: 5, y, z, name: z === 0 && y < 66 ? 'wooden_door' : 'stone', states: z === 0 && y < 66 ? { open_bit: 0, upper_block_bit: y - 64 } : undefined })
async function place (x, z) {
  m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 65.62, z }, mode: 'teleport' })
  await m.wait(100)
  track = []
}
async function go (cmd, ms = 20000) {
  const n = m.chats().length
  m.say('Eking The God', cmd)
  return await m.waitFor(() => m.replyAfter(n + 1, '도착', '그쪽으로', '시간 안에'), ms) || '(답 없음)'
}
const shut = () => m.waitFor(() => !m.botState().world.blockAt(5, 64, 0).properties.open_bit, 5000) // (so it has to be opened the next time too)
const gaveUp = () => m.logs.some(l => l.includes('문이 안 열려요'))

;(async () => {
  await m.spawn()
  await m.chatAll()
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => [{ y: 63, name: 'grass_block' }, ...wall.filter(b => b.x === x && b.z === z)])

  { // live 2027-01-01: an opening that worked still counted as a try, so the 5th time through was "won't open"
    await place(2.5, 0.5)
    const rs = []
    for (let i = 0; i < 6; i++) {
      rs.push(await go(i % 2 ? '!goto 2 64 0' : '!goto 8 64 0'))
      await shut()
    }
    check('the same door 6 times: through it every time', rs.every(r => r.startsWith('도착')) && !gaveUp(), rs.join(' | '))
  }
  { // beside the middle right in front of the door: lines up first (an open panel takes 0.19 of one side, our body 0.6)
    for (const z of [0.2, 0.8]) {
      await place(4.4, z)
      const r = await go('!goto 8 64 3')
      await shut()
      const inDoor = track.filter(p => p.x > 4.75 && p.x < 6.25)
      const off = Math.max(...inDoor.map(p => Math.abs(p.z - 0.5)))
      check(`from z ${z}: goes through the door down its middle`, r.startsWith('도착') && inDoor.length > 2 && off <= 0.11, `${r} / off ${off.toFixed(2)}`)
    }
  }
  { // a door that really won't open: a wall after 4 tries, and only for a while
    jammed = true
    await place(2.5, 0.5)
    const r = await go('!goto 8 64 0', 30000)
    check('a door that won\'t open: gives up on it', r.startsWith('그쪽으로') && gaveUp(), r)
    jammed = false
    const { locked } = m.botState().pf
    check('… remembered with an end', locked.size === 1 && [...locked.values()].every(t => t > Date.now()))
    for (const k of locked.keys()) locked.set(k, 0) // (that time is over)
    const r2 = await go('!goto 8 64 0')
    check('… and tried again after it', r2.startsWith('도착'), r2)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
