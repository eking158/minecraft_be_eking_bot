// Whole-bot navigation test: the real bot.js walks over terrain sent in the real chunk format.
// There is no server physics: the bot's own position prediction is what moves it.  Run: node test/nav-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18091 })
const { check, done } = tester(m.print)

// a door the bot clicks opens (or closes) like on a real server
m.hooks.push((name, p) => {
  if (name !== 'inventory_transaction' || p.transaction?.transaction_type !== 'item_use' || p.transaction.transaction_data.action_type !== 'click_block') return
  const b = p.transaction.transaction_data.block_position
  const st = m.world().blockAt(b.x, b.y, b.z)
  if (!st || !/door|gate/.test(st.name)) return
  const open = st.properties.open_bit ? 0 : 1
  m.put(b.x, b.y, b.z, st.name, { ...st.properties, open_bit: open })
  m.opened = (m.opened || 0) + (open ? 1 : 0); m.closed = (m.closed || 0) + (open ? 0 : 1)
  if (!open) { const me = m.botState().me.pos; closedAt.push({ door: b, dx: Math.abs(me.x - (b.x + 0.5)), dz: Math.abs(me.z - (b.z + 0.5)) }) }
})
// where the bot stood each time it closed a door: never with its body across the panel's line (0.5 + 0.3 from the
// door's middle; live 2026-12-20: closed half in the doorway, the panel caught it)
const closedAt = []
const clearOfDoor = () => closedAt.every(c => c.dx >= 0.78 || c.dz >= 0.78)
let track = []
m.hooks.push((name, p) => { if (name === 'player_auth_input') track.push({ ...p.position, in: p.input_data }) })
const has = (p, f) => p.in && (Array.isArray(p.in) ? p.in.includes(f) : p.in[f])

