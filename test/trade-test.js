// Villager trading against a fake server: gold blocks crafted into ingots, the walk to the shop place, a farmer
// skipped (not a cleric), a cleric traded until its offers are used up or we run out. Run: node test/trade-test.js
// With TRADE_SCENE=craft (test/trade-craft-test.js, at the same time): what a deal is short of, crafted from the chests.
const { loadBot, tester } = require('./mock')
const CRAFT = process.env.TRADE_SCENE === 'craft'
const AUTO = process.env.TRADE_SCENE === 'stock-auto' // (test/trade-stock-auto-test.js: … by itself)
const STOCK = AUTO || process.env.TRADE_SCENE === 'stock' // (test/trade-stock-test.js: the supply chests filled up)
const m = loadBot({ port: CRAFT ? 18142 : AUTO ? 18360 : STOCK ? 18359 : 18141 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_pickaxe: 870, cobblestone: 871, iron_chestplate: 872, iron_leggings: 873, emerald_block: 880, diamond_helmet: 881, diamond_boots: 882, diamond_chestplate: 883, diamond_leggings: 884, rotten_flesh: 801, gold_block: 802, gold_ingot: 803, emerald: 804, wheat: 805, bread: 806, coal: 807, charcoal: 808, iron_axe: 809, iron_block: 810, iron_ingot: 811, oak_log: 812, oak_planks: 813, stick: 814, string: 815, white_wool: 816, red_wool: 817, white_dye: 818, bone: 819, bone_meal: 820, sugar_cane: 821, paper: 822, raw_iron: 823, hay_block: 824 }
const RECIPES = require('./trade-recipes.json') // (as the real server sent them: BDS 1.26.71, 2027-01-01)
if (STOCK) RECIPES.shaped.push({ ...RECIPES.shaped.concat(RECIPES.shapeless).find(r => r.recipe_id === 'minecraft:gold_ingot_from_block'), recipe_id: 'minecraft:emerald', input: [{ type: 'valid', descriptor_type: 'name', name: 'minecraft:emerald_block', metadata: 32767, count: 1 }], output: [{ name: 'minecraft:emerald', count: 9, metadata: 0 }], network_id: 9001 })
const recipeOf = id => [...RECIPES.shaped, ...RECIPES.shapeless].find(r => r.network_id === id)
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
  m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: 'minecraft:villager_v2', position: { x, y, z }, metadata: [{ key: 'variant', type: 'int', value: { cleric: 7, toolsmith: 10, shepherd: 3, fletcher: 4, cartographer: 6, armorer: 8 }[prof] ?? 1 }] })
  return String(id)
}
const tag = (t, value) => ({ type: t, value })
const nbtItem = (name, count) => tag('compound', { Name: tag('string', `minecraft:${name}`), Count: tag('byte', count) })
function sendTrade (id) {
  const v = villagers.get(id)
  const recipes = v.offers.map(o => ({ buyA: nbtItem(o.a, priceNow(o)), sell: nbtItem(o.sell, o.k), uses: tag('int', o.uses), maxUses: tag('int', o.max), tier: tag('int', 0), buyCountA: tag('int', o.n), buyCountB: tag('int', 0), demand: tag('int', o.demand || 0), priceMultiplierA: tag('float', 0.05), netId: tag('int', o.netId) }))
  m.client.emit('update_trade', { window_id: 7, window_type: 'trading', size: 0, trade_tier: 1, villager_unique_id: BigInt(id) * 2n - 1n /* (as the real server's comes out: not the mob's) */, entity_unique_id: -1n, display_name: `entity.villager.${v.prof === 'toolsmith' ? 'tool' : v.prof}`, new_trading_ui: true, economic_trades: true, offers: tag('compound', { Recipes: tag('list', tag('compound', recipes.map(r => r))) }) })
}
const opened = []; const requests = []
let openWith = null // (which villager the trade window is for)
let paySlot = null // (what lies in the trade window's first slot)
// crafting: the grid's cells by slot (28–31 our own, 32–40 a crafting table's), the chests by where they are
const grid = {}; const chests = new Map(); let box = null; let tableOpen = false; let refuseCraft = 0; let crafts = 0; const wrong = []
const slotOut = (slot, it) => ({ slot, hotbar_slot: slot, count: it?.count || 0, item_stack_id: it?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 })
const answer = (r, ok, sides = []) => setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? sides.map(([id, slot, arr]) => ({ slot_type: { container_id: id }, slots: [slotOut(slot, arr[slot])] })) : [] }] }), 10)
const arrOf = id => id === 'container' ? box : id === 'crafting_input' ? grid : inv
// does what lies in the grid make this recipe? (the cells in the corner it starts in, as the bot puts them)
function gridMakes (rec) {
  const at = Object.keys(grid).filter(k => grid[k]?.network_id).map(Number); const first = tableOpen ? 32 : 28; const wide = tableOpen ? 3 : 2
  const fits = (i, it) => i.descriptor_type === 'item_tag' ? /_planks$/.test(nameOf(it?.network_id)) : `minecraft:${nameOf(it?.network_id)}` === i.name.replace(/:0$/, '')
  if (at.length !== rec.input.length || at.some(k => k < first || k >= first + wide * wide)) return false
  if (rec.width) return rec.width <= wide && rec.height <= wide && rec.input.every((i, n) => fits(i, grid[first + Math.floor(n / rec.width) * wide + n % rec.width]))
  return rec.input.every(i => at.some(k => fits(i, grid[k])))
}
const priceNow = o => o.n + Math.max(0, Math.floor(o.n * (o.demand || 0) * 0.05))
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use_on_entity' && p.transaction.transaction_data.action_type === 'interact') {
    const id = String(p.transaction.transaction_data.entity_runtime_id)
    if (!villagers.has(id)) return
    opened.push(id); openWith = id
    setTimeout(() => sendTrade(id), 50)
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position; const c = chests.get(`${b.x},${b.y},${b.z}`)
    if (c === 'table') setTimeout(() => { tableOpen = true; m.client.emit('container_open', { window_id: 9, window_type: 'workbench', coordinates: { ...b }, runtime_entity_id: -1n }) }, 30)
    else if (c) setTimeout(() => { box = c; m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { ...b }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: box }) }, 30)
  }
  if (name === 'container_close' && p.window_type === 'workbench') { tableOpen = false; if (Object.values(grid).some(it => it?.network_id)) wrong.push('the table closed with things in its grid') }
  if (name !== 'item_stack_request') return
  for (const r of p.requests) {
    requests.push(r)
    { // one 'place' to or from a chest or the grid
      const a = r.actions[0]
      if (a.type_id === 'place' && r.actions.length === 1 && [a.source, a.destination].some(x => ['container', 'crafting_input'].includes(x.slot_type.container_id))) {
        const A = arrOf(a.source.slot_type.container_id); const B = arrOf(a.destination.slot_type.container_id); const from = A[a.source.slot]; const to = B[a.destination.slot]
        const ids = a.source.stack_id === (from?.stack_id || 0) && a.destination.stack_id === (to?.stack_id || 0)
        if (!ids) wrong.push(`stack ids: ${JSON.stringify(a)}`)
        if (!ids || !(from?.count >= a.count) || (to?.network_id && (to.network_id !== from.network_id || to.count + a.count > 64))) { answer(r, false); continue }
        B[a.destination.slot] = to?.network_id ? { ...to, count: to.count + a.count } : { ...from, count: a.count, stack_id: stackId++ }
        A[a.source.slot] = from.count > a.count ? { ...from, count: from.count - a.count } : EMPTY
        answer(r, true, [[a.source.slot_type.container_id, a.source.slot, A], [a.destination.slot_type.container_id, a.destination.slot, B]]); continue
      }
      const rec = a.type_id === 'craft_recipe' && recipeOf(a.recipe_network_id)
      if (rec) { // what's in the grid into one of our slots
        const eat = r.actions.filter(x => x.type_id === 'consume'); const put = r.actions.find(x => x.type_id === 'place'); const o = rec.output[0]; const out = o.name.replace('minecraft:', ''); const to = inv[put.destination.slot]
        const ok = gridMakes(rec) && eat.length === rec.input.length && eat.every(x => x.count === 1 && x.source.slot_type.container_id === 'crafting_input' && grid[x.source.slot]?.stack_id === x.source.stack_id) && put.count === o.count && put.destination.stack_id === (to?.stack_id || 0) && (!to?.network_id || (nameOf(to.network_id) === out && to.count + o.count <= 64))
        if (!ok) wrong.push(`craft ${rec.recipe_id}: ${JSON.stringify(r.actions)} / ${JSON.stringify(grid)}`)
        if (!ok || refuseCraft-- > 0) { answer(r, false); continue }
        crafts++; for (const x of eat) { const g = grid[x.source.slot]; grid[x.source.slot] = g.count > 1 ? { ...g, count: g.count - 1 } : EMPTY }
        inv[put.destination.slot] = to?.network_id ? { ...to, count: to.count + o.count } : item(out, o.count)
        answer(r, true, [...eat.map(x => ['crafting_input', x.source.slot, grid]), ['inventory', put.destination.slot, inv]]); continue
      }
    }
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
    {
      const v = villagers.get(openWith); const o = v?.offers.find(x => x.netId === craft.recipe_network_id)
      if (!o || o.refuse || consumes.reduce((n, a) => n + a.count, 0) !== priceNow(o) || o.uses >= o.max || consumes.some(a => nameOf(inv[a.source.slot]?.network_id) !== o.a || inv[a.source.slot].count < a.count)) { setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: 'error', request_id: r.request_id, containers: [] }] }), 20); continue }
      o.uses++; made = { name: o.sell, count: o.k }
    }
    for (const a of consumes) { const i = a.source.slot; inv[i] = inv[i].count - a.count > 0 ? { ...inv[i], count: inv[i].count - a.count } : EMPTY }
    inv[dst] = inv[dst]?.network_id ? { ...inv[dst], count: inv[dst].count + made.count } : item(made.name, made.count)
    const slots = [...consumes.map(a => a.source.slot).map(i => ({ slot: i, hotbar_slot: i, count: inv[i].count || 0, item_stack_id: inv[i].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 })), { slot: dst, hotbar_slot: dst, count: inv[dst].count, item_stack_id: inv[dst].stack_id, custom_name: '', filtered_custom_name: '', durability_correction: 0 }]
    setTimeout(() => {
      m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [{ slot_type: { container_id: 'inventory' }, slots }] }] })
      sendTrade(openWith) // (the offers again, uses up by one)
    }, 20)
  }
})

