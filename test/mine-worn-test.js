// !mine with a pickaxe nearly worn out (live, 2027-01-01): out of the diamond mine along the tunnels and stairs that are there, not
// by a new way dug with that very pickaxe; and at 5% or less it's swapped at the supply chest, the job doesn't stop in front of it.
// The tunnels are there from the start: stairs east down to y 9, a lane, across, and the lane back 14 north. Run: node test/mine-worn-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18331 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_pickaxe: 601, cobblestone: 602, bread: 603, diamond_sword: 604, iron_helmet: 605, iron_chestplate: 606, iron_leggings: 607, iron_boots: 608, shield: 609 }
const MAX = 1561; const FULL = 0; const LOW = 1440; const WORN = 1533 // damage: whole, 8% left, 2% left
let stackId = 900
const item = (name, count = 1, damage = 0) => ({
  network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0,
  extra: damage ? { has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value: { Damage: { type: 'int', value: damage } } } }, can_place_on: [], can_destroy: [] } : { has_nbt: false, can_place_on: [], can_destroy: [] }
})
const damages = arr => arr.filter(it => it.network_id === IDS.diamond_pickaxe).map(it => it.extra.nbt?.nbt.value.Damage?.value || 0).join()
let inv = Array(36).fill(EMPTY); let box = Array(27).fill(EMPTY)
const CHEST = { x: -3, y: 16, z: 2 }
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
let broken = []; let refuse = () => false
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position; if (refuse(a.position)) continue
      broken.push([x, y, z]); setTimeout(() => m.put(x, y, z, 'air'), 30)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) setTimeout(() => { m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: box }) }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      if (r.actions[0].type_id === 'drop') { // (the stone it throws away)
        const S = r.actions[0].source; inv[S.slot] = EMPTY
        setTimeout(() => { m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [{ slot_type: { container_id: S.slot_type.container_id }, slots: [{ slot: S.slot, hotbar_slot: S.slot, count: 0, item_stack_id: 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] }] }] }); send() }, 20)
        continue
      }
      const a = r.actions[0]; const arr = side => (side.slot_type.container_id === 'container' ? box : inv)
      const src = arr(a.source); const dst = arr(a.destination); const s = src[a.source.slot]; const d = dst[a.destination.slot]
      const ok = a.type_id === 'place' && !!s?.network_id && !d?.network_id
      if (ok) { dst[a.destination.slot] = { ...s, count: a.count, stack_id: stackId++ }; src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY }
      const info = (side, list) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: list[side.slot]?.count || 0, item_stack_id: list[side.slot]?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [info(a.source, src), info(a.destination, dst)] : [] }] }), 20)
    }
  }
})
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const to = async (x, y, z) => { m.client.emit('move_player', { runtime_id: 1n, position: { x: x + 0.5, y: y + 1.62, z: z + 0.5 }, mode: 'teleport' }); await m.wait(300) }
const pick = damage => { inv = inv.map(it => (it.network_id === IDS.diamond_pickaxe ? EMPTY : it)); if (damage != null) inv[0] = item('diamond_pickaxe', 1, damage); send() }
const said = (n, w) => m.logs.slice(n).find(l => l.includes(w))
const tail = n => m.logs.slice(n).filter(l => /모으기|move|brain/.test(l)).slice(-12).join('\n')

const END = 40 // the lanes' far end
const stairFloor = x => 16 - x
const open = (x, y, z) => (x >= 1 && x <= 7 && z >= 0 && z <= 1 && y >= stairFloor(x) && y <= stairFloor(x) + 3) ||
  (y >= 9 && y <= 13 && ((x >= 8 && x <= END && Math.abs(z) <= 2) || (x >= 8 && x <= END && Math.abs(z + 14) <= 2) || (x >= END - 4 && x <= END && z >= -16 && z <= 2)))
// the cells it walked: down the stairs, out along the first lane, across, back along the other one
const TRAIL = [...Array(8).keys()].map(x => [x, stairFloor(x), 0])
for (let x = 8; x <= END - 2; x++) TRAIL.push([x, 9, 0])
for (let z = -1; z >= -14; z--) TRAIL.push([END - 2, 9, z])
for (let x = END - 3; x >= 10; x--) TRAIL.push([x, 9, -14])

// the job, at work at the end of the lane back, with a pickaxe that worn
async function atWork (damage, trail) {
  await ask('!mine cancel', ['지웠', '없어요']); await to(0, 16, 0); pick(FULL); await m.wait(200)
  const n = m.logs.length; await ask('!mine 다이아 9 33 동 0 16 0 높이 9', ['모을게요'])
  await m.waitFor(() => said(n, '만들게요'), 10000)
  const s = m.botState(); global.__botKit.stopRoad(true)
  Object.assign(global.__botData.mine, { slope: 0, y: 9, axis: 'x', dir: -1, sx: END, sz: -14, lat: -14, len: 33, done: 29, lane: 3, laneLat: -14, laneDir: -1, linked: 3, back: -5, turn: false })
  await to(12, 9, -14); s.trail.set.clear(); if (trail) for (const c of TRAIL) s.trail.set.add(c.join())
  pick(damage); broken = []; await m.wait(200)
  const l = m.logs.length; await ask('!mine', ['이어서']); return l
}

