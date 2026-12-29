// Driving the bot by hand from the 3D map: which way it goes, walls, half steps, jumps, edges, water, doors, and its own
// work going on afterwards.  Run: node test/drive-test.js
const { loadBot, tester } = require('./mock')
const PORT = 18144
const m = loadBot({ port: PORT })
const { check, done } = tester(m.print)
let track = []
m.hooks.push((name, p) => { if (name === 'player_auth_input') track.push({ ...p.position, in: p.input_data, move: p.move_vector }) })
const post = async (body, type = 'application/json') => { const r = await fetch(`http://127.0.0.1:${PORT}/api/drive`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) }); return { status: r.status, d: await r.json() } }
const me = () => m.botState().me.pos
const put = async (x, y, z) => { m.client.emit('move_player', { runtime_id: 1n, position: { x, y: y + 1.62, z }, mode: 'teleport' }); await m.wait(120); track = [] }
// hold a direction for ms, saying so again and again as the page does
const drive = async (x, z, ms, jump = false) => { const end = Date.now() + ms; while (Date.now() < end) { await post({ x, z, jump }); await m.wait(100) } await post({ x: 0, z: 0 }); await m.wait(100) }
const feet = () => me().y - 1.62
const near = (a, b, d = 0.05) => Math.abs(a - b) < d

;(async () => {
  await m.spawn(); await m.chatAll()
  // lanes along x, each its own z: 2 a wall at x 4; 4 a slab at 3, a full block at 5; 8 a 10-deep pit from x 3 on;
  // 12 lava from x 3 on; 16 water at 3…6
  await m.sendTerrain(-1, -1, 3, 1, (x, z) => {
    if (z >= 7 && z <= 9 && x >= 3) return [{ y: 53, name: 'stone' }]
    if (z >= 11 && z <= 13 && x >= 3) return [{ y: 62, name: 'stone' }, { y: 63, name: 'lava' }]
    if (z >= 15 && x >= 3 && x <= 6) return [{ y: 60, name: 'stone' }, ...[61, 62, 63].map(y => ({ y, name: 'water' }))]
    const top = [{ y: 63, name: 'stone' }]
    if (z === 2 && x === 4) top.push({ y: 64, name: 'stone' }, { y: 65, name: 'stone' })
    if (z === 4 && x === 3) top.push({ y: 64, name: 'smooth_stone_slab' })
    if (z === 4 && x >= 5) top.push({ y: 64, name: 'stone' })
    return top
  })

  await put(0.5, 64, 0.5)
  await drive(1, 0, 1000)
  const x1 = me().x
  check('walks the way it is told, at walking speed', x1 > 3.5 && x1 < 6.5 && near(me().z, 0.5) && near(feet(), 64), `x ${x1.toFixed(2)}`)
  check('… facing it, pushing forward, not sprinting', track.some(p => p.move.z === 1 && p.in.includes('up')) && !track.some(p => p.in.includes('sprinting')) && near(m.botState().me.yaw, -90, 1))
  await m.wait(300)
  check('… and stops when let go', near(me().x, x1, 0.01))
  await post({ x: 1, z: 0 }); await m.wait(1300); const x2 = me().x; await m.wait(400)
  check('no more word from the page (a lost connection): stops by itself', near(me().x, x2, 0.01) && x2 - x1 < 4, `${(x2 - x1).toFixed(2)} blocks`)

  await put(0.5, 64, 2.5); await drive(1, 0, 1600)
  check('a wall: stops in front of it', me().x > 3.5 && me().x < 3.75, `x ${me().x.toFixed(2)}`)
  await drive(0.7, -0.7, 700)
  check('… slides along it when pushed at an angle', me().z < 1.9, `z ${me().z.toFixed(2)}`)

  await put(1.5, 64, 4.5); await drive(1, 0, 1300)
  check('a slab: up without a jump; a full block after it from the slab too', me().x > 4 && feet() >= 63.99, `x ${me().x.toFixed(2)} y ${feet().toFixed(2)}`)
  await put(4.5, 64, 4.5); await drive(1, 0, 500); const before = me().x
  await drive(1, 0, 900, true)
  check('a full block: only with a jump', before < 4.75 && me().x > 5.3 && track.some(p => p.in.includes('start_jumping')), `x ${before.toFixed(2)} → ${me().x.toFixed(2)}, y ${feet().toFixed(2)}`)
  await m.wait(700)
  check('… and lands on top of it', near(feet(), 65), `y ${feet().toFixed(2)}`)

  await put(0.5, 64, 8.5); await drive(1, 0, 1700)
  check('a deep drop: stops at the edge', me().x < 3.4 && near(feet(), 64), `x ${me().x.toFixed(2)} y ${feet().toFixed(2)}`)
  await put(0.5, 64, 12.5); await drive(1, 0, 1700)
  check('lava: never into it', me().x < 3.4 && near(feet(), 64), `x ${me().x.toFixed(2)}`)
  await put(0.5, 64, 17.5); await drive(1, 0, 5500)
  check('water: swims across and climbs out', me().x > 7.2 && near(feet(), 64, 0.1), `x ${me().x.toFixed(2)} y ${feet().toFixed(2)}`)

  // its own work waits, then goes on
  await put(0.5, 64, 0.5)
  m.say('Eking The God', '!goto 30 64 0'); await m.waitFor(() => me().x > 3, 5000)
  await drive(-1, 0, 1000); const back = me().x
  const st = await (await fetch(`http://127.0.0.1:${PORT}/api/status`)).json()
  check('a walk under way waits while we steer, and the status says so', back < 3.5 && /직접 조종/.test(JSON.stringify(st)), `x ${back.toFixed(2)}`)
  check('… and goes on a few seconds later', await m.waitFor(() => me().x > back + 4, 9000))
  m.say('Eking The God', '!stop')

  check('a bad order is refused', (await post({ x: 'a', z: 0 })).status === 409 && (await post({ x: 1, z: 0 }, 'text/plain')).status === 415)
  m.botState().sleeping = true
  const r = await post({ x: 1, z: 0 })
  check('asleep: refused, saying why', r.status === 409 && /자는/.test(r.d.error), JSON.stringify(r.d))
  m.botState().sleeping = false
  const failed = done(); m.cleanup(); process.exit(failed ? 1 : 0)
})()
