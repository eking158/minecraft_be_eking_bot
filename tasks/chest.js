// chest: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Pathfinder } = require('../pathfinder')
const { Job, Phases } = require('../brain')

module.exports = function install (bot) {
  // ---- chests: put things in / take things out (!chest go <이름>) ----
  // Walk next to it → use it (like a right-click) → the server opens a container window and sends its slots → move
  // items one inventory request at a time ('place' between our inventory and the chest, whose side is "container")
  // → close it. Puts in every stack matching the chest's put list; takes out until we hold the take count of each.
  const CHEST_REACH = 3.5
  const CHEST_BLOCKS = ['chest', 'trapped_chest', 'barrel', 'copper_chest']
  // shulker boxes too (any colour; live: a real world's supply boxes were 'undyed_shulker_box' and were refused)
  const isChestBlock = n => CHEST_BLOCKS.includes(n) || /shulker_box$/.test(n || '')
  // does item id `name` match a rule word (part of an id, or a Korean word: "다이아", "흙"...)?
  function itemMatches (name, key) {
    if (!name || !key) return false
    const k = bot.RECOVER_ALIAS[key.replace(/_/g, '')] || key
    if (k === '인챈트') return false
    return name === k || name.includes(k) || bot.itemLabel(name).replace(/\s+/g, '').includes(key.replace(/_/g, ''))
  }
  // (a job with c.exact names whole ids: a trade's 'coal' isn't charcoal, 'diamond' isn't a diamond sword; so does a key
  // with = before it: 'stone' to build with isn't cobblestone)
  const STONE = /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff)$/ // (a job's '_stone': any of them)
  const jobMatches = (c, name, key) => c.exact ? name === key : key === '_stone' ? STONE.test(name) : key[0] === '=' ? name === key.slice(1) : itemMatches(name, key)
  bot.state.chestTask = null
  bot.client.on('container_open', p => {
    if (p.window_type === 'inventory') { bot.state.invScreen = p.window_id; bot.log('inv', `인벤토리 화면 열림 (창 ${p.window_id})`); return }
    const T = bot.state.chestTask
    bot.log('inv', `창 열림: ${p.window_type} 창 ${p.window_id} (${p.coordinates?.x}, ${p.coordinates?.y}, ${p.coordinates?.z})`)
    if (T && T.phase === 'opening') { T.windowId = p.window_id; T.windowType = p.window_type; T.job.ph.go('loading') }
  })
  bot.client.on('container_close', p => {
    const T = bot.state.chestTask
    if (T && T.windowId !== undefined && String(p.window_id) === String(T.windowId) && T.phase !== 'closing') finishChest('서버가 상자를 닫았어요')
  })
  // the nearest chest block we can see within r blocks of us, or null
  function nearestChest (r = 6) {
    const names = bot.state.world.matchNames('chest').concat(bot.state.world.matchNames('barrel'), bot.state.world.matchNames('shulker_box')).filter(isChestBlock)
    return bot.findVisible(names, r, 5)[0] || null
  }
  function startChest (name, reply) {
    const real = bot.findChestName(name)
    if (!real) { reply(`'${name}' 상자가 없어요 (${bot.PREFIX}chest list)`); return }
    const c = bot.data.chests[real]
    if (!c.put.length && !Object.keys(c.take).length) { reply(`'${real}' 상자에 넣을 것도 뺄 것도 정해져 있지 않아요 (${bot.PREFIX}chest put / take)`); return }
    if (bot.state.chestTask) { reply('이미 상자를 정리하는 중이에요'); return }
    bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks(); bot.state.nav = null
    startChestJob({ name: real, pos: { x: c.x, y: c.y, z: c.z }, c, reply })
    reply(`'${real}' 상자 (${c.x}, ${c.y}, ${c.z}) 로 가서 정리할게요`)
  }
  // a cell next to the chest we can stand in (feet), nearest to us
  function chestStandCell (pos) {
    bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
    const me = bot.toFeet(bot.state.me.pos); let out = []
    const at = (dx, dy, dz) => {
      const F = bot.state.pf.floorAt(pos.x + dx, pos.y + dy, pos.z + dz); if (F == null) return []
      const on = bot.blockInfo(pos.x + dx, Math.floor(F - 0.01), pos.z + dz)?.name
      // never on top of a shulker box: its lid can't open with us on it (live: a row of supply shulkers, the bot
      // stood on the one next door and none of them opened)
      return /shulker_box$/.test(on || '') ? [] : [{ x: pos.x + dx + 0.5, y: F, z: pos.z + dz + 0.5, onChest: isChestBlock(on) }]
    }
    for (const [dx, dz] of bot.DIRS4) for (const dy of [0, -1, 1]) out.push(...at(dx, dy, dz))
    // a chest high up, nothing beside it but the top of its other half (live: on a composter tower): from the ground
    // below with nothing in between; 4 down is as far as CHEST_REACH goes from our eyes
    if (out.every(c => c.onChest)) {
      const clear = (x, y, z) => bot.state.pf.passable(bot.state.pf.cell(x, y, z)); const low = []
      for (const [dx, dz] of bot.DIRS4) for (let dy = -2; dy >= -4 && clear(pos.x + dx, pos.y + dy + 1, pos.z + dz) && clear(pos.x + dx, pos.y + dy + 2, pos.z + dz); dy--) low.push(...at(dx, dy, dz))
      if (low.length) out = low
    }
    return out.sort((a, b) => bot.dist3d(a, me) - bot.dist3d(b, me))[0] || null
  }
  const chestCenter = T => ({ x: T.pos.x + 0.5, y: T.pos.y + 0.5, z: T.pos.z + 0.5 })
  // ---- where each tool came from (asked for 2027-01-01: a chest for each kind of tool, and the worn pickaxes all went into the
  // first supply chest, the helmets') ----
  // data.toolHomes[world][tool, by name and enchantments]: the chests (by place: names change) ours came out of, the oldest first
  const TOOL_RE = /_(pickaxe|axe|shovel|sword)$/
  const TOOL_WORDS = { pickaxe: /곡괭이|pickaxe/i, axe: /도끼|(?<!pick)axe/i, shovel: /삽|shovel/i, sword: /칼|검(?!은|정)|sword/i }
  const placeOf = c => `${c.x},${c.y},${c.z},${c.dim || 'overworld'}`
  const toolKey = it => `${it.name} ${bot.armorEnchants(it.raw).map(e => `${e.id}:${e.lvl}`).sort().join()}`
  const homesHere = () => { const all = bot.data.toolHomes = bot.data.toolHomes || {}; const w = bot.shared.worldKey || '?'; return (all[w] = all[w] || {}) }
  // a tool taken out of (or put into) chest c
  function noteTool (it, c, took) {
    if (!it || !TOOL_RE.test(it.name) || (took && c.stray)) return
    const H = homesHere(); const k = toolKey(it); const q = H[k] = H[k] || []; const at = placeOf(c)
    const held = bot.state.inventory.slice(0, 36).filter(x => x && x.name === it.name && toolKey(x) === k).length
    if (took) q.push(at)
    while (q.length > held) q.splice(took ? 0 : Math.max(0, q.indexOf(at)), 1) // (broken or lost ones too: the oldest)
    if (!q.length) delete H[k]
    bot.saveData()
  }
  // our tools' chests: Map slot → name. Of several the same the more worn is the older, and those from no chest we know are the
  // oldest: they go to the one of `names` called after them (보급_다이아몬드_곡괭이, else any with 곡괭이), or have no entry
  function toolHomes (names) {
    const H = homesHere(); const out = new Map(); const same = new Map()
    const plain = s => s.replace(/[\s_]+/g, '')
    bot.state.inventory.slice(0, 36).forEach((it, i) => { if (it && TOOL_RE.test(it.name)) { const k = toolKey(it); same.set(k, [...(same.get(k) || []), i]) } })
    for (const [k, slots] of same) {
      const it = bot.state.inventory[slots[0]]; const word = TOOL_WORDS[TOOL_RE.exec(it.name)[1]]
      const called = names.find(n => plain(n).includes(plain(bot.itemLabel(it.name)))) || names.find(n => word.test(n))
      const from = (H[k] || []).map(at => Object.keys(bot.data.chests).find(n => placeOf(bot.data.chests[n]) === at))
      slots.sort((a, b) => bot.toolLeft(bot.state.inventory[a]) - bot.toolLeft(bot.state.inventory[b]))
        .forEach((slot, n) => { const name = from[n - (slots.length - from.length)] || called; if (name) out.set(slot, name) })
    }
    return out
  }
  // ---- the chest job: the first task the Brain runs itself (docs/statemachine-plan.md, step 5) ----
  // Steps: walk (to a cell next to it) → opening (use it, up to 3 tries) → loading (the server opened it — the
  // container_open event moves us here — waiting for its slots) → moving (one stack at a time) → finishChest().
  // state.chestTask stays the job's data (T): the task table, the web page and the road read it.
  function startChestJob (t, { parent = null } = {}) {
    const T = { ...t, phase: 'walk', startedAt: Date.now(), at: Date.now(), walks: 0, opens: 0, fails: 0, put: {}, took: {}, skip: new Set(), putSlots: new Map((t.c.putSlots || []).map(i => [i, bot.state.inventory[i]?.name])) }
    bot.state.chestTask = T
    bot.brain.start(new ChestJob(T), { parent: bot.brain.canParent(parent) ? parent : null })
    return T
  }
  const CHEST_PHASE_KO = { walk: '가는 중', opening: '여는 중', loading: '여는 중', moving: '옮기는 중' }
  class ChestJob extends Job {
    constructor (T) {
      super('상자 정리', { everyTicks: 5, offset: 1 }) // (the old chestTick's cadence)
      this.T = T; T.job = this
      this.order = 4 // (in "지금 하는 일": after the road, the portal, getting our things back)
      this.ph = new Phases({
        walk: { enter: () => { T.phase = 'walk' }, tick: () => chestWalk(T) },
        opening: { enter: () => { T.phase = 'opening'; T.at = 0 }, tick: () => chestOpening(T) },
        loading: { enter: () => { T.phase = 'loading'; T.at = Date.now() }, tick: () => chestLoading(T) },
        moving: { enter: () => { T.phase = 'moving' }, tick: () => chestMoving(T) }
      }, 'walk', { log: msg => bot.log('brain', `상자 정리 단계: ${msg}`) })
    }

    tick () {
      const T = this.T
      if (bot.state.chestTask !== T) return T.result || 'done' // finished (finishChest)
      if (bot.state.dead) return 'running'
      if (Date.now() - T.startedAt > 120000) finishChest('시간이 너무 걸려요')
      else this.ph.tick()
      return bot.state.chestTask === T ? 'running' : T.result
    }

    // !stop / a new order: close the window if it's open
    exit (result) {
      const T = this.T
      if (result !== 'cancelled' || bot.state.chestTask !== T) return
      bot.state.chestTask = null
      if (T.windowId !== undefined) bot.client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'container', server: false })
      bot.log('info', '상자 정리 중지')
    }

    status () { return `'${this.T.name}' 상자 정리하는 중 (${CHEST_PHASE_KO[this.T.phase] || this.T.phase})` }
  }
  // the steps: each returns the next step's name, or nothing to stay (finishChest ends the job)
  function chestWalk (T) {
    const fe = bot.toFeet(bot.state.me.pos); const onShulker = /shulker_box$/.test(bot.blockInfo(Math.floor(fe.x), Math.floor(fe.y + 0.05) - 1, Math.floor(fe.z))?.name || '')
    if (bot.dist3d(bot.state.me.pos, chestCenter(T)) <= CHEST_REACH && !onShulker) { if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } return 'opening' }
    if (bot.gotoTarget) return
    if (T.walks++ >= 4) return finishChest('상자까지 가지 못했어요')
    const cell = chestStandCell(T.pos)
    bot.startGoto(cell ? { x: cell.x, y: cell.y, z: cell.z } : { x: T.pos.x + 0.5, z: T.pos.z + 0.5 }, { silent: true, task: true, timeoutSec: 60, within: cell && cell.y < T.pos.y - 1.5 ? 0.4 : 1 }) // (far below it: right up to it, or it's just out of reach)
  }
  function chestOpening (T) {
    const b = bot.blockInfo(T.pos.x, T.pos.y, T.pos.z)
    if (b && !isChestBlock(b.name)) return finishChest(`그 자리에 상자가 없어요 (${b.name})`)
    bot.aimAt(chestCenter(T))
    const now = Date.now()
    if (now - T.at < 2500) return
    if (T.opens++ >= 3) return finishChest('상자가 안 열려요 (서버가 반응하지 않아요)')
    T.at = now
    bot.clickBlock(T.pos, bot.digFace(T.pos), { x: 0.5, y: 0.5, z: 0.5 })
    bot.log('inv', `상자 열기 시도 ${T.opens}: (${T.pos.x}, ${T.pos.y}, ${T.pos.z})`)
  }
  function chestLoading (T) {
    if (Array.isArray(bot.state.windows[String(T.windowId)])) return 'moving'
    if (Date.now() - T.at > 3000) return finishChest('상자 안 내용을 받지 못했어요')
  }
  function chestMoving (T) {
    if (T.pending) { if (Date.now() - T.pending.at > 4000) { bot.state.pendingStacks.delete(T.pending.id); T.pending = null; T.fails++ } return }
    if (T.fails >= 3) return finishChest('서버가 옮기기를 계속 거절해요')
    const mv = nextChestMove(T)
    if (!mv) return finishChest()
    sendChestMove(T, mv)
  }
  const stackMax = name => bot.state.world?.registry?.itemsByName?.[name]?.stackSize ?? 64
  const sameItem = (a, b) => a && b && a.name === b.name && (a.raw?.metadata ?? 0) === (b.raw?.metadata ?? 0) && !a.raw?.extra?.has_nbt && !b.raw?.extra?.has_nbt
  // the next stack to move: { from: 'inv' | 'chest', slot, to, n, name } or null (all done / nothing fits)
  const goodEnough = (key, name) => key === '_stone' || (/_(sword|pickaxe)$/.test(key) ? /^(diamond|netherite)_/ : /^(iron|diamond|netherite)_/).test(name)
  function nextChestMove (T) {
    const box = bot.state.windows[String(T.windowId)] || []
    const inv = bot.state.inventory
    const room = (arr, it, range) => { // a slot in arr to put (some of) it: same stack with space, else empty
      for (const i of range) if (arr[i] && sameItem(arr[i], it) && arr[i].count < stackMax(it.name)) return { i, space: stackMax(it.name) - arr[i].count }
      for (const i of range) if (!arr[i]) return { i, space: stackMax(it.name) }
      return null
    }
    const boxRange = [...Array(box.length).keys()]; const invRange = [...Array(36).keys()]
    // put in (c.likeSlots: a tool from no chest we know, only where there are more of its kind)
    const like = (i, it) => T.c.likeSlots?.includes(i) && TOOL_RE.test(it.name) && bot.toolLeft(it) <= 0.10 && box.some(b => b && TOOL_RE.exec(b.name)?.[1] === TOOL_RE.exec(it.name)[1])
    for (let i = 0; i < 36; i++) {
      const it = inv[i]
      if (!it || T.skip.has(`inv:${i}`) || !(like(i, it) || T.c.put.some(k => jobMatches(T.c, it.name, k)) || T.putSlots.get(i) === it.name)) continue // (still what it was when we set off: a milk had moved into a bucket's slot, live 2026-12-28)
      const r = room(box, it, boxRange)
      if (!r) { T.full = true; break }
      return { from: 'inv', slot: i, to: r.i, n: Math.min(it.count, r.space), name: it.name }
    }
    // every item a job asks for by what it is, not its name (tasks/mend.js: worn pickaxes). One slot stays free: moving things to the hotbar needs it
    if (T.c.takeIf && inv.slice(0, 36).filter(x => !x).length > 1) {
      const j = box.findIndex((it, k) => it && !T.skip.has(`chest:${k}`) && T.c.takeIf(it))
      if (j >= 0) return { from: 'chest', slot: j, to: room(inv, box[j], invRange).i, n: 1, name: box[j].name }
    }
    // take out, up to the wanted count
    // what we have counts what we wear too (live: armor taken out got put on at once, and then more was taken)
    const worn = [...(bot.state.windows.armor || []), ...(bot.state.windows.offhand || [])]
    for (const [k, want] of Object.entries(T.c.take)) {
      const tired = it => bot.toolLeft(it) != null && bot.toolLeft(it) <= 0.10 // nearly broken tools don't count, and aren't taken
      const have = [...inv, ...worn].reduce((n, it) => n + (it && jobMatches(T.c, it.name, k) && !tired(it) && (!k.startsWith('_') || goodEnough(k, it.name)) ? it.count : 0), 0)
      if (have >= want) continue
      for (let j = 0; j < box.length; j++) {
        const it = box[j]
        if (!it || T.skip.has(`chest:${j}`) || !jobMatches(T.c, it.name, k) || tired(it)) continue
        if (k.startsWith('_') && !goodEnough(k, it.name)) continue // '_helmet': iron or better; '_sword'/'_pickaxe': diamond or better
        const r = room(inv, it, invRange)
        if (!r) { // (the bag full and the chest too: straight for something we're leaving here — live 2026-12-28, ten empty buckets, no milk)
          const i = [...T.putSlots.keys()].find(q => inv[q] && inv[q].name === T.putSlots.get(q)); if (i != null && it.count <= want - have) return { from: 'chest', slot: j, to: i, n: it.count, name: it.name, swap: true }
          T.invFull = true; break
        }
        return { from: 'chest', slot: j, to: r.i, n: Math.min(want - have, it.count, r.space), name: it.name }
      }
    }
    return null
  }
  function sendChestMove (T, mv) {
    const box = bot.state.windows[String(T.windowId)]
    const srcArr = mv.from === 'inv' ? bot.state.inventory : box; const dstArr = mv.from === 'inv' ? box : bot.state.inventory
    const invSide = slot => ({ container_id: slot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined })
    // the server names a barrel's slots 'barrel' (chests: 'container'); live: 'container' on a barrel → 50 / 49
    const blockName = bot.blockInfo(T.c.x, T.c.y, T.c.z)?.name || ''
    const boxSide = { container_id: /barrel/.test(blockName) ? 'barrel' : /shulker_box$/.test(blockName) ? 'shulker' : 'container', dynamic_container_id: undefined }
    const id = bot.state.nextRequestId; bot.state.nextRequestId -= 2
    const source = { slot_type: mv.from === 'inv' ? invSide(mv.slot) : boxSide, slot: mv.slot, stack_id: srcArr[mv.slot]?.raw?.stack_id ?? 0 }
    const destination = { slot_type: mv.from === 'inv' ? boxSide : invSide(mv.to), slot: mv.to, stack_id: dstArr[mv.to]?.raw?.stack_id ?? 0 }
    const request = { request_id: id, actions: [mv.swap ? { type_id: 'swap', legacy_type_id: 2, source, destination } : { type_id: 'place', legacy_type_id: 1, count: mv.n, source, destination }], custom_names: [], cause: 'chat_public' }
    mv.item = srcArr[mv.slot] ? { ...srcArr[mv.slot] } : null // (the server may empty the source slot before it answers)
    const entry = { chest: true, mv, method: bot.data.dropMethod === 'auth' ? 'auth' : 'packet', request }
    T.pending = { id, at: Date.now(), mv }
    bot.state.pendingStacks.set(id, entry)
    bot.log('inv', `상자 ${mv.from === 'inv' ? '넣기' : '빼기'}: ${bot.itemLabel(mv.name)} x${mv.n} (${mv.from === 'inv' ? `인벤토리 ${mv.slot + 1} → 상자 ${mv.to + 1}` : `상자 ${mv.slot + 1} → 인벤토리 ${mv.to + 1}`})`)
    bot.sendStackRequest(entry)
  }
  // the server's answer to one move
  function finishChestMove (entry, r) {
    const T = bot.state.chestTask
    if (!T || T.pending?.id !== r.request_id) return
    T.pending = null
    const mv = entry.mv
    const box = bot.state.windows[String(T.windowId)] || []
    if (r.status !== 'ok') {
      T.fails++; T.refused = (T.refused || 0) + 1; T.skip.add(`${mv.from}:${mv.slot}`)
      bot.log('warn', `상자 옮기기 거절 (${r.status}): ${bot.itemLabel(mv.name)}`)
      return
    }
    T.fails = 0
    if (mv.from === 'inv' && !(mv.item?.count > mv.n)) T.putSlots.delete(mv.slot) // (that slot's done, all of its stack in: what we take out next may land in it)
    const srcArr = mv.from === 'inv' ? bot.state.inventory : box; const dstArr = mv.from === 'inv' ? box : bot.state.inventory
    // live: the chest's slot update ("now empty") came before this answer, so the item is taken from what we sent
    const src = srcArr[mv.slot] || mv.item
    const back = mv.swap ? dstArr[mv.to] : null
    if (mv.swap) {
      dstArr[mv.to] = src; srcArr[mv.slot] = back || null; T.putSlots.delete(mv.to)
      if (back) T.put[back.name] = (T.put[back.name] || 0) + back.count
    } else if (dstArr[mv.to]) dstArr[mv.to] = { ...dstArr[mv.to], count: dstArr[mv.to].count + mv.n }
    else if (src) dstArr[mv.to] = { ...src, count: mv.n, raw: { ...src.raw, count: mv.n } }
    if (!mv.swap && srcArr[mv.slot]) srcArr[mv.slot] = src.count - mv.n > 0 ? { ...src, count: src.count - mv.n, raw: { ...src.raw, count: src.count - mv.n } } : null
    // the stack ids the server gave the changed slots (needed for the next request on them)
    for (const c of r.containers || []) {
      const arr = ['container', 'barrel', 'shulker'].includes(c.slot_type?.container_id) ? box : bot.state.inventory
      for (const sl of c.slots || []) {
        const it = arr[sl.slot]
        if (!sl.count) arr[sl.slot] = null
        else if (it) arr[sl.slot] = { ...it, count: sl.count, raw: { ...it.raw, count: sl.count, stack_id: sl.item_stack_id ?? it.raw?.stack_id } }
      }
    }
    const tally = mv.from === 'inv' ? T.put : T.took
    tally[mv.name] = (tally[mv.name] || 0) + mv.n
    if (back) noteTool(back, T.c, false)
    noteTool(src, T.c, mv.from === 'chest')
  }
  function finishChest (why) {
    const T = bot.state.chestTask
    if (!T) return
    bot.state.chestTask = null
    T.left = [...(bot.state.windows[String(T.windowId)] || [])] // (what's in it now)
    T.result = why ? 'failed' : 'done'
    if (T.job) bot.brain.end(T.job, T.result, why) // (the job that wanted it, if any, carries on next tick)
    if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null }
    if (T.windowId !== undefined) {
      T.phase = 'closing'
      bot.client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'container', server: false })
    }
    const list = o => Object.entries(o).map(([n, c]) => `${bot.itemLabel(n)} ${c}개`).join(', ')
    if (!why && T.refused && !Object.keys(T.put).length && !Object.keys(T.took).length) why = `서버가 옮기기를 거절했어요 (${T.refused}번)`
    const parts = []
    if (Object.keys(T.put).length) parts.push(`넣은 것: ${list(T.put)}`)
    if (Object.keys(T.took).length) parts.push(`꺼낸 것: ${list(T.took)}`)
    if (T.full) parts.push('상자가 꽉 찼어요')
    if (T.invFull) parts.push('봇 인벤토리가 꽉 찼어요')
    if (T.refused && (Object.keys(T.put).length || Object.keys(T.took).length)) parts.push(`서버가 거절한 옮기기 ${T.refused}번`)
    const missing = Object.entries(T.c.take).filter(([k, want]) => [...bot.state.inventory, ...(bot.state.windows.armor || []), ...(bot.state.windows.offhand || [])].reduce((n, it) => n + (it && jobMatches(T.c, it.name, k) ? it.count : 0), 0) < want).map(([k]) => k)
    if (!why && missing.length) parts.push(`상자에 모자란 것: ${missing.join(', ')}`)
    const text = `'${T.name}' 상자 ${why ? `정리 실패: ${why}` : '정리 끝'}${parts.length ? ` / ${parts.join(' / ')}` : (why ? '' : ' (옮길 게 없었어요)')}`
    bot.log(why ? 'warn' : 'info', text)
    T.reply(text)
  }

  return { ChestJob, chestStandCell, finishChestMove, nearestChest, startChest, startChestJob, toolHomes }
}
