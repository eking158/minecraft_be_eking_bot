// Combat mode and hunting, against a fake server: mobs die after a few hits and drop an item, which the bot gets
// when it walks onto it. Run: node test/combat-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18099 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_sword: 701, stone_sword: 702, wooden_sword: 703, rotten_flesh: 704, beef: 705, bow: 706, arrow: 707, shield: 708, diamond_pickaxe: 709, obsidian: 710, cobblestone: 711, milk_bucket: 712, golden_apple: 713, diamond_helmet: 714, diamond_chestplate: 715, diamond_leggings: 716, diamond_boots: 717 }
let stackId = 300
const item = name => ({ network_id: IDS[name], count: 1, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })

// mobs: runtime id → { type, pos, hp, drop }
const mobs = new Map(); let nextMob = 900n
const hits = new Map()
const hitTimes = new Map() // our hits on each mob, when
let knockback = false // (only for the mobs that walk at us)
let crits = 0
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
    hitTimes.set(id, [...(hitTimes.get(id) || []), Date.now()])
    { // knocked back a little, away from us (like the game: ~0.8 block)
      const mb = mobs.get(id); const me = m.botState().me.pos
      if (mb && knockback) { const dx = mb.pos.x - me.x; const dz = mb.pos.z - me.z; const d = Math.hypot(dx, dz) || 1; mb.pos.x += dx / d * 0.8; mb.pos.z += dz / d * 0.8; m.client.emit('move_entity', { runtime_entity_id: BigInt(id), flags: 0, position: { x: mb.pos.x, y: 64, z: mb.pos.z }, rotation: { x: 0, y: 0, z: 0 } }) }
    }
    const mob = mobs.get(id)
    const crit = !!m.botState().hop?.falling // (the game: 1.5× while falling)
    if (crit) crits++
    if (mob && (mob.hp -= crit ? 1.5 : 1) <= 0) {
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
const walkAtUs = (id, each = () => {}) => setInterval(() => { // (3 blocks a second, up to 2.5 off us)
  const mb = mobs.get(id); if (!mb) return
  each(); const me = m.botState().me.pos; const dx = me.x - mb.pos.x; const dz = me.z - mb.pos.z; const d = Math.hypot(dx, dz); if (d < 2.5) return
  mb.pos.x += dx / d * 0.3; mb.pos.z += dz / d * 0.3; m.client.emit('move_entity', { runtime_entity_id: BigInt(id), flags: 0, position: { ...mb.pos }, rotation: { x: 0, y: 0, z: 0 } })
}, 100)
const wearDiamond = on => m.client.emit('inventory_content', { window_id: 'armor', input: ['helmet', 'chestplate', 'leggings', 'boots'].map(k => on ? item(`diamond_${k}`) : EMPTY) })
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
  { // combat mode, a diamond sword: a zombie 7 blocks off isn't gone after (only what comes within 4 blocks, asked for
    // 2026-12-12); !hunt goes after it — moves the sword to the hotbar, walks up, kills it, picks up the drop, comes back
    inv[20] = item('diamond_sword'); send(); await m.wait(200)
    const z = addMob('zombie', 7.5, 0.5)
    await m.wait(2500)
    const p0 = m.botState().me.pos
    check('combat mode: a zombie 7 blocks off is left alone (not gone after)', mobs.has(z) && !hits.get(z) && Math.hypot(p0.x - 0.5, p0.z - 0.5) < 1, `hits ${hits.get(z)}, at ${p0.x.toFixed(1)}, ${p0.z.toFixed(1)}`)
    const n = m.chats().length
    const r = await ask('!hunt')
    check('!hunt: says where and how far', r.includes('32블록') && r.includes('사냥'), r)
    await m.waitFor(() => !mobs.has(z), 15000)
    check('!hunt: walked up and killed it with the sword', !mobs.has(z) && hits.get(z) >= 2) // (2 with crits)
    check('… with critical hits (jumped, hit on the way down: 2 hits instead of 3)', crits > 0 && hits.get(z) === 2, `crits ${crits}, hits ${hits.get(z)}`)
    check('… after moving the sword into the hotbar', inv.slice(0, 9).some(x => x.network_id === IDS.diamond_sword))
    await m.waitFor(() => !drops.length, 8000)
    check('… and picked up what it dropped', drops.length === 0, JSON.stringify(drops))
    await m.waitFor(() => m.sent.some(x => x.name === 'inventory_transaction' && x.params.transaction.transaction_type === 'inventory_mismatch'), 2000)
    check('… then asked the server for the real inventory (it doesn\'t confirm pickups)', m.sent.some(x => x.name === 'inventory_transaction' && x.params.transaction.transaction_type === 'inventory_mismatch'))
    const end = await m.waitFor(() => m.chats().slice(n).find(c => c.startsWith('사냥 끝')), 25000)
    const p1 = m.botState().me.pos
    check('… nothing left: back where it was told, says how it went', (end || '').includes('1마리') && Math.hypot(p1.x - 0.5, p1.z - 0.5) < 2.5 && !m.botState().huntOrder, `${end}, at ${p1.x.toFixed(1)}, ${p1.z.toFixed(1)}`)
  }
  { // !hunt 8: a zombie 12 blocks from where it was told is outside, left alone; !hunt with no weapon: says so
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const z = addMob('zombie', 12.5, 0.5, { hp: 100 })
    const n = m.chats().length
    await ask('!hunt 8')
    const end = await m.waitFor(() => m.chats().slice(n).find(c => c.startsWith('사냥 끝')), 20000)
    check('!hunt 8: a zombie 12 blocks off is outside the area, left alone', (end || '').includes('0마리') && !hits.get(z), `${end}, hits ${hits.get(z)}`)
    removeAll(); await m.wait(200)
    const keep = inv; inv = Array(36).fill(EMPTY); send(); await m.wait(200)
    const r = await ask('!hunt')
    check('!hunt with no weapon: says so, nothing started', r.includes('무기가 없어요') && !m.botState().huntOrder, r)
    inv = keep; send(); await m.wait(200)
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
  { // nothing around: stays where it is (no wandering about looking for mobs any more)
    const before = { ...m.botState().me.pos }
    await m.wait(6000)
    const moved = Math.hypot(m.botState().me.pos.x - before.x, m.botState().me.pos.z - before.z)
    check('nothing in sight: stays where it is', moved < 1, `moved ${moved.toFixed(1)}`)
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
    check('… one right on us is hit back', hits.get(near) > 0, `hits ${hits.get(near)}`)
    check('… without leaving the spot', Math.hypot(p1.x - 0.5, p1.z - 0.5) < 1, `at ${p1.x.toFixed(1)}, ${p1.z.toFixed(1)}`)
    removeAll(); await ask('!unstay'); await ask('!combat off'); await m.wait(300)
  }
  { // a skeleton shooting at us from 10 blocks (combat mode on): the one kind that IS gone after (asked for 2026-12-12:
    // one kept shooting from out of range and nearly killed a bot) — walked up to and killed; a zombie as far is not
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    await ask('!combat on'); await m.wait(200)
    const zf = addMob('zombie', 0.5, -9.5, { hp: 100 })
    const sk = addMob('skeleton', 10.5, 0.5, { hp: 3 })
    await m.waitFor(() => !mobs.has(sk), 15000)
    check('a skeleton 10 blocks off (shooting at us): walked up to and killed', !mobs.has(sk) && m.logs.some(l => l.includes('활을 쏘는 스켈레톤에게 가요')), `hits ${hits.get(sk)}`)
    check('… the zombie as far off: still left alone', !hits.get(zf))
    removeAll(); await m.wait(300)
    // with a bow too: shot from where we stand (as in the wither fight), not walked up to; a creeper as well
    const keep = inv; inv = [...inv]; inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send(); shots.length = 0
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const sk2 = addMob('skeleton', 10.5, 0.5, { hp: 100 })
    await m.waitFor(() => shots.length >= 2, 8000)
    const p2 = m.botState().me.pos
    check('… with a bow: the skeleton is shot from here, not walked up to', shots.length >= 2 && Math.hypot(p2.x - 0.5, p2.z - 0.5) < 2, `shots ${shots.length}, at ${p2.x.toFixed(1)}, ${p2.z.toFixed(1)}`)
    removeAll(); await m.wait(500); shots.length = 0
    addMob('creeper', 0.5, 9.5, { hp: 100 })
    await m.waitFor(() => shots.length >= 1, 8000)
    check('… a creeper 9 blocks off: shot too', shots.length >= 1, `shots ${shots.length}`)
    removeAll(); inv = keep; send(); await ask('!combat off'); await m.wait(300)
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
    m.say('Eking The God', '!hunt')
    await m.waitFor(() => !mobs.has(z), 15000)
    const p = m.botState().me.pos
    check('ranged, !hunt: shot the zombie dead without walking up to it', !mobs.has(z) && shots.length >= 3 && Math.hypot(p.x - 0.5, p.z - 0.5) < 2, `shots ${shots.length}, at ${p.x.toFixed(1)},${p.z.toFixed(1)}`)
    check('… each a full draw (1s+)', shots.every(x => x.held >= 1000), JSON.stringify(shots.map(x => x.held)))
  }
  { // a player in the line of fire: no shooting until they move
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    m.client.emit('add_player', { runtime_id: 991n, username: 'Alex', position: { x: -4.5, y: 65.62, z: 0.5 } })
    shots.length = 0
    const z = addMob('zombie', -9.5, 0.5, { hp: 100 })
    m.say('Eking The God', '!stop'); await m.wait(300); m.say('Eking The God', '!hunt')
    await m.wait(3500)
    check('ranged: a player between it and the zombie → holds its fire', shots.length === 0, `shots ${shots.length}`)
    m.client.emit('move_player', { runtime_id: 991n, position: { x: -4.5, y: 65.62, z: 8.5 }, mode: 'normal' }); await m.wait(2500)
    check('… shoots once they step aside', shots.length >= 1, `shots ${shots.length}`)
    m.client.emit('remove_entity', { entity_id_self: 991n }); m.botState().entities.delete('991'); removeAll(); m.say('Eking The God', '!stop'); await m.wait(300); void z
  }
  { // melee style with a sword and a bow: the sword
    inv[2] = item('diamond_sword'); send(); await m.wait(200)
    await ask('!combat style melee')
    shots.length = 0; const k = hits.size
    const z = addMob('zombie', -6.5, 0.5) // (outside the fenced pen from the test above)
    m.say('Eking The God', '!hunt')
    await m.waitFor(() => !mobs.has(z), 15000)
    check('melee style, !hunt: walks up and uses the sword, no arrows', !mobs.has(z) && shots.length === 0, `alive ${mobs.has(z)} shots ${shots.length} hits ${hits.get(z)}`)
    m.say('Eking The God', '!stop'); await ask('!combat off'); removeAll(); await m.wait(200)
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
    // the shield breaks (the offhand comes back empty): says so, asks for another — then it's given one again
    { const n = m.chats().length; m.client.emit('inventory_content', { window_id: 'offhand', input: [EMPTY] }); await m.wait(600)
      check('shield broke: says so and asks for another', m.chats().slice(n).some(c => c.includes('방패가 부서졌어요')), m.chats().slice(n).join(' | '))
      m.client.emit('inventory_content', { window_id: 'offhand', input: [offhand] }); await m.wait(400) }
    // combat mode with a sword: attacking comes first — the zombie next to it gets hit, not just blocked
    inv[0] = item('diamond_sword'); send(); await m.wait(200)
    await ask('!combat style melee'); await ask('!combat on')
    const z2 = addMob('zombie', -1.5, 0.5, { hp: 100 })
    await m.wait(3000)
    check('combat mode with a shield: hits the mob in reach instead of blocking forever', (hits.get(z2) || 0) >= 3, `hits ${hits.get(z2)}`)
    removeAll(); await m.wait(300)
    // zombies walking at us at a zombie's speed (2.3 blocks/s), knocked back 0.8 when hit, "biting" when within 1.5
    // blocks (once a second each). Returns { left, took, bites, tooSoon }
    async function onslaught (spots) {
      m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
      const ring = spots.map(([x, z]) => addMob('zombie', x, z, { hp: 3 }))
      let bites = 0; const lastBite = new Map(); knockback = true
      const walk = setInterval(() => {
        const me = m.botState().me.pos
        for (const id of ring) {
          const z = mobs.get(id); if (!z) continue
          const dx = me.x - z.pos.x; const dz = me.z - z.pos.z; const d = Math.hypot(dx, dz)
          if (d > 1.2) { const st = Math.min(0.115, d - 1.2); z.pos.x += dx / d * st; z.pos.z += dz / d * st; m.client.emit('move_entity', { runtime_entity_id: BigInt(id), flags: 0, position: { x: z.pos.x, y: 64, z: z.pos.z }, rotation: { x: 0, y: 0, z: 0 } }) }
          if (d < 1.5 && Date.now() - (lastBite.get(id) || 0) > 1000) { lastBite.set(id, Date.now()); bites++ }
        }
      }, 50)
      const t0 = Date.now()
      await m.waitFor(() => ring.every(id => !mobs.has(id)), 20000)
      clearInterval(walk); knockback = false
      const res = { left: ring.filter(id => mobs.has(id)).length, took: Date.now() - t0, bites, tooSoon: ring.filter(id => (hitTimes.get(id) || []).some((t, k, a) => k > 0 && t - a[k - 1] < 450)).length }
      removeAll(); m.say('Eking The God', '!stop'); await m.wait(300)
      m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(500)
      return res
    }
    // (asked for: the bot alone against 10+ mobs, not hit once) ten from all round at once: every one hit in turn —
    // never twice within its 0.5s of not being hurtable (a wasted swing) — all killed, hardly a bite
    const all = await onslaught(Array.from({ length: 10 }, (_, i) => [0.5 + 7 * Math.cos(i * Math.PI / 5), 0.5 + 7 * Math.sin(i * Math.PI / 5)]))
    check('ten zombies coming from all round: all killed', !all.left, `${all.left} left after ${all.took}ms`)
    check('… hits spread over them (none hit again within 0.5s)', !all.tooSoon, `${all.took}ms, hit too soon: ${all.tooSoon}`)
    check('… and they hardly got at us', all.bites <= 2, `${all.bites} bites, ${all.took}ms`)
    // one walking at us: met with a jump — it walks into our reach as we come down, crit hits, no bites
    const c0 = crits
    const duel = await onslaught([[0.5 + 8, 0.5]])
    check('one zombie walking at us: killed with crits (jumped to meet it), no bites', !duel.left && crits > c0 && duel.bites === 0, `${duel.left} left, crits ${crits - c0}, ${duel.bites} bites, ${duel.took}ms`)
    // eight from one side: backs off through the open side so they come one at a time — no bites
    const side = await onslaught(Array.from({ length: 8 }, (_, i) => [0.5 + 7 * Math.cos(-1 + i * 2 / 7), 0.5 + 7 * Math.sin(-1 + i * 2 / 7)]))
    check('eight zombies from one side: all killed, none got at us (backs off the other way)', !side.left && side.bites === 0, `${side.left} left, ${side.bites} bites, ${side.took}ms`)
    // hurt (health 2): no chasing the one further off, but the one right next to it is hit back
    m.client.emit('set_health', { health: 2 }); await m.wait(200)
    const far = addMob('zombie', 8.5, 0.5, { hp: 100 }); const near = addMob('zombie', 1.5, 0.5, { hp: 100 })
    await m.wait(3000)
    check('hurt: hits back the mob right next to it', (hits.get(near) || 0) >= 3, `hits ${hits.get(near)}`)
    check('… but doesn\'t go after the one further off', !hits.get(far))
    // hurt: a mob knocked just out of reach is not walked after (live: followed a knocked-back husk into another one and died)
    removeAll(); await m.wait(300)
    const s0 = { ...m.botState().me.pos }
    const back = addMob('zombie', s0.x + 2.4, s0.z, { hp: 100 })
    await m.waitFor(() => hits.get(back) >= 1, 3000); await m.wait(700)
    const p0 = { ...m.botState().me.pos }
    mobs.get(back).pos.x = p0.x + 5.5 // knocked back, out of our 4 blocks
    m.client.emit('move_entity', { runtime_entity_id: BigInt(back), flags: 0, position: { x: p0.x + 5.5, y: 64, z: p0.z }, rotation: { x: 0, y: 0, z: 0 } })
    await m.wait(2500)
    const p1 = m.botState().me.pos
    check('hurt: doesn\'t walk after a mob knocked out of range', Math.hypot(p1.x - p0.x, p1.z - p0.z) < 0.3, `moved ${Math.hypot(p1.x - p0.x, p1.z - p0.z).toFixed(2)}`)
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
    check('… but with a diamond sword in combat mode it fights what comes within 4 blocks (a step in to reach it)', !mobs.has(z3))
    await ask('!combat off'); removeAll(); await m.wait(300)
  }
  { // the wither: full health, up in the air 12 blocks off: the bow, from where
    // we are; a skull flying straight at us: a step to the side; at half health and close: the sword
    removeAll(); m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
    offhand = item('shield'); m.client.emit('inventory_content', { window_id: 'offhand', input: [offhand] })
    await ask('!combat style melee'); await ask('!combat on'); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await m.wait(300)
    shots.length = 0
    const w = addMob('wither', 12.5, 0.5, { hp: 1000, y: 69 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.waitFor(() => shots.length >= 2, 8000)
    const p0 = m.botState().me.pos
    check('wither: shoots it with the bow', shots.length >= 2, `shots ${shots.length}, at ${p0.x.toFixed(1)}, ${p0.z.toFixed(1)}`)
    check('… every shot a full draw (live: the draw was cut off and weak arrows fell short)', shots.every(x => x.held >= 1000), JSON.stringify(shots.map(x => x.held)))
    // a skull flying at us from the wither (two positions → its speed)
    const sk = String(nextMob++); const me = m.botState().me.pos
    m.client.emit('add_entity', { runtime_id: BigInt(sk), unique_id: -BigInt(sk), entity_type: 'minecraft:wither_skull', position: { x: me.x + 6, y: me.y - 0.8, z: me.z }, metadata: [] })
    await m.wait(100)
    m.client.emit('move_entity', { runtime_entity_id: BigInt(sk), flags: 0, position: { x: me.x + 5, y: me.y - 0.8, z: me.z }, rotation: { x: 0, y: 0, z: 0 } })
    await m.waitFor(() => m.logs.some(l => l.includes('해골을 피해요')), 2000); await m.wait(400)
    const p1 = m.botState().me.pos
    check('… a skull coming straight at us: off its line, to the side', Math.abs(p1.z - me.z) > 0.5, `moved z ${(p1.z - me.z).toFixed(2)}`)
    m.client.emit('remove_entity', { entity_id_self: -BigInt(sk) })
    m.client.emit('add_player', { runtime_id: 8801n, unique_id: -8801n, username: 'Friend', position: { x: 30.5, y: 65.62, z: 20.5 } }) // (not alone: by its clock then, a block further on)
    // half health, come down right next to us: the sword
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 250, default: 600, modifiers: [] }], tick: 0n })
    const pw = m.botState().me.pos
    mobs.get(w).pos = { x: pw.x + 1.5, y: 64, z: pw.z }
    m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x: pw.x + 1.5, y: 64, z: pw.z }, rotation: { x: 0, y: 0, z: 0 } })
    const h0 = hits.get(w) || 0
    await m.waitFor(() => (hits.get(w) || 0) >= h0 + 1, 5000)
    check('… half health, close: hits it with the sword', (hits.get(w) || 0) >= h0 + 1 && m.logs.some(l => l.includes('위더 체력이 절반 아래예요')), `hits ${(hits.get(w) || 0) - h0}`)
    m.client.emit('remove_entity', { entity_id_self: -8801n })
    removeAll(); await ask('!combat off'); m.say('Eking The God', '!stop'); await m.wait(300)
  }
  { // half health on uneven ground (live 2026-12-26: on a hill 88 high as it reached half, it stood on the low ground at 70:
    // taken for "down its shaft", the bots kept off it for 5 minutes, until the milk was gone): at it with the sword.
    // Down a real shaft: wait up here
    const hill = (x, z) => [...Array.from({ length: 24 }, (_, i) => ({ y: 40 + i, name: 'stone' })), ...Array.from({ length: Math.max(0, Math.min(8, 4 - x)) }, (_, i) => ({ y: 64 + i, name: 'stone' }))] // (a stair up to the west, 8 high)
    removeAll(); await m.sendTerrain(-3, -3, 3, 3, hill); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -8.5, y: 73.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send()
    await ask('!combat on'); await m.wait(300); const n0 = m.logs.length
    m.client.emit('add_player', { runtime_id: 8801n, unique_id: -8801n, username: 'Friend', position: { x: 30.5, y: 65.62, z: 20.5 } }) // (not alone: by its clock then, a block further on)
    const w = addMob('wither', 16.5, 0.5, { hp: 1000, y: 64 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    health(600); await m.wait(400); health(250)
    await m.waitFor(() => (hits.get(w) || 0) >= 2, 20000)
    check('wither at half on lower ground than ours: not "down its shaft", at it with the sword', (hits.get(w) || 0) >= 2 && !m.logs.slice(n0).some(l => l.includes('땅속')), `hits ${hits.get(w) || 0}, at ${m.botState().me.pos.x.toFixed(1)}, y ${(m.botState().me.pos.y - 1.62).toFixed(1)}`)
    for (let y = 44; y < 64; y++) for (let x = 15; x <= 17; x++) for (let z = -1; z <= 1; z++) m.put(x, y, z, 'air')
    mobs.get(w).pos = { x: 16.5, y: 44, z: 0.5 }; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { ...mobs.get(w).pos }, rotation: { x: 0, y: 0, z: 0 } })
    await m.waitFor(() => m.logs.slice(n0).some(l => l.includes('땅속')), 5000); await m.wait(3000)
    check('… down a real shaft: waits up here', m.logs.slice(n0).some(l => l.includes('땅속')) && m.botState().me.pos.y - 1.62 >= 63.5, `y ${(m.botState().me.pos.y - 1.62).toFixed(1)}`)
    m.client.emit('remove_entity', { entity_id_self: -8801n })
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
    await m.sendTerrain(-3, -3, 3, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
  }
  { // nearly at half and behind a ridge (live 2026-12-26: 20 blocks off, out of sight: toward it, off it again at 19 for the
    // blast coming, back and forth for 5 minutes without a shot): to a spot that sees it, and the bow from there
    // (a valley open to the far side only: the way round leads close by it, along the outside of the slope)
    const ridge = (x, z) => [{ y: 63, name: 'grass_block' }, ...((x >= 8 && x <= 10 && Math.abs(z) <= 16) || (x >= 8 && x <= 24 && Math.abs(z) >= 14 && Math.abs(z) <= 16) ? Array.from({ length: 14 }, (_, i) => ({ y: 64 + i, name: 'stone' })) : [])]
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, ridge); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); shots.length = 0
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    health(600); await m.wait(400); health(330)
    await m.waitFor(() => shots.length >= 2, 40000)
    const p = m.botState().me.pos; const d = Math.hypot(p.x - 20.5, p.z - 0.5)
    check('wither nearly at half, behind a ridge: to a spot that sees it, shoots from there', shots.length >= 2 && d > 17 && m.logs.some(l => l.includes('보이는 자리로 가요')) && !m.logs.some(l => l.includes('TypeError')), `shots ${shots.length}, at ${p.x.toFixed(1)}, ${p.z.toFixed(1)}, ${d.toFixed(0)} off`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
    await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    // nearly out of milk in its first half, someone else at it too: on with the bow all the same
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
    m.client.emit('add_player', { runtime_id: 99300n, unique_id: -99300n, username: 'Alex', position: { x: 20.5, y: 65.62, z: 20.5 } })
    for (let i = 4; i < 9; i++) inv[i] = item('milk_bucket'); send(); await ask('!combat on'); await m.wait(300)
    const w3 = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 }); m.client.emit('update_attributes', { runtime_entity_id: BigInt(w3), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.wait(1000); for (let i = 5; i < 9; i++) inv[i] = EMPTY; send(); await m.waitFor(() => m.logs.some(l => l.includes('우유 1개')), 3000); shots.length = 0
    await m.waitFor(() => shots.length >= 2, 15000)
    check('… nearly out of milk in its first half: keeps shooting', m.logs.some(l => l.includes('우유 1개')) && shots.length >= 2, `shots ${shots.length}`)
    m.client.emit('remove_entity', { entity_id_self: -99300n }); removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // 335 health, somebody right by it: no more arrows (four more and it blows up on them, live 2026-12-27); once they're off, on
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    m.client.emit('add_player', { runtime_id: 99500n, unique_id: -99500n, username: 'Alex', position: { x: 24.5, y: 65.62, z: 0.5 } })
    await ask('!combat on'); await m.wait(300); shots.length = 0
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    health(600); await m.wait(200); health(335); await m.wait(200); shots.length = 0
    await m.wait(6000); m.botState().witherFight.holdSince = Date.now() - 60000 // (waited a minute already: still not with them that close, live 2026-12-27)
    await m.wait(3500); const held = shots.length
    m.client.emit('move_player', { runtime_id: 99500n, position: { x: 45.5, y: 65.62, z: 0.5 }, mode: 'normal' })
    await m.waitFor(() => shots.length > held, 15000)
    check('wither at 335, somebody 4 blocks from it: holds the bow until they are off', held === 0 && shots.length > 0, `held ${held}, then ${shots.length}`)
    m.client.emit('remove_entity', { entity_id_self: -99500n }); removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // one arrow short of half: not in the 2.5 s after its blue skull (taken to half then, it fell 50 blocks into the ground — live 2026-12-27)
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    let sk = 99600; const blue = () => { sk++; m.client.emit('add_entity', { runtime_id: BigInt(sk), unique_id: -BigInt(sk), entity_type: 'minecraft:wither_skull_dangerous', position: { x: 20.5, y: 71, z: 0.5 }, metadata: [] }); m.client.emit('remove_entity', { entity_id_self: -BigInt(sk) }) }
    health(600); await m.wait(200); health(305); shots.length = 0
    for (let k = 0; k < 7; k++) { blue(); await m.wait(1000) } // (a blue one every second: never a good moment)
    const held = shots.length; await m.waitFor(() => shots.length > held, 8000)
    check('wither at 305, blue skulls going: holds the arrow that takes it to half until 2.5 s after the last', held === 0 && shots.length > 0, `held ${held}, then ${shots.length}`)
    const black = () => { sk++; m.client.emit('add_entity', { runtime_id: BigInt(sk), unique_id: -BigInt(sk), entity_type: 'minecraft:wither_skull', position: { x: 20.5, y: 71, z: 0.5 }, metadata: [] }); m.client.emit('remove_entity', { entity_id_self: -BigInt(sk) }) }
    black(); black(); await m.wait(100); const s1 = shots.length
    for (let k = 0; k < 6; k++) { black(); await m.wait(700) }
    const s2 = shots.length; await m.waitFor(() => shots.length > s2, 8000)
    check('… nor two black ones into a volley (the blue one is next)', s2 === s1 && shots.length > s2, `during ${s2 - s1}, after ${shots.length - s2}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // fully drawn, waiting for it to slow down, a skull comes: the arrow goes first, then the step (live 2026-12-27: over half of all draws were thrown away)
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    let z = 0.5; let way = 0.35; const dart = setInterval(() => { z += way; if (Math.abs(z) > 6) way = -way; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x: 20.5, y: 68, z }, rotation: { x: 0, y: 0, z: 0 } }) }, 50) // (7 blocks/s)
    await m.wait(300); shots.length = 0
    await m.waitFor(() => m.botState().bow, 5000); const b0 = shots.length; await m.wait(2500); const early = shots.length - b0
    check('wither darting at 7 blocks/s: the drawn arrow waits (15–19% hit then)', early === 0, `shots ${early}`)
    let full = false; let went = 0
    for (let k = 0; k < 3 && !went; k++) { // (now and then the aim isn't with the server yet at that moment: put away then, rightly)
      full = await m.waitFor(() => m.botState().bow && Date.now() - m.botState().bow.startedAt > 1250, 9000); const before = shots.length
      const me = m.botState().me.pos; const from = { x: me.x + 6, y: me.y - 0.8, z: me.z }
      m.client.emit('add_entity', { runtime_id: 99700n, unique_id: -99700n, entity_type: 'minecraft:wither_skull', position: from, velocity: { x: -0.6, y: 0, z: 0 }, metadata: [] })
      await m.wait(250); went = shots.length - before; m.client.emit('remove_entity', { entity_id_self: -99700n }); if (!went) await m.wait(1500)
    }
    clearInterval(dart)
    check('wither darting, bow fully drawn, a skull coming: the arrow goes, then the step', !!full && went === 1 && m.logs.slice(-40).some(l => l.includes('피해요')), `full ${!!full}, shots ${went}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // a wood between us and it: seen through the leaves, but the arrows stop in them (live 2026-12-27, a mangrove swamp:
    // 300 arrows for its first half, 10% hit) — to a spot with an open line first
    const wood = (x, z) => [{ y: 63, name: 'grass_block' }, ...(x >= 8 && x <= 10 && Math.abs(z) <= 12 ? Array.from({ length: 14 }, (_, i) => ({ y: 64 + i, name: 'oak_leaves' })) : [])]
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, wood); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); shots.length = 0
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.waitFor(() => shots.length >= 1, 30000)
    const p = m.botState().me.pos; const z9 = p.z + (0.5 - p.z) * (9.5 - p.x) / (20.5 - p.x) // (where the line crosses the wood)
    check('wither behind leaves: no arrow into them, from a spot with an open line', shots.length >= 1 && (p.x > 10 || Math.abs(z9) > 12), `shots ${shots.length}, at ${p.x.toFixed(1)}, ${p.z.toFixed(1)}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
    await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
  }
  { // one hit short of half and right next to us: no sword (it blows up on us there and then, live 2026-12-27: 301 → 294 by our own hit, dead)
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 64 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    const stick = setInterval(() => { const p = m.botState().me.pos; mobs.get(w).pos = { x: p.x + 1.5, y: 64, z: p.z }; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x: p.x + 1.5, y: 64, z: p.z }, rotation: { x: 0, y: 0, z: 0 } }) }, 100) // (it stays on us)
    health(600); await m.wait(200); health(450); await m.waitFor(() => (hits.get(w) || 0) >= 1, 5000); const h1 = hits.get(w) || 0
    health(305); await m.wait(200); const h2 = hits.get(w) || 0; await m.wait(3000); const h3 = hits.get(w) || 0; clearInterval(stick)
    check('wither right by us: the sword at 450, not at 305', h1 >= 1 && h3 === h2, `at 450 ${h1}, at 305 ${h3 - h2}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // below half, it stands right by us: the first hit at once, the ones after it on the way down of a jump (1.5×; live 2026-12-27: 9% of 997 hits were)
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send()
    await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 64 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    m.client.emit('add_player', { runtime_id: 8801n, unique_id: -8801n, username: 'Friend', position: { x: 30.5, y: 65.62, z: 20.5 } }) // (not alone: by its clock then, the block after this one)
    health(600); await m.wait(200); health(250); await m.wait(4200)
    const stick = setInterval(() => { const p = m.botState().me.pos; mobs.get(w).pos = { x: p.x + 1.5, y: 64, z: p.z }; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x: p.x + 1.5, y: 64, z: p.z }, rotation: { x: 0, y: 0, z: 0 } }) }, 100)
    const h0 = hits.get(w) || 0; await m.waitFor(() => (hits.get(w) || 0) > h0, 5000); const t0 = Date.now(); await m.wait(4000); clearInterval(stick)
    const n = (hits.get(w) || 0) - h0; const crits = m.botState().mobs.get(w)?.ourCrits || 0
    check('wither below half right by us: hits on the way down of a jump, as fast as before', n >= 6 && crits >= n * 0.7, `${n} hits in ${Date.now() - t0} ms, ${crits} on the way down`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // alone, below half: by its clock (live 2026-12-28, 100 charges) — 20 off when it charges, at it with the sword after that and
    // through its first four skulls, off again after the second four
    m.client.emit('remove_entity', { entity_id_self: -8801n })
    removeAll(); await m.sendTerrain(-5, -5, 5, 5, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send()
    await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 15.5, 0.5, { hp: 1000, y: 64 }); const at = { x: 15.5, z: 0.5 }
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    const to = (x, z) => { at.x = x; at.z = z; mobs.get(w).pos = { x, y: 64, z }; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x, y: 64, z }, rotation: { x: 0, y: 0, z: 0 } }) }
    const off = () => Math.hypot(m.botState().me.pos.x - at.x, m.botState().me.pos.z - at.z)
    let sk = 99900; const skull = () => { sk++; m.client.emit('add_entity', { runtime_id: BigInt(sk), unique_id: -BigInt(sk), entity_type: 'minecraft:wither_skull', position: { x: at.x, y: 67, z: at.z }, velocity: { x: 0, y: 1, z: 0 }, metadata: [] }) }
    health(600); await m.wait(200); health(280); await m.wait(8500); const before = off(); const h0 = hits.get(w) || 0
    { const p = m.botState().me.pos; const d = off(); const x0 = at.x; const z0 = at.z; for (let i = 1; i <= 9; i++) { to(x0 + (p.x - x0) / d * 2 * i, z0 + (p.z - z0) / d * 2 * i); await m.wait(50) } } // the charge: 18 blocks in 0.45 s
    await m.wait(1200); for (let i = 0; i < 4; i++) { skull(); await m.wait(500) } await m.wait(2500); const h1 = hits.get(w) || 0
    for (let i = 0; i < 4; i++) { skull(); if (i < 3) await m.wait(500) } await m.wait(1000); const h2 = hits.get(w) || 0; await m.wait(3700); const after = off(); const h3 = hits.get(w) || 0
    check('alone, wither below half: 20 off for its charge, at it through its first skulls, 18+ off again 4.7 s after the eighth', before >= 19.5 && h1 - h0 >= 6 && after >= 18.2, `${before.toFixed(1)} off before, hits ${h1 - h0} + ${h2 - h1} + ${h3 - h2}, ${after.toFixed(1)} off after`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // alone, below half, our bed 20 behind us: 20 off it for its charge, but not to the bed (live 2026-12-28: it came along, 44 deaths there)
    removeAll(); await m.sendTerrain(-5, -5, 5, 5, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    m.client.emit('set_spawn_position', { spawn_type: 'player', player_position: { x: -20, y: 64, z: 0 }, dimension: 0, world_position: { x: 0, y: 64, z: 0 } })
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 10.5, 0.5, { hp: 1000, y: 64 }); const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    health(600); await m.wait(200); health(280); await m.wait(8500); const p = m.botState().me.pos; const off = Math.hypot(p.x - 10.5, p.z - 0.5); const bed = Math.hypot(p.x + 20, p.z)
    check('alone, wither below half, the bed behind us: off it to the side, not to the bed', off >= 19 && bed >= 28, `${off.toFixed(1)} off it, ${bed.toFixed(1)} from the bed`)
    m.botState().respawnAt = null; removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // alone, its first half, a minute without a hit, rough ground: to the level ground 48 off (live 2026-12-29: 5 minutes behind trees and hills)
    const rough = (x, z) => { const h = x > 32 ? 0 : (Math.abs(Math.floor(x / 4) * 7 + Math.floor(z / 4) * 5) % 9); return Array.from({ length: h + 1 }, (_, i) => ({ y: 63 + i, name: 'stone' })) }
    removeAll(); await m.sendTerrain(-5, -5, 7, 5, rough); await m.wait(400)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 2.5, y: 63 + 9 + 1.62 + 1, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send(); await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 22.5, 0.5, { hp: 1000, y: 90 }); m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.waitFor(() => m.botState().bosses?.get(w)?.ready, 5000); await m.wait(500); const st = m.botState(); if (st.boss) st.boss.open = null
    const L = m.logs.length; st.bosses.get(w).prog.at -= 61000; const said = await m.waitFor(() => m.logs.slice(L).find(l => l.includes('더 트인 땅으로 옮겨요')), 5000)
    check('alone, a minute without a hit on it: to more open ground', !!said && st.boss?.open?.x > 40, `${said || m.logs.slice(L).filter(l => l.includes('[boss]')).slice(-2).join(' | ')} → ${st.boss?.open?.x}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.sendTerrain(-5, -5, 7, 5, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
  }
  { // !combat wither check: what's missing before a fight, and what's there
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[2] = { ...item('arrow'), count: 64 }; send(); await m.wait(300)
    const L = await (await fetch('http://127.0.0.1:18099/api/wither-ready', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json(); const t = ok => (L.list || []).filter(x => x.ok === ok).map(x => x.text).join(' / ')
    check('wither check: no bow, plain sword, no milk, no armour, no chest, combat off: all named', ['활이 없어요', '강타', '우유 0개', '갑옷', '보급 상자가 없어요', '전투 모드가 꺼져'].every(x => t(false).includes(x)) && t(true).includes('화살 64개'), `✗ ${t(false)} ✓ ${t(true)}`)
    m.botState().respawnAt = { x: 900, y: 64, z: 0, dim: 'overworld' }; const far = (await (await fetch('http://127.0.0.1:18099/api/wither-ready', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).list; m.botState().respawnAt = null
    check('… the bed 900 off: too far', far.some(x => !x.ok && /살아나는 곳까지 \d+블록 \(너무 멀어요\)/.test(x.text)))
    m.say('Eking The God', '!combat wither check'); const said = await m.waitFor(() => m.chats().find(c => c.includes('싸울 준비')), 3000); check('… and as a command', !!said, String(said).slice(0, 120))
  }
  { // alone, below half, it's over a lake: we wait on dry land, not in after it; over land again: at it with the sword (live 2026-12-29)
    removeAll(); await m.sendTerrain(-5, -5, 5, 5, x => (x >= 8 ? [{ y: 61, name: 'stone' }, { y: 62, name: 'water' }, { y: 63, name: 'water' }] : [{ y: 63, name: 'grass_block' }])); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -4.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 16.5, 0.5, { hp: 1000, y: 64 }); const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    const to = (x, z) => { mobs.get(w).pos = { x, y: 64, z }; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x, y: 64, z }, rotation: { x: 0, y: 0, z: 0 } }) }
    const dash = async () => { const x0 = mobs.get(w).pos.x; const s = x0 > 0 ? -1 : 1; for (let i = 1; i <= 4; i++) { to(x0 + s * 2 * i, 0.5); await m.wait(50) } }
    health(600); await m.wait(200); health(280); await m.wait(6000); let east = -99; const watch = setInterval(() => { east = Math.max(east, m.botState().me.pos.x) }, 50)
    to(24.5, 0.5); await dash(); await m.wait(5000); const h0 = hits.get(w) || 0
    check('alone, it is over a lake: not in after it', east < 8.2 && h0 === 0, `furthest ${east.toFixed(1)}, hits ${h0}`)
    clearInterval(watch); to(4.5, 0.5); await dash(); await m.waitFor(() => (hits.get(w) || 0) >= 2, 8000)
    check('… over land again: at it with the sword', (hits.get(w) || 0) >= 2, `hits ${hits.get(w) || 0}`)
    const mine = v => m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:health', min: 0, max: 20, current: v, default: 20, modifiers: [] }], tick: 0n })
    mine(9); await m.wait(4000); to(-3.5, 0.5); await dash(); const h1 = hits.get(w) || 0; await m.wait(3000); const h2 = hits.get(w) || 0
    health(3); for (let k = 0; k < 4 && (hits.get(w) || 0) <= h2; k++) { const x = m.botState().me.pos.x + 15; to(x > 0 ? x : x + 0.1, 0.5); await dash(); await m.waitFor(() => (hits.get(w) || 0) > h2, 5000) }
    check('… low: off it to heal, but one hit from beaten: in for it', h2 - h1 <= 1 && (hits.get(w) || 0) > h2, `hits ${h2 - h1}, then ${(hits.get(w) || 0) - h2}`); mine(20)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.sendTerrain(-5, -5, 5, 5, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
  }
  { // alone, below half and low, a cliff 6 behind us all the way along: along it, not up against it (live 2026-12-28: 14 s back and forth in a pit)
    removeAll(); await m.sendTerrain(-5, -5, 5, 5, x => (x < -6 ? [63, 64, 65, 66, 67].map(y => ({ y, name: 'stone' })) : [{ y: 63, name: 'grass_block' }])); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 4.5, 0.5, { hp: 1000, y: 64 }); const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:health', min: 0, max: 20, current: 10, default: 20, modifiers: [] }], tick: 0n })
    const off = () => Math.hypot(m.botState().me.pos.x - 4.5, m.botState().me.pos.z - 0.5)
    health(600); await m.wait(200); health(280); const t0 = Date.now(); await m.waitFor(() => off() >= 18, 15000); const took = Date.now() - t0
    check('alone, low, a cliff behind us: along it till 18 off', off() >= 18 && took < 11000, `${off().toFixed(1)} off after ${took} ms`)
    m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:health', min: 0, max: 20, current: 20, default: 20, modifiers: [] }], tick: 0n })
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.sendTerrain(-5, -5, 5, 5, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
  }
  { // it's beaten and about to blow up, and there's no getting past one spot (the server puts us back): out another way
    removeAll(); await m.sendTerrain(-5, -5, 5, 5, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    const put = (x, z) => m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 65.62, z }, mode: 'teleport' }); put(0.5, 0.5); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 4.5, 0.5, { hp: 1000, y: 64 }); const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    const wall = setInterval(() => { const p = m.botState().me.pos; if (p.x < -1 && Math.abs(p.z - 0.5) < 9) put(-0.5, p.z) }, 50)
    health(600); await m.wait(100); health(100); await m.wait(200); health(0); const t0 = Date.now(); const off = () => Math.hypot(m.botState().me.pos.x - 4.5, m.botState().me.pos.z - 0.5)
    await m.waitFor(() => off() >= 14, 9500); clearInterval(wall)
    check('wither beaten, no way through behind us: out another way before it blows up', off() >= 14, `${off().toFixed(1)} off after ${Date.now() - t0} ms`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // alone, its first half, on ground with a step up or down every few blocks: while its four skulls come, across its line at a run
    // (live 2026-12-28: at a run none of 66 skulls came near, standing 1 in 2)
    const steps = (x, z) => Array.from({ length: 1 + (Math.floor(((z % 8) + 8) % 8 / 4)) }, (_, i) => ({ y: 63 + i, name: 'grass_block' }))
    removeAll(); await m.sendTerrain(-3, -5, 4, 5, steps); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 1.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', 24.5, 1.5, { hp: 1000, y: 71 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.wait(3000); const z0 = m.botState().me.pos.z; let sk = 99950; let up = 0; let air = 0; const t0 = Date.now()
    const watch = setInterval(() => { const y = m.botState().me.pos.y - 1.62; up = Math.max(up, y); if (y < 63.9) air++ }, 50)
    for (let i = 0; i < 4; i++) { sk++; m.client.emit('add_entity', { runtime_id: BigInt(sk), unique_id: -BigInt(sk), entity_type: 'minecraft:wither_skull', position: { x: 24.5, y: 74, z: 1.5 }, velocity: { x: 0, y: 1, z: 0 }, metadata: [] }); if (i < 3) await m.wait(500) }
    const moved = Math.abs(m.botState().me.pos.z - z0); const secs = (Date.now() - t0) / 1000; clearInterval(watch)
    check('alone, four skulls coming, steps in the ground: across at a run, over the steps', moved >= secs * 3.5 && up >= 64.9 && !air, `${moved.toFixed(1)} blocks in ${secs.toFixed(1)} s, up to y ${up.toFixed(1)}, under the ground ${air} times`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // alone with a wither, a creeper comes at us: beaten where we stand, no running from it (live 2026-12-29, at night: 8 s of running
    // from one, withered 16 → 9 with no milk, then dead by it); in poor health: away from it as ever
    for (const hp of [20, 9]) {
      removeAll(); await m.sendTerrain(-4, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
      m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
      inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); wearDiamond(true); await ask('!combat on'); await m.wait(300)
      const w = addMob('wither', 26.5, 0.5, { hp: 1000, y: 70 })
      m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n }); await m.wait(1500)
      m.botState().me.health = hp
      const p0 = { ...m.botState().me.pos }; const c = addMob('creeper', p0.x, p0.z + 7, { hp: 3 }); let ran = 0
      const come = walkAtUs(c, () => { const me = m.botState().me.pos; ran = Math.max(ran, Math.hypot(me.x - p0.x, me.z - p0.z)) })
      if (hp === 20) await m.waitFor(() => !mobs.has(c), 8000); else await m.wait(4000)
      clearInterval(come)
      if (hp === 20) check('alone with a wither, a creeper comes: beaten with the sword, no running', !mobs.has(c) && ran < 4, `hits ${hits.get(c)}, went ${ran.toFixed(1)}`)
      else check('… at 9 health: away from it', ran >= 6, `went ${ran.toFixed(1)}, hits ${hits.get(c)}`)
    }
    m.botState().me.health = 20; wearDiamond(false); removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // no wither: on the way somewhere in diamond armour, a creeper on us: beaten, then on to where we were going (asked for
    // 2026-12-29); without the armour its blast could finish us: away from it
    for (const armour of [true, false]) {
      removeAll(); m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
      inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); wearDiamond(armour); await ask('!combat on'); await m.wait(300)
      m.say('Eking The God', '!goto 30 64 0'); await m.waitFor(() => m.botState().me.pos.x > 4, 5000)
      const me0 = m.botState().me.pos; const n = m.chats().length; const c = addMob('creeper', me0.x + 7, me0.z, { hp: 3 }); let fled = false; const come = walkAtUs(c)
      const watch = setInterval(() => { fled = fled || !!m.botState().flee }, 50)
      if (armour) await m.waitFor(() => !mobs.has(c), 6000); else await m.waitFor(() => fled, 6000)
      clearInterval(watch); clearInterval(come)
      if (armour) {
        check('walking in diamond armour, a creeper ahead: beaten first, no running', !mobs.has(c) && !fled, `hits ${hits.get(c)}, fled ${fled}`)
        await m.waitFor(() => m.chats().slice(n).some(x => x.startsWith('도착했어요')), 15000)
        check('… then on to where we were going', m.chats().slice(n).some(x => x.startsWith('도착했어요')), m.chats().slice(n).join(' | '))
      } else check('… no armour on: away from it', fled && !hits.get(c), `fled ${fled}, hits ${hits.get(c)}`)
      m.say('Eking The God', '!stop'); await m.wait(200)
    }
    removeAll(); await ask('!combat off'); await m.wait(300)
  }
  { // its first half and right by us, 9 off: away to 20 at a run (its skulls wither us ten times as often there as at 20+, live 2026-12-27)
    removeAll(); await m.sendTerrain(-4, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); shots.length = 0
    const w = addMob('wither', 9.5, 0.5, { hp: 1000, y: 70 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    const off = () => Math.hypot(m.botState().me.pos.x - 9.5, m.botState().me.pos.z - 0.5); const t0 = Date.now()
    await m.waitFor(() => off() >= 19.5, 8000); const took = Date.now() - t0; const d = off()
    await m.waitFor(() => shots.length > 0, 8000)
    check('wither 9 blocks off in its first half: runs to 20, then shoots', d >= 19.5 && took < 5000 && shots.length > 0, `${d.toFixed(1)} off after ${took} ms, shots ${shots.length}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // down in a bowl 20 across, walls all round: nothing 24–30 off sees it, the rim of the bowl does (live 2026-12-27: a mountain, 10 minutes without a shot)
    const bowl = (x, z) => { const d = Math.hypot(x - 20.5, z - 0.5); const h = d < 10 ? 63 : d < 20 ? 69 : 63; return Array.from({ length: h - 62 }, (_, i) => ({ y: 63 + i, name: 'grass_block' })) }
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, bowl); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 2.5, y: 71.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); shots.length = 0
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 65 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.waitFor(() => shots.length >= 1, 25000); const p = m.botState().me.pos
    check('wither down in a bowl, nowhere 24–30 off sees it: shoots from the rim', shots.length >= 1, `shots ${shots.length}, ${Math.hypot(p.x - 20.5, p.z - 0.5).toFixed(0)} off`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // two arrows short of half and it stays 17 off, coming after us: we shoot (outside its blast), not run from it for ever (live 2026-12-28: 2–3 minutes at 310)
    removeAll(); await m.sendTerrain(-4, -4, 4, 4, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300)
    let x = 17.5; let z = 0.5; const w = addMob('wither', x, z, { hp: 1000, y: 68 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    health(600); await m.wait(200); health(315); shots.length = 0
    const after = setInterval(() => { const p = m.botState().me.pos; const d = Math.hypot(p.x - x, p.z - z); if (d > 17) { x += (p.x - x) / d * 0.35; z += (p.z - z) / d * 0.35 } m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { x, y: 68, z }, rotation: { x: 0, y: 0, z: 0 } }) }, 50)
    await m.waitFor(() => shots.length >= 1, 15000); clearInterval(after)
    check('wither at 315, staying 17 off as it comes after us: shoots all the same', shots.length >= 1, `shots ${shots.length}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // some other walk of ours going nowhere while the wither's there: dropped after 5 s, and the bow (live 2026-12-27: 53 s on one spot)
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -5.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); const n0 = m.logs.length
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    global.__botKit.startGoto({ x: -30.5, z: 0.5 }, { silent: true, task: true, timeoutSec: 60 })
    const hold = setInterval(() => m.client.emit('move_player', { runtime_id: 1n, position: { x: -5.5, y: 65.62, z: 0.5 }, mode: 'teleport' }), 200) // (pulled back every time)
    const said = await m.waitFor(() => m.logs.slice(n0).some(l => l.includes('제자리라 그만두고')), 9000); clearInterval(hold); shots.length = 0
    await m.waitFor(() => shots.length >= 1, 8000)
    check('wither there, another walk stuck on the spot: dropped, the bow again', !!said && shots.length >= 1, `said ${!!said}, shots ${shots.length}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // a bamboo wood between: the arrows go through it (stems 3 pixels thick)
    const wood = (x, z) => [{ y: 63, name: 'grass_block' }, ...(x >= 8 && x <= 10 ? Array.from({ length: 14 }, (_, i) => ({ y: 64 + i, name: 'bamboo' })) : [])]
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, wood); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -5.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); shots.length = 0; const n0 = m.logs.length
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.waitFor(() => shots.length >= 1, 6000)
    check('wither behind bamboo: shot through it from where we stand', shots.length >= 1 && !m.logs.slice(n0).some(l => l.includes('가려서 안 보여요')), `shots ${shots.length}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // the same wood with a slit in it: the slit is the nearest spot with an open line, but two steps of the wither and it's hidden again — to the open side
    const wood = (x, z) => [{ y: 63, name: 'grass_block' }, ...(x >= 8 && x <= 10 && Math.abs(z) <= 12 && z !== 0 ? Array.from({ length: 14 }, (_, i) => ({ y: 64 + i, name: 'oak_leaves' })) : [])]
    removeAll(); await m.sendTerrain(-3, -3, 4, 3, wood); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -0.5, y: 65.62, z: 5.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300); const n0 = m.logs.length
    const w = addMob('wither', 20.5, 0.5, { hp: 1000, y: 68 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    const said = () => m.logs.slice(n0).find(l => l.includes('보이는 자리로 가요')); await m.waitFor(said, 15000)
    const q = (said() || '').match(/→ (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)/); const vz = q ? 0.5 + (Number(q[3]) - 0.5) * 10 / (20.5 - Number(q[1])) : 0 // (where its line crosses the wood)
    check('wither behind leaves with a slit: to the open side, not the slit', !!q && (Number(q[1]) > 11 || Math.abs(vz) > 12), said() || 'no spot')
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // below half, out of milk but apples left: on with the sword (live 2026-12-26: 40 of 49 bots that left the fight for
    // being "short" were short of milk alone, 13 of 20 apples in the bag); nearly out of apples: off it
    removeAll(); m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
    m.client.emit('add_player', { runtime_id: 99400n, unique_id: -99400n, username: 'Alex', position: { x: 20.5, y: 65.62, z: 20.5 } })
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[4] = { ...item('golden_apple'), count: 20 }; for (let i = 5; i < 9; i++) inv[i] = item('milk_bucket'); send()
    m.client.emit('mob_effect', { runtime_entity_id: 1n, event_id: 'add', effect_id: 22, amplifier: 0, particles: false, duration: 2400, tick: 0n, ambient: false }) // (an apple's extra on: no bracing first)
    await ask('!combat on'); await m.wait(300); const n0 = m.logs.length
    const w = addMob('wither', 16.5, 0.5, { hp: 1000, y: 64 })
    const health = v => m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    health(600); await m.wait(800); for (let i = 5; i < 8; i++) inv[i] = EMPTY; send(); await m.wait(200); health(250)
    await m.waitFor(() => (hits.get(w) || 0) >= 2, 15000)
    check('wither below half, out of milk, apples left: on with the sword', (hits.get(w) || 0) >= 2 && !m.logs.slice(n0).some(l => l.includes('남았어요: 멀리')), `hits ${hits.get(w) || 0}`)
    inv[4] = { ...inv[4], count: 3 }; send(); await m.waitFor(() => m.logs.slice(n0).some(l => l.includes('남았어요: 멀리')), 5000); await m.wait(4000)
    const p = m.botState().me.pos
    check('… nearly out of apples: off it', m.logs.slice(n0).some(l => l.includes('황금 사과 3개 남았어요')) && Math.hypot(p.x - 16.5, p.z - 0.5) > 14, `${Math.hypot(p.x - 16.5, p.z - 0.5).toFixed(0)} off`)
    m.client.emit('remove_entity', { entity_id_self: -99400n }); removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
  }
  { // at the edge of a cliff, a skull coming: the step aside goes in from the edge, not along it (live 2026-12-26: blown off
    // cliffs from full health, twice)
    const cliff = (x, z) => x < 1 ? [...Array.from({ length: 14 }, (_, i) => ({ y: 50 + i, name: 'stone' }))] : [{ y: 50, name: 'stone' }]
    await m.sendTerrain(-3, -3, 3, 3, cliff); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await ask('!combat on'); await m.wait(300)
    const w = addMob('wither', -0.5, 25.5, { hp: 1000, y: 70 }) // (far enough to stand still for)
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n }); await m.wait(700)
    const n0 = m.logs.length; const sk = String(nextMob++); const me = m.botState().me.pos
    m.client.emit('add_entity', { runtime_id: BigInt(sk), unique_id: -BigInt(sk), entity_type: 'minecraft:wither_skull', position: { x: me.x - 0.2, y: me.y - 0.8, z: me.z + 7 }, metadata: [] }); await m.wait(100)
    m.client.emit('move_entity', { runtime_entity_id: BigInt(sk), flags: 0, position: { x: me.x - 0.2, y: me.y - 0.8, z: me.z + 6 }, rotation: { x: 0, y: 0, z: 0 } }) // (passing on the west side: the way off its line is east, to the edge)
    let east = me.x; const t1 = Date.now(); while (Date.now() - t1 < 1500) { east = Math.max(east, m.botState().me.pos.x); await m.wait(30) }
    const p = m.botState().me.pos
    check('a skull at the edge of a cliff: the step never goes to the edge', m.logs.slice(n0).some(l => l.includes('해골을 피해요')) && east < me.x + 0.3, `x ${me.x.toFixed(1)} → ${p.x.toFixed(1)}, furthest east ${east.toFixed(1)}`)
    removeAll(); m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
    await m.sendTerrain(-3, -3, 3, 3, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
  }
  { // a wither seen far off (30 blocks); it goes out of sight: to where we last saw it
    removeAll(); m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); inv[1] = item('bow'); inv[2] = { ...item('arrow'), count: 64 }; send()
    await ask('!combat on'); await m.wait(300)
    const n0 = m.logs.length
    const w = addMob('wither', 30.5, 0.5, { hp: 1000, y: 70 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(w), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    shots.length = 0; await m.waitFor(() => shots.length >= 1, 8000)
    check('wither 30 blocks off: the bow from there', shots.length >= 1, `shots ${shots.length}, at x ${m.botState().me.pos.x.toFixed(1)}`)
    // flown off out of sight (live: 74 blocks in 10s): seen 70 off last, then gone
    mobs.get(w).pos = { x: m.botState().me.pos.x + 70, y: 75, z: 0.5 }; m.client.emit('move_entity', { runtime_entity_id: BigInt(w), flags: 0, position: { ...mobs.get(w).pos }, rotation: { x: 0, y: 0, z: 0 } }); await m.wait(400)
    removeAll()
    await m.waitFor(() => m.logs.slice(n0).some(l => l.includes('마지막으로 본 곳으로 가요')), 3000)
    check('… out of sight: off to where it was last seen', m.logs.slice(n0).some(l => l.includes('마지막으로 본 곳으로 가요')))
    m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
    check('… !stop: no more looking for it', !m.botState().witherHunt)
    // gone while close (killed): the fight's over — no searching, the fight's record dropped (live: a killed wither's
    // old record carried into the next fight)
    await ask('!combat on'); const n2 = m.logs.length
    const wk = addMob('wither', m.botState().me.pos.x + 30, 0.5, { hp: 1000, y: 70 })
    m.client.emit('update_attributes', { runtime_entity_id: BigInt(wk), attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 600, default: 600, modifiers: [] }], tick: 0n })
    await m.wait(1200); removeAll(); await m.wait(800)
    check('… killed 30 blocks off: fight over, no search', m.logs.slice(n2).some(l => l.includes('사라졌어요: 싸움 끝')) && !m.logs.slice(n2).some(l => l.includes('마지막으로 본 곳으로')) && !m.botState().witherFight && !m.botState().witherHunt)
    m.say('Eking The God', '!stop'); await ask('!combat off'); await m.wait(300)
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