const ground = (x, z, extra = []) => [{ y: 63, name: 'grass_block' }, ...extra.filter(b => b.x === x && b.z === z)]
async function scene (blocks, start = [0.5, 0.5]) {
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => ground(x, z, blocks))
  m.client.emit('move_player', { runtime_id: 1n, position: { x: start[0], y: 65.62, z: start[1] }, mode: 'teleport' })
  await m.wait(100)
  track = []
}
async function go (cmd, ms = 15000) {
  const n = m.chats().length
  m.say('Eking The God', cmd)
  const r = await m.waitFor(() => m.replyAfter(n + 1, '도착', '그쪽으로', '시간 안에'), ms)
  return r || '(답 없음)'
}
const inSolid = blocks => track.some(p => blocks.some(b => b.solid !== false && b.x === Math.floor(p.x) && b.z === Math.floor(p.z) && b.y === Math.floor(p.y - 1.62)))
const B = (x, y, z, name, states, solid) => ({ x, y, z, name, states, solid })

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.world = () => m.botState().world

  { // wall with one gap
    const wall = []; for (let z = -10; z <= 10; z++) if (z !== 6) for (let y = 64; y <= 66; y++) wall.push(B(5, y, z, 'stone'))
    await scene(wall)
    const r = await go('!goto 10 64 0')
    check('wall with a gap: arrives', r.startsWith('도착'), r)
    check('wall with a gap: never walked into the wall', !inSolid(wall) && track.some(p => Math.floor(p.x) === 5 && Math.floor(p.z) === 6))
  }
  { // closed door in a wall: opens it, walks through, closes it behind
    const w = []; for (let z = -10; z <= 10; z++) if (z !== 0) for (let y = 64; y <= 66; y++) w.push(B(5, y, z, 'stone'))
    w.push(B(5, 64, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 0 }, false), B(5, 65, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 1 }, false), B(5, 66, 0, 'stone'))
    m.opened = m.closed = 0
    await scene(w)
    const r = await go('!goto 10 64 0')
    await m.wait(1000)
    check('door: arrives through it', r.startsWith('도착') && !inSolid(w), r)
    check('door: opened it and closed it behind', m.opened >= 1 && m.closed >= 1, `opened ${m.opened}, closed ${m.closed}`)
  }
  { // stops right behind the door (like following someone who waits there): still closes it once out of the doorway
    const w = []; for (let z = -10; z <= 10; z++) if (z !== 0) for (let y = 64; y <= 66; y++) w.push(B(5, y, z, 'stone'))
    w.push(B(5, 64, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 0 }, false), B(5, 65, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 1 }, false), B(5, 66, 0, 'stone'))
    m.opened = m.closed = 0
    await scene(w)
    const r = await go('!goto 7 64 0')
    await m.wait(1500)
    check('door next to the goal: arrives', r.startsWith('도착'), r)
    check('door next to the goal: closed it anyway', m.opened >= 1 && m.closed >= 1 && !m.world().blockAt(5, 64, 0).properties.open_bit, `opened ${m.opened}, closed ${m.closed}`)
  }
  { // the goal one block behind the door: waits until its body is out of the doorway, then closes it
    const w = []; for (let z = -10; z <= 10; z++) if (z !== 0) for (let y = 64; y <= 66; y++) w.push(B(5, y, z, 'stone'))
    w.push(B(5, 64, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 0 }, false), B(5, 65, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 1 }, false), B(5, 66, 0, 'stone'))
    m.opened = m.closed = 0
    await scene(w)
    const r = await go('!goto 6 64 0')
    await m.waitFor(() => !m.world().blockAt(5, 64, 0).properties.open_bit, 10000)
    check('goal right behind the door: arrives, closes it', r.startsWith('도착') && m.closed >= 1 && !m.world().blockAt(5, 64, 0).properties.open_bit, `${r} / opened ${m.opened}, closed ${m.closed}`)
    check('doors closed only with the body clear of the doorway', clearOfDoor(), JSON.stringify(closedAt.map(c => [c.dx.toFixed(2), c.dz.toFixed(2)])))
  }
  { // a door someone else left open: walks through and closes it behind anyway
    const w = []; for (let z = -10; z <= 10; z++) if (z !== 0) for (let y = 64; y <= 66; y++) w.push(B(5, y, z, 'stone'))
    w.push(B(5, 64, 0, 'wooden_door', { open_bit: 1, upper_block_bit: 0 }, false), B(5, 65, 0, 'wooden_door', { open_bit: 0, upper_block_bit: 1 }, false), B(5, 66, 0, 'stone'))
    m.opened = m.closed = 0
    await scene(w)
    const r = await go('!goto 10 64 0')
    await m.wait(1500)
    check('open door: walks through', r.startsWith('도착'), r)
    check('open door: closes it behind', m.opened === 0 && m.closed >= 1 && !m.world().blockAt(5, 64, 0).properties.open_bit, `opened ${m.opened}, closed ${m.closed}`)
  }
  { // standing still inside an open fence gate: steps out of it and closes it after a moment
    const w = []; for (let z = -10; z <= 10; z++) if (z !== 0) for (let y = 64; y <= 66; y++) w.push(B(5, y, z, 'stone'))
    w.push(B(5, 64, 0, 'fence_gate', { open_bit: 1, 'minecraft:cardinal_direction': 'east', in_wall_bit: 0 }, false), B(5, 65, 0, 'air', {}, false))
    m.opened = m.closed = 0
    await scene(w, [5.5, 0.5])
    await m.waitFor(() => !m.world().blockAt(5, 64, 0).properties.open_bit, 10000)
    check('gate: closes the one we stand in after standing still', m.closed >= 1 && !m.world().blockAt(5, 64, 0).properties.open_bit, `opened ${m.opened}, closed ${m.closed}`)
  }
  { // closed a gate behind, then the server puts us back in its doorway (we were ahead of the server; live
    // 2026-12-20 the gate shut on the bot): opens it again, and closes it once out
    const w = []; for (let z = -10; z <= 10; z++) if (z !== 0) for (let y = 64; y <= 66; y++) w.push(B(5, y, z, 'stone'))
    w.push(B(5, 64, 0, 'fence_gate', { open_bit: 0, 'minecraft:cardinal_direction': 'east', in_wall_bit: 0 }, false), B(5, 65, 0, 'air', {}, false))
    m.opened = m.closed = 0
    await scene(w)
    const r = await go('!goto 9 64 0')
    await m.waitFor(() => m.closed >= 1, 8000)
    check('gate behind: closed after walking through', r.startsWith('도착') && m.closed >= 1, `${r} / opened ${m.opened}, closed ${m.closed}`)
    const opened = m.opened
    m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x: 5.5, y: 65.62, z: 0.5 }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 0n })
    const again = await m.waitFor(() => m.opened > opened, 4000)
    check('… put back in its doorway by the server: opens it again', !!again && m.world().blockAt(5, 64, 0).properties.open_bit, `opened ${m.opened}, closed ${m.closed}`)
    const shut = await m.waitFor(() => m.closed >= 2 && !m.world().blockAt(5, 64, 0).properties.open_bit, 15000)
    check('… then steps out and closes it again', !!shut && clearOfDoor(), `opened ${m.opened}, closed ${m.closed} ${JSON.stringify(closedAt.slice(-1).map(c => [c.dx.toFixed(2), c.dz.toFixed(2)]))}`)
  }
  { // goal on top of a 2-high pillar we can't climb: right next to it counts as arrived (not "no way")
    await scene([B(3, 64, 0, 'stone'), B(3, 65, 0, 'stone')])
    const r = await go('!goto 3 66 0', 20000)
    check('goal up on a pillar: arrives next to it', r.startsWith('도착'), r)
  }
  { // open ground, goal off at an angle: walks a straight line to it (not a grid zigzag)
    await scene([])
    const r = await go('!goto 12 64 5')
    const off = Math.max(...track.map(p => Math.abs((p.x - 0.5) * 4.5 - (p.z - 0.5) * 11.5) / Math.hypot(11.5, 4.5)))
    check('angled goal: arrives', r.startsWith('도착'), r)
    check('angled goal: walks close to the straight line', off < 0.7, `furthest ${off.toFixed(2)} from the line`)
  }
  { // long walk: sprints, then stops sprinting near the end
    await scene([])
    const r = await go('!goto 14 64 0')
    const firstSprint = track.findIndex(p => has(p, 'start_sprinting'))
    const stop = track.findIndex(p => has(p, 'stop_sprinting'))
    check('open field: arrives', r.startsWith('도착'), r)
    check('sprints on a long stretch and stops before arriving', firstSprint >= 0 && stop > firstSprint && track.slice(stop + 1).every(p => !has(p, 'sprinting')), `start ${firstSprint}, stop ${stop}`)
    const n = track.length
    await m.say('Eking The God', '!move sprint off'); await m.wait(200); track = []
    await go('!goto 0 64 0')
    check('!move sprint off: walks', !track.some(p => has(p, 'sprinting')) && n > 0)
    await m.say('Eking The God', '!move sprint on'); await m.wait(200)
  }
  { // river across the map: swims over and climbs out
    const river = []; for (let x = 4; x <= 9; x++) for (let z = -16; z <= 31; z++) { for (let y = 60; y <= 62; y++) river.push(B(x, y, z, 'water', undefined, false)); river.push(B(x, 63, z, 'air', undefined, false)) }
    await scene(river)
    const r = await go('!goto 12 64 0', 25000)
    check('river: swims across and arrives', r.startsWith('도착'), r)
    const wet = track.filter(p => p.x >= 4 && p.x < 10)
    check('river: swims fast (sprint-swim) across the middle', track.some(p => has(p, 'start_swimming')) && wet.some(p => has(p, 'sprinting')), `${wet.length} ticks in water: ${[...new Set(wet.map(p => [Math.floor(p.x), p.y.toFixed(1), p.in.join('+')].join(' ')))].slice(0, 8).join(' / ')}`)
    check('river: slows to normal swimming (jump held) to climb out', wet.some(p => has(p, 'jumping') && !has(p, 'sprinting')) && track.some(p => has(p, 'stop_swimming')))
    await m.say('Eking The God', '!move swim off'); await m.wait(200)
    const r2 = await go('!goto 0 64 0')
    check('river, swimming off: no way back', r2.startsWith('그쪽으로'), r2)
    await m.say('Eking The God', '!move swim on'); await m.wait(200)
  }
  { // a creeper walks up: runs away, says so, then goes back to the goto
    await scene([])
    const n = m.chats().length
    m.say('Eking The God', '!goto 12 64 0')
    await m.wait(300)
    const p0 = m.botState().me.pos
    m.client.emit('add_entity', { runtime_id: 77n, unique_id: -77n, entity_type: 'minecraft:creeper', position: { x: p0.x + 3, y: 64, z: p0.z } })
    await m.wait(1500)
    const p1 = m.botState().me.pos
    const cp = { x: p0.x + 3, z: p0.z }
    const d0 = Math.hypot(p0.x - cp.x, p0.z - cp.z); const d1 = Math.hypot(p1.x - cp.x, p1.z - cp.z)
    check('creeper ahead: gets away from it, without falling far back from the goal', d1 > d0 + 1 && p1.x > p0.x - 4, `creeper dist ${d0.toFixed(1)} → ${d1.toFixed(1)}, x ${p0.x.toFixed(1)} → ${p1.x.toFixed(1)}`)
    check('creeper ahead: tells the players', m.chats().slice(n).some(c => c.includes('크리퍼')))
    m.client.emit('remove_entity', { entity_id_self: -77n })
    m.state = m.botState(); m.state.mobs.delete('77')
    const r = await m.waitFor(() => m.replyAfter(n, '도착', '그쪽으로', '시간 안에'), 15000)
    check('creeper gone: carries on to the goal', (r || '').startsWith('도착'), r || '(답 없음)')
  }
  { // no x-ray: a creeper shut in a stone box next to us is unknown (no running, no warning); once it's out in the open, it counts
    const box = []; for (let x = 3; x <= 5; x++) for (let z = -1; z <= 1; z++) for (let y = 64; y <= 66; y++) if (!(x === 4 && z === 0 && y < 66)) box.push(B(x, y, z, 'stone'))
    await scene(box)
    const n = m.chats().length
    m.client.emit('add_entity', { runtime_id: 78n, unique_id: -78n, entity_type: 'minecraft:creeper', position: { x: 4.5, y: 64, z: 0.5 } })
    await m.wait(1500)
    check('hidden creeper: not run from, not warned about', !m.botState().flee && !m.chats().slice(n).some(c => c.includes('크리퍼')), m.chats().slice(n).join(' | '))
    m.client.emit('remove_entity', { entity_id_self: -78n }); m.botState().mobs.delete('78')
    m.client.emit('add_entity', { runtime_id: 78n, unique_id: -78n, entity_type: 'minecraft:creeper', position: { x: 2.5, y: 64, z: 0.5 } })
    await m.wait(600)
    check('creeper in the open: runs from it', !!m.botState().flee)
    m.client.emit('remove_entity', { entity_id_self: -78n }); m.botState().mobs.delete('78'); m.botState().flee = null
    await m.wait(300)
  }
  { // no x-ray: !find only reports blocks the bot can see (not the ore buried under the grass)
    await scene([B(3, 64, 0, 'diamond_ore'), B(-2, 61, 2, 'diamond_ore')])
    const n = m.chats().length
    m.say('Eking The God', '!find diamond_ore')
    const r = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('diamond')), 3000) || '(답 없음)'
    check('!find: only the ore in sight', r.includes('1개') && r.includes('(3, 64, 0)') && !r.includes('(-2, 61, 2)'), r)
  }
  { // route: coordinates and a saved place, one after another
    await scene([])
    m.say('Eking The God', '!save 우물 3 64 9'); await m.wait(200)
    const n = m.chats().length
    m.say('Eking The God', '!route 8 64 0, 우물, 0 0')
    const end = await m.waitFor(() => m.replyAfter(n, '경로 끝', '경로 중단'), 30000)
    const said = m.chats().slice(n)
    check('route: announces each stop', said.some(c => c.startsWith('경유지 도착 (1/3')) && said.some(c => c.startsWith('경유지 도착 (2/3 우물')), said.join(' | '))
    check('route: reaches the end', (end || '').startsWith('경로 끝까지 도착했어요 (3/3'), end || '(답 없음)')
    await m.wait(100)
    check('… run by the Brain as one job, ended done', m.logs.some(l => l.includes('[brain] 작업 시작: 경로 이동')) && m.logs.some(l => l.includes('[brain] 작업 끝: 경로 이동')))
    const n2 = m.chats().length
    m.say('Eking The God', '!route 8 0, 없는곳')
    check('route: unknown place is refused', (await m.waitFor(() => m.chats()[n2], 2000) || '').includes("'없는곳' 장소가 없어요"))
  }
  { // explore: wanders into new chunks until stopped
    await scene([])
    const n = m.chats().length
    m.say('Eking The God', '!explore 40')
    await m.wait(12000)
    const e = m.botState().explore
    check('explore: started and visiting new chunks', m.chats().slice(n).some(c => c.startsWith('탐험 시작')) && e && e.visited.size >= 2, `${e?.visited.size} chunks, ${e?.legs} legs`)
    m.say('Eking The God', '!stop'); await m.wait(300)
    check('explore: !stop ends it', !m.botState().explore)
    check('… the Brain cancelled the explore job', m.logs.some(l => l.includes('[brain] 작업 취소: 탐험')) && m.logs.some(l => l.includes('탐험 중지')))
  }
  { // stay: pushed far away (more than stayTpDistance) → walks back, no /tp (stayUseTp: false)
    await scene([], [-14.5, 0.5])
    const n = m.chats().length
    m.say('Eking The God', '!stay')
    await m.waitFor(() => m.chats().slice(n).some(c => c.includes('지킬게요')), 2000)
    const s0 = m.sent.length
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 28.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
    const back = await m.waitFor(() => { const p = m.botState().me.pos; return p && Math.hypot(p.x + 14.5, p.z - 0.5) <= 2 }, 40000)
    const tp = m.sent.slice(s0).filter(p => p.name === 'command_request' && /\/tp/.test(p.params.command))
    check('stay: 43 blocks away → walks back', !!back, JSON.stringify(m.botState().me.pos))
    check('stay: no /tp used', tp.length === 0, tp.map(p => p.params.command).join(' | '))
    m.say('Eking The God', '!unstay'); await m.wait(300)
  }
  { // explore: dies on the way → after respawning it explores again, remembering where it has been
    await scene([])
    const n = m.chats().length
    m.say('Eking The God', '!explore')
    await m.waitFor(() => m.botState().explore?.visited.size >= 2, 20000)
    const before = m.botState().explore.visited.size
    m.client.emit('set_health', { health: 0 })
    await m.wait(300)
    const job0 = m.botState().explore?.job
    // (step 6: exploring stays on the Brain's stack while dead, everything else stops)
    check('explore death: says it will carry on, waits (the explore job kept, marked dead)', m.chats().slice(n).some(c => c.includes('리스폰하면 다시 탐험할게요')) && m.botState().explore?.dead && global.__botBrain.stack.length === 1 && global.__botBrain.stack[0] === job0)
    m.client.emit('respawn', { state: 1, position: { x: 0.5, y: 65.62, z: 0.5 }, runtime_entity_id: 1n })
    await m.wait(100)
    m.client.emit('set_health', { health: 20 })
    const again = await m.waitFor(() => m.chats().slice(n).find(c => c.startsWith('다시 탐험할게요')), 8000)
    const e = m.botState().explore
    check('explore death: explores again after respawning', !!again && e && e.deaths === 1, again || '(답 없음)')
    check('explore death: remembers the chunks it saw before', e && e.visited.size >= before)
    check('… the same explore job carried on (no new one)', e && e.job === job0 && !e.dead && global.__botBrain.isRunning(job0))
    m.say('Eking The God', '!stop'); await m.wait(300)
    // !stop while dead: no exploring after the respawn
    m.say('Eking The God', '!explore'); await m.waitFor(() => m.botState().explore, 2000)
    m.client.emit('set_health', { health: 0 }); await m.wait(200)
    m.say('Eking The God', '!stop'); await m.wait(200)
    m.client.emit('respawn', { state: 1, position: { x: 0.5, y: 65.62, z: 0.5 }, runtime_entity_id: 1n })
    await m.wait(100); m.client.emit('set_health', { health: 20 }); await m.wait(4000)
    check('explore death: !stop while dead → stays stopped', !m.botState().explore)
  }
  { // explore with no limit, walled in: 3 tries go nowhere → back along the trail → nowhere left → stops
    const walls = []
    for (let i = -12; i <= 12; i++) for (const [x, z] of [[i, -12], [i, 12], [-12, i], [12, i]]) for (let y = 64; y <= 66; y++) walls.push(B(x, y, z, 'stone'))
    await scene(walls)
    m.say('Eking The God', '!move escape off'); await m.wait(100) // walled in all round is "trapped": test walking back, not digging out
    const n = m.chats().length; const l0 = m.logs.length
    m.say('Eking The God', '!explore')
    await m.waitFor(() => m.botState().explore, 2000)
    check('explore: no radius → no limit', m.chats().slice(n).some(c => c.includes('거리 제한 없이')) && m.botState().explore?.radius === null)
    const e = m.botState().explore
    e.trail.unshift({ x: 8.5, z: 8.5 }) // an earlier spot on the way here
    const backLog = () => m.logs.slice(l0).find(x => /3번 시도했는데 길이 없어요\. 왔던 길로 되돌아가요/.test(x))
    await m.waitFor(backLog, 60000)
    check('explore: 3 failed tries → walks back the way it came', backLog() && e.backtracks >= 1 && e.blocked.size === 3, `blocked ${e.blocked.size}, backtracks ${e.backtracks}`)
    // everything around is a dead end now: it keeps going back along the trail, then gives up
    track = []
    for (let cx = -5; cx <= 5; cx++) for (let cz = -5; cz <= 5; cz++) e.blocked.add(`${cx},${cz}`)
    const end = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('되돌아갈 길도 없어서')), 60000)
    check('explore: went back to the earlier spot on the trail', track.some(p => Math.hypot(p.x - 8.5, p.z - 8.5) < 1.5))
    check('explore: nowhere left to go back to → stops', !!end && !m.botState().explore, end || '(답 없음)')
    check('explore: stayed inside the walls', !inSolid(walls))
    m.say('Eking The God', '!move escape on'); await m.wait(100)
  }
  { // pond in the way (no swimming yet): walks around
    const pond = []; for (let x = 3; x <= 7; x++) for (let z = -4; z <= 4; z++) pond.push(B(x, 63, z, 'water', undefined, false))
    await scene(pond)
    const r = await go('!goto 10 64 0')
    check('pond: arrives', r.startsWith('도착'), r)
    check('pond: kept its feet dry', !track.some(p => p.x >= 3 && p.x < 8 && Math.abs(p.z - 0.5) < 4.5 && p.y < 65.6), '')
  }
  { // ladder up a 4-high block, goal on top
    const w = []; for (let x = 5; x <= 10; x++) for (let z = -3; z <= 3; z++) for (let y = 64; y <= 67; y++) w.push(B(x, y, z, 'stone'))
    for (let y = 64; y <= 67; y++) w.push(B(4, y, 0, 'ladder', { facing_direction: 4 }, false))
    await scene(w)
    const r = await go('!goto 7 68 0')
    check('ladder: climbs to the top', r.startsWith('도착') && r.includes('68'), r)
  }
  { // a "ghost" obstacle only the server knows about (here: column 5,0): stuck 30s → avoids it and goes around
    await scene([])
    let pushed = 0
    const ghost = (name, p) => {
      if (name !== 'player_auth_input') return
      if (Math.floor(p.position.x) === 5 && Math.floor(p.position.z) === 0) { pushed++; m.client.emit('move_player', { runtime_id: 1n, position: { x: 4.5, y: 65.62, z: 0.5 }, mode: 'normal' }) }
    }
    m.hooks.push(ghost)
    const n = m.chats().length
    m.say('Eking The God', '!goto 10 64 0')
    const r = await m.waitFor(() => m.replyAfter(n, '도착', '그쪽으로', '시간 안에', '계속 막혀서'), 45000)
    m.hooks.splice(m.hooks.indexOf(ghost), 1)
    check('stuck 30s at a hidden obstacle: re-routes around it and arrives', (r || '').startsWith('도착') && pushed > 0 && m.logs.some(l => /30초 동안 거의 못 움직였어요/.test(l)), `${r}, pushed back ${pushed}x`)
    check('stuck: tells the players once', m.chats().slice(n).some(c => c.startsWith('여기서 막혔어요')))
  }
  { // the same, but the server pulls us back 2+ blocks each time (live, bot_test 2026-12-12: 3.5 minutes in one spot).
    // Each big pull-back re-plans the path (a moment without moving) — that used to start the 30s watch over, forever
    await scene([], [0.5, 5.5]) // (its own row: the test above left cells on row z 0 avoided)
    let pulled = 0; let lastPull = 0
    const ghost = (name, p) => {
      if (name !== 'player_auth_input') return
      if (Math.floor(p.position.x) === 5 && Math.floor(p.position.z) === 5 && Date.now() - lastPull > 250) {
        pulled++; lastPull = Date.now()
        m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x: 3.0, y: 65.62, z: 5.5 }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 0n })
      }
    }
    m.hooks.push(ghost)
    const n = m.chats().length; const since = m.logs.length
    m.say('Eking The God', '!goto 10 64 5')
    const r = await m.waitFor(() => m.replyAfter(n, '도착', '그쪽으로', '시간 안에', '계속 막혀서'), 75000)
    m.hooks.splice(m.hooks.indexOf(ghost), 1)
    check('pulled back 2+ blocks over and over: still counts as stuck, re-routes, arrives', (r || '').startsWith('도착') && pulled > 3 && m.logs.slice(since).some(l => /30초 동안 거의 못 움직였어요/.test(l)), `${r}, pulled back ${pulled}x`)
  }
  { // walled-in goal: gives up and says so
    const w = []; for (let x = 6; x <= 10; x++) for (let z = -2; z <= 2; z++) if (x === 6 || x === 10 || Math.abs(z) === 2) for (let y = 64; y <= 66; y++) w.push(B(x, y, z, 'stone'))
    await scene(w)
    const r = await go('!goto 8 64 0')
    check('enclosed goal: reports no way, with the current position', r.startsWith('그쪽으로') && /지금 위치: [\d.-]+, 64\.0, [\d.-]+, 목표까지 \d+블록/.test(r), r)
  }
  { // movement settings
    const ask = async cmd => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats()[n], 2000)) || '' }
    check('!move time 5m', (await ask('!move time 5m')).includes('5분') && m.botState() && true)
    check('!timeout off', (await ask('!timeout off')).includes('제한 없음'))
    check('!move time 3: refused', (await ask('!move time 3')).includes('10~3600'))
    check('!move sprint off', (await ask('!move sprint off')).includes('달리기 끔'))
    await ask('!move sprint on'); await ask('!move time 120')
    // air bubbles: server sends air ticks (300 = 10 bubbles)
    m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'air', type: 'short', value: 150 }, { key: 'max_airdata_max_air', type: 'short', value: 300 }], tick: 0n })
    const air = await ask('!air'); const hp = await ask('!health')
    const st = await (await fetch(`http://127.0.0.1:${m.port}/api/status`)).json()
    check('air: !air / !health / web show 5 of 10 bubbles', air.includes('5/10') && hp.includes('공기 5/10') && st.bot.air === 5, `${air} | ${hp} | web ${st.bot.air}`)
  }

  { // the server says our head is under water (not breathing) while we think we're on dry ground: swim up anyway
    await scene([])
    const flags = breathing => m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'flags', type: 'long', value: { breathing } }], tick: 0n })
    flags(false); m.botState().me.airLostAt = Date.now() - 5000
    const k = track.length
    await m.wait(1500)
    const idleUp = track.slice(k).filter(p => (p.in || []).includes ? p.in.includes('want_up') : !!p.in?.want_up).length
    check('head under water by the server, standing still: paddles up', idleUp > 10, `${idleUp} of ${track.length - k} ticks`)
    check('… and says so in the log', m.logs.some(l => l.includes('물속에서 숨을 못 쉬고')))
    const k2 = track.length
    m.say('Eking The God', '!goto 8 64 0'); await m.wait(1000)
    const walkUp = track.slice(k2).filter(p => (p.in || []).includes ? p.in.includes('want_up') : !!p.in?.want_up).length
    check('… and while walking: swims up (jump held)', walkUp > 5, `${walkUp} of ${track.length - k2} ticks`)
    m.say('Eking The God', '!stop'); flags(true); await m.wait(300)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
