// Boats against a fake server that simulates the boat like the real one seems to: it moves the boat from the
// rider's inputs, possibly turning our yaw into a different heading (live test: mirrored), and reports it back.
// Run: node test/boat-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18094 })
const { check, done } = tester(m.print)
const BOAT = { network_id: 500, count: 1, metadata: 0, has_stack_id: true, stack_id: 7, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }
const EMPTY = { network_id: 0 }
// Boat physics like the live server showed: the boat moves along the way IT faces (0.38 blocks/tick), our look
// direction doesn't matter; left/right inputs turn it (TS: which way move_vector.x turns it). needEntity: the
// boat only moves while the rider also sends move_entity (live: inputs alone didn't move it).
const sim = { TS: 1, needEntity: true, boat: null, uid: 90n, next: 90n, hits: 0, startYaw: 30 }
const isWater = (x, z) => { const b = m.botState().world.blockAt(x, 62, z); return b && /water/.test(b.name) }
m.hooks.push((name, p) => {
  const t = p.transaction
  if (name === 'inventory_transaction' && t.transaction_type === 'item_use' && !sim.boat && m.botState().inventory[0]) {
    sim.next++; sim.uid = -sim.next
    const d = t.transaction_data
    const pos = d.action_type === 'click_block' ? { x: d.block_position.x + 0.5 + (sim.drift || 0), y: 62.9, z: d.block_position.z + 0.5 } : { x: m.botState().me.pos.x + 2 + (sim.drift || 0), y: 62.9, z: m.botState().me.pos.z }
    sim.boat = { id: sim.next, pos, yaw: sim.startYaw }
    m.client.emit('inventory_slot', { window_id: 'inventory', slot: 0, item: EMPTY })
    m.client.emit('add_entity', { runtime_id: sim.next, unique_id: sim.uid, entity_type: 'minecraft:boat', position: pos })
  }
  if (name === 'inventory_transaction' && t.transaction_type === 'item_use_on_entity' && t.transaction_data.action_type === 'interact' && sim.boat) {
    sim.riding = true
    m.client.emit('set_entity_link', { link: { ridden_entity_id: sim.uid, rider_entity_id: -1n, type: 1, immediate: false, rider_initiated: true, angular_velocity: 0 } })
  }
  if (name === 'inventory_transaction' && t.transaction_type === 'item_use_on_entity' && t.transaction_data.action_type === 'attack' && sim.boat) {
    // like the real game: +10 per hit, heals 1 per tick (50ms), breaks above 40
    const tnow = Date.now(); sim.dmg = Math.max(0, (sim.dmg || 0) - (tnow - (sim.dmgAt || tnow)) / 50) + 10; sim.dmgAt = tnow
    if (sim.dmg > 40) { // breaks: drops the boat item, which the bot picks up when it walks over it
      sim.dmg = 0
      const pos = sim.boat.pos
      m.client.emit('remove_entity', { entity_id_self: sim.uid })
      m.botState().mobs.delete(String(sim.boat.id))
      sim.boat = null; sim.hits = 0
      sim.item = { id: 300n, pos: { x: pos.x + 0.5, y: 63, z: pos.z } }
      m.client.emit('add_item_entity', { entity_id_self: -300n, runtime_entity_id: 300n, item: BOAT, position: sim.item.pos, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
      // it floats off a bit
      setTimeout(() => { if (sim.item) { sim.item.pos = { ...sim.item.pos, z: sim.item.pos.z + 2.5 }; m.client.emit('move_entity', { runtime_entity_id: 300n, flags: 0, position: sim.item.pos, rotation: { yaw: 0, pitch: 0, head_yaw: 0 } }) } }, 300)
    }
  }
  if (name === 'move_entity' && sim.boat && String(p.runtime_entity_id) === String(sim.boat.id)) sim.entityTick = true
  if (name === 'interact' && p.action_id === 'leave_vehicle' && sim.riding) {
    sim.riding = false
    m.client.emit('set_entity_link', { link: { ridden_entity_id: sim.uid, rider_entity_id: -1n, type: 0, immediate: false, rider_initiated: true, angular_velocity: 0 } })
  }
  if (name === 'player_auth_input') {
    if (sim.item && Math.hypot(p.position.x - sim.item.pos.x, p.position.z - sim.item.pos.z) < 1.5) { // pick up
      m.client.emit('take_item_entity', { runtime_entity_id: 300n, target: 1n })
      m.client.emit('inventory_slot', { window_id: 'inventory', slot: 0, item: BOAT })
      sim.item = null; m.pickedUp = true
    }
    if (sim.riding && sim.boat && (p.move_vector.z || p.move_vector.x) && (!sim.needEntity || sim.entityTick)) {
      sim.boat.yaw += 4 * (p.move_vector.x || 0) * sim.TS // turning works on the spot too
      const h = sim.boat.yaw * Math.PI / 180
      const v = p.move_vector.z > 0 ? 0.38 : 0
      const np = { x: sim.boat.pos.x - Math.sin(h) * v, y: 62.9, z: sim.boat.pos.z + Math.cos(h) * v }
      if (isWater(Math.floor(np.x), Math.floor(np.z))) { sim.travel = (sim.travel || 0) + Math.hypot(np.x - sim.boat.pos.x, np.z - sim.boat.pos.z); sim.boat.pos = np }
      const ry = ((((sim.boat.yaw + 90) % 360) + 360) % 360) // the server reports the boat's rotation 90° off its travel direction
      m.client.emit('move_entity', { runtime_entity_id: BigInt(sim.boat.id), flags: 0, position: sim.boat.pos, rotation: { yaw: ry, pitch: 0, head_yaw: ry } })
    }
    sim.entityTick = false
  }
})
const ask = async (cmd, prefixes, ms = 8000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.replyAfter(n, ...prefixes), ms)) || '(답 없음)' }
const boatLogs = () => m.logs.filter(l => /\[boat\]/.test(l))
const giveBoat = async () => { m.client.emit('inventory_content', { window_id: 'inventory', input: [BOAT, ...Array(35).fill(EMPTY)] }); await m.wait(50) }
const home = async () => { m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(100) }