;(async () => {
  await m.spawn(); await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); m.say('Eking The God', '!combat shield off'); await m.wait(200)
  await m.sendTerrain(-1, -2, 2, 1, (x, z) => {
    const col = []
    for (let y = 0; y <= 15; y++) if (!open(x, y, z)) col.push({ y, name: y === 15 ? 'grass_block' : 'stone' })
    if (x === CHEST.x && z === CHEST.z) col.push({ y: CHEST.y, name: 'chest' })
    return col
  })
  inv[1] = item('cobblestone', 64); inv[2] = item('bread', 20); inv[3] = item('diamond_sword')
  ;['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'].forEach((k, i) => { inv[9 + i] = item(k) })
  await to(0, 16, 0); send(); await m.wait(200)
  await ask('!chest add 보급 -3 16 2', ['정했어요']); await ask('!mine chest 보급', ['보급 상자:'])

  { // 8% left, the way round much longer than straight through, the bag full of stone; down to 2% by the time it's up
    box = Array(27).fill(EMPTY); box[0] = item('diamond_pickaxe')
    for (let i = 0; i < 35; i++) if (!inv[i].network_id && i) inv[i] = item('cobblestone', 64)
    const n = await atWork(LOW, true)
    check('a pickaxe with 8% left: off for another', !!await m.waitFor(() => said(n, '보급하러 가요'), 5000), tail(n))
    await m.waitFor(() => m.botState().me.pos.y > 17, 60000); const dug = broken.length
    check('… out by the tunnels and stairs that are there, without digging', m.botState().me.pos.y > 17 && !dug, `${dug} dug: ${broken.slice(0, 6).join(' / ')}\n${tail(n)}`)
    pick(WORN)
    check('… down to 2% on the way: swapped at the chest all the same', !!await m.waitFor(() => damages(inv) === '0' && damages(box) === String(WORN), 20000), `bag ${damages(inv)}, chest ${damages(box)}\n${tail(n)}`)
    check('… the stone it had too much of dropped first', !!said(n, '떨어뜨렸어요'))
    await m.wait(1500); check('… and on with the job', global.__botData.mine.active && !!m.botState().road && !said(n, '닳아서 멈췄'), tail(n))
  }
  { // no trail to go by, and the server refuses a block on the way to the foot of the stairs once: there again, not up from where it stands
    box = Array(27).fill(EMPTY); box[0] = item('diamond_pickaxe')
    let no = 0; refuse = c => c.z === -7 && no++ < 1
    const n = await atWork(LOW, false)
    await m.waitFor(() => m.botState().me.pos.y > 17, 90000); refuse = () => false
    const up = broken.filter(c => c[1] > 13)
    check('held up on the way to the stairs: still out by the stairs, no way of its own to the top', no >= 1 && m.botState().me.pos.y > 17 && !up.length, `${no} refused, ${broken.length} dug, above the tunnels: ${up.slice(0, 6).join(' / ')}\n${tail(n)}`)
  }
  { // told to go on in front of the chest with 2% left (live: stopped again at once)
    await ask('!mine stop', ['멈']); await to(0, 16, 0); pick(WORN); box = Array(27).fill(EMPTY); box[0] = item('diamond_pickaxe'); box[1] = item('shield'); await m.wait(200)
    const n = m.logs.length; await ask('!mine', ['이어서'])
    check('!mine at the chest with 2% left: takes the new one and goes on', !!await m.waitFor(() => damages(inv) === '0' && damages(box) === String(WORN), 15000) && !said(n, '멈췄어요'), `bag ${damages(inv)}, chest ${damages(box)}\n${tail(n)}`)
  }
  check('… and the shield that is there with it', !!await m.waitFor(() => inv.some(it => it.network_id === IDS.shield), 8000))
  { // a shield worn down to 2%: it goes on without (only a pickaxe is needed to dig)
    await ask('!mine stop', ['멈']); await to(0, 16, 0); pick(FULL); inv = inv.map(it => (it.network_id === IDS.shield ? item('shield', 1, 330) : it)); send(); await m.wait(200)
    const n = m.logs.length; await ask('!mine', ['이어서']); await m.wait(3000)
    check('a worn-out shield does not stop the mine', global.__botData.mine.active && !said(n, '멈췄어요'), tail(n))
  }
  { // handed a new one, the old one still in the bag
    await ask('!mine stop', ['멈']); await to(0, 16, 0); pick(WORN); inv[5] = item('diamond_pickaxe'); send(); await m.wait(200)
    const n = m.logs.length; await ask('!mine', ['이어서']); await m.wait(3000)
    check('a new one in the bag beside the worn one: goes on', global.__botData.mine.active && !said(n, '멈췄어요'), tail(n))
  }
  { // none in the chest either: it asks and waits there
    await ask('!mine stop', ['멈']); await to(0, 16, 0); inv[5] = EMPTY; pick(WORN); box = Array(27).fill(EMPTY); await m.wait(200)
    const c = m.chats().length; const n = m.logs.length; await ask('!mine', ['이어서'])
    const q = await m.waitFor(() => m.chats().slice(c).find(l => l.includes('필요한데')), 15000)
    check('none in the chest: asks for one and waits, the worn one put away', !!q && q.includes('곡괭이') && global.__botData.mine.active && damages(box) === String(WORN), `${q}\n${tail(n)}`)
  }
  { // no supply chest: it stops, as before
    await ask('!mine stop', ['멈']); await ask('!mine chest none', ['지웠어요']); await to(0, 16, 0); pick(WORN); await m.wait(200)
    const n = m.logs.length; await ask('!mine', ['이어서'])
    check('no supply chest: stops and says so', !!await m.waitFor(() => said(n, '도구가 거의 닳아서 멈췄어요'), 15000) && !global.__botData.mine.active, tail(n))
  }
  const failed = done()
  m.cleanup(); process.exit(failed ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
