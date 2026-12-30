// trade: trading with villagers (asked for 2026-12-13: twice a day — when villagers restock — rotten flesh and gold
// from gold_factory's store to every cleric in the shop building, the emeralds into a chest in the shop).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job, Phases } = require('../brain')

module.exports = function install (bot) {
  // ---- settings (per bot: !trade …) ----
  // (the chests: bot.jobChests('tradeFrom' / 'tradeTo'), the world's) area: a saved place (!save) the clerics are round, radius / height: how far
  // round it (the shop is 10+ floors); times: game times of day (0–24000) to go at — villagers restock up to twice a
  // day while they work (~2000–9000); flesh / goldBlocks: how many to carry each round
  const DEFAULTS = { enabled: false, area: 'shop', radius: 24, height: 48, times: [2500, 8500], flesh: 320, goldBlocks: 32 }
  function tradeSettings () { const s = bot.data.settings.trade = { ...DEFAULTS, ...(bot.data.settings.trade || {}) }; return s }
  const S = tradeSettings
  const BUYS = new Set(['rotten_flesh', 'gold_ingot']) // (a cleric's: 32 rotten flesh → 1 emerald, 3 gold ingots → 1 emerald)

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
  // how many of an offer's buyA it really takes (economy trades: buyCountA is the price now, buyA.Count the base)
  const priceA = o => o.buyCountA > 0 ? o.buyCountA : o.buyA?.count || 0
  bot.client.on('update_trade', p => {
    const offers = readOffers(p.offers)
    const T = bot.state.trade = { ...(bot.state.trade || {}), windowId: p.window_id, windowType: p.window_type, villagerUid: String(p.villager_unique_id), tier: p.trade_tier, displayName: p.display_name, offers, at: Date.now() }
    bot.log('trade', `거래 창: ${p.display_name} (창 ${p.window_id}, 단계 ${p.trade_tier}, 거래 ${offers.length}개): ${offers.map(o => `${o.buyA?.name} ${priceA(o)}→${o.sell?.name} ${o.sell?.count} ${o.uses}/${o.maxUses} #${o.netId}`).join(' | ')}`)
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
  const isCleric = T => /cleric|성직자/i.test(T?.displayName || '')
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
  // Crafting a gold block into 9 ingots the same way (data.craftMethod), from our 2×2 grid ('grid': slot 28).
  // the action type sent again as a byte ('legacy_type_id'): the numbering from before 1.26.40, when 'place in /
  // take out container' (7, 8) were still in the list — craft_recipe 12, results 19 (live: 10 there, the new index,
  // and the server dropped us on every craft; place 1 / consume 5 are the same either way)
  const ACT = { take: 0, place: 1, consume: 5, craft_recipe: 12, results_deprecated: 19 }
  // (vanilla-like first: the cost / block moved into the window's own slot, the results action — live: a request
  //  consuming straight from the hotbar got the bot disconnected, no answer)
  //  …and no results_deprecated action: with it the server dropped us both for a craft and for a trade (live,
  //  1.26.70); 'grid' crafted fine)
  const TRADE_METHODS = ['direct', 'slots', 'direct_results', 'slots_results'] // (live: 'slots' took one trade, then error 49; 'direct' every time)
  const CRAFT_METHODS = ['grid', 'direct', 'grid_results', 'direct_results']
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
    noteSending(String(extra.kind).replace(/-.*/, ''), extra.methodName)
    bot.log('trade', `요청 보냄 (${extra.kind} ${extra.methodName}): ${JSON.stringify(request.actions, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`)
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
  const count = name => bot.state.inventory.reduce((a, it, i) => a + (i < 36 && it?.name === name ? it.count : 0), 0)
  // one request: craft_recipe(netId), consume(cost from `from`), [results], the made item → our slot `to`
  function makeRequest (netId, consumes, made, to, withResults) {
    const id = newId()
    const actions = [{ type_id: 'craft_recipe', legacy_type_id: ACT.craft_recipe, recipe_network_id: netId, times_crafted: 1 }]
    if (withResults) actions.push({ type_id: 'results_deprecated', legacy_type_id: ACT.results_deprecated, result_items: [{ type: 'name', legacy_type: 1, name: `minecraft:${made.name}`, metadata: 0 }], times_crafted: 1 })
    for (const c of consumes) actions.push({ type_id: 'consume', legacy_type_id: ACT.consume, count: c.count, source: c.source })
    const dst = bot.state.inventory[to]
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
        if (cur) bot.state.inventory[sl.slot] = { ...cur, count: sl.count, raw: { ...cur.raw, count: sl.count, stack_id: sl.item_stack_id ?? cur.raw?.stack_id } }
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

  // the gold block → 9 ingots recipe's network id (from crafting_data: output 9 gold ingots)
  bot.state.recipes = bot.state.recipes || {}
  bot.client.on('crafting_data', p => {
    const nameOf = it => bot.state.items?.get?.(it?.network_id) || ''
    for (const list of [p.shapeless_recipes, p.shaped_recipes, p.recipes]) {
      for (const r0 of list || []) {
        const r = r0.recipe || r0
        const out = (r.output || [])[0]
        if (out && /gold_ingot$/.test(nameOf(out)) && out.count === 9 && r.network_id != null) bot.state.recipes.goldIngotFromBlock = r.network_id
      }
    }
    if (bot.state.recipes.goldIngotFromBlock != null) bot.log('trade', `금 블록 → 금 주괴 조합법 번호: ${bot.state.recipes.goldIngotFromBlock}`)
  })
  // one gold block → 9 ingots: done(ok, why)
  function craftGoldIngots (done, tryNo = 0) {
    if (!bot.state.spawned) return done(false, '접속이 끊겼어요')
    const netId = bot.state.recipes.goldIngotFromBlock
    if (netId == null) return done(false, '조합법을 몰라요 (서버가 보내 주지 않았어요)')
    const from = slotWith('gold_block', 1)
    if (from < 0) return done(false, '금 블록이 없어요')
    const to = slotFor('gold_ingot', 9)
    if (to < 0) return done(false, '인벤토리가 가득 찼어요')
    const methods = (bot.data.craftMethod ? [bot.data.craftMethod, ...CRAFT_METHODS.filter(x => x !== bot.data.craftMethod)] : CRAFT_METHODS).filter(x => x === bot.data.craftMethod || !badMethods('craft').includes(x))
    const m = methods[tryNo]
    if (!m) return done(false, '서버가 조합을 받아 주지 않았어요')
    const it = bot.state.inventory[from]
    const made = { name: 'gold_ingot', count: 9 }
    const go = consumeFrom => {
      const req = makeRequest(netId, [{ count: 1, source: consumeFrom }], made, to, m.endsWith('_results'))
      const entry = sendReq(req, { kind: 'craft', methodName: m, made, to })
      request(entry, ok => {
        if (ok) { if (bot.data.craftMethod !== m) { bot.data.craftMethod = m; bot.saveData(); bot.log('trade', `조합 방식: ${m} (서버가 받아줬어요)`) } return done(true) }
        bot.askInventory?.(); setTimeout(() => craftGoldIngots(done, tryNo + 1), 800)
      })
    }
    if (m.startsWith('grid')) { // into the 2×2 grid first (our inventory screen open, like a player)
      if (bot.state.invScreen == null) bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false })
      setTimeout(() => {
        const id = newId()
        const req = { request_id: id, actions: [{ type_id: 'place', legacy_type_id: ACT.place, count: 1, source: invRef(from, it.raw?.stack_id), destination: ref('crafting_input', 28, 0) }], custom_names: [], cause: 'chat_public' }
        const entry = sendReq(req, { kind: 'craft-grid', methodName: m })
        request(entry, (ok, st) => {
          if (!ok) { bot.askInventory?.(); return setTimeout(() => craftGoldIngots(done, tryNo + 1), 800) }
          const stackId = (entry.response?.containers || []).flatMap(c => c.slots || []).find(s => s.slot === 28)?.item_stack_id
          go(ref('crafting_input', 28, stackId ?? 0))
        })
      }, 300)
    } else go(invRef(from, it.raw?.stack_id))
  }
  // one trade of offer o with the open window: done(ok, why)
  function tradeOnce (o, done, tryNo = 0) {
    if (!bot.state.spawned) return done(false, '접속이 끊겼어요')
    const T = bot.state.trade
    if (!T || T.windowId == null) return done(false, '거래 창이 닫혔어요')
    const cost = priceA(o)
    const from = slotWith(o.buyA.name, cost)
    if (from < 0) return done(false, `${bot.itemLabel(o.buyA.name)}이(가) 모자라요`)
    if (o.buyB?.name) return done(false, '두 가지를 내는 거래는 아직 못 해요')
    const to = slotFor(o.sell.name, o.sell.count)
    if (to < 0) return done(false, '인벤토리가 가득 찼어요')
    const methods = (bot.data.tradeMethod ? [bot.data.tradeMethod, ...TRADE_METHODS.filter(x => x !== bot.data.tradeMethod)] : TRADE_METHODS).filter(x => x === bot.data.tradeMethod || !badMethods('trade').includes(x))
    const m = methods[tryNo]
    if (!m) return done(false, '서버가 거래를 받아 주지 않았어요')
    if (o.netId == null) return done(false, '거래 번호(netId)가 없어요')
    const it = bot.state.inventory[from]
    const go = consumeFrom => {
      const req = makeRequest(o.netId, [{ count: cost, source: consumeFrom }], o.sell, to, m.endsWith('_results'))
      const entry = sendReq(req, { kind: 'trade', methodName: m, made: o.sell, to })
      request(entry, ok => {
        if (ok) { if (bot.data.tradeMethod !== m) { bot.data.tradeMethod = m; bot.saveData(); bot.log('trade', `거래 방식: ${m} (서버가 받아줬어요)`) } return done(true) }
        const retry = () => { bot.askInventory?.(); setTimeout(() => tradeOnce(o, done, tryNo + 1), 800) }
        // the cost left in the window's slot (live: 32 rotten flesh sat in it after a refused trade): back first
        if (consumeFrom.slot_type.container_id === 'trade2_ingredient1') {
          const back = emptySlot()
          if (back < 0) return retry()
          const req2 = { request_id: newId(), actions: [{ type_id: 'place', legacy_type_id: ACT.place, count: cost, source: consumeFrom, destination: invRef(back, 0) }], custom_names: [], cause: 'chat_public' }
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
        go(ref('trade2_ingredient1', 4, stackId ?? 0))
      })
    } else go(invRef(from, it.raw?.stack_id))
  }

  // ---- the trading round: a Brain job ----
  // fetch (the source chest: rotten flesh, gold blocks) → craft (gold blocks into ingots) → walk (to the shop place)
  // → next (the nearest cleric not done yet: walk up to it, open, trade every offer it buys flesh/ingots for until it's
  // used up or we run out, close) → deposit (emeralds into the dest chest) → done, with a report
  const PHASE_KO = { fetch: '재료 꺼내는 중', craft: '금 주괴 만드는 중', walk: '상점으로 가는 중', next: '성직자 찾는 중', approach: '성직자에게 가는 중', open: '거래 창 여는 중', trade: '거래하는 중', deposit: '에메랄드 넣는 중' }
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
      if (Date.now() - this.R.startedAt > 15 * 60000) return { result: 'failed', why: `주민 거래가 15분 넘게 걸려서 멈췄어요 (${summary(this.R)})` }
      return this.ph.tick()
    }

    exit (result) { closeTrade(); if (bot.gotoTarget?.trade) { bot.gotoTarget = null; bot.state.nav = null } if (result === 'cancelled') bot.log('info', '주민 거래 중지') }
    status () { return `주민 거래: ${this.ph.name === 'next' && this.R.bedSince ? '주민이 일어나기를 기다리는 중' : PHASE_KO[this.ph.name] || this.ph.name} (${this.O.profKo} ${this.R.done.size}명, ${bot.itemLabel(this.O.sell)} ${this.R.emeralds}개)` }

    // a chest job on top of us; when it ends we hear it here
    resume (child) { if (this.ph.name === 'fetch') this.fetchNext(); else if (this.ph.name === 'deposit') this.depositNext() }

    // each source chest in turn (live: the flesh and the gold blocks were in different chests), taking what's still
    // short of the carry amounts (the chest job counts what we already hold)
    fetch () { this.R.sources = this.O.sources.filter(n => bot.findChestName(n)); this.R.srcI = 0; if (!this.R.sources.length) bot.log('trade', '재료 상자가 정해지지 않았어요: 가진 것으로만 거래해요'); setTimeout(() => this.ph.name === 'fetch' && this.fetchNext(), 0) }
    fetchNext () {
      const s = this.O; const R = this.R
      const enough = count('rotten_flesh') >= s.flesh && count('gold_block') + Math.floor(count('gold_ingot') / 9) >= s.goldBlocks
      if (R.srcI >= R.sources.length || enough) return this.ph.go('craft')
      const name = bot.findChestName(R.sources[R.srcI++]); const c = bot.data.chests[name]
      const take = {}; if (count('rotten_flesh') < s.flesh) take.rotten_flesh = s.flesh; if (count('gold_block') < s.goldBlocks) take.gold_block = s.goldBlocks
      bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, put: [], take }, reply: msg => bot.log('trade', `[재료 상자 ${name}] ${msg}`) }, { parent: this })
    }

    craft () {
      const R = this.R
      if (R.crafting) return
      if (!this.O.craft || !count('gold_block') || R.craftFailed) return this.ph.go('walk')
      R.crafting = true
      craftGoldIngots((ok, why) => {
        R.crafting = false
        if (ok) R.ingotsMade += 9
        else { R.craftFailed = why; bot.log('trade', `금 주괴를 못 만들었어요: ${why}`) }
      })
    }

    walk () {
      const R = this.R; const c = areaCenter(this.O.area)
      if (!c) return { result: 'failed', why: `상점 장소 '${this.O.area}'가 저장돼 있지 않아요 (${bot.PREFIX}save ${this.O.area})` }
      if (bot.dist2d(bot.state.me.pos, c) <= 6 && Math.abs(bot.toFeet(bot.state.me.pos).y - c.y) < 4) { if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } return this.ph.go('next') }
      if (bot.gotoTarget) return
      if (R.walks++ >= 3) return this.ph.go('next') // (as close as we got: look from here)
      bot.startGoto({ x: c.x, y: c.y, z: c.z }, { silent: true, task: true, timeoutSec: 240, yTol: 2 }); if (bot.gotoTarget) bot.gotoTarget.trade = true
    }

    // the nearest cleric we haven't done
    next () {
      const R = this.R; const O = this.O; const c = areaCenter(O.area) || bot.toFeet(bot.state.me.pos); const s = O
      if (O.buys && ![...O.buys].some(n => count(n))) return this.ph.go('deposit')
      const me = bot.toFeet(bot.state.me.pos)
      let best = null; let abed = false
      for (const [id, mob] of bot.state.mobs) {
        if (!isVillager(mob) || R.done.has(id) || R.skip.has(id)) continue
        if (bot.dist2d(mob.pos, c) > s.radius || Math.abs(mob.pos.y - c.y) > s.height) continue
        const prof = profOf(mob); if (O.prof !== 'any' && prof && prof !== O.prof) continue // (live 2026-12-30: 143 others before the first cleric, one by one)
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

    approach () {
      const R = this.R; const mob = bot.state.mobs.get(R.target)
      if (!mob) { R.skip.add(R.target); return this.ph.go('next') }
      const eye = bot.state.me.pos
      const d = bot.dist3d(eye, { x: mob.pos.x, y: mob.pos.y + 1, z: mob.pos.z })
      if (d <= 3 && bot.canSeeMob(mob)) { if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } return this.ph.go('open') }
      if (bot.gotoTarget) return
      if (R.tries++ >= 3) { R.skip.add(R.target); bot.log('trade', `주민 ${R.target}에게 가지 못했어요 (${bot.fmt(mob.pos)})`); return this.ph.go('next') }
      const L = tradeCells(mob); const to = L[(R.tries - 1) % L.length] || mob.pos
      bot.startGoto({ x: to.x, y: to.y, z: to.z }, { silent: true, task: true, timeoutSec: 60, yTol: 1 }); if (bot.gotoTarget) bot.gotoTarget.trade = true
    }

    open () {
      const R = this.R; const T = bot.state.trade
      if (T?.villagerId === R.target && T.windowId != null) {
        if (!this.O.isProf(T)) { bot.log('trade', `${bot.withI(this.O.profKo)} 아니에요 (${T.displayName}): 다음`); closeTrade(); R.skip.add(R.target); return this.ph.go('next') }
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
      if (!T || T.windowId == null || T.closedByServer) { R.done.add(R.target); return this.ph.go('next') }
      const O = this.O
      const o = T.offers.find(x => x.buyA && (!O.buys || O.buys.has(x.buyA.name)) && !x.buyB?.name && x.sell?.name === O.sell && x.uses < x.maxUses && !R.badOffer.has(`${R.target}:${x.i}`) && count(x.buyA.name) >= priceA(x))
      if (!o) { R.done.add(R.target); bot.log('trade', `${O.profKo} ${R.target}: 거래 끝`); closeTrade(); return this.ph.go('next') }
      R.waiting = true
      tradeOnce(o, (ok, why) => {
        R.waiting = false
        if (ok) { R.emeralds += o.sell.count; R.used[o.buyA.name] = (R.used[o.buyA.name] || 0) + priceA(o); o.uses++ } else { bot.log('trade', `거래 실패: ${why}`); R.badOffer.add(`${R.target}:${o.i}`) }
      })
    }

    deposit () {
      this.R.dests = this.O.dests.filter(n => bot.findChestName(n)); this.R.dstI = 0
      closeTrade(); setTimeout(() => this.ph.name === 'deposit' && this.depositNext(), 0)
    }

    // each emerald chest in turn, while we still hold some (the one before full, or out of reach)
    depositNext () {
      const O = this.O; const R = this.R
      if (R.dstI >= R.dests.length || !count(O.sell)) return this.ph.go('done')
      const name = bot.findChestName(R.dests[R.dstI++]); const c = bot.data.chests[name]
      bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, put: [O.sell], take: {} }, reply: msg => bot.log('trade', `[에메랄드 상자 ${name}] ${msg}`) }, { parent: this })
    }
  }
  function areaCenter (area) {
    const key = bot.findPlaceName(area) || area
    const p = bot.data.bookmarks?.[key]
    return p ? { x: p.x, y: p.y, z: p.z } : null
  }
  const summary = (R, O) => `${O.profKo} ${R.done.size}명, ${bot.itemLabel(O.sell)} ${R.emeralds}개${Object.keys(R.used).length ? ` (${Object.entries(R.used).map(([n, c]) => `${bot.itemLabel(n)} ${c}개`).join(', ')} 씀)` : ''}${R.ingotsMade ? `, 금 주괴 ${R.ingotsMade}개 만듦` : ''}`
  // the !trade settings as a trading round's options (opts: another round — a plan's trade step: tasks/plan.js)
  const PROFS = { cleric: '성직자', librarian: '사서', farmer: '농부', fisherman: '어부', fletcher: '화살 제작자', shepherd: '양치기', butcher: '도살업자', cartographer: '지도 제작자', armorer: '갑옷 제작자', toolsmith: '도구 대장장이', weaponsmith: '무기 대장장이', leatherworker: '가죽 세공인', mason: '석공', any: '주민' }
  function tradeOpts (o = null) {
    const s = S()
    if (!o) return { sources: bot.jobChests('tradeFrom'), dests: bot.jobChests('tradeTo'), area: s.area, radius: s.radius, height: s.height, flesh: s.flesh, goldBlocks: s.goldBlocks, buys: BUYS, sell: 'emerald', craft: true, prof: 'cleric', isProf: isCleric, profKo: '성직자' }
    const prof = PROFS[o.prof] ? o.prof : 'cleric'
    const re = new RegExp(`${prof}|${PROFS[prof]}`, 'i')
    return { sources: [], dests: [], area: o.area, radius: o.radius || 24, height: o.height || 8, flesh: 0, goldBlocks: 0, buys: o.give ? new Set([o.give]) : null, sell: o.get || 'emerald', craft: o.give === 'gold_ingot', prof, isProf: prof === 'any' ? () => true : T => re.test(T?.displayName || ''), profKo: PROFS[prof] }
  }
  // onDone(result, why, message): for a plan's trade step
  function startTradeRun (reply, { auto = false, opts = null, onDone = null } = {}) {
    if (bot.state.tradeRun) { reply('이미 주민 거래 중이에요'); onDone?.('failed', '이미 주민 거래 중이에요'); return }
    const O = { ...tradeOpts(opts), say: reply }
    const R = bot.state.tradeRun = { startedAt: Date.now(), done: new Set(), skip: new Set(), seen: new Set(), badOffer: new Set(), emeralds: 0, used: {}, ingotsMade: 0, auto }
    bot.cancelTasks()
    bot.brain.start(new TradeRunJob(R, O), {
      onEnd: ({ result, why }) => {
        bot.state.tradeRun = null; closeTrade()
        const msg = result === 'done' ? `주민 거래 끝: ${summary(R, O)}` : result === 'cancelled' ? '' : (why || `주민 거래 실패: ${summary(R, O)}`)
        onDone?.(result, why, msg)
        if (!msg) return
        if (!auto) bot.log('trade', msg) // (an automatic round's reply is the log already)
        reply(msg); if (auto) bot.notify(msg)
      }
    })
    if (opts) reply(`주민 거래 시작: '${O.area}' 의 ${O.profKo}에게 ${bot.withEul(O.buys ? bot.itemLabel([...O.buys][0]) : '가진 것')} 주고 ${bot.withEul(bot.itemLabel(O.sell))} 받을게요`)
    else reply(`주민 거래 시작: '${O.sources.join(', ') || '(재료 상자 없음)'}' 상자에서 재료를 꺼내 '${S().area}' 의 성직자와 거래하고 '${O.dests.join(', ') || '(상자 없음)'}' 상자에 에메랄드를 넣을게요`)
  }

  // ---- twice a day ----
  // at each of the set times of day (game ticks 0–24000), once per game day, when we're free (nothing else asked of us)
  function tradeSchedule () {
    const s = S()
    if (!s.enabled || bot.state.tradeRun || bot.state.dead || !bot.state.spawned) return
    if (bot.state.time == null) return
    const t = ((Number(bot.state.time) % 24000) + 24000) % 24000; const day = bot.gameDay(bot.state.time)
    const D = bot.data.tradeDone = bot.data.tradeDone || {}
    for (const at of s.times) {
      const key = `${day}:${at}`
      if (t < at || t > at + 6000 || D[key]) continue
      if (bot.busyOtherwise?.()) return // (after what we're doing)
      D[key] = true; for (const k of Object.keys(D)) if (Number(k.split(':')[0]) < day - 2) delete D[k]
      bot.saveData()
      bot.log('trade', `주민 거래 시간이에요 (${day}일째, ${at})`)
      return startTradeRun(msg => bot.log('trade', msg), { auto: true })
    }
  }

  // !trade craft [n]: n gold blocks into ingots, here and now
  function craftCommand (n, reply) {
    let left = n; let made = 0
    const step = () => {
      if (left <= 0 || !count('gold_block')) { reply(`금 주괴 ${made}개 만들었어요`); return }
      left--
      craftGoldIngots((ok, why) => { if (!ok) { reply(`금 주괴를 못 만들었어요: ${why} (${made}개 만듦)`); return } made += 9; setTimeout(step, 150) })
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
  return { PROFS, craftCommand, finishTradeRequest, listVillagers, startTradeRun, tradeLook, tradeSchedule, tradeSettings }
}
