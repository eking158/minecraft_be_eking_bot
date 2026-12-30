// Put back by the server while walking: no sprint when too hungry for it (that is what got us put back every second),
// and a pull-back doesn't throw the path away — a far goal's search takes seconds, and we stood still for all of it
// (live 2026-12-30, bot_1: 260 blocks in 5m42s).  Run: node test/pullback-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18143 })
const { check, done } = tester(m.print)
let track = []
m.hooks.push((name, p) => { if (name === 'player_auth_input') track.push({ ...p.position, at: Date.now(), in: p.input_data }) })
const setHunger = v => m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: v, default: 20, modifiers: [] }], tick: 0n })
const correct = (x, z) => m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x, y: 65.62, z }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 0n })
const start = async () => { m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(100); track = [] }
const go = async cmd => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.replyAfter(n + 1, '도착', '그쪽으로', '시간 안에'), 15000)) || '(답 없음)' }
const sprinted = () => track.some(p => p.in.includes('sprinting'))
const me = () => m.botState().me.pos
// how long until we've walked on half a block from where the server put us
const walksOnAfter = async (x, z) => { const t = Date.now(); correct(x, z); await m.waitFor(() => Math.hypot(me().x - x, me().z - z) > 0.5, 8000); return Date.now() - t }

;(async () => {
  await m.spawn(); await m.chatAll()
  // a wall along z = 3 from x 10 on (for the last check), open ground otherwise; the goal lies past what's loaded
  const wall = (x, z) => z === 3 && x >= 10
  await m.sendTerrain(-3, -6, 11, 6, (x, z) => [{ y: 63, name: 'grass_block' }, ...(wall(x, z) ? [64, 65, 66].map(y => ({ y, name: 'stone' })) : [])])

  setHunger(6); await start()
  let r = await go('!goto 30 64 0')
  check('hunger 6: arrives without sprinting (the server would not let us)', r.startsWith('도착') && !sprinted(), r)
  setHunger(7); await start()
  r = await go('!goto 30 64 0')
  check('hunger 7: sprints', r.startsWith('도착') && sprinted(), r)

  await start()
  m.say('Eking The God', '!goto 500 64 0')
  await m.waitFor(() => me().x > 14, 20000)
  const ms = await walksOnAfter(me().x - 2.2, me().z)
  check('put back 2 blocks on the way to a far goal: walks on at once', ms < 450, `${ms} ms`)
  check('… and looks for a new path meanwhile', !!m.botState().navJob || m.botState().nav?.plannedAt > 0)

  await m.waitFor(() => me().x > 25, 15000)
  track = []
  const job = m.botState().nav
  correct(me().x, 5.5); await m.wait(20) // the other side of the wall
  check('put on the far side of a wall: the old path is dropped', m.botState().nav !== job)
  await m.wait(4000)
  check('… and never walks into the wall', track.length > 20 && !track.some(p => wall(Math.floor(p.x), Math.floor(p.z))), `${track.length} ticks`)
  m.say('Eking The God', '!stop')
  const failed = done(); m.cleanup(); process.exit(failed ? 1 : 0)
})()
