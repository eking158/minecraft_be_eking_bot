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
  const recipes = v.offers.map(o => ({ buyA: nbtItem(o.a, o.n), sell: nbtItem(o.sell, o.k), uses: tag('int', o.uses), maxUses: tag('int', o.max), tier: tag('int', 0), buyCountA: tag('int', o.n), buyCountB: tag('int', 0), netId: tag('int', o.netId) }))
  m.client.emit('update_trade', { window_id: 7, window_type: 'trading', size: 0, trade_tier: 1, villager_unique_id: -BigInt(id), entity_unique_id: -1n, display_name: `entity.villager.${v.prof === 'toolsmith' ? 'tool' : v.prof}`, new_trading_ui: true, economic_trades: true, offers: tag('compound', { Recipes: tag('list', tag('compound', recipes.map(r => r))) }) })
}
const opened = []; const requests = []
let openWith = null // (which villager the trade window is for)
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
    const consume = r.actions.find(a => a.type_id === 'consume')
    const place = r.actions.find(a => a.type_id === 'place')
    if (!craft || !consume || !place) continue
    const src = consume.source.slot; const dst = place.destination.slot
    let made
    if (craft.recipe_network_id === 77) made = { name: 'gold_ingot', count: 9 } // gold block → ingots
    else {
      const v = villagers.get(openWith); const o = v?.offers.find(x => x.netId === craft.recipe_network_id)
      if (!o || o.uses >= o.max || nameOf(inv[src]?.network_id) !== o.a || inv[src].count < o.n) { setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: 'error', request_id: r.request_id, containers: [] }] }), 20); continue }
      o.uses++; made = { name: o.sell, count: o.k }
    }
    inv[src] = inv[src].count - consume.count > 0 ? { ...inv[src], count: inv[src].count - consume.count } : EMPTY
    inv[dst] = inv[dst]?.network_id ? { ...inv[dst], count: inv[dst].count + made.count } : item(made.name, made.count)
    const slots = [{ slot: src, hotbar_slot: src, count: inv[src].count || 0, item_stack_id: inv[src].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }, { slot: dst, hotbar_slot: dst, count: inv[dst].count, item_stack_id: inv[dst].stack_id, custom_name: '', filtered_custom_name: '', durability_correction: 0 }]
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
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
