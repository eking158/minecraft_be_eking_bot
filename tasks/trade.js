// trade: trading with villagers (asked for 2026-12-13: twice a day — when villagers restock — rotten flesh and gold
// from gold_factory's store to every cleric in the shop building, the emeralds into a chest in the shop). Since 2026-12-30
// any trades with any professions: a list of them (settings.trade.deals).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job, Phases } = require('../brain')
const { planCrafts, readRecipes } = require('../recipes')

const PROFS = { cleric: '성직자', librarian: '사서', farmer: '농부', fisherman: '어부', fletcher: '화살 제작자', shepherd: '양치기', butcher: '도살업자', cartographer: '지도 제작자', armorer: '갑옷 제작자', toolsmith: '도구 대장장이', weaponsmith: '무기 대장장이', leatherworker: '가죽 세공인', mason: '석공', any: '주민' }
const GEAR = /_(sword|axe|pickaxe|shovel|hoe|helmet|chestplate|leggings|boots)$|^(shield|bow|crossbow|fishing_rod|shears|saddle)$/

module.exports = function install (bot) {
  // ---- settings (per bot: !trade …) ----
  // (what we get goes to the chests bot.jobChests('tradeTo'), the world's) area: a saved place (!save) the villagers are round, radius / height: how far
  // round it (the shop is 10+ floors); times: game times of day (0–24000) to go at — villagers restock up to twice a
  // day while they work (~2000–9000); deals: [{ prof, give, get, count, from? }], from: the chests its `give` is in, count: how many of `give` to bring and pay a
  // round at most, 'max': all the bag has room for ('gold_block': made into ingots on the way, 9 each — villagers buy those)
  const DEFAULTS = { enabled: false, area: 'shop', radius: 24, height: 48, times: [2500, 8500] }
  function tradeSettings () { // (always the same object: a command holds on to it while others ask too)
    const s = bot.data.settings.trade = bot.data.settings.trade || {}
    for (const k in DEFAULTS) if (s[k] === undefined) s[k] = DEFAULTS[k]
    if (!s.deals) { // (until 2026-12-30: just these two, with clerics)
      s.deals = [['rotten_flesh', s.flesh ?? 320], ['gold_block', s.goldBlocks ?? 32]].filter(([, n]) => n > 0).map(([give, count]) => ({ prof: 'cleric', give, get: 'emerald', count }))
      delete s.flesh; delete s.goldBlocks
    }
    for (const D of s.deals) if (!D.from && bot.jobChests('tradeFrom').length) D.from = bot.jobChests('tradeFrom') // (until 2026-12-30: one list for them all)
    return s
  }
  const S = tradeSettings

  // ---- the trade window ----
  // Using a villager (item_use_on_entity 'interact', like getting into a boat) makes the server send update_trade:
  // the window id, the villager's tier and its offers as NBT (Recipes: buyA, buyB, sell, uses, maxUses, netId…).
  bot.state.trade = null // { villagerId, windowId, offers: [...], displayName, tier, at, onOpen }
  const nbtPlain = v => {
    if (v == null || typeof v !== 'object') return v
    if ('type' in v && 'value' in v) {
      if (v.type === 'compound') return Object.fromEntries(Object.entries(v.value).map(([k, x]) => [k, nbtPlain(x)]))
      if (v.type === 'list') return (v.value?.value || []).map(x => nbtPlain(v.value.type === 'compound' ? { type: 'compound', value: x } : { type: v.value.type, value: x }))
      if (v.type === 'long') return Array.isArray(v.value) ? v.value[1] : Number(v.value)
      return v.value
    }
    if (Array.isArray(v)) return v.map(nbtPlain)
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, nbtPlain(x)]))
  }
  const itemOf = it => it && (it.Name || it.name) ? { name: String(it.Name || it.name).replace(/^minecraft:/, ''), count: Number(it.Count ?? it.count ?? 0) } : null
  function readOffers (nbt) {
    const root = nbtPlain(nbt) || {}
    const list = root.Recipes || root.recipes || []
    return list.map((r, i) => ({
      i,
      buyA: itemOf(r.buyA), buyB: itemOf(r.buyB), sell: itemOf(r.sell),
      buyCountA: Number(r.buyCountA ?? 0), buyCountB: Number(r.buyCountB ?? 0),
      uses: Number(r.uses ?? 0), maxUses: Number(r.maxUses ?? 0), tier: Number(r.tier ?? 0),
      netId: r.netId != null ? Number(r.netId) : null
    }))
  }
  // how many of an offer's buyA it takes now. buyCountA is only the base price (live 2026-12-31: 32 while buyA.Count said 57,
  // sold out once and restocked; paying the base is refused with status 19)
  const priceA = o => o.buyA?.count || o.buyCountA
  // sold a lot of late, the price is up with the demand: at most this many times the base price (user, 2026-12-31). It comes
  // down as the villager restocks, so we leave it for a later round
  const MAX_RISE = 2
  const cheapest = {} // 'rotten_flesh>emerald' → the lowest price seen for it
  // ---- buying a number of things, from the cheapest villagers (tasks/stock.js) ----
  // what each villager asked for its gear when we last looked: data.villagerPrices[world][uid] = { at, o: { item: [price, left, max, i] } }
  const pricesHere = () => { const all = bot.data.villagerPrices = bot.data.villagerPrices || {}; const w = bot.shared.worldKey || '?'; return (all[w] = all[w] || {}) }
  function notePrices (uid, offers) {
    const o = {}
    for (const x of offers) if (x.buyA?.name === 'emerald' && x.sell && GEAR.test(x.sell.name) && !x.buyB?.name) o[x.sell.name] = [tooDear(x) ? Infinity : priceA(x), x.maxUses - x.uses, x.maxUses, x.i]
    if (Object.keys(o).length) { pricesHere()[uid] = { at: Date.now(), o }; bot.saveData() }
  }
  // (20 minutes later they've had time to restock: worth another look)
  const offersFor = (item, uids) => uids.flatMap(uid => { const P = pricesHere()[uid]; const x = P?.o[item]; if (!x || !Number.isFinite(x[0])) return []; const left = Date.now() - P.at > 20 * 60000 ? x[2] : x[1]; return left > 0 ? [{ uid, price: x[0], left, i: x[3] }] : [] }).sort((a, b) => a.price - b.price)
  // what n of an item come to at the cheapest villagers we know of (one we know no price for: 30 each)
  function buyCost (item, n) {
    let sum = 0
    for (const x of offersFor(item, Object.keys(pricesHere()))) { const k = Math.min(n, x.left); sum += k * x.price; n -= k; if (!n) break }
    return sum + n * 30
  }
  const tooDear = o => o.buyCountA > 0 && priceA(o) > o.buyCountA * MAX_RISE
  bot.client.on('update_trade', p => {
    const offers = readOffers(p.offers)
    const T = bot.state.trade = { ...(bot.state.trade || {}), windowId: p.window_id, windowType: p.window_type, villagerUid: String(p.villager_unique_id), tier: p.trade_tier, displayName: p.display_name, offers, at: Date.now() }
    bot.log('trade', `거래 창: ${p.display_name} (창 ${p.window_id}, 단계 ${p.trade_tier}, 거래 ${offers.length}개): ${offers.map(o => `${o.buyA?.name} ${priceA(o)}→${o.sell?.name} ${o.sell?.count} ${o.uses}/${o.maxUses} #${o.netId}${priceA(o) !== o.buyCountA ? ` (기본 ${o.buyCountA})` : ''}`).join(' | ')}`)
    for (const o of offers) if (o.buyA && o.sell && !o.buyB?.name) { const k = `${o.buyA.name}>${o.sell.name}`; cheapest[k] = Math.min(cheapest[k] || Infinity, priceA(o), o.buyCountA || Infinity) }
    const f = T.onOpen; T.onOpen = null; f?.(T)
  })
  bot.client.on('container_close', p => { const T = bot.state.trade; if (T && T.windowId != null && String(p.window_id) === String(T.windowId)) { T.closedByServer = true } })
  const isVillager = mob => /villager/.test(mob?.type || '') && !/zombie/.test(mob.type)
  function nearestVillager (r = 6) {
    let best = null
    for (const [id, mob] of bot.state.mobs) {
      if (!isVillager(mob)) continue
      const d = bot.dist3d(mob.pos, bot.toFeet(bot.state.me.pos))
      if (d <= r && (!best || d < best.d)) best = { id, mob, d }
    }
    return best
  }
  // use (right-click) the villager: the server answers with update_trade
  function openTrade (id) {
    const mob = bot.state.mobs.get(String(id))
    if (!mob) return false
    bot.aimAt({ x: mob.pos.x, y: mob.pos.y + 1.4, z: mob.pos.z })
    const slot = bot.state.selectedSlot ?? 0
    bot.client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use_on_entity',
        actions: [],
        transaction_data: { entity_runtime_id: BigInt(id), action_type: 'interact', hotbar_slot: slot, hand: 'main_hand', held_item: bot.state.inventory[slot]?.raw || { network_id: 0 }, player_pos: bot.state.me.pos, click_pos: { x: 0, y: 1.4, z: 0 } }
      }
    })
    return true
  }
  function closeTrade () {
    const T = bot.state.trade
    if (T?.windowId != null && !T.closedByServer) bot.client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'trading', server: false })
    bot.state.trade = null
  }
  // !trade look: open the nearest villager's trades, say them, close
  function tradeLook (reply) {
    const v = nearestVillager(6)
    if (!v) { reply('6블록 안에 주민이 없어요'); return }
    bot.log('trade', `주민 ${v.id}: ${v.mob.type}, 직업 ${profOf(v.mob) || '?'}, ${v.d.toFixed(1)}블록`)
    bot.state.trade = { villagerId: v.id, onOpen: T => { reply(`${T.displayName}: 거래 ${T.offers.length}개 — ${T.offers.map(o => `${bot.itemLabel(o.buyA?.name)} ${priceA(o)}→${bot.itemLabel(o.sell?.name)} ${o.sell?.count} (${o.uses}/${o.maxUses})`).join(', ')}`); setTimeout(closeTrade, 500) } }
    openTrade(v.id)
    setTimeout(() => { if (bot.state.trade?.villagerId === v.id && bot.state.trade.windowId == null) { bot.state.trade = null; reply('주민이 거래 창을 열어 주지 않았어요') } }, 3000)
  }
  // a villager's profession, from what the server says it looks like (null: it didn't)
  const profOf = mob => bot.mobVariant(mob)?.key || null
  // … or from its trade window's title (live: 'entity.villager.armor', '….tool' for the armorer and the toolsmith)
  const titleProf = T => { const w = /villager\.([a-z]+)/.exec(T?.displayName || '')?.[1]; return Object.keys(PROFS).find(k => (w ? k.startsWith(w) : k !== 'any' && T?.displayName?.includes(PROFS[k]))) || null }
  const inBed = mob => /(^|_)bed$/.test(bot.blockInfo(Math.floor(mob.pos.x), Math.floor(mob.pos.y), Math.floor(mob.pos.z))?.name || '')
  // where to trade with a villager from: we can stand there, it's in reach (3) and in view. Farthest first: the cells
  // right next to it are inside its stall. (live 2026-12-30: aiming for the villager itself, shut in behind its counter,
  // took us into the passage beside the stall, 2 blocks off with a wall between)
  function tradeCells (mob) {
    const out = []; const V = mob.pos; const y0 = Math.floor(V.y + 0.01)
    for (let x = Math.floor(V.x) - 3; x <= Math.floor(V.x) + 3; x++) {
      for (let z = Math.floor(V.z) - 3; z <= Math.floor(V.z) + 3; z++) {
        for (const y of [y0, y0 - 1, y0 + 1]) {
          const F = bot.state.pf?.floorAt(x, y, z); if (F == null) continue
          const eye = { x: x + 0.5, y: F + 1.62, z: z + 0.5 }; const d = bot.dist3d(eye, { x: V.x, y: V.y + 1, z: V.z })
          if (d <= 2.8 && bot.clearLine(eye, { x: V.x, y: V.y + 1.4, z: V.z })) out.push({ x: eye.x, y: F, z: eye.z, d })
          break
        }
      }
    }
    return out.sort((a, b) => b.d - a.d)
  }

  // ---- item stack requests: trading and crafting ----
  // Ways this server may take a trade (learned: data.tradeMethod) — the item stack request the client sends on the
  // result click: craft_recipe (the offer's netId), consume what it costs, the result from the "created output"
  // slot (50) into our inventory; 'slots': the cost moved into the trade window's ingredient slot (4) first.
  // the action type sent again as a byte ('legacy_type_id'): the numbering from before 1.26.40, when 'place in /
  // take out container' (7, 8) were still in the list — craft_recipe 12, results 19 (live: 10 there, the new index,
  // and the server dropped us on every craft; place 1 / consume 5 are the same either way)
  const ACT = { take: 0, place: 1, consume: 5, craft_recipe: 12, results_deprecated: 19 }
  // (vanilla-like first: the cost / block moved into the window's own slot, the results action — live: a request
  //  consuming straight from the hotbar got the bot disconnected, no answer)
  //  …and no results_deprecated action: with it the server dropped us both for a craft and for a trade (live,
  //  1.26.70); crafting out of the grid's own slots went fine: craftBatch)
  const TRADE_METHODS = ['direct', 'slots', 'direct_results', 'slots_results'] // (live: 'slots' took one trade, then error 49; 'direct' every time)
  // a request whose answer never came because the server dropped us (live: that's how a bad shape is "refused"):
  // remembered across the reconnect, never sent again
  const badMethods = kind => (bot.data.tradeBadMethods = bot.data.tradeBadMethods || {})[kind] = bot.data.tradeBadMethods[kind] || []
  function noteSending (kind, method) { bot.data.tradeSending = { kind, method, at: Date.now() }; bot.saveData() }
  function noteAnswered () { if (bot.data.tradeSending) { bot.data.tradeSending = null; bot.saveData() } }
  if (bot.data.tradeBadVer !== 2) { bot.data.tradeBadVer = 2; bot.data.tradeBadMethods = {}; bot.data.tradeSending = null } // (the kicks before the type-byte fix say nothing)
  if (bot.data.tradeSending) { // (we were dropped while one was out)
    const { kind, method } = bot.data.tradeSending
    if (!badMethods(kind).includes(method)) badMethods(kind).push(method)
    bot.data.tradeSending = null; bot.saveData()
  }
  const invRef = (slot, stackId) => ({ slot_type: { container_id: slot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined }, slot, stack_id: stackId ?? 0 })
  const ref = (container, slot, stackId) => ({ slot_type: { container_id: container, dynamic_container_id: undefined }, slot, stack_id: stackId ?? 0 })
  const sendReq = (request, extra) => {
    const entry = { trade: true, method: bot.data.dropMethod === 'auth' ? 'auth' : 'packet', request, ...extra }
    if (extra.kind !== 'craft') { // (crafts come by the hundred, and their shape is known to be fine)
      noteSending(String(extra.kind).replace(/-.*/, ''), extra.methodName)
      bot.log('trade', `요청 보냄 (${extra.kind} ${extra.methodName}): ${JSON.stringify(request.actions, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`)
    }
    bot.state.pendingStacks.set(request.request_id, entry)
    bot.sendStackRequest(entry)
    return entry
  }
  const newId = () => { const id = bot.state.nextRequestId; bot.state.nextRequestId -= 2; return id }
  const emptySlot = (skip = -1) => { for (let i = 0; i < 36; i++) if (i !== skip && !bot.state.inventory[i]) return i; return -1 }
  // a slot that already holds some of `name` with room for n more, else an empty one
  const slotFor = (name, n) => {
    const max = bot.state.world?.registry?.itemsByName?.[name]?.stackSize ?? 64
    for (let i = 0; i < 36; i++) { const it = bot.state.inventory[i]; if (it?.name === name && !it.raw?.extra?.has_nbt && it.count + n <= max) return i }
    return emptySlot()
  }
  // the inventory slot with the most of `name` (at least n)
  const slotWith = (name, n) => { let best = -1; bot.state.inventory.forEach((it, i) => { if (i < 36 && it?.name === name && it.count >= n && (best < 0 || it.count > bot.state.inventory[best].count)) best = i }); return best }
  // … or, when no stack holds n, out of several, the smallest first: [{ slot, count }] ([]: not enough)
  const slotsWith = (name, n, small = false) => { // (small: the smallest first even so)
    const one = small ? -1 : slotWith(name, n); if (one >= 0) return [{ slot: one, count: n }]
    const out = []; let left = n
    for (const { it, i } of bot.state.inventory.slice(0, 36).map((it, i) => ({ it, i })).filter(x => x.it?.name === name).sort((a, b) => a.it.count - b.it.count)) { if (!left) break; const k = Math.min(left, it.count); out.push({ slot: i, count: k }); left -= k }
    return left ? [] : out
  }
  const count = name => bot.state.inventory.reduce((a, it, i) => a + (i < 36 && it?.name === name ? it.count : 0), 0)
  // one request: craft_recipe(netId), consume(cost from `from`), [results], the made item → our slot `to`
  function makeRequest (netId, consumes, made, to, withResults, emptied) { // (emptied: `to` holds what we pay with, all of it)
    const id = newId()
    const actions = [{ type_id: 'craft_recipe', legacy_type_id: ACT.craft_recipe, recipe_network_id: netId, times_crafted: 1 }]
    if (withResults) actions.push({ type_id: 'results_deprecated', legacy_type_id: ACT.results_deprecated, result_items: [{ type: 'name', legacy_type: 1, name: `minecraft:${made.name}`, metadata: 0 }], times_crafted: 1 })
    for (const c of consumes) actions.push({ type_id: 'consume', legacy_type_id: ACT.consume, count: c.count, source: c.source })
    const dst = emptied ? null : bot.state.inventory[to]
    actions.push({ type_id: 'place', legacy_type_id: ACT.place, count: made.count, source: ref('creative_output', 50, id), destination: invRef(to, dst?.raw?.stack_id) })
    return { request_id: id, actions, custom_names: [], cause: 'chat_public' }
  }
  // the server's answer: slot counts and stack ids it reports; a slot that was empty gets the made item
  function applyResponse (entry, r) {
    for (const c of r.containers || []) {
      const cid = c.slot_type?.container_id
      if (!['hotbar', 'inventory', 'hotbar_and_inventory'].includes(cid)) continue
      for (const sl of c.slots || []) {
        const cur = bot.state.inventory[sl.slot]
        if (!sl.count) { bot.state.inventory[sl.slot] = null; continue }
        if (cur && !(entry.emptied && sl.slot === entry.to)) bot.state.inventory[sl.slot] = { ...cur, count: sl.count, raw: { ...cur.raw, count: sl.count, stack_id: sl.item_stack_id ?? cur.raw?.stack_id } }
        else if (entry.made && sl.slot === entry.to) bot.state.inventory[sl.slot] = { name: entry.made.name, count: sl.count, raw: { network_id: entry.madeNetId ?? 0, count: sl.count, metadata: 0, stack_id: sl.item_stack_id, has_stack_id: true, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } } }
      }
    }
  }
  bot.state.tradeReq = null // the request waiting for its answer: { entry, at, done(ok, status) }
  function finishTradeRequest (entry, r) {
    const P = bot.state.tradeReq
    entry.response = r
    noteAnswered()
    if (r.status === 'ok') applyResponse(entry, r)
    else bot.log('trade', `요청 거절 (${entry.kind} ${entry.methodName}): ${r.status} / ${JSON.stringify(entry.request.actions.map(a => a.type_id))}`)
    if (P && P.entry === entry) { bot.state.tradeReq = null; P.done(r.status === 'ok', r.status) }
  }
  function request (entry, done) {
    bot.state.tradeReq = { entry, at: Date.now(), done }
    setTimeout(() => { const P = bot.state.tradeReq; if (P && P.entry === entry) { bot.state.tradeReq = null; bot.state.pendingStacks.delete(entry.request.request_id); done(false, 'timeout') } }, 4000)
  }

  const NO_ROOM = '인벤토리가 가득 찼어요'
  // ---- crafting ----
  bot.state.recipes = new Map() // what it makes → how (recipes.js)
  bot.client.on('crafting_data', p => {
    const got = readRecipes(p, id => bot.state.items?.get?.(id))
    bot.state.recipes = p.clear_recipes ? got : new Map([...bot.state.recipes, ...got])
    bot.log('trade', `조합법을 받았어요: 만들 수 있는 것 ${bot.state.recipes.size}가지`)
  })
  const stackOf = name => bot.state.world?.registry?.itemsByName?.[name]?.stackSize ?? 64
  const plain = it => it && !it.raw?.extra?.has_nbt
  // our crafting table, opened (crafter): its 3×3 grid is slots 32–40; our own 2×2 one 28–31
  bot.state.craftTable = null // { windowId }
  let atTable = null // the crafter that clicked it
  bot.client.on('container_open', p => { if (p.window_type !== 'workbench') return; bot.state.craftTable = { windowId: p.window_id }; if (!atTable) closeCrafting() }) // (nobody waits for it any more: stopped as it opened)
  bot.client.on('container_close', p => { if (bot.state.craftTable && String(p.window_id) === String(bot.state.craftTable.windowId)) bot.state.craftTable = null })
  // (what is still in the grid goes back into the bag when its window closes, as in the game)
  function closeCrafting () {
    if (bot.state.craftTable) { bot.client.queue('container_close', { window_id: bot.state.craftTable.windowId, window_type: 'workbench', server: false }); bot.state.craftTable = null }
    bot.closeInvScreen()
  }
  // one load of the grid: recipe (recipes.js) out of cells (an item name for each), up to `times` times, like a player: a
  // stack into each cell, the result taken again and again, what's left back into the bag. done(how many times, why not more)
  function craftBatch ({ recipe, cells, times }, stop, done) {
    const { out } = recipe; const table = bot.state.craftTable
    if (recipe.big && !table) return done(0, '작업대가 닫혔어요')
    const inv = () => bot.state.inventory.slice(0, 36)
    const per = {}; for (const c of cells) if (c) per[c] = (per[c] || 0) + 1
    const have = name => inv().reduce((a, it) => a + (plain(it) && it.name === name ? it.count : 0), 0)
    // (no more than the bag has room for as it is: then there's always room to put the grid's rest back)
    let room = 0; for (let i = 0; i < 36; i++) { const it = bot.state.inventory[i]; if (!it || (plain(it) && it.name === out.name)) room += Math.floor((stackOf(out.name) - (it?.count || 0)) / out.count) }
    const k = Math.min(times, Math.max(1, room), ...Object.entries(per).map(([c, n]) => Math.min(stackOf(c), Math.floor(have(c) / n))))
    if (!k) return done(0, `${Object.keys(per).filter(c => have(c) < per[c]).map(c => bot.itemLabel(c)).join(', ')}: 조합할 재료가 모자라요`)
    const grid = cells.map((name, i) => name && { slot: table ? 32 + Math.floor(i / recipe.w) * 3 + i % recipe.w : 28 + Math.floor(i / recipe.w) * 2 + i % recipe.w, name, count: 0, id: 0 }).filter(Boolean)
    const at = g => ref('crafting_input', g.slot, g.id)
    const seen = entry => { // (the stack ids the server gave the grid's cells)
      for (const c of entry.response?.containers || []) if (c.slot_type?.container_id === 'crafting_input') for (const s of c.slots || []) { const g = grid.find(g => g.slot === s.slot); if (g) { g.count = s.count; g.id = s.item_stack_id } }
    }
    const send = (req, extra, then) => { const entry = sendReq(req, { kind: 'craft', methodName: 'grid', ...extra }); request(entry, (ok, st) => { if (ok) { if (extra.madeNetId != null) for (const g of grid) g.count--; seen(entry) } then(ok, st) }) }
    const place = (n, source, destination) => ({ request_id: newId(), actions: [{ type_id: 'place', legacy_type_id: ACT.place, count: n, source, destination }], custom_names: [], cause: 'chat_public' })
    let made = 0
    const fail = why => { bot.askInventory(); setTimeout(() => back(why), 800) }
    const back = why => {
      const g = grid.find(g => g.count > 0)
      if (!g || !bot.state.spawned) return done(made, why)
      let to = inv().findIndex(it => plain(it) && it.name === g.name && it.count < stackOf(g.name)); if (to < 0) to = emptySlot()
      if (to < 0) { closeCrafting(); bot.askInventory(); return done(made, NO_ROOM) }
      const n = Math.min(g.count, stackOf(g.name) - (bot.state.inventory[to]?.count || 0))
      g.count -= n
      send(place(n, at(g), invRef(to, bot.state.inventory[to]?.raw?.stack_id)), { made: { name: g.name }, to }, ok => {
        if (ok) return back(why)
        closeCrafting(); bot.askInventory(); setTimeout(() => done(made, why || '조합 칸을 비우지 못했어요'), 800)
      })
    }
    const craft = () => {
      if (stop()) return back('멈췄어요')
      if (made >= k) return back()
      const to = slotFor(out.name, out.count)
      if (to < 0) return back(NO_ROOM)
      send(makeRequest(recipe.id, grid.map(g => ({ count: 1, source: at(g) })), out, to, false), { made: out, madeNetId: out.netId, to }, (ok, st) => {
        if (!ok) return fail(`서버가 조합을 받아 주지 않았어요 (${st})`)
        made++; craft()
      })
    }
    const load = () => {
      if (stop()) return back('멈췄어요')
      const g = grid.find(g => g.count < k)
      if (!g) return craft()
      const from = inv().findIndex(it => plain(it) && it.name === g.name)
      if (from < 0) return back('조합할 재료가 모자라요')
      const n = Math.min(k - g.count, bot.state.inventory[from].count); const was = g.count
      send(place(n, invRef(from, bot.state.inventory[from].raw?.stack_id), at(g)), {}, ok => {
        if (!ok) return fail('서버가 재료를 조합 칸에 받아 주지 않았어요')
        g.count = was + n; load()
      })
    }
    if (table || bot.state.invScreen != null) return load()
    bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false }) // (our inventory screen open, like a player)
    setTimeout(load, 300)
  }
  // `times` times the recipe that makes `out` from nothing but `from` (gold_ingot from gold_block, hay_block from wheat): a step
  // for crafter, or undefined when the server sent no such recipe
  function craftStep (out, from, times) {
    const recipe = bot.state.recipes.get(out)?.find(r => r.cells.every(c => !c || c.includes(from)))
    return recipe && { recipe, cells: recipe.cells.map(c => c && from), times }
  }
  // crafts steps (planCrafts, craftStep) out of the bag, one after another; at `table` ({ x, y, z }) what needs 3×3: walks there
  // and opens it. Call tick() until it gives { ok, why } (null: still at it); cancel() stops it, the grid's rest back in the
  // bag. onMade(step, times, why) after each load. One at a time: it uses our walking and our windows
  function crafter ({ steps, table, onMade }) {
    steps = steps.map(s => ({ ...s }))
    let busy = false; let used = false; let result = null; let tries = 0; let walks = 0; let opens = 0; let openedAt = 0; let goal = null
    const me = { tick, cancel: () => { if (!result) finish('멈췄어요') } }
    const halt = () => { if (goal && bot.gotoTarget === goal) { bot.gotoTarget = null; bot.state.nav = null } goal = null }
    const close = () => { if (atTable === me) atTable = null; if (used) closeCrafting(); used = false }
    function finish (why) { result = { ok: !why, why }; if (why) bot.log('trade', `조합을 끝까지 못 했어요: ${why}`); halt(); if (!busy) close(); return result } // (at it: its batch ends by itself, then closes)
    function tick () {
      if (result) return busy ? null : result
      if (busy || bot.state.dead) return null
      const step = steps[0]
      if (!step) return finish()
      if (step.recipe.big && !bot.state.craftTable) return toTable()
      busy = used = true
      craftBatch(step, () => result || bot.state.dead, (n, why) => {
        busy = false
        if (n) onMade?.(step, n, why)
        if (result) return close()
        step.times -= n; tries = n ? 0 : tries + 1
        if (step.times <= 0) steps.shift()
        else if (tries >= 2) finish(why)
      })
      return null
    }
    function toTable () {
      if (!table) return finish('작업대가 없어요')
      const c = { x: table.x + 0.5, y: table.y + 0.5, z: table.z + 0.5 }; const now = Date.now()
      if (bot.dist3d(bot.state.me.pos, c) <= 3.5 && bot.canSeeBlock(table)) {
        halt()
        if (now - openedAt < 2500) return null
        if (++opens > 3) return finish('작업대가 안 열려요')
        openedAt = now; used = true; atTable = me; bot.closeInvScreen(); bot.aimAt(c)
        bot.clickBlock(table, bot.digFace(table), { x: 0.5, y: 0.5, z: 0.5 }); return null
      }
      if (bot.gotoTarget) return null
      if (++walks > 3) return finish('작업대까지 가지 못했어요')
      const cell = bot.chestStandCell(table) || table
      bot.startGoto({ x: cell.x, y: cell.y, z: cell.z }, { silent: true, task: true, timeoutSec: 60 }); goal = bot.gotoTarget
      return null
    }
    return me
  }
  if (process.env.BOT_TEST) global.__botCraft = { crafter, craftStep }
  // one trade of offer o with the open window: done(ok, why)
  function tradeOnce (o, done, tryNo = 0) {
    if (!bot.state.spawned) return done(false, '접속이 끊겼어요')
    const T = bot.state.trade
    if (!T || T.windowId == null) return done(false, '거래 창이 닫혔어요')
    const cost = priceA(o)
    let pay = slotsWith(o.buyA.name, cost)
    if (!pay.length) return done(false, `${bot.itemLabel(o.buyA.name)}이(가) 모자라요`)
    if (o.buyB?.name) return done(false, '두 가지를 내는 거래는 아직 못 해요')
    let to = slotFor(o.sell.name, o.sell.count); const emptied = to < 0
    if (emptied) { // the bag full: pay with a whole stack, what we get goes where it was (live 2026-12-31: 36 stacks of flesh, nothing sold)
      pay = slotsWith(o.buyA.name, cost, true); to = pay.find(p => p.count === bot.state.inventory[p.slot].count)?.slot ?? -1
      if (to < 0) return done(false, NO_ROOM)
    }
    const methods = (bot.data.tradeMethod ? [bot.data.tradeMethod, ...TRADE_METHODS.filter(x => x !== bot.data.tradeMethod)] : TRADE_METHODS).filter(x => (x === bot.data.tradeMethod || !badMethods('trade').includes(x)) && !((pay.length > 1 || emptied) && x.startsWith('slots'))) // (that window slot takes one stack)
    const m = methods[tryNo]
    if (!m) return done(false, '서버가 거래를 받아 주지 않았어요')
    if (o.netId == null) return done(false, '거래 번호(netId)가 없어요')
    const from = pay[0].slot; const it = bot.state.inventory[from]
    const go = consumes => {
      const req = makeRequest(o.netId, consumes, o.sell, to, m.endsWith('_results'), emptied)
      const entry = sendReq(req, { kind: 'trade', methodName: m, made: o.sell, to, emptied })
      request(entry, ok => {
        if (ok) { if (bot.data.tradeMethod !== m) { bot.data.tradeMethod = m; bot.saveData(); bot.log('trade', `거래 방식: ${m} (서버가 받아줬어요)`) } return done(true) }
        const retry = () => { bot.askInventory?.(); setTimeout(() => tradeOnce(o, done, tryNo + 1), 800) }
        // the cost left in the window's slot (live: 32 rotten flesh sat in it after a refused trade): back first
        const consumeFrom = consumes[0].source
        if (consumeFrom.slot_type.container_id === 'trade2_ingredient1') {
          const back = slotFor(o.buyA.name, cost) // (onto its own stack: live 2026-12-31, each refusal put half a stack in an empty slot until the bag was full)
          if (back < 0) return retry()
          const req2 = { request_id: newId(), actions: [{ type_id: 'place', legacy_type_id: ACT.place, count: cost, source: consumeFrom, destination: invRef(back, bot.state.inventory[back]?.raw?.stack_id) }], custom_names: [], cause: 'chat_public' }
          return request(sendReq(req2, { kind: 'trade-back', methodName: m, made: o.buyA, to: back }), retry)
        }
        retry()
      })
    }
    if (m.startsWith('slots')) { // the cost into the window's first ingredient slot first
      const id = newId()
      const req = { request_id: id, actions: [{ type_id: 'place', legacy_type_id: ACT.place, count: cost, source: invRef(from, it.raw?.stack_id), destination: ref('trade2_ingredient1', 4, 0) }], custom_names: [], cause: 'chat_public' }
      const entry = sendReq(req, { kind: 'trade-slot', methodName: m })
      request(entry, ok => {
        if (!ok) { bot.askInventory?.(); return setTimeout(() => tradeOnce(o, done, tryNo + 1), 800) }
        const stackId = (entry.response?.containers || []).flatMap(c => c.slots || []).find(s => s.slot === 4)?.item_stack_id
        go([{ count: cost, source: ref('trade2_ingredient1', 4, stackId ?? 0) }])
      })
    } else go(pay.map(p => ({ count: p.count, source: invRef(p.slot, bot.state.inventory[p.slot].raw?.stack_id) })))
  }

  // ---- the trading round: a Brain job ----
  // fetch (the source chests: what the deals pay with, then what the rest of it can be made from) → craft (that, and gold
  // blocks into ingots; materials left over back into their chest) → walk (to the shop place)
  // → next (the nearest villager not done yet that a deal we can still pay for is with: walk up to it, open, trade every
  // offer in the deals until it's used up or we run out, close) → deposit (what we got into the dest chests) → done, with a report
  const payOf = D => D.give === 'gold_block' ? 'gold_ingot' : D.give // (null: whatever we hold — a plan's trade)
  const leftOf = (D, R) => D.want && (R.bought.get(D) || 0) >= D.want ? 0 : D.count === 'max' ? Infinity : (D.give === 'gold_block' ? 9 : 1) * D.count - (R.paid.get(D) || 0)
  // still enough of what D pays with for one more trade, at the lowest price seen for it (one we never saw: any at all will do)
  const canPay = (D, R) => !D.give || Math.min(leftOf(D, R), count(payOf(D))) >= (cheapest[`${payOf(D)}>${D.get}`] || 1)
  const withProf = (D, prof) => D.prof === 'any' || D.prof === prof
  const asBlocks = () => Math.floor(count('gold_ingot') / 9)
  const held = g => count(g) + (g === 'gold_block' ? asBlocks() : 0)
  // the chests to go round for what the deals pay with, in order: [[name, [give, …]]]
  function sourcesOf (O) {
    const by = new Map()
    for (const D of O.deals) for (const n of D.from || []) { const name = bot.findChestName(n); if (name) by.set(name, [...(by.get(name) || []), D.give]) }
    return [...by]
  }
  // how many of each to have when we set off: { give: n }. 'max': the empty slots the others leave, shared equally, less one
  // for each kind of thing we get and one to spare (gold blocks: as many as their ingots fit in)
  function wants (deals) {
    const stack = g => g === 'gold_block' ? 64 / 9 : bot.state.world?.registry?.itemsByName?.[g]?.stackSize ?? 64
    const max = [...new Set(deals.filter(D => D.count === 'max').map(D => D.give))]; const want = {}
    for (const D of deals) if (!max.includes(D.give)) want[D.give] = (want[D.give] || 0) + D.count
    let free = -1 - new Set(deals.map(D => D.get)).size
    for (let i = 0; i < 36; i++) if (!bot.state.inventory[i]) free++
    for (const g in want) free -= Math.ceil(Math.max(0, want[g] - held(g)) / stack(g))
    const each = Math.max(0, Math.floor(free / max.length))
    for (const g of max) want[g] = g === 'gold_block' ? held(g) + Math.floor(each * stack(g)) : (Math.ceil(held(g) / stack(g)) + each) * stack(g)
    return want
  }
  // materials in our bag for crafting, and the chest they came from: known after a round cut short too (data.json)
  const mats = () => (bot.data.tradeMats = bot.data.tradeMats || {})
  function addMat (item, n, from) {
    const M = mats(); if (!M[item] && n <= 0) return
    M[item] = { n: (M[item]?.n || 0) + n, from: from || M[item].from }; if (M[item].n <= 0) delete M[item]
  }
  const PHASE_KO = { fetch: '재료 꺼내는 중', craft: '거래할 물건 만드는 중', walk: '상점으로 가는 중', next: '거래할 주민 찾는 중', approach: '주민에게 가는 중', open: '거래 창 여는 중', trade: '거래하는 중', deposit: '받은 물건 넣는 중' }
  class TradeRunJob extends Job {
    constructor (R, O) {
      super('주민 거래', { everyTicks: 5, offset: 3 })
      this.R = R; this.O = O; this.order = 4
      this.ph = new Phases({
        fetch: { enter: () => this.fetch() },
        craft: { tick: () => this.craft() },
        walk: { enter: () => { this.R.walks = 0 }, tick: () => this.walk() },
        next: { tick: () => this.next() },
        approach: { enter: () => { this.R.tries = 0 }, tick: () => this.approach() },
        open: { enter: () => { this.R.opens = 0; this.R.openAt = 0 }, tick: () => this.open() },
        trade: { tick: () => this.trade() },
        deposit: { enter: () => this.deposit() }
      }, 'fetch', { log: msg => bot.log('brain', `주민 거래 단계: ${msg}`) })
    }

    tick () {
      if (bot.state.dead) return 'running'
      const min = (Date.now() - this.R.startedAt) / 60000
      if (min > 25) return { result: 'failed', why: `주민 거래가 너무 오래 걸려서 멈췄어요 (${summary(this.R, this.O)})` }
      if (min > 15 && ['next', 'approach', 'open', 'trade'].includes(this.ph.name) && !this.R.waiting) { // (what we got so far goes into the chest)
        bot.log('trade', '15분이 지나서 거래는 여기까지 하고 받은 물건을 넣으러 가요')
        if (bot.gotoTarget?.trade) { bot.gotoTarget = null; bot.state.nav = null }
        this.ph.go('deposit'); return
      }
      const r = this.ph.tick()
      return r === 'failed' ? { result: r, why: this.why } : r
    }

    exit (result) { closeTrade(); this.R.crafter?.cancel(); if (bot.gotoTarget?.trade) { bot.gotoTarget = null; bot.state.nav = null } if (result === 'cancelled') bot.log('info', '주민 거래 중지') }
    status () { return `주민 거래: ${this.ph.name === 'next' && this.R.bedSince ? '주민이 일어나기를 기다리는 중' : PHASE_KO[this.ph.name] || this.ph.name} (${summary(this.R, this.O, true)})` }

    // a chest job on top of us; when it ends we hear it here
    resume (child) { if (this.ph.name === 'fetch') this.fetchNext(); else if (this.ph.name === 'craft') { const T = this.R.chestT; this.R.chestT = null; for (const i in T?.put) addMat(i, -T.put[i]); bot.saveData() } else if (this.ph.name === 'deposit') this.depositNext() }

    // each source chest in turn (live: the flesh and the gold blocks were in different chests), taking what's still
    // short of the deals' counts (the chest job counts what we already hold)
    fetch () { for (const i in mats()) addMat(i, Math.min(0, count(i) - mats()[i].n)); this.R.want = this.R.plan = this.R.chestT = null; this.R.left = new Map(); this.R.backI = 0; this.R.back = new Set(); this.R.sources = this.O.fetch ? sourcesOf(this.O) : []; this.R.srcI = 0; if (this.O.fetch && !this.R.sources.length) bot.log('trade', '재료 상자가 정해지지 않았어요: 가진 것으로만 거래해요'); setTimeout(() => this.ph.name === 'fetch' && this.fetchNext(), 0) }
    fetchNext () {
      const R = this.R; const take = {}; const was = R.chestT; R.chestT = null
      if (was) { // (the chest job that just ended)
        const left = {}; for (const it of was.left || []) if (plain(it)) left[it.name] = (left[it.name] || 0) + it.count
        R.left.set(was.name, left)
        R.table = R.table || bot.findVisible(['crafting_table'], 12, 1)[0]
        if (R.plan) { for (const i in was.took) addMat(i, was.took[i], was.name); bot.saveData() }
      }
      if (R.plan) return this.fetchMats()
      while (R.backI < R.sources.length) { // the bag too full for what we get: some of what we pay with back first
        const [name, gives] = R.sources[R.backI++]; const putSlots = this.spare(gives); if (!putSlots.length) continue
        for (const i of putSlots) R.back.add(bot.state.inventory[i].name)
        const c = bot.data.chests[name]; bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, exact: true, put: [], putSlots, take: {} }, reply: msg => bot.log('trade', `[재료 상자 ${name}] 가방이 꽉 차서 되돌려 놓기: ${msg}`) }, { parent: this }); return
      }
      if (!R.want) { R.want = this.O.fetch ? wants(this.O.deals.filter(D => D.from?.some(n => bot.findChestName(n)))) : {}; for (const g of R.back) R.want[g] = Math.min(R.want[g], held(g)) } // (not out again)
      for (const g in R.want) if (held(g) < R.want[g]) take[g] = R.want[g] - (g === 'gold_block' ? asBlocks() : 0)
      while (R.srcI < R.sources.length && !R.sources[R.srcI][1].some(g => take[g])) R.srcI++ // (nothing short that is kept in it)
      if (R.srcI >= R.sources.length) { R.plan = this.planCraft(); return this.fetchMats() }
      const [name, gives] = R.sources[R.srcI++]; const c = bot.data.chests[name]
      for (const g in take) if (!gives.includes(g)) delete take[g]
      R.chestT = bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, exact: true, put: [], take }, reply: msg => bot.log('trade', `[재료 상자 ${name}] ${msg}`) }, { parent: this })
    }

    // still short of something, and none of it left in its chests: what it can be crafted from there (asked for 2027-01-01)
    planCraft () {
      const R = this.R; const none = { steps: [], take: new Map() }
      if (!this.O.fetch || R.noRoom) return none
      const goods = Object.keys(R.want).filter(g => g !== 'gold_block' && count(g) < R.want[g] && !R.back.has(g))
        .map(give => ({ give, n: R.want[give] - count(give), from: R.sources.filter(([, gives]) => gives.includes(give)).map(([n]) => n).filter(n => R.left.has(n)) }))
        .filter(G => !G.from.some(n => R.left.get(n)[G.give])) // (some left: it's the bag that is full)
      if (!goods.length) return none
      const spare = {}; for (const [i, M] of Object.entries(mats())) if (!goods.some(G => G.give === i)) spare[i] = Math.min(M.n, count(i))
      let slots = Object.entries(spare).reduce((a, [i, n]) => a + Math.ceil(n / stackOf(i)), 0)
      for (let i = 0; i < 36; i++) if (!bot.state.inventory[i]) slots++
      const o = { goods, left: R.left, spare, slots, keep: 1 + new Set(this.O.deals.map(D => D.get)).size, stackOf }; const plan = planCrafts(bot.state.recipes, { ...o, table: !!R.table })
      if (!R.table) { // (would one have helped?)
        const more = planCrafts(bot.state.recipes, { ...o, table: true }).made; const ko = Object.keys(more).filter(g => more[g] > (plan.made[g] || 0)).map(g => bot.itemLabel(g))
        if (ko.length) R.craftWhy = `재료 상자에서 보이는 곳(12블록 안)에 작업대가 없어서 ${bot.withEul(ko.join(', '))} 더 만들지 못했어요`
      }
      if (plan.steps.length) bot.log('trade', `모자란 것은 만들어서 팔아요: ${list(plan.made)} (${[...plan.take].map(([n, o]) => `'${n}'에서 ${list(o)}`).join(', ') || '가방에 남은 재료로'})`)
      return plan
    }

    // the chests the plan's materials are in, one by one
    fetchMats () {
      const R = this.R; const next = R.plan.take.entries().next().value
      if (!next) return this.ph.go('craft')
      const [name, items] = next; const c = bot.data.chests[name]; R.plan.take.delete(name)
      const take = Object.fromEntries(Object.entries(items).map(([i, n]) => [i, count(i) + n]))
      R.chestT = bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, exact: true, put: [], take }, reply: msg => bot.log('trade', `[조합 재료 상자 ${name}] ${msg}`) }, { parent: this })
    }

    // a stack of what we pay with that isn't whole: a trade may use it up, and leave its slot for what we get
    canEmpty () { return bot.state.inventory.slice(0, 36).some(it => it && it.count < (bot.state.world?.registry?.itemsByName?.[it.name]?.stackSize ?? 64) && this.O.deals.some(D => !D.give || payOf(D) === it.name)) }
    // the slots to put back (the smallest stacks of `gives`, one of each kept) for a free slot per thing we get and one to spare
    spare (gives) {
      const inv = bot.state.inventory.slice(0, 36); const last = new Set(gives)
      const short = 1 + new Set(this.O.deals.map(D => D.get)).size - Array.from({ length: 36 }, (_, i) => inv[i]).filter(it => !it).length
      if (short <= 0 || (!this.R.noRoom && this.canEmpty())) return [] // (a trade makes room itself: no walk back to a chest that may be far off, or full)
      return inv.map((it, i) => ({ it, i })).filter(x => x.it && gives.includes(x.it.name)).sort((a, b) => b.it.count - a.it.count || b.i - a.i)
        .filter(x => !last.delete(x.it.name)).reverse().slice(0, short).map(x => x.i)
    }

    craft () {
      const R = this.R
      if (!R.crafter) { // (asked for with gold blocks: those into ingots first)
        const blocks = this.O.craft ? count('gold_block') - (mats().gold_block?.n || 0) : 0; const gold = blocks > 0 && craftStep('gold_ingot', 'gold_block', blocks); const gems = this.O.buy ? count('emerald_block') : 0; const gem = gems > 0 && craftStep('emerald', 'emerald_block', gems)
        if (blocks > 0 && !gold) R.craftWhy = '금 블록 조합법을 몰라요 (서버가 보내 주지 않았어요)'
        R.crafter = crafter({
          steps: [...(gold ? [gold] : []), ...(gem ? [gem] : []), ...(R.plan?.steps || [])],
          table: R.table,
          onMade: (step, n, why) => {
            const { out } = step.recipe
            for (const c of step.cells) if (c) addMat(c, -n)
            if (this.O.deals.some(D => payOf(D) === out.name)) R.made[out.name] = (R.made[out.name] || 0) + n * out.count
            else addMat(out.name, n * out.count, mats()[step.cells.find(c => mats()[c])]?.from || R.sources[0]?.[0])
            bot.saveData(); bot.log('trade', `조합: ${bot.itemLabel(out.name)} ${n * out.count}개${why ? ` (${why})` : ''}`)
          }
        })
      }
      const r = R.crafter.tick(); if (!r) return
      if (!r.ok) R.craftWhy = `조합을 끝까지 못 했어요: ${r.why}`
      if (this.putBack()) return
      if (this.O.deals.every(D => slotFor(D.get, 1) < 0) && (R.noRoom || !this.canEmpty())) { this.why = '가방에 받은 물건을 넣을 빈칸이 없어서 거래하러 가지 않았어요. 한 칸 이상 비워 주세요'; return 'failed' }
      R.crafter = null; return this.ph.go('walk')
    }

    // materials of ours that nothing was made from: back into the chest they came from (each chest once; full, or a stack
    // mixed with our own things: kept in mind for the next round). true: on our way
    putBack () {
      const R = this.R; if (!this.O.fetch) return false
      const M = mats(); const by = new Map(); R.putBack = R.putBack || new Set()
      bot.state.inventory.slice(0, 36).map((it, i) => ({ it, i })).filter(x => plain(x.it) && M[x.it.name] && !this.O.deals.some(D => payOf(D) === x.it.name)).sort((a, b) => a.it.count - b.it.count).reduce((left, { it, i }) => {
        const n = left[it.name] ?? M[it.name].n; const name = bot.findChestName(M[it.name].from)
        if (it.count <= n && name && !R.putBack.has(name)) { by.set(name, [...(by.get(name) || []), i]); left[it.name] = n - it.count }
        return left
      }, {})
      const next = by.entries().next().value; if (!next) return false
      const [name, putSlots] = next; const c = bot.data.chests[name]; R.putBack.add(name)
      R.chestT = bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, exact: true, put: [], putSlots, take: {} }, reply: msg => bot.log('trade', `[조합 재료 상자 ${name}] 남은 재료 되돌려 놓기: ${msg}`) }, { parent: this })
      return true
    }

    walk () {
      const R = this.R; const c = areaCenter(this.O.area)
      if (!c) { this.why = `상점 장소 '${this.O.area}'가 저장돼 있지 않아요 (${bot.PREFIX}save ${this.O.area})`; return 'failed' }
      if (!this.O.deals.some(D => canPay(D, R))) return this.ph.go('next') // (nothing to trade with: no walk there. next says so)
      if (bot.dist2d(bot.state.me.pos, c) <= 6 && Math.abs(bot.toFeet(bot.state.me.pos).y - c.y) < 4 && !bot.onLadder()) { if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } return this.ph.go('next') }
      if (bot.gotoTarget) return
      if (R.walks++ >= 3) return this.ph.go('next') // (as close as we got: look from here)
      bot.startGoto({ x: c.x, y: c.y, z: c.z }, { silent: true, task: true, timeoutSec: 240, yTol: 2 }); if (bot.gotoTarget) bot.gotoTarget.trade = true
    }

    // the nearest villager we haven't done, of a profession we still have something to give
    next () {
      const R = this.R; const O = this.O; const c = areaCenter(O.area) || bot.toFeet(bot.state.me.pos); const s = O
      const can = O.deals.filter(D => canPay(D, R) && leftOf(D, R) > 0)
      if (!can.length) { bot.log('trade', '거래할 물건이 다 떨어졌어요: 여기서 끝내요'); return this.ph.go('deposit') } // (live 2026-12-31: 9 flesh left, 30 more clerics opened for nothing)
      const me = bot.toFeet(bot.state.me.pos); const cheap = O.buy && this.cheapest(can)
      let best = null; let abed = false
      for (const [id, mob] of bot.state.mobs) {
        if (!isVillager(mob) || (cheap ? !cheap.has(mob.uid) : R.done.has(id)) || R.skip.has(id)) continue
        if (bot.dist2d(mob.pos, c) > s.radius || Math.abs(mob.pos.y - c.y) > s.height) continue
        const prof = profOf(mob); if (prof && !can.some(D => withProf(D, prof))) continue // (live 2026-12-30: 143 others before the first cleric, one by one)
        if (inBed(mob)) { abed = true; continue }
        const d = bot.dist3d(mob.pos, me) + Math.abs(mob.pos.y - me.y) * 2 // (floors count extra: same floor first)
        if (!best || d < best.d) best = { id, d }
      }
      if (!best && abed && !R.auto && !R.done.size) { // all asleep: out of reach from the counter (live 2026-12-30). Until they're up, a minute more by day
        if (R.bedSince == null) O.say?.(`${bot.withI(O.profKo)} 모두 자고 있어요. 일어날 때까지 상점에서 기다릴게요`)
        if (R.bedSince == null || bot.isNight(bot.state.time)) R.startedAt = R.bedSince = Date.now()
        if (Date.now() - R.bedSince < 60000) return
      }
      if (!best) { bot.log('trade', `더 거래할 ${bot.withI(O.profKo)} 없어요 (거래한 ${O.profKo} ${R.done.size}명)`); return this.ph.go('deposit') }
      R.target = best.id; R.seen.add(best.id)
      this.ph.go('approach')
    }

    // where to buy: the villagers of the trade we have no price of yet, all of them; then those whose price is among the cheapest that
    // give us the number we want. → uids; how many of what from which of them: R.quota (`D's item uid` → n), worked out again after each trade
    cheapest (deals) {
      const R = this.R; const c = areaCenter(this.O.area) || bot.toFeet(bot.state.me.pos); const ids = new Map()
      for (const [id, mob] of bot.state.mobs) {
        const prof = isVillager(mob) && !R.skip.has(id) && !inBed(mob) && bot.dist2d(mob.pos, c) <= this.O.radius && Math.abs(mob.pos.y - c.y) <= this.O.height && profOf(mob)
        if (prof && deals.some(D => withProf(D, prof))) ids.set(mob.uid, id)
      }
      const unseen = [...ids].filter(([uid, id]) => !pricesHere()[uid] && !R.done.has(id)).map(([uid]) => uid)
      R.quota = new Map()
      if (unseen.length) return new Set(unseen)
      const out = new Set()
      for (const D of deals) {
        let n = D.want - (R.bought.get(D) || 0)
        for (const x of offersFor(D.get, [...ids.keys()])) {
          if (n <= 0) break
          if (R.badOffer.has(`${ids.get(x.uid)}:${x.i}`) || x.price > count('emerald')) continue
          R.quota.set(`${D.get} ${x.uid}`, Math.min(n, x.left)); n -= x.left; out.add(x.uid)
        }
      }
      return out
    }

    approach () {
      const R = this.R; const mob = bot.state.mobs.get(R.target)
      if (!mob) { R.skip.add(R.target); return this.ph.go('next') }
      if (inBed(mob)) { if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } return this.ph.go('next') } // (off to bed on our way, by day too in a thunderstorm: live 2026-12-30, 3 minutes up and down the ladder)
      const eye = bot.state.me.pos
      const d = bot.dist3d(eye, { x: mob.pos.x, y: mob.pos.y + 1, z: mob.pos.z })
      if (d <= (bot.gotoTarget ? 3 : 3.5) && bot.canSeeMob(mob) && !(bot.gotoTarget && bot.onLadder())) { // (there: a walk ends up to 0.8 short of its cell, 3.01 from one behind its counter)
        if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } return this.ph.go('open') }
      if (bot.gotoTarget) return
      if (R.tries++ >= 3) { R.skip.add(R.target); bot.log('trade', `주민 ${R.target}에게 가지 못했어요 (${bot.fmt(mob.pos)})`); return this.ph.go('next') }
      const L = tradeCells(mob).filter(c => !bot.state.pf.shutIn({ ...c, yTolerance: 1 }, 0.8))
      const to = L[(R.tries - 1) % L.length] || mob.pos
      // (within: a block short of the front of its stall, the stall's side wall hides it)
      bot.startGoto({ x: to.x, y: to.y, z: to.z }, { silent: true, task: true, timeoutSec: 60, yTol: 1, within: 0.4 }); if (bot.gotoTarget) bot.gotoTarget.trade = true
    }

    open () {
      const R = this.R; const T = bot.state.trade
      if (T?.villagerId === R.target && T.windowId != null) {
        const mob = bot.state.mobs.get(R.target); R.prof = (mob && profOf(mob)) || titleProf(T)
        if (!this.O.deals.some(D => withProf(D, R.prof))) { bot.log('trade', `${bot.withI(this.O.profKo)} 아니에요 (${T.displayName}): 다음`); closeTrade(); R.skip.add(R.target); return this.ph.go('next') }
        R.offer = null
        return this.ph.go('trade')
      }
      const now = Date.now()
      if (now - R.openAt < 2500) return
      if (R.opens++ >= 3) { bot.log('trade', `주민 ${R.target}이(가) 거래 창을 열어 주지 않았어요`); bot.state.trade = null; R.skip.add(R.target); return this.ph.go('next') }
      R.openAt = now
      bot.state.trade = { villagerId: R.target }
      openTrade(R.target)
    }

    // one trade at a time; the offer list comes back from the server after each one (uses go up)
    trade () {
      const R = this.R; const T = bot.state.trade
      if (R.waiting) return
      if (!T || T.windowId == null || T.closedByServer) { R.done.set(R.target, R.prof); return this.ph.go('next') }
      let o; let D; const uid = bot.state.mobs.get(R.target)?.uid // (not the window's villager_unique_id: another number there. Live 2027-01-02)
      if (this.O.buy && uid) { notePrices(uid, T.offers); this.cheapest(this.O.deals.filter(d => leftOf(d, R) > 0)) } // (its prices, now that we see them)
      for (D of this.O.deals) {
        if (!withProf(D, R.prof)) continue
        const pay = payOf(D); const left = leftOf(D, R)
        const fits = T.offers.filter(x => x.buyA && (!pay || x.buyA.name === pay) && !x.buyB?.name && x.sell?.name === D.get && x.uses < x.maxUses && !R.badOffer.has(`${R.target}:${x.i}`))
        if (this.O.buy) { o = R.quota.get(`${D.get} ${uid}`) > 0 && fits.find(x => !tooDear(x) && priceA(x) <= count('emerald')); if (o) break; continue }
        if (fits.some(tooDear)) R.dear.add(R.target)
        o = fits.find(x => !tooDear(x) && priceA(x) <= Math.min(left, count(x.buyA.name)))
        if (o) break
      }
      if (!o) { R.done.set(R.target, R.prof); bot.log('trade', `${PROFS[R.prof] || '주민'} ${R.target}: 거래 끝`); closeTrade(); return this.ph.go('next') }
      R.waiting = true
      const price = priceA(o)
      tradeOnce(o, (ok, why) => {
        R.waiting = false
        if (ok) { R.got[o.sell.name] = (R.got[o.sell.name] || 0) + o.sell.count; R.used[o.buyA.name] = (R.used[o.buyA.name] || 0) + price; R.paid.set(D, (R.paid.get(D) || 0) + price); R.bought.set(D, (R.bought.get(D) || 0) + o.sell.count); o.uses++ } else { bot.log('trade', `거래 실패: ${why}`); R.badOffer.add(`${R.target}:${o.i}`) }
        if (why === NO_ROOM && !R.noRoom && this.ph.name === 'trade') { R.noRoom = true; closeTrade(); this.ph.go('fetch') } // (the price didn't use a stack up: some back into the chest after all. No use asking the others)
      })
    }

    deposit () {
      this.R.dests = this.O.dests.filter(n => bot.findChestName(n)); this.R.dstI = 0
      closeTrade(); setTimeout(() => this.ph.name === 'deposit' && this.depositNext(), 0)
    }

    // each dest chest in turn, while we still hold some of what we trade for (the one before full, or out of reach). Tools
    // and armor: only what we bought, not our own
    depositNext () {
      const R = this.R; const gets = [...new Set(this.O.deals.map(D => D.get))]
      const putSlots = bot.state.inventory.slice(0, 36).flatMap((it, i) => it && GEAR.test(it.name) && gets.includes(it.name) && R.own[i] !== it.name ? [i] : [])
      const put = gets.filter(n => !GEAR.test(n) && count(n))
      if (R.dstI >= R.dests.length || (!put.length && !putSlots.length)) return this.ph.go('done')
      const name = bot.findChestName(R.dests[R.dstI++]); const c = bot.data.chests[name]
      bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, exact: true, put, putSlots, take: {} }, reply: msg => bot.log('trade', `[받은 물건 상자 ${name}] ${msg}`) }, { parent: this })
    }
  }
  function areaCenter (area) {
    const key = bot.findPlaceName(area) || area
    const p = bot.data.bookmarks?.[key]
    return p ? { x: p.x, y: p.y, z: p.z } : null
  }
  const list = o => Object.entries(o).map(([n, c]) => `${bot.itemLabel(n)} ${c}개`).join(', ')
  function summary (R, O, short) {
    const by = {}; for (const p of R.done.values()) { const ko = PROFS[p] || '주민'; by[ko] = (by[ko] || 0) + 1 }
    const who = Object.entries(by).map(([ko, n]) => `${ko} ${n}명`).join('·') || `${O.profKo} 0명`
    return `${who}, ${list(R.got) || '받은 것 없음'}${short ? '' : `${Object.keys(R.used).length ? ` (${list(R.used)} 씀)` : ''}${Object.keys(R.made).length ? `, ${list(R.made)} 만듦` : ''}${R.dear.size ? ` · 가격이 원래의 ${MAX_RISE}배를 넘은 주민 ${R.dear.size}명은 건너뛰었어요 (내리면 다음 거래 때 다시 해요)` : ''}${R.craftWhy ? ` · ${R.craftWhy}` : ''}`}`
  }
  const dealText = D => `${PROFS[D.prof]}: ${D.give ? bot.itemLabel(D.give) : '가진 것'}${D.count === 'max' ? ' 가득' : Number.isFinite(D.count) ? ` ${D.count}개` : ''} → ${bot.itemLabel(D.get)}`
  // the !trade settings as a trading round's options (opts: another round — a plan's trade step: tasks/plan.js)
  // only: one trade of the list, by itself
  function tradeOpts (o = null, only = null) {
    const s = S()
    if (o?.deals) return { dests: [], area: s.area, radius: s.radius, height: s.height, ...o, profKo: [...new Set(o.deals.map(D => PROFS[D.prof]))].join('·') }
    const deals = o ? [{ prof: PROFS[o.prof] ? o.prof : 'cleric', give: o.give || null, get: o.get || 'emerald', count: Infinity }] : only ? [only] : s.deals
    const O = o ? { dests: [], area: o.area, radius: o.radius || 24, height: o.height || 8, craft: o.give === 'gold_ingot' || o.give === 'gold_block' } : { dests: bot.jobChests('tradeTo'), area: s.area, radius: s.radius, height: s.height, craft: deals.some(D => D.give === 'gold_block'), fetch: true }
    return { ...O, deals, profKo: [...new Set(deals.map(D => PROFS[D.prof]))].join('·') }
  }
  // onDone(result, why, message): for a plan's trade step
  function startTradeRun (reply, { auto = false, opts = null, only = null, onDone = null, parent = null } = {}) {
    if (bot.state.tradeRun) { reply('이미 주민 거래 중이에요'); onDone?.('failed', '이미 주민 거래 중이에요'); return }
    const O = { ...tradeOpts(opts, only), say: reply }
    if (!O.deals.length) { const why = `거래할 것이 정해지지 않았어요 (웹의 거래 설정 또는 ${bot.PREFIX}trade add)`; reply(why); onDone?.('failed', why); return }
    const R = bot.state.tradeRun = { startedAt: Date.now(), done: new Map(), skip: new Set(), seen: new Set(), badOffer: new Set(), dear: new Set(), got: {}, used: {}, paid: new Map(), bought: new Map(), quota: new Map(), own: bot.state.inventory.map(it => it?.name), made: {}, auto }
    bot.gotoTarget = null; bot.followTarget = ''; if (!parent) bot.cancelTasks(); bot.state.nav = null // (a walk left over: the round waited for it to end, live 2026-12-31)
    bot.brain.start(new TradeRunJob(R, O), {
      parent,
      onEnd: ({ result, why }) => {
        bot.state.tradeRun = null; closeTrade()
        const msg = result === 'done' ? `주민 거래 끝: ${summary(R, O)}` : result === 'cancelled' ? '' : (why || `주민 거래 실패: ${summary(R, O)}`)
        onDone?.(result, why, msg)
        if (!msg) return
        if (!auto) bot.log('trade', msg) // (an automatic round's reply is the log already)
        reply(msg); if (auto) bot.notify(msg)
      }
    })
    if (opts) reply(`주민 거래 시작: '${O.area}' 에서 ${dealText(O.deals[0])}`)
    else reply(`주민 거래 시작: '${sourcesOf(O).map(([n]) => n).join(', ') || '(재료 상자 없음)'}' 상자에서 재료를 꺼내 '${O.area}' 에서 거래하고 (${O.deals.map(dealText).join(' / ')}) 받은 물건은 '${O.dests.join(', ') || '(상자 없음)'}' 상자에 넣을게요`)
  }

  // ---- twice a day ----
  // at each of the set times of day (game ticks 0–24000), once per game day, when we're free (nothing else asked of us)
  function tradeSchedule () {
    const s = S()
    if (!s.enabled || bot.state.tradeRun || bot.state.stockRun || bot.state.dead || !bot.state.spawned) return
    if (bot.state.time == null) return
    const t = ((Number(bot.state.time) % 24000) + 24000) % 24000; const day = bot.gameDay(bot.state.time)
    const D = bot.data.tradeDone = bot.data.tradeDone || {}
    for (const at of s.times) {
      const key = `${day}:${at}`
      if (t < at || t > at + 6000 || D[key]) continue
      if (bot.busyOtherwise?.() || bot.gotoTarget) return // (after what we're doing)
      D[key] = true; for (const k of Object.keys(D)) if (Number(k.split(':')[0]) < day - 2) delete D[k]
      bot.saveData()
      bot.log('trade', `주민 거래 시간이에요 (${day}일째, ${at})`)
      return startTradeRun(msg => bot.log('trade', msg), { auto: true })
    }
  }

  // !trade craft [n]: n gold blocks into ingots, here and now
  function craftCommand (n, reply) {
    let made = 0
    const step = () => {
      const blocks = Math.min(n - made, count('gold_block')); const gold = craftStep('gold_ingot', 'gold_block', blocks)
      if (blocks <= 0) { bot.closeInvScreen(); reply(`금 주괴 ${made * 9}개 만들었어요`); return }
      if (!gold) { reply('금 블록 조합법을 몰라요 (서버가 보내 주지 않았어요)'); return }
      craftBatch(gold, () => !bot.state.spawned || bot.state.dead, (k, why) => { made += k; if (!k) { bot.closeInvScreen(); reply(`금 주괴를 못 만들었어요: ${why} (${made * 9}개 만듦)`); return } step() })
    }
    step()
  }
  // !trade villagers: the villagers we know of, nearest first (where, profession value)
  function listVillagers (reply) {
    const me = bot.toFeet(bot.state.me.pos)
    const list = [...bot.state.mobs.entries()].filter(([, mob]) => isVillager(mob)).map(([id, mob]) => ({ id, mob, d: bot.dist3d(mob.pos, me) })).sort((a, b) => a.d - b.d)
    if (!list.length) { reply('보이는 주민이 없어요'); return }
    bot.log('trade', `주민 ${list.length}명: ${list.map(v => `${v.id} 직업 ${profOf(v.mob) || '?'} ${bot.fmt(v.mob.pos)} ${v.d.toFixed(0)}m`).join(' | ')}`)
    reply(`주민 ${list.length}명 (성직자 ${list.filter(v => profOf(v.mob) === 'cleric').length}명), 가까운 곳: ${list.slice(0, 5).map(v => `${bot.fmt(v.mob.pos)} 직업 ${profOf(v.mob) || '?'}`).join(', ')}`)
  }
  return { PROFS, buyCost, craftCommand, crafter, craftStep, dealText, finishTradeRequest, listVillagers, startTradeRun, tradeLook, tradeSchedule, tradeSettings }
}
module.exports.PROFS = PROFS