// what a deal is short of, crafted out of its chests (asked for 2027-01-01)
async function craftScene () {
  const count = (name, arr = inv) => arr.reduce((a, it) => a + (nameOf(it?.network_id) === name ? it.count : 0), 0)
  const { planCrafts, readRecipes } = require('../recipes')
  { // the plan by itself
    const R = readRecipes({ shaped_recipes: RECIPES.shaped.map(r => ({ ...r, output: r.output.map(o => ({ ...o, network_id: o.name })) })), shapeless_recipes: RECIPES.shapeless.map(r => ({ ...r, output: r.output.map(o => ({ ...o, network_id: o.name })) })) }, id => id)
    const plan = (give, n, chest, o = {}) => { const P = planCrafts(R, { goods: [{ give, n, from: ['c'] }], left: new Map([['c', chest]]), slots: 20, table: false, stackOf: () => 64, ...o }); return `${P.made[give] || 0} ${JSON.stringify(P.take.get('c') || {})}` }
    check('plan: no more than it needs', plan('iron_ingot', 40, { iron_block: 30 }) === '45 {"iron_block":5}', plan('iron_ingot', 40, { iron_block: 30 }))
    check('plan: no dye or bone for it, no white wool; nothing smelted', plan('white_wool', 8, { red_wool: 20, string: 3 }) === '0 {}' && plan('iron_ingot', 9, { raw_iron: 64 }) === '0 {}')
    check('plan: no more than the bag has room for', plan('iron_ingot', 999, { iron_block: 200 }, { slots: 2 }) === '63 {"iron_block":7}' && plan('iron_ingot', 9, { iron_block: 9 }, { slots: 0 }) === '0 {}', plan('iron_ingot', 999, { iron_block: 200 }, { slots: 2 }))
    check('plan: three wide only with a crafting table', plan('paper', 6, { sugar_cane: 64 }) === '0 {}' && plan('paper', 6, { sugar_cane: 64 }, { table: true }) === '6 {"sugar_cane":6}')
  }
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }]) // (a world, so chests can be saved)
  await ask('!save shop 8 64 0'); await ask('!trade area shop 12 8')
  const chest = Array(27).fill(EMPTY); chests.set('4,64,0', chest); m.put(4, 64, 0, 'chest'); await ask('!chest add 함 4 64 0')
  const T = global.__botData.settings.trade; let villager = null; let netId = 900
  // a round: one deal, what the chest and the bag hold; the villager pays 1 emerald for n of it
  const round = async ({ prof, give, n, want, inChest, bag = [], during }) => {
    if (villager) { m.client.emit('remove_entity', { entity_id_self: -BigInt(villager) }); villagers.delete(villager) }
    villager = addVillager(prof, 9.5, 1.5, [{ a: give, n, sell: 'emerald', k: 1, uses: 0, max: 64, netId: netId++ }])
    T.deals = [{ prof, give, get: 'emerald', count: want, from: ['함'] }]
    if (inChest) { chest.fill(EMPTY); inChest.forEach(([name, k], i) => { chest[i] = item(name, k) }) }
    if (bag) { inv = Array(36).fill(EMPTY); bag.forEach(([name, k], i) => { inv[i] = item(name, k) }) }
    send(); await m.wait(100); crafts = 0; wrong.length = 0
    const at = m.chats().length; m.say('Eking The God', '!trade now'); if (during) return during()
    return await m.waitFor(() => m.chats().slice(at).find(c => c.includes('주민 거래 끝') || c.includes('실패') || c.includes('칸이 없')), 40000) || '(끝나지 않음)'
  }
  const clean = () => !wrong.length && !Object.values(grid).some(it => it?.network_id)
  { // one step: the ingots in the chest first, the rest from blocks, no more blocks than it takes
    const end = await round({ prof: 'armorer', give: 'iron_ingot', n: 4, want: 40, inChest: [['iron_ingot', 3], ['iron_block', 10]] })
    check('iron blocks → ingots: the 3 ingots there, 5 of the 10 blocks', count('iron_ingot', chest) === 0 && count('iron_block', chest) === 5 && crafts === 5, `${end} / 블록 ${count('iron_block', chest)}, 조합 ${crafts}`)
    check('… and sold (40 → 10 emeralds)', count('emerald') === 10 && count('iron_ingot') === 8 && end.includes('철 주괴 45개 만듦'), `${end} / ${count('emerald')}`)
    check('… every request as the server wants it', clean(), wrong.join('\n'))
  }
  { // enough of it there: nothing crafted
    await round({ prof: 'armorer', give: 'iron_ingot', n: 4, want: 8, inChest: [['iron_block', 10], ['iron_ingot', 20]] })
    check('enough ingots in the chest: no block touched', crafts === 0 && count('iron_block', chest) === 10 && count('iron_ingot', chest) === 12 && count('emerald') === 2)
  }
  { // two steps: logs → planks → sticks
    const end = await round({ prof: 'fletcher', give: 'stick', n: 32, want: 64, inChest: [['oak_log', 20]] })
    check('logs → planks → sticks: 8 logs, 32 planks, 64 sticks, sold', count('oak_log', chest) === 12 && crafts === 24 && count('emerald') === 2 && !count('oak_planks') && !count('stick') && clean(), `${end} / ${crafts} ${wrong.join()}`)
  }
  { // string, then red wool dyed (one dye each: white dye, or bone meal made from bones)
    const end = await round({ prof: 'shepherd', give: 'white_wool', n: 6, want: 12, inChest: [['string', 10], ['red_wool', 30], ['white_dye', 4], ['bone', 20]] })
    check('string and coloured wool → white wool', count('emerald') === 2 && !count('red_wool') && count('red_wool', chest) === 20 && count('string', chest) === 2 && clean(), `${end} / ${wrong.join()}`)
    check('… bone meal left over back into the chest', !count('bone_meal') && count('bone_meal', chest) + count('white_dye', chest) + 3 * count('bone', chest) === 4 + 60 - 10, `가루 ${count('bone_meal', chest)} 뼈 ${count('bone', chest)} 염료 ${count('white_dye', chest)}`)
  }
  { // three wide: says what it's missing, then uses the crafting table beside the chest
    let end = await round({ prof: 'cartographer', give: 'paper', n: 24, want: 24, inChest: [['sugar_cane', 30]] })
    check('sugar cane, no crafting table in sight: says so, takes nothing', end.includes('작업대가 없어서') && count('sugar_cane', chest) === 30 && !crafts, end)
    m.put(2, 64, 3, 'crafting_table'); chests.set('2,64,3', 'table')
    end = await round({ prof: 'cartographer', give: 'paper', n: 24, want: 24, inChest: [['sugar_cane', 30]] })
    check('… with one: paper made in it, and its window closed', count('sugar_cane', chest) === 6 && count('emerald') === 1 && crafts === 8 && !tableOpen && clean(), `${end} / ${crafts} ${wrong.join()}`)
  }
  { // the crafter by itself, without a trading round (the farm): the wheat in the bag into bales, at a table to walk to
    const { crafter, craftStep } = global.__botCraft; const made = []
    const bales = async (times, table, during) => {
      inv = Array(36).fill(EMPTY); inv[0] = item('wheat', 64); inv[1] = item('wheat', 30); send(); await m.wait(100); crafts = 0; made.length = 0; wrong.length = 0
      const c = crafter({ steps: [craftStep('hay_block', 'wheat', times)], table, onMade: (step, n) => made.push(n) }); let r = null
      await m.waitFor(() => { r = r || c.tick(); during?.(c); return r }, 20000); await m.wait(300); return r
    }
    m.put(9, 64, 7, 'crafting_table'); chests.set('9,64,7', 'table')
    let r = await bales(10, { x: 9, y: 64, z: 7 })
    check('no trade: 90 wheat → 10 bales at the table, the window closed', r?.ok && count('hay_block') === 10 && count('wheat') === 4 && made.reduce((a, n) => a + n, 0) === 10 && !tableOpen && clean(), `${JSON.stringify(r)} ${count('hay_block')} ${count('wheat')} ${wrong.join()}`)
    r = await bales(20, { x: 9, y: 64, z: 7 })
    check('… not enough wheat: what it can, then says why', r && !r.ok && r.why.includes('모자라요') && count('hay_block') === 10 && count('wheat') === 4 && !tableOpen && clean(), JSON.stringify(r))
    r = await bales(10, { x: 9, y: 64, z: 7 }, c => crafts >= 2 && c.cancel())
    check('… cancelled in the middle: nothing lost, the window closed', r && !r.ok && count('hay_block') < 10 && count('hay_block') * 9 + count('wheat') === 94 && !tableOpen && clean(), `${JSON.stringify(r)} ${count('hay_block')} ${count('wheat')} ${wrong.join()}`)
    r = await bales(1, null)
    check('… no table: says so at once', r && !r.ok && r.why.includes('작업대') && count('wheat') === 94, JSON.stringify(r))
    check('… a recipe the server has not sent: no step', craftStep('hay_block', 'paper', 1) === undefined)
  }
  { // the server won't have it: everything back in the chest
    refuseCraft = 99; const end = await round({ prof: 'armorer', give: 'iron_ingot', n: 4, want: 40, inChest: [['iron_block', 10]] }); refuseCraft = 0
    check('crafts refused: says so, the blocks back in the chest', end.includes('조합을 끝까지 못 했어요') && count('iron_block', chest) === 10 && !count('iron_block') && clean(), `${end} / 상자 ${count('iron_block', chest)} 가방 ${count('iron_block')} ${wrong.join()}`)
    refuseCraft = 1; await round({ prof: 'armorer', give: 'iron_ingot', n: 4, want: 40, inChest: [['iron_block', 10]] })
    check('… only once: tried again, all of it made', count('iron_block', chest) === 5 && count('emerald') === 10, `${count('iron_block', chest)} ${count('emerald')}`)
  }
  { // stopped in the middle: the grid's rest in the bag, and the next round uses that first
    await round({ prof: 'armorer', give: 'iron_ingot', n: 4, want: 360, inChest: [['iron_block', 64]], during: async () => { await m.waitFor(() => crafts >= 5, 20000); m.say('Eking The God', '!stop'); await m.waitFor(() => !m.botState().tradeRun, 3000); await m.wait(1000) } })
    const made = count('iron_ingot'); const blocks = count('iron_block')
    check('!stop while crafting: nothing lost, nothing left in the grid', made === crafts * 9 && crafts < 40 && blocks === 40 - crafts && count('iron_block', chest) === 24 && clean(), `조합 ${crafts}, 주괴 ${made}, 블록 ${blocks} + 상자 ${count('iron_block', chest)} ${wrong.join()}`)
    await round({ prof: 'armorer', give: 'iron_ingot', n: 4, want: 360, inChest: null, bag: null })
    check('… the next round: the blocks in the bag first, none more from the chest', count('iron_block', chest) === 24 && !count('iron_block') && count('emerald') === 64, `상자 ${count('iron_block', chest)} 가방 ${count('iron_block')} 에메랄드 ${count('emerald')}`)
  }
  { // as much as the bag holds, 6 slots free: 4 of ingots (63 each)
    const end = await round({ prof: 'armorer', give: 'iron_ingot', n: 63, want: 'max', inChest: [['iron_block', 64]], bag: Array(30).fill(['coal', 64]) })
    check('a nearly full bag, as much as it holds: no more blocks than their ingots fit in, all sold', count('iron_block', chest) === 64 - 28 && count('emerald') === 4 && !count('iron_block') && count('coal') === 30 * 64 && clean(), `${end} / 상자 ${count('iron_block', chest)} 에메랄드 ${count('emerald')} ${wrong.join()}`)
  }
}

