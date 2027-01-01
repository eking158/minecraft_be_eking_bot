// !mend: worn pickaxes with Mending out of the supply chests, to the farm, the lever up, zombified piglins hit with each
// pickaxe until it's whole, the lever down, the pickaxes back; by itself when a mine finds no good pickaxe; and when no
// experience comes. The fake server mends the held pickaxe on a kill, only while the lever is up. Run: node test/mend-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18319 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_pickaxe: 601, cobblestone: 602, bread: 603, diamond_sword: 604, iron_helmet: 605, iron_chestplate: 606, iron_leggings: 607, iron_boots: 608 }
const MAX = 1561
let stackId = 900
const item = (name, count = 1, { damage = 0, mending = false } = {}) => ({
  network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0,
  extra: damage || mending
    ? { has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value: { Damage: { type: 'int', value: damage }, ...(mending ? { ench: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'short', value: 26 }, lvl: { type: 'short', value: 1 } }] } } } : {}) } } }, can_place_on: [], can_destroy: [] }
    : { has_nbt: false, can_place_on: [], can_destroy: [] }
})
const isPick = it => it?.network_id === IDS.diamond_pickaxe
const mending = it => isPick(it) && !!it.extra.nbt?.nbt.value.ench
const damageOf = it => it.extra.nbt?.nbt.value.Damage?.value || 0
const worn = (damage = 1500) => item('diamond_pickaxe', 1, { damage, mending: true })
let inv = Array(36).fill(EMPTY); let box = Array(27).fill(EMPTY); const box2 = Array(27).fill(EMPTY); let second = false // (second: that chest is the open one)
const CHEST = { x: 4, y: 64, z: 0 }; const CHEST2 = { x: 4, y: 64, z: 3 }; const LEVER = { x: 10, y: 64, z: -1 }; const STAND = { x: 10, y: 64, z: 0 }
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
let leverOn = false; const flips = []; let xp = true; let hits = 0; let badHits = 0
let mobId = 500n
const addMob = () => { const id = mobId++; m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: 'minecraft:zombie_pigman', position: { x: 10.5, y: 64, z: 2.2 }, metadata: [] }) }
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position; const at = c => b.x === c.x && b.y === c.y && b.z === c.z
    if (at(CHEST2)) { second = true; setTimeout(() => { m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { ...CHEST2 }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: box2 }) }, 30) }
    if (at(CHEST)) second = false
    if (at(CHEST)) setTimeout(() => { m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: box }) }, 30)
    if (at(LEVER)) { leverOn = !leverOn; flips.push(leverOn); setTimeout(() => m.put(LEVER.x, LEVER.y, LEVER.z, 'lever', { open_bit: leverOn ? 1 : 0 }), 30) }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use_on_entity') {
    const d = p.transaction.transaction_data; const held = inv[d.hotbar_slot]
    hits++
    if (!leverOn || !mending(held)) badHits++
    m.client.emit('remove_entity', { entity_id_self: -BigInt(d.entity_runtime_id) }); setTimeout(addMob, 100)
    // as the real server does it: the wear of a hit is sent, what the experience mends is not (until it's asked for)
    if (mending(held)) {
      const put = damage => { const w = worn(damage); w.extra.nbt.nbt.value.ench = held.extra.nbt.nbt.value.ench; inv[d.hotbar_slot] = { ...w, stack_id: held.stack_id } }
      put(damageOf(held) + 2)
      m.client.emit('inventory_slot', { window_id: 'inventory', slot: d.hotbar_slot, container: { container_id: 'anvil_input' }, storage_item: EMPTY, item: inv[d.hotbar_slot] })
      if (xp) put(Math.max(0, damageOf(held) + 2 - 500))
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'inventory_mismatch') send()
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const done = []; let ok = true
      for (const a of r.actions) {
        const arr = side => (side.slot_type.container_id === 'container' ? (second ? box2 : box) : inv)
        const src = arr(a.source); const dst = arr(a.destination); const s = src[a.source.slot]; const d = dst[a.destination.slot]
        if (a.type_id !== 'place' || !s?.network_id || d?.network_id) { ok = false; break }
        dst[a.destination.slot] = { ...s, count: a.count, stack_id: stackId++ }; src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY
        done.push([a.source, src], [a.destination, dst])
      }
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? done.map(([side, arr]) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: arr[side.slot].count || 0, item_stack_id: arr[side.slot].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })) : [] }] }), 20)
    }
  }
})
const ask = async (cmd, words, ms = 4000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const logged = (since, w, ms) => m.waitFor(() => m.logs.slice(since).find(l => l.includes(w)), ms)
const picks = arr => arr.filter(isPick)
const atStand = () => Math.hypot(m.botState().me.pos.x - 10.5, m.botState().me.pos.z - 0.5) < 0.8

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-2, -2, 2, 2, (x, z) => [{ y: 62, name: 'dirt' }, { y: 63, name: 'grass_block' }, ...(x === CHEST.x && (z === CHEST.z || z === CHEST2.z) ? [{ y: 64, name: 'chest' }] : x === LEVER.x && z === LEVER.z ? [{ y: 64, name: 'lever', states: { open_bit: 0 } }] : [])])
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  for (let i = 0; i < 3; i++) addMob()
  inv[0] = item('diamond_sword'); inv[1] = item('bread', 20); send(); await m.wait(300)
  await ask('!chest add 보급 4 64 0', ['정했어요'])

  { // before there's a place, and a place with no lever
    let r = await ask('!mend', ['고칠 자리', '모아서']); check('!mend with no place set: says how', r.includes('!mend here'), r)
    r = await ask('!mend here', ['레버', '정했어요']); check('!mend here with no lever in reach: refused', r.includes('레버가 없어요'), r)
    r = await ask('!mend here 10 64 0', ['레버', '정했어요']); check('!mend here x y z: set, with the lever it will use', r.includes('정했어요') && r.includes('(10, 64, -1)'), r)
    await ask('!mine chest 보급', ['보급 상자'])
  }
  { // two worn ones with Mending, one worn without, one whole with it
    box[0] = worn(); box[1] = item('diamond_pickaxe', 1, { damage: 1500 }); box[2] = worn(1450); box[3] = worn(0)
    const n = m.logs.length; const r = await ask('!mend', ['모아서', '없어요']); check('!mend: off it goes', r.includes('보급 상자 1개'), r)
    await m.waitFor(() => hits > 0, 30000)
    check('… hits from the saved place, the lever up first', atStand() && leverOn && flips.length === 1, `${JSON.stringify(m.botState().me.pos)} flips ${flips}`)
    const st = await ask('!status', ['수선']); check('… !status shows how far it is', /곡괭이 수선 중 \(\d\/2개/.test(st), st)
    check('mended both and says so', !!await logged(n, '곡괭이 2개를 다 고쳤어요', 60000), m.logs.slice(n).filter(l => l.includes('수선')).slice(-4).join(' | '))
    check('… every hit with a Mending pickaxe in hand and the lever up', badHits === 0 && hits >= 6, `hits ${hits}, bad ${badHits}`)
    check('… the lever down again', !leverOn && flips.join() === 'true,false', flips.join())
    check('… all back in the chest, whole; the one without Mending untouched', picks(inv).length === 0 && box.filter(mending).length === 3 && box.filter(mending).every(it => damageOf(it) === 0) && picks(box).some(it => !mending(it) && damageOf(it) === 1500), `bag ${picks(inv).length}, chest ${picks(box).map(damageOf)}`)
  }
  { // worn ones out of two chests: each back into its own
    await ask('!chest add 둘째 4 64 3', ['정했어요']); await ask('!mine chest 보급 둘째', ['보급 상자'])
    const other = damage => { const it = worn(damage); it.extra.nbt.nbt.value.ench.value.value.push({ id: { type: 'short', value: 15 }, lvl: { type: 'short', value: 5 } }); return it }
    box = Array(27).fill(EMPTY); box[0] = worn(1450); box2[0] = other(1450); const n = m.logs.length; hits = 0
    await ask('!mend', ['모아서']); await logged(n, '곡괭이 2개를 다 고쳤어요', 60000)
    const ench = arr => picks(arr).map(it => it.extra.nbt.nbt.value.ench.value.value.length).join()
    check('two chests: each pickaxe back into the one it came out of', ench(box) === '1' && ench(box2) === '2' && !picks(inv).length, `1: ${ench(box)} / 2: ${ench(box2)} / bag ${ench(inv)}`)
    await ask('!mine chest 보급', ['보급 상자'])
  }
  { // !stop half way: the lever doesn't stay up
    box = Array(27).fill(EMPTY); box[0] = worn(); xp = false; const n = hits
    await ask('!mend', ['모아서']); await m.waitFor(() => hits > n + 1, 30000)
    await ask('!stop', ['멈췄어요']); await m.wait(300)
    check('!stop at the farm: the lever goes down, the pickaxe stays with the bot', !leverOn && picks(inv).length === 1 && !m.botState().chestTask, `lever ${leverOn}, bag ${picks(inv).length}`)
    const h = hits; await m.wait(1500); check('… and no more hitting', hits === h)
  }
  { // no experience comes: gives up, the lever down, the pickaxe back (the clock moved on instead of waiting 5 minutes)
    box = Array(27).fill(EMPTY); box[0] = worn(); inv = inv.map(it => (isPick(it) ? EMPTY : it)); send(); const n = m.logs.length; const h = hits
    await ask('!mend', ['모아서']); await m.waitFor(() => hits > h + 1, 30000)
    global.__botBrain.stack.at(-1).wonAt -= 5 * 60000
    check('nothing gained for 5 minutes: gives up', !!await logged(n, '내구도가 안 올라서', 5000))
    await m.waitFor(() => picks(box).length === 1, 30000)
    check('… the lever down and the pickaxe back in the chest', !leverOn && picks(box).length === 1 && picks(inv).length === 0, `lever ${leverOn}, chest ${picks(box).length}`)
    await m.waitFor(() => !global.__botBrain.stack.length, 5000)
  }
  { // the mine finds only worn pickaxes in its chest: mends them by itself, keeps one, puts the other back, carries on
    xp = true; box = Array(27).fill(EMPTY); box[0] = worn(); box[1] = worn()
    ;['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'].forEach((k, i) => { inv[9 + i] = item(k) }); inv[2] = item('cobblestone', 64); send(); await m.wait(300)
    await ask('!chest add 곡괭이통 4 64 0', ['정했어요']); await ask('!road chest 곡괭이통', ['보급 상자']) // (the same chest by another name, not one the mine takes from)
    const n = m.logs.length; const f = flips.length
    await ask('!mine 다이아 1 10 왼쪽 동 0 64 -20', ['모', '게요'])
    check('a mine with only worn pickaxes: goes to mend them by itself', !!await logged(n, '닳은 곡괭이 2개를 고치러 가요', 60000), m.logs.slice(n).slice(-6).join(' | '))
    check('… done', !!await logged(n, '곡괭이 2개를 다 고쳤어요', 60000), m.logs.slice(n).filter(l => /수선|보급/.test(l)).slice(-5).join(' | '))
    check('… one kept for the work, one in the chest, both whole, the lever down', picks(inv).length === 1 && picks(box).length === 1 && [...picks(inv), ...picks(box)].every(it => damageOf(it) === 0) && !leverOn && flips.length === f + 2, `bag ${picks(inv).map(damageOf)}, chest ${picks(box).map(damageOf)}`)
    check('… put back into the supply chest called pickaxe', m.logs.slice(n).some(l => l.includes("'곡괭이통' 상자 정리 끝 / 넣은 것")))
    await m.wait(1000)
    check('… and the mine goes on, asking for nothing', !!m.botState().road && m.botState().road.why !== 'mend' && !m.logs.slice(n).some(l => l.includes('필요한데')), `${m.botState().road?.why}`)
  }
  { // the diamond mine's own pickaxe down to 8%, or to 2%, and none in the chests, not even a worn one: that one is mended
    for (const damage of [1440, 1530]) {
      await ask('!mine cancel', ['지웠', '없어요']); await m.wait(300); xp = true
      box = Array(27).fill(EMPTY); inv = inv.map(it => (isPick(it) ? EMPTY : it)); inv[5] = worn(damage); send(); await m.wait(300)
      const n = m.logs.length; const f = flips.length; const left = Math.round((1 - damage / MAX) * 100)
      await ask('!mine 다이아 1 10 왼쪽 동 0 64 -20', ['게요'])
      check(`the diamond mine's only pickaxe at ${left}%: mended`, !!await logged(n, '곡괭이 1개를 다 고쳤어요', 60000), m.logs.slice(n).filter(l => /수선|보급|모으기/.test(l)).slice(-6).join(' | '))
      await m.wait(1000)
      check('… whole, in the bag, the lever down, and on with the mine', picks(inv).length === 1 && damageOf(picks(inv)[0]) === 0 && !leverOn && flips.length === f + 2 && global.__botData.mine.active && !m.logs.slice(n).some(l => /필요한데|멈췄어요/.test(l)), `bag ${picks(inv).map(damageOf)}, ${m.botState().road?.why}`)
    }
  }
  { // hits land but no experience comes (standing a little off): stops before the pickaxe breaks, and doesn't call it done
    await ask('!mine cancel', ['지웠', '없어요']); xp = false; const n = m.logs.length
    box = Array(27).fill(EMPTY); box[0] = worn(MAX - 29); inv = inv.map(it => (isPick(it) ? EMPTY : it)); send()
    await ask('!mend', ['모아서'])
    check('a pickaxe that only wears: given up before it breaks', !!await logged(n, '부러지기 전에', 30000) && !m.logs.slice(n).some(l => l.includes('다 고쳤어요')))
    await m.waitFor(() => !global.__botBrain.stack.length, 30000)
    check('… the lever down, the pickaxe whole enough and in the chest', !leverOn && picks(box).length === 1 && MAX - damageOf(picks(box)[0]) >= 20, `lever ${leverOn}, left ${picks(box).map(it => MAX - damageOf(it))}`)
  }
  { // !mine stop while its mending goes on: that ends too, the lever down
    await ask('!mine cancel', ['지웠', '없어요']); xp = false
    box = Array(27).fill(EMPTY); box[0] = worn(); inv = inv.map(it => (isPick(it) ? EMPTY : it)); send(); await m.wait(300)
    const h = hits; await ask('!mine 다이아 1 10 왼쪽 동 0 64 -20', ['게요']); await m.waitFor(() => hits > h + 1, 40000)
    await ask('!mine stop', ['멈']); await m.wait(500)
    check('!mine stop while mending: that stops too, the lever goes down', hits > h + 1 && !leverOn && !global.__botBrain.stack.some(j => j.name === '곡괭이 수선'), `lever ${leverOn}, ${global.__botBrain.stack.map(j => j.name)}`)
  }
  const failed = done()
  m.cleanup(); process.exit(failed ? 1 : 0)
})()
