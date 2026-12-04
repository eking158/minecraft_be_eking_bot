// Combat mode and hunting, against a fake server: mobs die after a few hits and drop an item, which the bot gets
// when it walks onto it. Run: node test/combat-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18099 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_sword: 701, stone_sword: 702, wooden_sword: 703, rotten_flesh: 704, beef: 705 }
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
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use_on_entity' && p.transaction.transaction_data.action_type === 'attack') {
    const id = String(p.transaction.transaction_data.entity_runtime_id)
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
  if (name === 'player_auth_input') { // walk onto a drop: picked up
    for (const d of [...drops]) {
      if (Math.hypot(p.position.x - d.x, p.position.z - d.z) < 1.2) {
        drops.splice(drops.indexOf(d), 1)
        m.client.emit('take_item_entity', { runtime_entity_id: d.id, target: 1n })
      }
    }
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
  { // hunting for food (combat mode off) with a stone sword: a wild cow yes; a named / baby / penned one no
    inv = Array(36).fill(EMPTY); inv[0] = item('stone_sword'); send(); await m.wait(200)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const named = addMob('cow', -6.5, 0.5, { metadata: [{ key: 'nametag', type: 'string', value: 'Bessie' }] })
    const baby = addMob('cow', 0.5, -6.5, { metadata: [{ key: 'flags', type: 'long', value: { baby: true } }] })
    await m.wait(3000)
    check('named and baby cows: left alone', !hits.get(named) && !hits.get(baby))
    const wild = addMob('cow', 6.5, 0.5, { drop: 'beef' })
    await m.waitFor(() => !mobs.has(wild), 15000)
    check('wild cow: hunted with the stone sword', !mobs.has(wild) && hits.get(wild) > 0)
    removeAll()
  }
  { // an animal in a pen (fence round it): left alone
    await m.sendTerrain(-2, -2, 2, 2, (x, z) => [{ y: 63, name: 'grass_block' }, ...((x === 4 || x === 10) && z >= -3 && z <= 3) || ((z === -3 || z === 3) && x >= 4 && x <= 10) ? [{ y: 64, name: 'oak_fence' }] : []])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const penned = addMob('pig', 7.5, 0.5)
    await m.wait(3000)
    check('pig in a fenced pen: left alone', !hits.get(penned))
    removeAll()
  }
  { // only a wooden sword: no hunting (stone or better)
    inv = Array(36).fill(EMPTY); inv[0] = item('wooden_sword'); send(); await m.wait(200)
    const cow = addMob('cow', 4.5, 0.5)
    await m.wait(3000)
    check('wooden sword only: no hunting', !hits.get(cow))
    const r = await ask('!combat')
    check('!combat: shows the state', r.includes('전투 모드 꺼짐') && r.includes('나무 검'), r)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