// the supply chests filled up with armour (asked for 2027-01-02, tasks/stock.js)
async function stockScene () {
  const count = (name, arr = inv) => arr.reduce((a, it) => a + (nameOf(it?.network_id) === name ? it.count : 0), 0)
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(100); m.client.emit('set_time', { time: 3000 })
  const box = {}
  for (const [n, x, z] of [['보급_투구', 0, 6], ['보급_신발', 3, 6], ['상점_에메랄드', 9, 6], ['금공장_금블럭', -6, 6], ['금공장_좀비고기_1', -9, 6]]) {
    box[n] = Array(27).fill(EMPTY); chests.set(`${x},64,${z}`, box[n]); m.put(x, 64, z, 'chest'); await ask(`!chest add ${n} ${x} 64 ${z}`)
  }
  const helmets = box['보급_투구']; const boots = box['보급_신발']; const safe = box['상점_에메랄드']
  let r = await ask('!stock now'); check('no supply chest set: says so', r.includes('보급 상자가 없어요'), r)
  await ask('!mine chest 보급_투구 보급_신발'); await ask('!trade to 상점_에메랄드'); await ask('!save shop 12 64 0'); await ask('!trade area shop 16 8')
  await ask('!stock del 다이아몬드 흉갑'); r = await ask('!stock del 다이아몬드 레깅스')
  check('!stock: three of each, each thing and its chest', r.includes('3개까지') && r.includes("다이아몬드 투구 → '보급_투구'") && r.includes("→ '보급_신발'") && !r.includes('흉갑'), r)
  const sells = (...o) => o.map(([sell, n, max, netId]) => ({ a: 'emerald', n, sell, k: 1, uses: 0, max, netId }))
  const dear = addVillager('armorer', 9.5, 1.5, sells(['diamond_helmet', 24, 3, 801], ['diamond_boots', 27, 3, 802]))
  const mid = addVillager('armorer', 13.5, 1.5, sells(['diamond_helmet', 16, 3, 803], ['diamond_boots', 20, 3, 804]))
  const low = addVillager('armorer', 16.5, 1.5, sells(['diamond_helmet', 14, 2, 805]))
  const bought = id => villagers.get(id).offers.map(o => o.uses).join()
  const run = async () => { const n = m.chats().length; m.say('Eking The God', '!stock now'); const end = await m.waitFor(() => m.chats().slice(n).find(c => /보급품 사기 (끝|실패)/.test(c)), 60000); return end || '(끝나지 않음)' }
  if (AUTO) return await stockAutoScene({ count, helmets, boots, safe })
  inv = Array(36).fill(EMPTY); inv[0] = item('diamond_helmet'); inv[1] = item('coal', 5); send()
  boots[0] = item('diamond_boots'); safe[0] = item('emerald', 30); safe[1] = item('emerald_block', 20); await m.wait(200)
  let end = await run()
  check('no helmet and one pair of boots there: three of each after', count('diamond_helmet', helmets) === 3 && count('diamond_boots', boots) === 3, `${end} / ${count('diamond_helmet', helmets)}, ${count('diamond_boots', boots)}`)
  check('… from the cheapest: 2 helmets at 14, 1 at 16, the boots at 20', bought(low) === '2' && bought(mid) === '1,2' && bought(dear) === '0,0', `${bought(low)} / ${bought(mid)} / ${bought(dear)}`)
  check('… the emeralds left back in the chest, our own helmet kept', count('emerald', safe) + 9 * count('emerald_block', safe) === 210 - 84 && !count('emerald') && !count('emerald_block') && count('diamond_helmet') === 1 && end.includes('에메랄드 84개'), `${end} / ${count('emerald', safe)} + ${count('emerald_block', safe)}`)
  check('… every request as the server wants it', !wrong.length, wrong.join('\n'))
  opened.length = 0; end = await run(); check('nothing short: no villager visited', end.includes('이미 다 있어요') && !opened.length, end)
  { // the prices are known: straight to the ones it buys from
    helmets[1] = EMPTY; opened.length = 0; end = await run()
    check('one short: straight to the cheapest that has one left', count('diamond_helmet', helmets) === 3 && opened.join() === mid && bought(mid) === '2,2', `${end} / ${opened.join()}`)
  }
  { // no emeralds: gold blocks and flesh from the factory to the cleric, then the armour
    safe.fill(EMPTY); helmets.fill(EMPTY); boots.fill(EMPTY); for (const v of villagers.values()) for (const o of v.offers) o.uses = 0
    global.__botData.villagerPrices = {}
    box['금공장_금블럭'][0] = item('gold_block', 12); box['금공장_좀비고기_1'][0] = item('rotten_flesh', 64)
    const cleric = addVillager('cleric', 11.5, -2.5, [{ a: 'rotten_flesh', n: 32, sell: 'emerald', k: 1, uses: 0, max: 16, netId: 811 }, { a: 'gold_ingot', n: 3, sell: 'emerald', k: 4, uses: 0, max: 200, netId: 812 }])
    end = await run(); const made = villagers.get(cleric).offers.reduce((n, o) => n + o.uses * o.k, 0)
    check('no emeralds: flesh and gold sold to the cleric first', villagers.get(cleric).offers.every(o => o.uses > 0) && count('gold_block', box['금공장_금블럭']) < 12, `${end} / ${made}`)
    check('… then three of each, and what was left into the emerald chest', count('diamond_helmet', helmets) === 3 && count('diamond_boots', boots) === 3 && count('emerald', safe) === made - 104, `${end} / ${made} made, ${count('emerald', safe)} left`)
  }
  { // nothing to pay with at all
    safe.fill(EMPTY); box['금공장_금블럭'].fill(EMPTY); box['금공장_좀비고기_1'].fill(EMPTY); helmets.fill(EMPTY); inv = Array(36).fill(EMPTY); send(); await m.wait(100)
    end = await run(); check('no emeralds, no gold, no flesh: says so', end.includes('실패') && end.includes('에메랄드가 없고'), end)
  }
}

