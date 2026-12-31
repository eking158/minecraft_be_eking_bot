// Villager trading against a fake server: gold blocks crafted into ingots, the walk to the shop place, a farmer
// skipped (not a cleric), a cleric traded until its offers are used up or we run out. Run: node test/trade-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18141 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { rotten_flesh: 801, gold_block: 802, gold_ingot: 803, emerald: 804, wheat: 805, bread: 806, coal: 807, charcoal: 808, iron_axe: 809 }
const nameOf = id => Object.entries(IDS).find(([, v]) => v === id)?.[0]
let stackId = 500
const item = (name, count = 1) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const ask = async (cmd, ms = 2000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats()[n], ms)) || '' }

// villagers: id → { prof, offers: [{ a, n, sell, k, uses, max, netId }] }
const villagers = new Map(); let nextId = 950n
function addVillager (prof, x, z, offers, y = 64) {
  const id = nextId++
  villagers.set(String(id), { prof, offers, pos: { x, y, z } })
  m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: 'minecraft:villager_v2', position: { x, y, z }, metadata: [{ key: 'variant', type: 'int', value: { cleric: 7, toolsmith: 10 }[prof] ?? 1 }] })
  return String(id)
}
const tag = (t, value) => ({ type: t, value })
const nbtItem = (name, count) => tag('compound', { Name: tag('string', `minecraft:${name}`), Count: tag('byte', count) })
function sendTrade (id) {
  const v = villagers.get(id)
  const recipes = v.offers.map(o => ({ buyA: nbtItem(o.a, priceNow(o)), sell: nbtItem(o.sell, o.k), uses: tag('int', o.uses), maxUses: tag('int', o.max), tier: tag('int', 0), buyCountA: tag('int', o.n), buyCountB: tag('int', 0), demand: tag('int', o.demand || 0), priceMultiplierA: tag('float', 0.05), netId: tag('int', o.netId) }))
  m.client.emit('update_trade', { window_id: 7, window_type: 'trading', size: 0, trade_tier: 1, villager_unique_id: -BigInt(id), entity_unique_id: -1n, display_name: `entity.villager.${v.prof === 'toolsmith' ? 'tool' : v.prof}`, new_trading_ui: true, economic_trades: true, offers: tag('compound', { Recipes: tag('list', tag('compound', recipes.map(r => r))) }) })
}
const opened = []; const requests = []
let openWith = null // (which villager the trade window is for)
let paySlot = null // (what lies in the trade window's first slot)
const priceNow = o => o.n + Math.max(0, Math.floor(o.n * (o.demand || 0) * 0.05))
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use_on_entity' && p.transaction.transaction_data.action_type === 'interact') {
    const id = String(p.transaction.transaction_data.entity_runtime_id)
    if (!villagers.has(id)) return
    opened.push(id); openWith = id
    setTimeout(() => sendTrade(id), 50)
  }
  if (name !== 'item_stack_request') return
  for (const r of p.requests) {
    requests.push(r)
    const craft = r.actions.find(a => a.type_id === 'craft_recipe')
    const consumes = r.actions.filter(a => a.type_id === 'consume'); const consume = consumes[0]
    const place = r.actions.find(a => a.type_id === 'place')
    if (!craft && place && [place.source, place.destination].some(s => s.slot_type.container_id === 'trade2_ingredient1')) { // (a stack into the window's slot, or back)
      const into = place.destination.slot_type.container_id === 'trade2_ingredient1'; const i = (into ? place.source : place.destination).slot
      if (into) { paySlot = { ...inv[i], count: place.count, stack_id: stackId++ }; inv[i] = inv[i].count > place.count ? { ...inv[i], count: inv[i].count - place.count } : EMPTY } else { inv[i] = inv[i]?.network_id ? { ...inv[i], count: inv[i].count + place.count } : { ...paySlot }; paySlot = null }
      const at = (id, slot, it) => ({ slot_type: { container_id: id }, slots: [{ slot, hotbar_slot: slot, count: it?.count || 0, item_stack_id: it?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [at('inventory', i, inv[i]), at('trade2_ingredient1', 4, paySlot)] }] }), 20)
      continue
    }
    if (!craft || !consume || !place) continue
    const dst = place.destination.slot
    let made
    if (craft.recipe_network_id === 77) made = { name: 'gold_ingot', count: 9 } // gold block → ingots
    else {
      const v = villagers.get(openWith); const o = v?.offers.find(x => x.netId === craft.recipe_network_id)
      if (!o || o.refuse || consumes.reduce((n, a) => n + a.count, 0) !== priceNow(o) || o.uses >= o.max || consumes.some(a => nameOf(inv[a.source.slot]?.network_id) !== o.a || inv[a.source.slot].count < a.count)) { setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: 'error', request_id: r.request_id, containers: [] }] }), 20); continue }
      o.uses++; made = { name: o.sell, count: o.k }
    }
    for (const a of consumes) { const i = a.source.slot; inv[i] = inv[i].count - a.count > 0 ? { ...inv[i], count: inv[i].count - a.count } : EMPTY }
    inv[dst] = inv[dst]?.network_id ? { ...inv[dst], count: inv[dst].count + made.count } : item(made.name, made.count)
    const slots = [...consumes.map(a => a.source.slot).map(i => ({ slot: i, hotbar_slot: i, count: inv[i].count || 0, item_stack_id: inv[i].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 })), { slot: dst, hotbar_slot: dst, count: inv[dst].count, item_stack_id: inv[dst].stack_id, custom_name: '', filtered_custom_name: '', durability_correction: 0 }]
    setTimeout(() => {
      m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [{ slot_type: { container_id: 'inventory' }, slots }] }] })
      if (craft.recipe_network_id !== 77) sendTrade(openWith) // (the offers again, uses up by one)
    }, 20)
  }
})

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }])
  inv[0] = item('rotten_flesh', 64); inv[1] = item('gold_block', 2); send(); await m.wait(300)
  // the gold block → ingots recipe (9 out)
  m.client.emit('crafting_data', { shaped_recipes: [], shapeless_recipes: [{ recipe_id: 'minecraft:gold_ingot_from_block', input: [], output: [{ network_id: IDS.gold_ingot, count: 9, metadata: 0, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }], uuid: '00000000-0000-0000-0000-000000000000', block: 'crafting_table', priority: 0, network_id: 77 }], multi_recipes: [], shulker_box_recipes: [], shapeless_chemistry_recipes: [], shaped_chemistry_recipes: [], smithing_transform_recipes: [], smithing_trim_recipes: [], potion_type_recipes: [], potion_container_recipes: [], material_reducers: [], clear_recipes: true })

  { // !trade look: says the nearest villager's trades
    const c = addVillager('cleric', 2.5, 0.5, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 301 }, { a: 'gold_ingot', n: 3, sell: 'emerald', k: 1, uses: 0, max: 12, netId: 302 }])
    const r = await ask('!trade look', 4000)
    check('!trade look: the cleric\'s offers', /cleric/.test(r) && r.includes('32') && opened.includes(c), r)
    m.client.emit('remove_entity', { entity_id_self: -BigInt(c) }); villagers.delete(c)
  }
  { // a round: no chests set (uses what we carry), the shop place 12 blocks off; a farmer on the way, a cleric beyond
    m.say('Eking The God', '!save shop 12 64 0'); await m.wait(300)
    const shop = await ask('!trade area shop 12 8')
    check('!trade area: set', shop.includes('shop'), shop)
    const farmer = addVillager('farmer', 9.5, 0.5, [{ a: 'wheat', n: 20, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 401 }])
    const cleric = addVillager('cleric', 14.5, 1.5, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 301 }, { a: 'gold_ingot', n: 3, sell: 'emerald', k: 1, uses: 10, max: 12, netId: 302 }])
    const n0 = m.chats().length
    m.say('Eking The God', '!trade now')
    await m.waitFor(() => m.chats().slice(n0).some(c => c.includes('주민 거래 끝') || c.includes('실패')), 60000)
    const end = m.chats().slice(n0).find(c => c.includes('주민 거래 끝') || c.includes('실패')) || ''
    const count = name => inv.reduce((a, it) => a + (nameOf(it?.network_id) === name ? it.count : 0), 0)
    check('gold blocks crafted into ingots (2 → 18)', requests.filter(r => r.actions.some(a => a.type_id === 'craft_recipe' && a.recipe_network_id === 77)).length >= 2 && count('gold_block') === 0, `blocks ${count('gold_block')}, ingots ${count('gold_ingot')}`)
    check('the farmer skipped without even opening it', !opened.includes(farmer) && !requests.some(r => r.actions.some(a => a.recipe_network_id === 401)))
    check('the cleric: 2 flesh trades + 2 gold trades (its last 2 uses) → 4 emeralds', count('emerald') === 4 && count('rotten_flesh') === 0 && count('gold_ingot') === 12, `emeralds ${count('emerald')}, flesh ${count('rotten_flesh')}, ingots ${count('gold_ingot')}`)
    check('… and says how it went', end.includes('에메랄드 4개') && end.includes('성직자 1명'), end)
    check('… walked to the shop', Math.hypot(m.botState().me.pos.x - 12, m.botState().me.pos.z - 0) < 7, `at ${m.botState().me.pos.x.toFixed(1)}`)
    void cleric
  }
  { // two emerald chests, the first one gone from its spot: on to the second (the 4 emeralds of the round before in hand)
    m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }]) // (a world, so chests can be saved)
    await ask('!chest add 함1 6 64 0'); await ask('!chest add 함2 6 64 4')
    const r = await ask('!trade to 함1 함2'); check('!trade to: several', r.includes("'함1', '함2'"), r)
    const went = []; const eye = setInterval(() => { const n = m.botState().chestTask?.name; if (n && went.at(-1) !== n) went.push(n) }, 10)
    const n0 = m.chats().length; m.say('Eking The God', '!trade now')
    await m.waitFor(() => m.chats().slice(n0).some(c => c.includes('주민 거래 끝') || c.includes('실패')), 50000); clearInterval(eye)
    check('emeralds: each chest in turn while some are left', went.join() === '함1,함2', went.join())
  }
  { // the form on the bot's tab
    const save = trade => fetch('http://127.0.0.1:18141/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trade }) }).then(async r => ({ code: r.status, ...await r.json() }))
    await ask('!save 새 상점 20 64 0'); await ask('!save shop 12 64 0')
    let r = await save({ area: '새 상점', radius: 30, height: 10, times: [9000, 1000], deals: [{ prof: 'farmer', give: 'wheat', get: 'emerald', count: 40 }] }); const t = r.settings?.trade
    check('trade form: saved, a place with a space in its name too', r.code === 200 && t.area === '새 상점' && t.radius === 30 && t.height === 10 && t.times.join() === '1000,9000' && t.deals.length === 1 && t.deals[0].count === 40 && t.flesh === undefined && t.enabled === false, JSON.stringify(r))
    const bad = []; for (const x of [{ area: '없는 곳' }, { radius: 3 }, { deals: [{ prof: 'king', give: 'wheat', get: 'emerald', count: 1 }] }, { deals: [{ prof: 'farmer', give: '없는것', get: 'emerald', count: 1 }] }, { deals: [{ prof: 'farmer', give: 'wheat', get: 'emerald', count: 0 }] }, { times: [] }, { times: [24000] }, { times: ['a'] }, { area: 'shop', height: 999 }]) bad.push(await save(x))
    r = await save({ area: 'shop' })
    check('… anything else: refused, nothing changed', bad.every(x => x.code === 400 && x.error) && r.settings.trade.radius === 30 && r.settings.trade.times.length === 2 && r.settings.trade.area === 'shop' && r.settings.trade.deals[0].give === 'wheat', bad.map(x => x.error).join(' / '))
  }
  { // the settings
    const r = await ask('!trade times 2000 8000')
    check('!trade times', r.includes('2000, 8000'), r)
    const s = await ask('!trade')
    check('!trade: status', s.includes('주민 거래 꺼짐') && s.includes("'shop'"), s)
  }
  { // a list of trades with two professions, paid with what the first one gave; no more than the count; a tool of its own kept
    for (const id of [...villagers.keys()]) { m.client.emit('remove_entity', { entity_id_self: -BigInt(id) }); villagers.delete(id) }
    await ask('!trade del 1'); await ask('!trade add 농부 밀 에메랄드 40'); await ask('!trade add 도구대장장이 에메랄드 iron_axe 1')
    const twice = await ask('!trade add 농부 밀 에메랄드 45'); const s = await ask('!trade')
    check('!trade add: Korean names, the same one again changes its count', twice.includes('바꿈') && s.includes('1) 농부: 밀 45개 → 에메랄드 [재료 상자: 없음], 2) 도구 대장장이: 에메랄드 1개 → 철 도끼') && !s.includes('3)'), s)
    check('… an item or a profession that is not there: refused', (await ask('!trade add 농부 없는것 에메랄드')).includes('아이템이 없어요') && (await ask('!trade add 임금님 밀 에메랄드')).includes('직업을 몰라요'))
    const farmer = addVillager('farmer', 14.5, 1.5, [{ a: 'wheat', n: 20, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 601 }, { a: 'emerald', n: 1, sell: 'bread', k: 6, uses: 0, max: 16, netId: 602 }])
    const smith = addVillager('toolsmith', 11.5, 1.5, [{ a: 'coal', n: 15, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 611 }, { a: 'emerald', n: 1, sell: 'iron_axe', k: 1, uses: 0, max: 3, netId: 612 }])
    const cleric = addVillager('cleric', 12.5, 1.5, [])
    inv = Array(36).fill(EMPTY); inv[0] = item('wheat', 64); inv[1] = item('iron_axe'); inv[2] = item('coal', 64); send(); opened.length = 0; await m.wait(200)
    let job = null; const eye = setInterval(() => { job = m.botState().chestTask?.c || job }, 10)
    const n0 = m.chats().length; m.say('Eking The God', '!trade now')
    const end = await m.waitFor(() => m.chats().slice(n0).find(c => c.includes('주민 거래 끝') || c.includes('실패')), 60000); clearInterval(eye)
    const count = name => inv.reduce((a, it) => a + (nameOf(it?.network_id) === name ? it.count : 0), 0)
    check('two professions: the farmer first (no emerald yet for the smith), the cleric never opened', opened.join() === [farmer, smith].join() && !opened.includes(cleric), opened.join())
    check('… 45 wheat at most (2 × 20), 1 emerald spent, nothing off the list', count('wheat') === 24 && count('emerald') === 1 && count('iron_axe') === 2 && count('coal') === 64 && count('bread') === 0, `${end} / wheat ${count('wheat')} emerald ${count('emerald')} axe ${count('iron_axe')}`)
    check('… says both', !!end && end.includes('농부 1명·도구 대장장이 1명') && end.includes('에메랄드 2개') && end.includes('철 도끼 1개'), `${end}`)
    check("… into the chest: emeralds and the axe it bought, not its own", !!job?.exact && job.put.join() === 'emerald' && job.putSlots.length === 1 && job.putSlots[0] !== 1, JSON.stringify(job))
    { // one trade of the list by itself: only its profession, only its goods; a number that isn't there: refused
      const no = await ask('!trade now 3'); check('!trade now 3 of 2: refused, nothing started', no.includes('3번 거래가 없어요') && !m.botState().tradeRun, no)
      inv = Array(36).fill(EMPTY); inv[0] = item('wheat', 64); inv[1] = item('emerald', 5); send(); opened.length = 0; await m.wait(200)
      const n1 = m.chats().length; m.say('Eking The God', '!trade now 2')
      const end1 = await m.waitFor(() => m.chats().slice(n1).find(c => c.includes('주민 거래 끝') || c.includes('실패')), 60000)
      check('!trade now 2: the smith only, the wheat kept', opened.join() === String(smith) && count('wheat') === 64 && count('iron_axe') === 1 && count('emerald') === 4, `${end1} / ${opened.join()}`)
      check('… the list itself unchanged', (await ask('!trade')).includes('2) 도구 대장장이'))
    }
    // as much as the bag holds: 36 slots, 2 taken (one of them 10 rotten flesh), 1 for emeralds, 1 to spare, 5 for the 320 wheat → 27 more
    // stacks of flesh; with gold blocks as well: 13 each, and 13 slots of ingots are 92 blocks
    await ask('!trade del 2'); await ask('!trade add 농부 밀 에메랄드 320'); await ask('!trade add 성직자 썩은살점 에메랄드 가득'); await ask('!trade from 1 함1'); await ask('!trade from 2 함1')
    const takes = async () => {
      inv = Array(36).fill(EMPTY); inv[0] = item('iron_axe'); inv[1] = item('rotten_flesh', 10); send(); await m.wait(200)
      m.say('Eking The God', '!trade now'); const c = await m.waitFor(() => m.botState().chestTask?.c, 5000); m.say('Eking The God', '!stop'); await m.waitFor(() => !m.botState().tradeRun, 3000); return JSON.stringify(c?.take)
    }
    const one = await takes(); await ask('!trade add 성직자 금블록 에메랄드 가득'); const none = await takes(); await ask('!trade from 3 함1'); const two = await takes()
    check('as much as the bag holds: room left for what it gets and the other trades', one === JSON.stringify({ wheat: 320, rotten_flesh: 28 * 64 }) && none === one && two === JSON.stringify({ wheat: 320, rotten_flesh: 14 * 64, gold_block: 92 }), `${one} ${two}`)
    await ask('!trade del 3'); await ask('!trade del 1')
    // each trade from its own chests; a renamed one is followed
    await ask('!trade add 농부 밀 에메랄드 40'); const set = await ask('!trade from 2 함2'); await ask('!trade add 농부 밀 에메랄드 50')
    const web = body => fetch('http://127.0.0.1:18141/api/chests', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
    const ren = await web({ action: 'rename', name: '함2', newName: '밀 상자' })
    inv = Array(36).fill(EMPTY); send(); await m.wait(200); const went = []; const eye2 = setInterval(() => { const T = m.botState().chestTask; if (T && went.at(-1)?.[0] !== T.name) went.push([T.name, Object.keys(T.c.take).join()]) }, 10)
    const n1 = m.chats().length; m.say('Eking The God', '!trade now'); await m.waitFor(() => m.chats().slice(n1).some(c => c.includes('주민 거래 끝')), 40000); clearInterval(eye2)
    check('own chests: each trade from its own; a renamed chest followed, a new count keeps it', set.includes("'함2'") && went.slice(0, 2).join(' / ') === '함1,rotten_flesh / 밀 상자,wheat', `${set} / ${went.join(' / ')} / ${JSON.stringify(ren)}`)
    check('… one that is not there: refused', (await ask('!trade from 2 없는함')).includes('상자가 없어요') && (await ask('!trade from 2')).includes('가진 것으로만'))
    { const T = global.__botData.settings.trade; for (const D of T.deals) delete D.from; await web({ action: 'job', job: 'tradeFrom', name: '함1', on: true }); const s = await ask('!trade'); check("… the old common list becomes every trade's own", T.deals.every(D => D.from.join() === '함1') && s.split('재료 상자: 함1').length === 3, s) }
    await ask('!trade del 2')
  }
  { // a trading hall (live 2026-12-30): the cleric shut in a stall behind its counter, an open passage beside it that ends
    // 2 blocks from it with a wall between, other professions nearer: to the front of the stall, nobody else opened
    for (let x = 9; x <= 17; x++) for (let z = -12; z <= -8; z++) for (let y = 64; y <= 66; y++) if (!(x === 12 && z >= -11 && y < 66) && !(x === 14 && z >= -11 && z <= -9 && y < 66) && !(x === 14 && z === -8 && y === 65)) m.put(x, y, z, x === 14 && z === -8 && y === 64 ? 'brewing_stand' : 'stone')
    for (const id of villagers.keys()) m.client.emit('remove_entity', { entity_id_self: -BigInt(id) })
    const near = [addVillager('librarian', 12.5, -3.5, []), addVillager('farmer', 15.5, -5.5, [])]
    const cleric = addVillager('cleric', 14.5, -8.7, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 501 }])
    inv = Array(36).fill(EMPTY); inv[0] = item('rotten_flesh', 64); send(); opened.length = 0
    const t0 = Date.now(); m.say('Eking The God', '!trade now'); await m.waitFor(() => opened.includes(cleric), 40000); const me = m.botState().me.pos
    check('a cleric behind its counter: from in front of it, not from the passage beside it', opened[0] === cleric && me.z > -7, `${((Date.now() - t0) / 1000).toFixed(1)}초, at ${me.x.toFixed(1)}, ${me.z.toFixed(1)}`)
    check('… and none of the others opened', !near.some(id => opened.includes(id)), opened.join())
    m.say('Eking The God', '!stop'); await m.wait(300)
    // at night, in its bed at the back: waited for, then traded with once it's up
    const place = (id, y, z) => { m.client.emit('remove_entity', { entity_id_self: -BigInt(id) }); const v = villagers.get(id); villagers.delete(id); return addVillager(v.prof, 14.5, z, v.offers, y) }
    m.put(14, 64, -11, 'bed'); m.put(14, 64, -10, 'bed'); m.client.emit('set_time', { time: 14000 }); const asleep = place(cleric, 64.6, -9.9); opened.length = 0
    const said = await ask('!trade now', 1000) && await m.waitFor(() => m.chats().find(c => c.includes('자고 있어요')), 15000); await m.wait(1500)
    check('all asleep: says so and waits', !!said && !!m.botState().tradeRun && !opened.length && m.botState().tradeRun.skip.size === 0, `${said}`)
    m.client.emit('set_time', { time: 24500 }); const up = place(asleep, 64, -8.7)
    check('… up in the morning: traded with', !!await m.waitFor(() => opened.includes(up), 15000), opened.join())
    m.say('Eking The God', '!stop'); await m.wait(300)
    // off to bed while we're on our way: given up at once, not walked at
    m.say('Eking The God', '!goto 14 64 6'); await m.waitFor(() => m.botState().me.pos.z > 5, 15000); opened.length = 0; const n2 = m.chats().length
    m.say('Eking The God', '!trade now'); await m.waitFor(() => m.botState().tradeRun?.target === up, 15000); const was = m.chats().slice(n2).some(c => c.includes('자고 있어요'))
    m.client.emit('remove_entity', { entity_id_self: -BigInt(up) }); m.client.emit('add_entity', { runtime_id: BigInt(up), unique_id: -BigInt(up), entity_type: 'minecraft:villager_v2', position: { x: 14.5, y: 64.6, z: -9.9 }, metadata: [{ key: 'variant', type: 'int', value: 7 }] })
    check('… to bed on our way: given up at once', !was && !!await m.waitFor(() => m.chats().slice(n2).some(c => c.includes('자고 있어요')), 2000) && !opened.length)
    m.say('Eking The God', '!stop'); await m.wait(300)
  }
  { // stalls side by side, walked along: right up to the front of the next one, its side wall hides it from a block short
    // (live 2026-12-30: 31 of 36 clerics "not reached" from there)
    for (const id of villagers.keys()) m.client.emit('remove_entity', { entity_id_self: -BigInt(id) })
    villagers.clear(); m.client.emit('set_time', { time: 27000 })
    for (const z of [-11, -10, -9]) for (const y of [64, 65]) m.put(16, y, z, 'air')
    m.put(16, 64, -8, 'brewing_stand'); m.put(16, 65, -8, 'air')
    m.say('Eking The God', '!goto 9 64 -7'); await m.waitFor(() => Math.hypot(m.botState().me.pos.x - 9.5, m.botState().me.pos.z + 6.5) < 1.01, 15000)
    const next = addVillager('cleric', 16.5, -8.9, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 502 }])
    inv = Array(36).fill(EMPTY); inv[0] = item('rotten_flesh', 64); send(); opened.length = 0
    m.say('Eking The God', '!trade now'); await m.waitFor(() => opened.includes(next), 15000)
    check('the next stall along: opened from right in front of it', opened.includes(next), `at ${m.botState().me.pos.x.toFixed(1)}, ${m.botState().me.pos.z.toFixed(1)}`)
    m.say('Eking The God', '!stop'); await m.wait(300)
  }
  { // what stalled bot_1 in the real shop (live 2026-12-31)
    for (const id of villagers.keys()) m.client.emit('remove_entity', { entity_id_self: -BigInt(id) })
    villagers.clear(); const count = name => inv.reduce((a, it) => a + (nameOf(it?.network_id) === name ? it.count : 0), 0)
    const run = async (cmd = '!trade now') => { const n = m.chats().length; m.say('Eking The God', cmd); return await m.waitFor(() => m.chats().slice(n).find(c => c.includes('주민 거래 끝') || c.includes('칸이 없') || c.includes('실패')), 40000) || '' }
    await ask('!save shop -12 64 0')
    { // a place saved in whole numbers, stopped 1.004 from it at the end of the path: there
      const me = m.botState().me; me.pos = { ...me.pos, x: 5.71, z: 5.71 }; const n = m.chats().length
      m.say('Eking The God', '!goto 5 64 5'); check('a hair over 1 block from it at the end of the path: arrived', !!await m.waitFor(() => m.chats().slice(n).some(c => c.includes('도착했어요')), 4000), JSON.stringify(m.botState().me.pos))
      m.say('Eking The God', '!stop'); await m.wait(300)
    }
    const T = global.__botData.settings.trade
    { // on our way somewhere: a round asked for takes over; the automatic one waits
      inv = Array(36).fill(EMPTY); inv[0] = item('rotten_flesh', 64); send(); T.deals[0].from = []; await m.wait(200)
      m.say('Eking The God', '!goto 5 64 30'); await m.waitFor(() => global.__botKit.gotoTarget, 3000)
      T.enabled = true; T.times = [3000]; m.client.emit('set_time', { time: 51100 }); await m.wait(2500)
      check('the automatic round: not while we are on our way somewhere', !m.botState().tradeRun && global.__botKit.gotoTarget?.z === 30, JSON.stringify(global.__botKit.gotoTarget))
      T.enabled = false; m.say('Eking The God', '!trade now')
      check('a round asked for: off to the shop at once, the walk before it dropped', !!await m.waitFor(() => global.__botKit.gotoTarget?.trade, 2500), JSON.stringify(global.__botKit.gotoTarget))
      m.say('Eking The God', '!stop'); await m.wait(300)
    }
    { // the bag full of flesh, two half stacks: a trade empties one, that's where the emerald goes. No walk back to the chest first
      // (live 2026-12-31: 240 blocks away, and full itself)
      T.deals[0].from = ['함1']; inv = Array.from({ length: 36 }, (_, i) => item('rotten_flesh', i === 3 || i === 7 ? 32 : 64)); send(); await m.wait(200)
      const v = addVillager('cleric', -11.5, 1.5, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 3, netId: 700 }]); T.deals[0].count = 96
      let job = null; const eye = setInterval(() => { job = m.botState().chestTask?.c.putSlots?.length ? m.botState().chestTask.c : job }, 10); const end = await run(); clearInterval(eye); T.deals[0].count = 'max'
      check('a full bag with a half stack: traded on the spot, into the slot it empties', count('emerald') === 3 && count('rotten_flesh') === 34 * 64 - 32 && !job, `${end} / ${JSON.stringify(job)}`)
      m.client.emit('remove_entity', { entity_id_self: -BigInt(v) }); villagers.delete(v)
    }
    { // … full stacks only: two of them back into its chest, none taken
      inv = Array.from({ length: 36 }, () => item('rotten_flesh', 64)); send(); await m.wait(200)
      m.say('Eking The God', '!trade now'); const c = await m.waitFor(() => m.botState().chestTask?.c, 5000); m.say('Eking The God', '!stop'); await m.wait(300)
      check('a full bag: two stacks back first, room for what it gets', c?.putSlots?.join() === '0,1' && !c.take.rotten_flesh, JSON.stringify(c))
      // … only one stack to trade with, the rest our own things: that one stays
      inv = Array.from({ length: 36 }, (_, i) => item(i === 5 ? 'rotten_flesh' : 'coal', 64)); send(); await m.wait(200)
      addVillager('cleric', -11.5, 1.5, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 701 }]); opened.length = 0
      const end = await run()
      check('… no room at all: says so at once, nobody opened, nothing lost', end.includes('칸이 없') && !opened.length && count('rotten_flesh') === 64, end)
    }
    T.deals[0].from = []
    { // the shop's place gone
      inv = Array(36).fill(EMPTY); send(); T.area = '없는 곳'; await m.wait(200); const n = m.chats().length; m.say('Eking The God', '!trade now')
      check('no such place: says so', !!await m.waitFor(() => m.chats().slice(n).some(c => c.includes('저장돼 있지 않아요')), 4000), m.chats().at(-1)); T.area = 'shop'
    }
    { // sold out and restocked: the price up with the demand (buyCountA stays the base: live 2026-12-31, 32 → 57)
      villagers.values().next().value.offers[0].demand = 5
      inv = Array(36).fill(EMPTY); inv[0] = item('rotten_flesh', 64); inv[1] = item('rotten_flesh', 64); send(); await m.wait(200)
      const end = await run(); check('a price raised by demand (32 → 40): paid', count('emerald') === 3 && count('rotten_flesh') === 8, `${end} / flesh ${count('rotten_flesh')}`)
    }
    { // only half stacks left (from the trades at 32): out of several at once
      inv = Array(36).fill(EMPTY); [32, 32, 7, 9].forEach((n, i) => { inv[i] = item('rotten_flesh', n) }); send(); await m.wait(200)
      const end = await run(); check('no stack holds the raised price: paid from several', count('emerald') === 2 && count('rotten_flesh') === 0, `${end} / flesh ${count('rotten_flesh')}`)
    }
    { // up to twice the base price, no more: that one is left for when it's down again
      const v = villagers.values().next().value; const o = { a: 'gold_ingot', n: 3, sell: 'emerald', k: 1, uses: 0, max: 12, netId: 702, demand: 25 }; v.offers.push(o); T.deals.push({ prof: 'cleric', give: 'gold_ingot', get: 'emerald', count: 64, from: [] })
      const go = async () => { inv = Array(36).fill(EMPTY); inv[0] = item('gold_ingot', 12); send(); await m.wait(200); return await run() }
      const twice = await go(); check('twice the base price (3 → 6): still traded', count('emerald') === 2 && !twice.includes('2배'), twice)
      o.demand = 30; const more = await go(); check('… more than that (7): kept, and says so', count('emerald') === 0 && count('gold_ingot') === 12 && more.includes('2배') && more.includes('1명'), more)
      o.demand = 0; const down = await go(); check('… down again: traded', count('emerald') === 4 && !down.includes('2배'), down)
      v.offers.pop(); T.deals.pop()
    }
    { // out of what we pay with: done there and then (live 2026-12-31: 9 flesh left, 30 more clerics opened for nothing)
      const first = villagers.values().next().value; const o = first.offers[0]; o.demand = 0; o.uses = 0; const x = first.pos.x
      const more = [1, 2].map(i => addVillager('cleric', x - 2 * i, 1.5, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 720 + i }, { a: 'gold_ingot', n: 3, sell: 'emerald', k: 1, uses: 0, max: 12, netId: 730 + i }]))
      const go = async (flesh, ingots = 0) => { inv = Array(36).fill(EMPTY); if (flesh) inv[0] = item('rotten_flesh', flesh); if (ingots) inv[1] = item('gold_ingot', ingots); send(); await m.wait(200); opened.length = 0; return run() }
      let end = await go(41); check('9 flesh left, a trade takes 32: the other clerics not visited', opened.length === 1 && count('emerald') === 1 && count('rotten_flesh') === 9, `${end} / opened ${opened.length}`)
      T.deals[0].count = 40; end = await go(64); T.deals[0].count = 'max'; check('… the same when only 8 are left of what it may give', opened.length === 1 && count('rotten_flesh') === 32, `${end} / opened ${opened.length}`)
      T.deals.push({ prof: 'cleric', give: 'gold_block', get: 'emerald', count: 'max', from: [] }); end = await go(9, 4); T.deals.pop()
      check('… another trade still has its goods: goes on, and ends when those are gone too', count('gold_ingot') === 1 && count('emerald') === 1 && opened.length <= 2, `${end} / opened ${opened.length} ingots ${count('gold_ingot')}`)
      m.client.emit('move_player', { runtime_id: 1n, position: { x: x + 20, y: 65.62, z: 1.5 }, mode: 'teleport' }); await m.wait(200)
      end = await go(9); check('… nothing to trade with from the start: not even walked to the shop', !!end && !opened.length && Math.abs(m.botState().me.pos.x - x - 20) < 1, `${end} / opened ${opened.length} at ${m.botState().me.pos.x.toFixed(1)}`)
      for (const id of more) { m.client.emit('remove_entity', { entity_id_self: -BigInt(id) }); villagers.delete(id) }
    }
    { // refused whatever the way: the flesh back where it was, no slot filled with half a stack
      const o = villagers.values().next().value.offers[0]; o.demand = 0; o.refuse = true
      inv = Array(36).fill(EMPTY); for (let i = 0; i < 34; i++) inv[i] = item('rotten_flesh', 64); send(); await m.wait(200); requests.length = 0
      const end = await run(); check('a refused trade: the cost back onto its own stack', requests.length >= 3 && inv.filter(it => it.network_id).length === 34 && count('rotten_flesh') === 34 * 64, `${end} / ${inv.filter(it => it.network_id).length} slots, ${requests.length} requests`)
    }
  }
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
