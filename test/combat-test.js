// Combat mode and hunting, against a fake server: mobs die after a few hits and drop an item, which the bot gets
// when it walks onto it. Run: node test/combat-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18099 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_sword: 701, stone_sword: 702, wooden_sword: 703, rotten_flesh: 704, beef: 705, bow: 706, arrow: 707, shield: 708 }
let stackId = 300
const item = name => ({ network_id: IDS[name], count: 1, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })

// mobs: runtime id → { type, pos, hp, drop }
const mobs = new Map(); let nextMob = 900n
const hits = new Map()
function addMob (type, x, z, { hp = 3, drop = 'rotten_flesh', metadata = [], y = 64 } = {}) {
  const id = nextMob++
  mobs.set(String(id), { type, hp, drop, pos: { x, y, z } })
  m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: `minecraft:${type}`, position: { x, y, z }, metadata })
  return String(id)
}
const drops = [] // items on the ground: { id, x, z, name }
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use_on_entity' && p.transaction.transaction_data.action_type === 'attack') hitMob(String(p.transaction.transaction_data.entity_runtime_id))
})
let drawing = 0; const shots = []; let sneaking = false; let offhand = EMPTY
function hitMob (id) {
  {
    hits.set(id, (hits.get(id) || 0) + 1)
    const mob = mobs.get(id)
    if (mob && --mob.hp <= 0) {
      mobs.delete(id)
      setTimeout(() => {
        m.client.emit('remove_entity', { entity_id_self: -BigInt(id) })
        const did = nextMob++
        drops.push({ id: did, x: mob.pos.x + 1, z: mob.pos.z, name: mob.drop })
        m.client.emit('add_item_entity', { entity_id_self: -did, runtime_entity_id: did, item: item(mob.drop), position: { x: mob.pos.x + 1, y: 64, z: mob.pos.z }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
      }, 30)
    }
  }
}
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') { // walk onto a drop: picked up
    for (const d of [...drops]) {
      if (Math.hypot(p.position.x - d.x, p.position.z - d.z) < 1.2) {
        drops.splice(drops.indexOf(d), 1)
        m.client.emit('take_item_entity', { runtime_entity_id: d.id, target: 1n })
      }
    }
  }
  // the bow: a use starts the draw, a release shoots (the fake arrow hits; the mob loses 1)
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_air' && inv[p.transaction.transaction_data.hotbar_slot]?.network_id === IDS.bow) drawing = Date.now()
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_release' && drawing) {
    const held = Date.now() - drawing; drawing = 0; shots.push({ held, pitch: m.botState().me.pitch })
    const target = [...mobs.entries()].find(([, mb]) => mb.type === 'zombie')
    if (target) hitMob(target[0])
  }
  if (name === 'player_auth_input') sneaking = Array.isArray(p.input_data) ? p.input_data.includes('sneaking') : !!p.input_data?.sneaking
  if (name === 'interact' && p.action_id === 'open_inventory') setTimeout(() => m.client.emit('container_open', { window_id: 5, window_type: 'inventory', coordinates: { x: 0, y: 0, z: 0 }, runtime_entity_id: -1n }), 20)
  if (name === 'item_stack_request' && p.requests[0].actions[0].destination.slot_type.container_id === 'offhand') { // shield → left hand
    const r = p.requests[0]; const a = r.actions[0]
    const ok = a.destination.slot === 1 // the slot the live server took
    if (ok) { offhand = inv[a.source.slot]; inv[a.source.slot] = EMPTY }
    setTimeout(() => { m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 50, request_id: r.request_id, containers: [] }] }); if (ok) { send(); m.client.emit('inventory_content', { window_id: 'offhand', input: [offhand] }) } }, 20)
    return
  }
  if (name === 'item_stack_request') { // moving the weapon into the hotbar
    for (const r of p.requests) {
      const a = r.actions[0]
      if (a.destination.slot_type.container_id !== 'hotbar') continue
      const t = inv[a.destination.slot]; inv[a.destination.slot] = inv[a.source.slot]; inv[a.source.slot] = a.type_id === 'swap' ? t : EMPTY
      setTimeout(() => { m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [] }] }); send() }, 30)
    }
  }
})
const ask = async (cmd, ms = 2000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats()[n], ms)) || '' }
const removeAll = () => { for (const id of mobs.keys()) m.client.emit('remove_entity', { entity_id_self: -BigInt(id) }); mobs.clear() }

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }])
  send(); await m.wait(300)

  { // combat mode, no weapon: asks for a diamond one
    const r = await ask('!combat on')
    check('combat on without a weapon: says it needs a diamond sword or axe', r.includes('다이아몬드 이상'), r)
    const n = m.chats().length
    await m.wait(800)
    check('… and asks for one', m.chats().slice(n).some(c => c.includes('주세요')) || r.includes('주세요'), m.chats().slice(n).join(' | '))
  }
  { // a diamond sword in the backpack: moves it to the hotbar, walks to the zombie, kills it, picks up the drop
    inv[20] = item('diamond_sword'); send(); await m.wait(200)
    const z = addMob('zombie', 7.5, 0.5)
    await m.waitFor(() => !mobs.has(z), 15000)
    check('zombie: walked up and killed it with the sword', !mobs.has(z) && hits.get(z) >= 3)
    check('… after moving the sword into the hotbar', inv.slice(0, 9).some(x => x.network_id === IDS.diamond_sword))
    await m.waitFor(() => !drops.length, 8000)
    check('… and picked up what it dropped', drops.length === 0, JSON.stringify(drops))
    await m.waitFor(() => m.sent.some(x => x.name === 'inventory_transaction' && x.params.transaction.transaction_type === 'inventory_mismatch'), 2000)
    check('… then asked the server for the real inventory (it doesn\'t confirm pickups)', m.sent.some(x => x.name === 'inventory_transaction' && x.params.transaction.transaction_type === 'inventory_mismatch'))
  }
  { // a zombie with a name tag: never attacked, even in combat mode
    await m.wait(1500); m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const bp = m.botState().me.pos // right next to wherever it is (combat mode wanders about)
    const named = addMob('zombie', bp.x + 2.5, bp.z - 1, { metadata: [{ key: 'nametag', type: 'string', value: 'Bob' }] })
    const L0 = m.logs.length
    let fled = false; const t0 = Date.now()
    while (Date.now() - t0 < 4000) { if (m.botState().flee || m.logs.slice(L0).some(l => l.includes('이름표 붙은 좀비가'))) fled = true; await m.wait(100) }
    check('named zombie: never attacked in combat mode', !hits.get(named))
    check('… standing about, it steps away from it (it can\'t hit back; live: standing still next to one got a bot killed)', fled)
    // a walk past it gets there
    removeAll(); await m.wait(200)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: -12.5 }, mode: 'teleport' }); await m.wait(300)
    const by = addMob('zombie', 1.5, -6.5, { metadata: [{ key: 'nametag', type: 'string', value: 'Bob' }] })
    const n = m.chats().length
    m.say('Eking The God', '!goto 0 64 0')
    await m.waitFor(() => m.chats().slice(n).some(c => c.startsWith('도착했어요')), 15000)
    check('… but a walk right past it doesn\'t stop (live: running made it stop dead) and arrives', m.chats().slice(n).some(c => c.startsWith('도착했어요')) && !hits.get(by), m.chats().slice(n).join(' | '))
    removeAll(); await m.wait(200)
  }
  { // a creeper: left alone
    const c = addMob('creeper', 2.5, 6.5)
    await m.wait(3000)
    check('creeper: never attacked', !hits.get(c))
    removeAll(); await m.wait(300)
  }
  { // nothing around: wanders about near where it is
    const before = { ...m.botState().me.pos }
    await m.waitFor(() => Math.hypot(m.botState().me.pos.x - before.x, m.botState().me.pos.z - before.z) > 3, 25000)
    const moved = Math.hypot(m.botState().me.pos.x - before.x, m.botState().me.pos.z - before.z)
    check('nothing in sight: roams around', moved > 3, `moved ${moved.toFixed(1)}`)
    m.say('Eking The God', '!stop'); await m.wait(300)
  }
  { // on the move: a zombie off to the side isn't chased; one in reach on the way is hit
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const far = addMob('zombie', 10.5, 9.5, { hp: 100 })
    const onWay = addMob('zombie', 12.5, 1.5, { hp: 100 })
    m.say('Eking The God', '!goto 24 64 0')
    await m.waitFor(() => m.chats().some(c => c.startsWith('도착했어요: 2')), 20000)
    check('on the move: the zombie off to the side is left alone', !hits.get(far))
    check('… the one in reach on the way gets hit', hits.get(onWay) > 0, `hits ${hits.get(onWay)}`)
    check('… and it still got where it was going', m.chats().some(c => c.startsWith('도착했어요: 2')))
    removeAll(); await ask('!combat off'); await m.wait(300)
  }
  { // staying put (holds hunting, letsDefend), combat mode on: a zombie 7 blocks off isn't gone after; one right on us
    // is hit back, without leaving the spot (asked for, 2026-12-12: busy bots didn't hit back at all)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    await ask('!combat on'); await ask('!stay'); await m.wait(300)
    const far = addMob('zombie', 7.5, 0.5, { hp: 100 })
    await m.wait(2500)
    const p0 = m.botState().me.pos
    check('staying put: a zombie 7 blocks off is left alone', !hits.get(far) && Math.hypot(p0.x - 0.5, p0.z - 0.5) < 1, `hits ${hits.get(far)}, at ${p0.x.toFixed(1)}, ${p0.z.toFixed(1)}`)
    const near = addMob('zombie', 1.5, 1.8, { hp: 100 })
    await m.waitFor(() => hits.get(near) > 0, 4000)
    const p1 = m.botState().me.pos
    check('… one right on us is hit back', hits.get(near) > 0 && m.logs.some(l => l.includes('하던 일 중에 바로 옆의 좀비에게 반격해요')), `hits ${hits.get(near)}`)
    check('… without leaving the spot', Math.hypot(p1.x - 0.5, p1.z - 0.5) < 1, `at ${p1.x.toFixed(1)}, ${p1.z.toFixed(1)}`)
    removeAll(); await ask('!unstay'); await ask('!combat off'); await m.wait(300)
  }
  { // hunting for food (combat mode off) with a stone sword: a wild cow yes; a named / baby / penned one no
    inv = Array(36).fill(EMPTY); inv[0] = item('stone_sword'); send(); await m.wait(200)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const named = addMob('cow', -6.5, 0.5, { metadata: [{ key: 'nametag', type: 'string', value: 'Bessie' }] })
    const baby = addMob('cow', 0.5, -6.5, { metadata: [{ key: 'flags', type: 'long', value: { baby: true } }] })
    await m.wait(3000)
    check('named and baby cows: left alone', !hits.get(named) && !hits.get(baby))
    removeAll(); await m.wait(200) // (a calf close by would make the next one count as bred there)
    const wild = addMob('cow', 6.5, 0.5, { drop: 'beef' })
    await m.waitFor(() => !mobs.has(wild), 15000)
    check('wild cow: hunted with the stone sword', !mobs.has(wild) && hits.get(wild) > 0)
    removeAll()
  }
  { // a cow seen on a leash once: still someone's after the leash comes off; an adult next to a calf: bred here
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const kept = addMob('cow', 6.5, 0.5, { metadata: [{ key: 'flags', type: 'long', value: { leashed: true } }] })
    await m.wait(300)
    m.client.emit('set_entity_data', { runtime_entity_id: BigInt(kept), metadata: [{ key: 'flags', type: 'long', value: { leashed: false } }], tick: 0n })
    const parent = addMob('cow', -6.5, 0.5)
    addMob('cow', -7.5, 2.5, { metadata: [{ key: 'flags', type: 'long', value: { baby: true } }] })
    await m.wait(3500)
    check('cow once seen on a leash: left alone after the leash comes off', !hits.get(kept))
    check('adult cow next to a calf: left alone (bred there)', !hits.get(parent))
    removeAll(); await m.wait(200)
  }
  { // a player standing by a cow: left alone (could be theirs)
    m.client.emit('add_player', { runtime_id: 990n, username: 'Steve', position: { x: 8, y: 65.62, z: 3 } })
    const near = addMob('cow', 6.5, 2.5)
    await m.wait(3500)
    check('cow next to a player: left alone', !hits.get(near))
    m.client.emit('remove_entity', { entity_id_self: 990n }); m.botState().entities.delete('990')
    removeAll(); await m.wait(200)
  }
  { // enough food (more than the limit, 8 by default): no hunting; raise the limit: hunts
    inv[1] = { ...item('beef'), count: 10 }; send(); await m.wait(200)
    const cow = addMob('cow', 5.5, -3.5, { drop: 'beef' })
    await m.wait(3000)
    check('10 food, limit 8: no hunting', !hits.get(cow))
    check('!combat hunt 20', (await ask('!combat hunt 20')).includes('20개 이하'))
    await m.waitFor(() => !mobs.has(cow), 15000)
    check('… then it hunts', !mobs.has(cow))
    await ask('!combat hunt 8'); inv[1] = EMPTY; send(); removeAll(); await m.wait(200)
  }
  { // a saved place 75 blocks off (someone's home): animals within 100 blocks of it are left alone
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    await ask('!save 집 75 64 0')
    const cow = addMob('cow', 5.5, 3.5)
    await m.wait(3000)
    check('cow 70 blocks from a saved place: left alone', !hits.get(cow))
    await ask('!delplace 집'); removeAll(); await m.wait(200)
  }
  { // an animal in a pen (fence round it): left alone
    await m.sendTerrain(-2, -2, 2, 2, (x, z) => [{ y: 63, name: 'grass_block' }, ...((x === 4 || x === 10) && z >= -3 && z <= 3) || ((z === -3 || z === 3) && x >= 4 && x <= 10) ? [{ y: 64, name: 'oak_fence' }] : []])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const penned = addMob('pig', 7.5, 0.5)
    await m.wait(3000)
    check('pig in a fenced pen: left alone', !hits.get(penned))
    removeAll()
  }
  { // ranged style, a bow and arrows (no sword): shoots the zombie from where it stands, a full draw each time
    inv = Array(36).fill(EMPTY); inv[0] = item('bow'); inv[1] = { ...item('arrow'), count: 16 }; send(); await m.wait(200)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    check('!combat style ranged', (await ask('!combat style ranged')).includes('원거리'))
    check('!combat on with only a bow: fights with it', (await ask('!combat on')).includes('활'))
    shots.length = 0
    const z = addMob('zombie', -9.5, 0.5)
    await m.waitFor(() => !mobs.has(z), 15000)
    const p = m.botState().me.pos
    check('ranged: shot the zombie dead without walking up to it', !mobs.has(z) && shots.length >= 3 && Math.hypot(p.x - 0.5, p.z - 0.5) < 2, `shots ${shots.length}, at ${p.x.toFixed(1)},${p.z.toFixed(1)}`)
    check('… each a full draw (1s+)', shots.every(x => x.held >= 1000), JSON.stringify(shots.map(x => x.held)))
  }
  { // a player in the line of fire: no shooting until they move
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    m.client.emit('add_player', { runtime_id: 991n, username: 'Alex', position: { x: -4.5, y: 65.62, z: 0.5 } })
    shots.length = 0
    const z = addMob('zombie', -9.5, 0.5, { hp: 100 })
    await m.wait(3500)
    check('ranged: a player between it and the zombie → holds its fire', shots.length === 0, `shots ${shots.length}`)
    m.client.emit('move_player', { runtime_id: 991n, position: { x: -4.5, y: 65.62, z: 8.5 }, mode: 'normal' }); await m.wait(2500)
    check('… shoots once they step aside', shots.length >= 1, `shots ${shots.length}`)
    m.client.emit('remove_entity', { entity_id_self: 991n }); m.botState().entities.delete('991'); removeAll(); await m.wait(300); void z
  }
  { // melee style with a sword and a bow: the sword
    inv[2] = item('diamond_sword'); send(); await m.wait(200)
    await ask('!combat style melee')
    shots.length = 0; const k = hits.size
    const z = addMob('zombie', -6.5, 0.5) // (outside the fenced pen from the test above)
    await m.waitFor(() => !mobs.has(z), 15000)
    check('melee style: walks up and uses the sword, no arrows', !mobs.has(z) && shots.length === 0, `alive ${mobs.has(z)} shots ${shots.length} hits ${hits.get(z)}`)
    await ask('!combat off'); removeAll(); await m.wait(200)
  }
  { // a shield: into the left hand (offhand slot 1, inventory screen open), raised (sneaking) when a hostile mob is close
    inv[3] = item('shield'); send()
    await m.waitFor(() => offhand.network_id === IDS.shield, 8000)
    check('shield goes into the left hand', offhand.network_id === IDS.shield && !inv.some(x => x.network_id === IDS.shield))
    m.say('Eking The God', '!stop'); await m.wait(1500) // (done picking up the last kill's drop)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const z = addMob('zombie', -1.5, 0.5, { hp: 100 })
    await m.waitFor(() => sneaking, 3000)
    check('… raised (sneaking) with a hostile mob close', sneaking)
    check('… facing it', Math.abs(((m.botState().me.yaw - (-Math.atan2(-1.5 - m.botState().me.pos.x, 0.5 - m.botState().me.pos.z) * 180 / Math.PI)) + 540) % 360 - 180) < 30)
    removeAll(); await m.waitFor(() => !sneaking, 3000)
    check('… lowered once it\'s gone', !sneaking)
    // combat mode with a sword: attacking comes first — the zombie next to it gets hit, not just blocked
    inv[0] = item('diamond_sword'); send(); await m.wait(200)
    await ask('!combat style melee'); await ask('!combat on')
    const z2 = addMob('zombie', -1.5, 0.5, { hp: 100 })
    await m.wait(3000)
    check('combat mode with a shield: hits the mob in reach instead of blocking forever', (hits.get(z2) || 0) >= 3, `hits ${hits.get(z2)}`)
    removeAll(); await m.wait(300)
    // hurt (health 2): no chasing the one further off, but the one right next to it is hit back
    m.client.emit('set_health', { health: 2 }); await m.wait(200)
    const far = addMob('zombie', 8.5, 0.5, { hp: 100 }); const near = addMob('zombie', 1.5, 0.5, { hp: 100 })
    await m.wait(3000)
    check('hurt: hits back the mob right next to it', (hits.get(near) || 0) >= 3, `hits ${hits.get(near)}`)
    check('… but doesn\'t go after the one further off', !hits.get(far))
    // hurt: a mob knocked just out of reach is not walked after (live: followed a knocked-back husk into another one and died)
    removeAll(); await m.wait(300)
    const p0 = { ...m.botState().me.pos }
    const back = addMob('zombie', p0.x + 1.8, p0.z, { hp: 100 })
    await m.waitFor(() => hits.get(back) >= 1, 3000)
    mobs.get(back).pos.x = p0.x + 3.4 // knocked back, just out of reach
    m.client.emit('move_entity', { runtime_entity_id: BigInt(back), flags: 0, position: { x: p0.x + 3.4, y: 64, z: p0.z }, rotation: { x: 0, y: 0, z: 0 } })
    await m.wait(2500)
    const p1 = m.botState().me.pos
    check('hurt: doesn\'t walk after a mob knocked just out of reach', Math.hypot(p1.x - p0.x, p1.z - p0.z) < 0.3, `moved ${Math.hypot(p1.x - p0.x, p1.z - p0.z).toFixed(2)}`)
    m.client.emit('set_health', { health: 20 }); removeAll(); await ask('!combat off'); await m.wait(300)
    // walking somewhere with a hostile mob close: no shield (sneaking would slow it to a crawl)
    const z3 = addMob('zombie', 1.5, 2.5, { hp: 100 })
    let sneakWalk = false
    m.say('Eking The God', '!goto 0 64 12')
    let last = { ...m.botState().me.pos }; let moved = 0
    for (let i = 0; i < 20; i++) {
      await m.wait(100)
      const p = m.botState().me.pos; const step = Math.hypot(p.x - last.x, p.z - last.z); last = { ...p }
      if (step > 0.05) { moved++; if (sneaking) sneakWalk = true }
    }
    check('walking past a hostile mob: shield stays down', moved > 5 && !sneakWalk, `moved ${moved} ticks, sneaking while walking ${sneakWalk}`)
    m.say('Eking The God', '!stop'); removeAll(); await m.wait(300); void z3
    inv = Array(36).fill(EMPTY); send(); await m.wait(200)
  }
  { // only a wooden sword: no hunting (stone or better)
    inv = Array(36).fill(EMPTY); inv[0] = item('wooden_sword'); send(); await m.wait(200)
    const cow = addMob('cow', 4.5, 0.5)
    await m.wait(3000)
    check('wooden sword only: no hunting', !hits.get(cow))
    const r = await ask('!combat')
    check('!combat: shows the state', r.includes('전투 모드 꺼짐') && r.includes('나무 검'), r)
  }
  { // nothing to fight with, standing about: walks away from zombies coming at it (live: unarmed bots respawned among the
    // zombies at the spawn point and died there hundreds of times a night) — away from the whole crowd
    removeAll(); inv = Array(36).fill(EMPTY); send(); offhand = EMPTY; m.client.emit('inventory_content', { window_id: 'offhand', input: [EMPTY] }); await m.wait(300)
    const p0 = { ...m.botState().me.pos }
    const z1 = addMob('zombie', p0.x + 3.5, p0.z, { hp: 100 }); const z2 = addMob('zombie', p0.x, p0.z + 7, { hp: 100 })
    await m.wait(4000)
    const p1 = m.botState().me.pos
    const d1 = Math.hypot(p1.x - mobs.get(z1).pos.x, p1.z - mobs.get(z1).pos.z); const d2 = Math.hypot(p1.x - mobs.get(z2).pos.x, p1.z - mobs.get(z2).pos.z)
    check('no weapon, standing about: walks away from the zombies', d1 >= 7 && d2 >= 6 && !hits.get(z1), `zombie 1 ${d1.toFixed(1)}, zombie 2 ${d2.toFixed(1)}`)
    check('… and says why', m.chats().some(c => c.includes('싸울 무기가 없어서 피할게요')))
    // a skeleton 12 blocks off (it shoots from there): keeps going until it's ~20 away (live: shot dead by one)
    removeAll(); await m.wait(1500)
    const q0 = { ...m.botState().me.pos }
    const sk = addMob('skeleton', q0.x + 12, q0.z, { hp: 100 })
    await m.wait(6000)
    const q1 = m.botState().me.pos
    const dsk = Math.hypot(q1.x - mobs.get(sk).pos.x, q1.z - mobs.get(sk).pos.z)
    check('… a skeleton 12 blocks off: gets ~20 blocks away from it', dsk >= 18, `${dsk.toFixed(1)} blocks`)
    // with a diamond sword in combat mode: it fights instead
    removeAll(); inv[0] = item('diamond_sword'); send(); await ask('!combat on'); await m.wait(300)
    const z3 = addMob('zombie', m.botState().me.pos.x + 3.5, m.botState().me.pos.z)
    await m.waitFor(() => !mobs.has(z3), 6000)
    check('… but with a diamond sword in combat mode it fights', !mobs.has(z3))
    await ask('!combat off'); removeAll(); await m.wait(300)
  }
  { // starving with nothing to eat and no stone sword: hunts a wild cow by hand
    inv = Array(36).fill(EMPTY); send()
    m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: 5, default: 20, modifiers: [] }], tick: 0n })
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const cow = addMob('cow', -6.5, 0.5, { drop: 'beef' }) // (not in the earlier test's pen)
    await m.waitFor(() => !mobs.has(cow), 15000)
    check('starving, no food, no sword: hunts a cow by hand', !mobs.has(cow) && hits.get(cow) > 0, `hits ${hits.get(cow) || 0}`)
    m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: 20, default: 20, modifiers: [] }], tick: 0n })
  }

  { // following a player: what they hit, the bot goes for too (combat mode off, by hand), then follows on
    removeAll(); inv = Array(36).fill(EMPTY); send()
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
    m.client.emit('add_player', { runtime_id: 992n, username: 'Eking The God', position: { x: 3.5, y: 65.62, z: 0.5 } })
    await m.wait(300)
    await ask('!follow')
    const movePl = (x, z) => m.client.emit('move_player', { runtime_id: 992n, position: { x, y: 65.62, z }, mode: 'normal' })
    const swingHurt = id => { m.client.emit('animate', { action_id: 'swing_arm', runtime_entity_id: 992n, data: 0, has_swing_source: false, hand: 'main_hand' }); m.client.emit('entity_event', { runtime_entity_id: BigInt(id), event_id: 'hurt_animation', data: 0 }) }
    // a zombie hurt with no swing (burning in the sun, say): not ours to go after
    const burning = addMob('zombie', -3.5, 4.5, { hp: 100 })
    m.client.emit('entity_event', { runtime_entity_id: BigInt(burning), event_id: 'hurt_animation', data: 0 })
    // the player walks up to a pig and hits it
    const pig = addMob('pig', -5.5, -4.5, { hp: 4 })
    movePl(-4.5, -3); await m.wait(800)
    swingHurt(pig)
    await m.waitFor(() => !mobs.has(pig), 10000)
    check('following: the pig the player hit gets hit too (by hand, combat mode off)', !mobs.has(pig) && hits.get(pig) > 0, `hits ${hits.get(pig) || 0}`)
    check('… the zombie hurt without a swing is left alone', !hits.get(burning))
    // a named one the player hits: never
    const named = addMob('cow', -6.5, -1.5, { metadata: [{ key: 'nametag', type: 'string', value: 'Daisy' }] })
    await m.wait(300); swingHurt(named); await m.wait(2500)
    check('… a named mob the player hits: never', !hits.get(named))
    // still following afterwards
    movePl(8.5, 6.5); await m.wait(4000)
    const me = m.botState().me.pos
    check('… and it follows on afterwards', Math.hypot(me.x - 8.5, me.z - 6.5) < 5, `${me.x.toFixed(1)}, ${me.z.toFixed(1)}`)
    m.say('Eking The God', '!stop'); removeAll(); await m.wait(300)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