async function stockAutoScene ({ count, helmets, boots, safe }) {
  { // by itself: a supply trip found the chest empty
    const K = global.__botKit; const S = m.botState(); const see = () => { K.noteStock('보급_투구', { left: [...helmets].map(() => null) }); K.noteStock('보급_신발', { left: [null] }) }
    helmets.fill(EMPTY); safe[0] = item('emerald', 64); safe[1] = item('emerald', 64); for (const v of villagers.values()) for (const o of v.offers) o.uses = 0
    const R = S.road = { busy: false }
    check('by itself: not when the chests had some', !K.stockForWork(R, null))
    see(); m.client.emit('set_time', { time: 15000 }); await m.wait(100); check('… not at night', !K.stockForWork(R, null)); m.client.emit('set_time', { time: 27000 }); await m.wait(100)
    await ask('!stock off'); check('… not when turned off', !K.stockForWork(R, null)); await ask('!stock on')
    const went = K.stockForWork(R, null); check('a chest found empty: off to buy, the work waits', went && R.busy && R.why === 'stock' && !!S.stockRun)
    check('… and goes on once the chest is full', !!await m.waitFor(() => !S.stockRun, 60000) && count('diamond_helmet', helmets) === 3, `${count('diamond_helmet', helmets)}`)
    see(); K.stockForWork(R, null); await m.wait(500); m.say('Eking The God', '!stop'); await m.wait(300)
    check('!stop ends it', !S.stockRun)
    // the whole of it: a mine whose bot has no armour and finds the chests empty
    helmets.fill(EMPTY); boots.fill(EMPTY); safe.fill(EMPTY); safe[0] = item('emerald_block', 30); for (const v of villagers.values()) for (const o of v.offers) o.uses = 0
    inv = Array(36).fill(EMPTY); [['diamond_pickaxe', 1], ['cobblestone', 64], ['cobblestone', 64], ['bread', 32], ['iron_chestplate', 1], ['iron_leggings', 1]].forEach(([n, k], i) => { inv[i] = item(n, k) }); send(); await m.wait(200)
    S.stockFailAt = 0 // (the !stop above: not again for 30 minutes)
    const n = m.logs.length; const logged = (word, ms) => m.waitFor(() => m.logs.slice(n).some(l => l.includes(word)), ms)
    await ask('!mine 다이아 1 10 왼쪽 동 0 64 -20')
    check('a mine without armour, the chests empty: goes to buy some', !!await logged('[보급품 사기] 살 것', 30000) && S.road?.why === 'stock', m.logs.slice(n).slice(-5).join(' | '))
    check('… then takes what it lacks out and goes on with the mine', !!await logged('보급품 사기 끝', 60000) && !!await logged('작업하러 돌아가요', 30000) && count('diamond_helmet') === 1 && count('diamond_helmet', helmets) === 2 && count('diamond_boots', boots) === 3, `${S.road?.why} / ${m.logs.slice(n).filter(l => /보급|필요/.test(l)).slice(-5).join(' | ')}`)
  }
}

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }])
  inv[0] = item('rotten_flesh', 64); inv[1] = item('gold_block', 2); send(); await m.wait(300)
  const outs = L => L.map(r => ({ ...r, output: r.output.map(o => ({ network_id: IDS[o.name.replace('minecraft:', '')], count: o.count, metadata: o.metadata, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })) }))
  m.client.emit('crafting_data', { shaped_recipes: outs(RECIPES.shaped), shapeless_recipes: outs(RECIPES.shapeless), multi_recipes: [], clear_recipes: true })
  if (STOCK) { await stockScene(); m.cleanup(); process.exit(done() ? 1 : 0) }
  if (CRAFT) { await craftScene(); m.cleanup(); process.exit(done() ? 1 : 0) }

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
    check('gold blocks crafted into ingots (2 → 18)', requests.filter(r => r.actions.some(a => a.type_id === 'craft_recipe' && recipeOf(a.recipe_network_id)?.recipe_id === 'minecraft:gold_ingot_from_block')).length >= 2 && count('gold_block') === 0, `blocks ${count('gold_block')}, ingots ${count('gold_ingot')}`)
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