;(async () => {
  await m.spawn()
  // a lake from x=9 to x=24 across the whole map (water y 61-62, air above), land on both sides
  await m.sendTerrain(-1, -1, 2, 1, (x, z) => x >= 9 && x <= 24 ? [{ y: 60, name: 'stone' }, { y: 61, name: 'water' }, { y: 62, name: 'water' }, { y: 63, name: 'air' }] : [{ y: 63, name: 'grass_block' }])
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 500, name: 'minecraft:oak_boat', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  await giveBoat()

  { // manual commands, on a server that mirrors the steering (what the live test showed)
    let r = await ask('!boat ride', ['보트에 탔어요', '보트를 놓지', '보트에 타지', '근처에', '보트를 놓을'])
    check('manual: places the boat and gets in', r.startsWith('보트에 탔어요'), r)
    check('… getting on was a Brain job that ended done', !!(await m.waitFor(() => m.logs.some(l => l.includes('[brain] 작업 끝: 탈것 타기')), 1000)))
    await m.wait(500)
    const st = global.__botBrain.describe()
    check('… and sitting in it shows as riding, not still getting on', !st.includes('타러 가는 중') && st.includes('보트에 타 있어요'), st)
    r = await ask('!boat go 20 5', ['보트로 도착', '물이 끝나서', '보트가 앞으로'], 15000)
    check('manual: turns the boat toward the target and gets there', r.startsWith('보트로 도착'), r)
    r = await ask('!boat go 40 5', ['보트로 도착', '물이 끝나서', '보트가 앞으로'], 15000)
    check('manual: stops at the shore', r.startsWith('물이 끝나서'), r)
    r = await ask('!boat leave', ['보트에서 내렸어요', '내렸어요'])
    check('manual: gets out', r.includes('내렸어요') && !m.botState().boat, r)
    r = await ask('!boat take', ['보트를 부숴서', '가까이'])
    await m.wait(1500)
    check('manual: breaks the boat', r.startsWith('보트를 부숴서') && !sim.boat, r)
  }
  { // automatic: a walk across the lake takes the boat, and picks it up again on the other side
    await home(); sim.item = null; await giveBoat()
    sim.drift = 3 // the boat lands a few blocks out: the bot walks/swims over to it before getting in
    sim.travel = 0
    const n = boatLogs().length
    const r = await ask('!goto 32 64 0', ['도착', '그쪽으로', '시간 안에'], 40000)
    const said = boatLogs().slice(n).join('\n')
    check('auto: arrives across the lake', r.startsWith('도착'), r)
    check('auto: went by boat', /넓은 물\(\d+칸\)을 건너려고/.test(said) && /물 건너편까지/.test(said), said.split('\n').slice(0, 4).join(' / '))
    check('auto: the crossing was a Brain job that ended done', m.logs.some(l => l.includes('[brain] 작업 시작: 보트로 물 건너기')) && m.logs.some(l => l.includes('[brain] 작업 끝: 보트로 물 건너기')))
    check('auto: picked the boat up again', /보트 이동 끝: 보트를 다시 주웠어요/.test(said) && m.botState().inventory[0]?.name === 'oak_boat')
    check('auto: stays in the boat after walking to it', !/걸어서 이동하라고 해서 보트에서 내려요/.test(said))
    check('auto: paddles fairly straight (no big zigzag)', sim.travel > 0 && sim.travel < 16 * 1.6, `boat travelled ${sim.travel.toFixed(1)} blocks for a ~13-block crossing`)
    sim.drift = 0
  }
  { // left/right turn the other way on this server: learns it and still gets across
    sim.TS = -1; sim.startYaw = 150
    await home(); sim.item = null; await giveBoat()
    const n = boatLogs().length
    const r = await ask('!goto 32 64 0', ['도착', '그쪽으로', '시간 안에'], 50000)
    const said = boatLogs().slice(n).join('\n')
    check('turn learning: arrives although left/right are swapped', r.startsWith('도착') && /넓은 물/.test(said) && !/보트 이동 실패/.test(said), r)
    check('turn learning: remembered it', global.__botData.boatSteer?.turn === -1, JSON.stringify(global.__botData.boatSteer))
    sim.TS = 1; sim.startYaw = 30
  }
  { // a server that moves the boat from inputs alone: calibration takes the first way that works
    sim.needEntity = false; delete global.__botData.boatSteer
    await home(); sim.item = null; await giveBoat()
    const r = await ask('!goto 32 64 0', ['도착', '그쪽으로', '시간 안에'], 50000)
    check('calibration: crosses on an inputs-only server', r.startsWith('도착') && !!global.__botData.boatSteer?.mode, `${r} / ${JSON.stringify(global.__botData.boatSteer)}`)
    sim.needEntity = true; delete global.__botData.boatSteer
  }
  { // boats switched off: swims instead
    await home(); sim.item = null; await giveBoat()
    m.say('Eking The God', '!move boat off'); await m.wait(200)
    const placed = sim.next
    const r = await ask('!goto 32 64 0', ['도착', '그쪽으로', '시간 안에'], 40000)
    check('!move boat off: swims across, no boat', r.startsWith('도착') && sim.next === placed, r)
    m.say('Eking The God', '!move boat on'); await m.wait(200)
  }
  { // picking something up when the server sends no slot update: still shows up in the inventory (and !inv)
    m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill(EMPTY) })
    await m.wait(50)
    m.client.emit('add_item_entity', { entity_id_self: -400n, runtime_entity_id: 400n, item: { ...BOAT, count: 1 }, position: { x: 1, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
    m.client.emit('take_item_entity', { runtime_entity_id: 400n, target: 1n })
    await m.wait(50)
    const r = await ask('!inv', ['단축바'])
    check('pickup without a server update: in slot 1, and !inv shows it', m.botState().inventory[0]?.name === 'oak_boat' && /1:[^ -]/.test(r), r)
  }
  { // several items dropped one by one get merged on the ground by the server, then picked up as one stack
    m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill(EMPTY) })
    m.client.emit('item_registry', { itemstates: [{ runtime_id: 501, name: 'minecraft:golden_carrot', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
    await m.wait(50)
    const carrot = { ...BOAT, network_id: 501, count: 1 }
    for (let i = 0; i < 5; i++) m.client.emit('add_item_entity', { entity_id_self: BigInt(-500 - i), runtime_entity_id: BigInt(500 + i), item: carrot, position: { x: 2 + i * 0.1, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
    for (let i = 1; i < 5; i++) m.client.emit('remove_entity', { entity_id_self: BigInt(-500 - i) }) // merged into the first
    m.client.emit('take_item_entity', { runtime_entity_id: 500n, target: 1n })
    await m.wait(50)
    check('merged stack on the ground: picking it up counts all 5', m.botState().inventory[0]?.count === 5, JSON.stringify(m.botState().inventory[0] && { n: m.botState().inventory[0].name, c: m.botState().inventory[0].count }))
  }
  if (process.env.SHOWLOG) m.print(boatLogs().join('\n'))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
