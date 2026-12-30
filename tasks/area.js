// area (!dig): everything inside a box dug away. What goes on around the digging (lava on us, fights, supplies, deaths) is the
// nether road's loop (tasks/road.js): while data.dig is active it works on that, and areaTick decides what to do next.
//
// data.dig (saved) = { kind: 'area', worldKey, dim, x1..z2 (lowest and highest cells), mode: 'drop' | 'keep' (into the digTo
// chests), base: { item: count } (carried at the start, ours), y (the layer being dug, to show), unstep, home, … }
//
// Layer by layer from the top, always looking from the top again when a layer is done: gravel that fell in, or a restart,
// needs nothing special. Nothing is remembered about what's dug: the world says so.
// A staircase stays along the box's inner edge, one step a layer (stepCell), so we can come and go without touching the
// ground outside. Once all else is gone it is taken away from the bottom up, from the step above (unstep).
// shortcut: 1 block wide there's no room for a staircase, we climb out by digging or pillaring; dig two wide if that matters
const MAX_SIDE = 128
const MAX_BLOCKS = 100000
const AIR = /^(air|cave_air|void_air)$/
const LIQUID = /^((flowing_)?(lava|water)|bubble_column)$/
// may hold someone's things: left where they are and told of at the end (asked for)
const CONTAINER = /(chest|barrel|shulker_box|furnace|smoker)$|^(hopper|dispenser|dropper|crafter|brewing_stand)$/
const FALLS = /^(sand|red_sand|suspicious_sand|suspicious_gravel|gravel|\w*concrete_powder|\w*anvil|dragon_egg|pointed_dripstone|scaffolding)$/
const NO_STEP = /slab|stairs|fence|wall|door|leaves|carpet|bed$|snow_layer|magma|cactus|campfire|cake|glass_pane|bars$/
const DIMS = { overworld: /^(지상|오버월드|overworld)$/i, nether: /^(지옥|네더|nether)$/i, end: /^(엔드|end)$/i }

module.exports = function install (bot) {
  // what the road's loop asks of a job (tasks/mine.js KINDS)
  const AREA = {
    name: '파기', ko: '블록', get dim () { return bot.data.dig?.dim }, ore: /(?!)/, item: /(?!)/, pick: /_pickaxe$/, water: true,
    fill: /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|blackstone)$/, fillLast: /^(dirt|coarse_dirt|netherrack|end_stone|sandstone|red_sandstone)$/, fillKo: '돌 블록', keep: 128, junkKo: '파낸 블록'
  }
  const keyOf = c => `${c.x},${c.y},${c.z}`
  const infoAt = c => bot.blockInfo(c.x, c.y, c.z)
  const nameAt = c => infoAt(c)?.name || ''
  const solid = c => { const i = infoAt(c); return !!i?.solid && !LIQUID.test(i.name) }
  const digHere = () => !!bot.data.dig && bot.data.dig.worldKey === bot.shared.worldKey
  const inside = (D, c) => c.x >= D.x1 && c.x <= D.x2 && c.z >= D.z1 && c.z <= D.z2
  const inBox = (D, c) => inside(D, c) && c.y >= D.y1 && c.y <= D.y2
  const unbreakable = i => !i.diggable || !(i.hardness >= 0)
  const stays = i => CONTAINER.test(i.name) || unbreakable(i)

  // what our own ways (digWalkTo) may break: all of the box but what stays, outside it only natural ground
  function mayDig (c) {
    const i = infoAt(c); if (!i || i.air || LIQUID.test(i.name) || stays(i)) return false
    return inBox(bot.data.dig, c) || bot.state.myPlaced.has(keyOf(c)) || bot.isGround(i.name, bot.data.dig.dim)
  }

  // ---- what we carry ----
  const isLoot = it => !bot.state.world.registry.itemsByName[it.name]?.maxDurability && !bot.FOOD.has(it.name) && !(bot.data.dig.mode === 'drop' && bot.valuableMatch(it))
  function lootSlots () {
    const D = bot.data.dig; const ours = { ...D.base }; let keep = D.home ? 0 : AREA.keep; const out = []
    bot.state.inventory.forEach((it, i) => {
      if (i >= 36 || !it || !isLoot(it)) return
      if (ours[it.name] > 0) { // (a stack partly ours stays whole; only at the end is the rest of it thrown out)
        const over = it.count - ours[it.name]; ours[it.name] = -over
        if (over > 0 && D.home && D.mode === 'drop') out.push({ slot: i, count: over })
        return
      }
      if (keep > 0 && AREA.fill.test(it.name)) { keep -= it.count; return }
      out.push({ slot: i, count: it.count })
    })
    return out
  }
  // (a bag full of our own things, with room for a slot or two: not off with every block, once a minute)
  const bagIsFull = R => { const n = lootSlots().length; const free = bot.freeSlots(); return free <= 2 && (n > 2 || (n > 0 && !free && !(Date.now() - R.unloadAt < 60000))) }
  const digIsJunk = n => bot.data.dig.mode === 'drop' && !bot.state.world.registry.itemsByName[n]?.maxDurability && !bot.FOOD.has(n)
  const digJunk = () => (bot.data.dig.mode === 'drop' ? lootSlots() : [])
  // a full bag goes to the storage chests, everything else comes from the supply chests (none: the road's, like !mine)
  function digChests () {
    if (bot.state.road?.bagFull) return bot.jobChests('digTo')
    const own = bot.jobChests('dig'); return own.length ? own : bot.jobChests('road')
  }
  function digNeeds () {
    const R = bot.state.road; const D = bot.data.dig; const need = []
    if (R?.bagFull && lootSlots().length && (D.home || bot.freeSlots() <= 2)) need.push('space')
    if (D.home) return need
    if (R?.wantFill && bot.cobbleCount() < 8) need.push('cobblestone'); else if (R) R.wantFill = false
    if (!bot.goodPick()) need.push('pickaxe')
    if (bot.foodCount() < 2) need.push('food')
    return need
  }

  // ---- the staircase ----
  const hasStairs = D => D.x2 > D.x1 && D.z2 > D.z1 && D.y2 > D.y1
  // layer y's step: once round the inner edge, a cell a layer
  function stepCell (D, y) {
    if (!hasStairs(D)) return null
    const w = D.x2 - D.x1; const l = D.z2 - D.z1; let i = (D.y2 - y) % (2 * (w + l))
    if (i < w) return { x: D.x1 + i, y, z: D.z1 }
    if ((i -= w) < l) return { x: D.x2, y, z: D.z1 + i }
    if ((i -= l) < w) return { x: D.x2 - i, y, z: D.z2 }
    return { x: D.x1, y, z: D.z2 - (i - w) }
  }
  const isStep = (D, c) => { const s = inBox(D, c) && stepCell(D, c.y); return !!s && s.x === c.x && s.z === c.z }
  const goodStep = i => i.solid && !FALLS.test(i.name) && !NO_STEP.test(i.name)
  // a step belongs there: from where the ground outside begins, on down, and with room over it
  function stepWanted (D, c) {
    if (D.unstep || solid({ ...c, y: c.y + 1 }) || solid({ ...c, y: c.y + 2 })) return false
    const above = stepCell(D, c.y + 1)
    return (c.y < D.y2 && solid(above)) || D.fixStep === c.y || bot.DIRS4.some(([dx, dz]) => { const o = { x: c.x + dx, y: c.y, z: c.z + dz }; return !inside(D, o) && solid(o) && !/log|leaves|wood|stem/.test(nameAt(o)) })
  }

  // ---- what's to do ----
  // cell c: 'dig' | 'seal' (liquid: a block put in, dug again after) | 'place' (a step) | 'unknown' | null
  function jobAt (D, c) {
    if (bot.state.road.skip?.has(keyOf(c))) return null
    const i = infoAt(c); if (!i) return 'unknown'
    if (LIQUID.test(i.name)) return 'seal'
    if (isStep(D, c) && stepWanted(D, c)) {
      if (goodStep(i)) return null
      if (i.air) return (D.fixStep === c.y || solid(stepCell(D, c.y + 1))) && bot.cobbleCount() ? 'place' : null
    }
    return i.air || !inBox(D, c) || stays(i) ? null : 'dig'
  }
  function layerJobs (D, y) {
    const out = []
    for (let x = D.x1; x <= D.x2; x++) {
      for (let z = D.z1; z <= D.z2; z++) {
        const c = { x, y, z }; const type = jobAt(D, c)
        if (type) out.push({ ...c, type })
        else if (/lava/.test(nameAt({ x, y: y - 1, z })) && AIR.test(nameAt(c)) && jobAt(D, { x, y: y - 1, z })) out.push({ x, y: y - 1, z, type: 'seal' }) // (we walk there next)
      }
    }
    return out
  }
  function nextLayer (D) { // from the top; the staircase goes from the bottom
    for (let n = 0; n <= D.y2 - D.y1; n++) { const y = D.unstep ? D.y1 + n : D.y2 - n; const list = layerJobs(D, y); if (list.length) return { y, list } }
    return null
  }
  const FROM = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
  // a liquid that would run into cell c once it's open
  const wetBeside = c => FROM.map(([dx, dy, dz]) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz })).find(n => LIQUID.test(nameAt(n)) && !bot.state.road.skip?.has(keyOf(n)))
  const underUs = c => { const f = bot.feetCell(); return c.x === f.x && c.z === f.z && c.y === f.y - 1 }
  function pick (list) {
    let best = null
    for (const c of list) {
      const s = bot.reach(c) + (c.type === 'dig' || c.type === 'unknown' ? 1000 : c.type === 'place' ? 500 : (bot.isLavaSource(c) ? 0 : 200) + (bot.FACE_DIRS.some(([dx, dy, dz]) => solid({ x: c.x + dx, y: c.y + dy, z: c.z + dz })) ? 0 : 100)) + (underUs(c) ? 300 : 0)
      if (!best || s < best.s) best = { c, s }
    }
    return best?.c
  }
  // taking the stairs away: we stand outside, or on a higher step
  const isHigh = (D, st, c) => !inside(D, st) || (st.y - 1 > c.y && isStep(D, { ...st, y: st.y - 1 }))
  // where to stand to get at c, the best first
  function standFor (D, c) {
    const R = bot.state.road; const me = bot.toFeet(bot.state.me.pos); let best = null
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        for (let dy = -4; dy <= 3; dy++) {
          if (!dx && !dz && dy >= -1 && dy <= 1) continue // (in it, or on top of it)
          const st = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
          const d = Math.hypot(dx, dy + bot.EYE_HEIGHT - 0.5, dz)
          if (d > 4.3 || R.badStand?.has(keyOf(st)) || !bot.standable(st)) continue
          const s = bot.dist3d(me, { x: st.x + 0.5, y: st.y, z: st.z + 0.5 }) + Math.abs(d - 2.5) + (D.unstep && !isHigh(D, st, c) ? 1000 : 0)
          if (!best || s < best.s) best = { st, s }
        }
      }
    }
    return best && { ...best.st, low: best.s >= 1000 }
  }
  // something that dropped here, for the storage chests (r: how far away at most)
  function itemNear (D, r) {
    const R = bot.state.road; if (D.mode !== 'keep' || D.unstep || !bot.freeSlots()) return null
    let best = null
    for (const [id, it] of bot.state.droppedItems) {
      if (R.gaveUp?.get(id) >= 2) continue
      const c = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.1), z: Math.floor(it.pos.z) }
      if (c.x < D.x1 - 1 || c.x > D.x2 + 1 || c.z < D.z1 - 1 || c.z > D.z2 + 1 || c.y < D.y1 - 1 || c.y > D.y2 + 1) continue
      const d = bot.dist3d(it.pos, bot.toFeet(bot.state.me.pos)); if (d <= r && (!best || d < best.d) && bot.standable(c)) best = { id, c, d }
    }
    return best
  }

  // ---- doing it ----
  function areaTick (R, D) {
    const now = Date.now(); R.skip = R.skip || new Set()
    const full = bagIsFull(R)
    if (full && D.mode === 'keep') return unload(R, D) // (first: a full bag can't take a pickaxe out either)
    const need = digNeeds()
    if (need.length) { if (!R.toldNeed) { R.toldNeed = true; bot.roadSay('모자란 것이 있어서 보급하러 가요') } return bot.roadResupply(R, D) }
    R.toldNeed = false
    if (full && !(R.dropPauseUntil > now)) return unload(R, D)
    if (bot.cobbleCount() && !bot.toHotbar(bot.fill())) return
    let W = R.area
    // (looked at again: what's close, and what we pick. The whole layer each time is too much for a big one)
    const f = bot.feetCell(); const near = c => Math.abs(c.x - f.x) <= 6 && Math.abs(c.z - f.z) <= 6
    if (W) W.list = W.list.filter(c => !near(c) || (c.type = jobAt(D, c)))
    if (!W?.list.length) {
      const it = W && itemNear(D, Infinity); if (it) return collect(R, it) // (the layer's done: what still lies about)
      W = R.area = nextLayer(D); R.badStand = new Set()
      if (!W) {
        if (hasStairs(D) && !D.unstep) { D.unstep = true; bot.saveData(); return bot.roadSay('다 팠어요. 드나들던 계단을 치우면서 올라갈게요') }
        return bot.goHome(D, 'done')
      }
      if (D.y !== W.y) { D.y = W.y; bot.saveData() }
    }
    let c = pick(W.list)
    while (c && !near(c)) {
      const t = jobAt(D, c); if (t === c.type) break
      if (t) c.type = t; else W.list.splice(W.list.indexOf(c), 1)
      c = pick(W.list)
    }
    if (!c) return
    if (c.type === 'dig') { const wet = wetBeside(c); if (wet) c = { ...wet, type: 'seal' } }
    if (c.type === 'unknown') return goNear(R, c)
    // running water or lava whose source is shut dries up by itself
    if (c.type !== 'seal') R.drainAt = 0
    else if (!bot.isLavaSource(c) && !(R.driedAt > now)) {
      R.drainAt = R.drainAt || now
      if (now - R.drainAt < (/lava/.test(nameAt(c)) ? 15000 : 5000)) return
      R.driedAt = now + 20000; R.drainAt = 0
    }
    const here = c.type === 'dig' ? bot.reach(c) <= 4.9 && (!D.unstep || R.low === keyOf(c) || isHigh(D, f, c)) : bot.placeable(c) && !bot.bodyCells().some(b => keyOf(b) === keyOf(c))
    if (here && !(underUs(c) && !safeUnder(c))) return c.type === 'dig' ? dig(R, D, c) : fillIn(R, D, c)
    const it = itemNear(D, 5); if (it) return collect(R, it)
    const st = bot.dist2d(bot.state.me.pos, c) < 48 ? standFor(D, c) : null
    if (!st) return goNear(R, c)
    R.low = st.low ? keyOf(c) : null
    if (keyOf(f) === keyOf(st)) { R.badStand.add(keyOf(st)); return }
    bot.roadBusy(R, 'travel')
    bot.walkOnto(st, r => { if (bot.state.road !== R) return; if (r !== 'arrived') R.badStand.add(keyOf(st)); bot.roadFree(R) }, { quick: true })
  }
  // what we stand on: only down onto something safe
  const safeUnder = c => { const b = { ...c, y: c.y - 1 }; return solid(b) && !bot.hurtFloor(b) }
  function giveUp (R, c, why) {
    bot.log('warn', `[파기] (${keyOf(c)}) ${nameAt(c)} 건너뛰어요: ${why}`); R.skip.add(keyOf(c)); R.fails = 0
    if ((R.skipped = (R.skipped || 0) + 1) < 20) return
    bot.roadSay(`계속 막혀서 멈췄어요 (${why})`); bot.stopRoad(false)
  }
  function tries (R, kind, c) { const T = R.areaTries = R.areaTries || new Map(); const k = `${kind}:${keyOf(c)}`; T.set(k, (T.get(k) || 0) + 1); return T.get(k) }
  function dig (R, D, c) {
    const name = nameAt(c)
    if (isStep(D, c) && !D.unstep && FALLS.test(name) && stepWanted(D, c)) D.fixStep = c.y // (what's under it goes too: a stone one instead)
    bot.roadBusy(R, 'dig')
    bot.digBlock(c, r => {
      if (bot.state.road !== R) return
      if (r === 'ok') { R.skipped = 0; R.fails = 0; D.stats.dug = (D.stats.dug || 0) + 1; if (D.stats.dug % 20 === 0) bot.saveData() } else if (r !== '비어 있어요' && tries(R, 'dig', c) >= 3) giveUp(R, c, r)
      if (FALLS.test(name)) return setTimeout(() => bot.roadFree(R), 400) // (what was on it lands)
      bot.roadFree(R); setImmediate(bot.roadTick)
    })
  }
  function fillIn (R, D, c) {
    if (!bot.cobbleCount()) { R.wantFill = true; return }
    const wet = c.type === 'seal' ? (/lava/.test(nameAt(c)) ? 'lava' : 'water') : null
    bot.roadBusy(R, 'place')
    bot.placeAt(c, r => {
      if (bot.state.road !== R) return
      if (r === 'ok') { bot.state.myPlaced.add(keyOf(c)); if (wet) { D.stats[wet] = (D.stats[wet] || 0) + 1; if (tries(R, 'sealed', c) >= 4) giveUp(R, c, '막아도 자꾸 흘러들어요') } } else if (tries(R, 'place', c) >= 4) {
        giveUp(R, c, r)
        if (wet === 'lava') for (const [dx, dy, dz] of bot.FACE_DIRS) R.skip.add(keyOf({ x: c.x + dx, y: c.y + dy, z: c.z + dz })) // (what holds it back stays)
      }
      setTimeout(() => bot.roadFree(R), 80)
    }, { block: bot.fill(), quick: !!wet })
  }
  function collect (R, it) {
    R.gaveUp = R.gaveUp || new Map(); R.gaveUp.set(it.id, (R.gaveUp.get(it.id) || 0) + 1)
    bot.roadBusy(R, 'collect')
    bot.walkOnto(it.c, () => setTimeout(() => bot.roadFree(R), 150), { quick: true })
  }
  // nowhere known to stand near it: on foot when it's far, else our own way in
  function goNear (R, c) {
    const me = bot.state.me.pos; const far = bot.dist2d(me, { x: c.x + 0.5, z: c.z + 0.5 })
    if (c.type === 'unknown' && far < 24) { if (tries(R, 'unknown', c) > 30) giveUp(R, c, '지형을 못 받았어요'); bot.roadBusy(R, 'wait'); return setTimeout(() => bot.roadFree(R), 1000) }
    const back = (ok, why) => {
      if (bot.state.road !== R) return
      bot.roadFree(R); R.badStand = new Set()
      if (ok) { R.fails = 0; if (tries(R, 'near', c) >= 4) giveUp(R, c, '손이 닿는 자리가 없어요'); return }
      if ((R.fails = (R.fails || 0) + 1) < 3) return
      if (far <= 24) return giveUp(R, c, why)
      bot.roadSay(`팔 곳 (${c.x}, ${c.y}, ${c.z})까지 갈 길이 없어서 멈췄어요. 그 근처로 데려다 주고 ${bot.PREFIX}dig 로 이어서 해요`); bot.stopRoad(true)
    }
    bot.roadBusy(R, 'travel')
    if (far > 24) return bot.startGoto({ x: c.x + 0.5, z: c.z + 0.5 }, { silent: true, task: true, within: 8, timeoutSec: Math.max(120, Math.ceil(far * 1.5)), onDone: r => back(r === 'arrived', r) })
    const D = bot.data.dig; const roof = solid({ ...c, y: c.y + 1 })
    bot.digWalkTo({ ...c, y: !roof ? c.y + 1 : c.y > D.y1 ? c.y - 1 : c.y }, r => back(r === 'ok', r))
  }
  // the bag is full: to the storage chests, or thrown away well off from what's still to be dug
  function unload (R, D) {
    const now = Date.now()
    if (!(now - R.invAskedAt < 20000)) { R.invAskedAt = now; bot.askInventory(); bot.roadBusy(R, 'drop'); return setTimeout(() => bot.roadFree(R), 1500) } // (picked-up stacks have guessed ids)
    R.unloadAt = now
    if (D.mode === 'keep') { R.bagFull = true; bot.roadSay('가방이 꽉 차서 보관 상자에 넣고 올게요'); return bot.roadResupply(R, D) }
    const f = bot.feetCell(); const next = R.area?.list.length ? pick(R.area.list) : f; let best = null
    for (let dx = -6; dx <= 6; dx++) for (let dz = -6; dz <= 6; dz++) for (const dy of [0, 1, -1]) {
      const c = { x: f.x + dx, y: f.y + dy, z: f.z + dz }; const d = bot.dist3d(c, next) - 0.3 * Math.hypot(dx, dz) + (inside(D, c) ? 0 : 6) // (in the hole we'd pick it up again, digging on down)
      if ((!best || d > best.d) && !R.badStand?.has(keyOf(c)) && !isStep(D, { ...c, y: c.y - 1 }) && bot.standable(c)) best = { c, d }
    }
    const at = best?.c || f
    bot.roadBusy(R, 'drop')
    bot.walkOnto(at, r => {
      if (bot.state.road !== R) return
      if (r !== 'arrived') { (R.badStand = R.badStand || new Set()).add(keyOf(at)); return bot.roadFree(R) }
      bot.state.me.yaw = bot.yawTo(next, at); bot.state.me.pitch = 0; bot.state.faceUntil = Date.now() + 3000
      const list = lootSlots(); if (!list.length) bot.roadFree(R)
      bot.dropSlots(list, AREA.junkKo, msg => { bot.log('info', `[파기] ${msg}`); R.unloaded = !!D.home; if (/못|실패/.test(msg)) R.dropPauseUntil = Date.now() + 60000; bot.roadFree(R) })
    }, { quick: true })
  }
  // done (or a tool about to break): out of the hole, the rest of the bag away, and the report. true: we're on it
  function areaHoming (R, D) {
    if (!D.home) return false
    const f = bot.feetCell()
    if (bot.state.world.dimension === D.dim && inside(D, f) && f.y <= D.y2 && (R.outTries = (R.outTries || 0) + 1) <= 3) {
      const out = rim(D, f)
      if (out) { bot.roadBusy(R, 'travel'); bot.digWalkTo(out, r => { if (r !== 'ok') bot.log('warn', `[파기] 구덩이에서 못 나왔어요: ${r}`); bot.roadFree(R) }); return true }
    }
    if (lootSlots().length && !R.unloaded) {
      if (D.mode === 'keep') { if (R.waitUntil) return true; R.bagFull = true; bot.roadResupply(R, D) } else unload(R, D)
      return true
    }
    const st = D.stats; const done = D.home === 'done'
    if (done) bot.say(`${boxText(D)} 범위를 다 팠어요! ${Math.max(1, Math.round((Date.now() - D.startedAt) / 60000))}분 동안 ${st.dug || 0}블록을 캤어요${st.lava ? `, 용암 ${st.lava}번 막음` : ''}${st.water ? `, 물 ${st.water}번 막음` : ''}${st.deaths ? `, ${st.deaths}번 죽음` : ''}.${leftText(D)}`)
    else bot.roadSay(`도구가 거의 닳아서 멈췄어요 (${digProgress(D)}). 새 도구를 주고 ${bot.PREFIX}dig 로 이어서 해요`)
    bot.stopRoad(true); D.home = null; if (done) D.finishedAt = Date.now()
    bot.saveData()
    return true
  }
  // the nearest place to stand just outside the box, under the open sky if there is one
  function rim (D, f) {
    let best = null
    for (let x = D.x1 - 2; x <= D.x2 + 2; x++) {
      for (let z = D.z1 - 2; z <= D.z2 + 2; z++) {
        if (inside(D, { x, z })) continue
        for (let y = D.y1; y <= D.y2 + 3; y++) {
          const c = { x, y, z }; if (!bot.standable(c)) continue
          const s = bot.dist3d(c, f) + (bot.state.pf?.underground(x, y, z) ? 1000 : 0); if (!best || s < best.s) best = { c, s }
        }
      }
    }
    return best?.c
  }
  function leftText (D) { // what's still there, and why
    const kept = []; const hard = new Map(); let rest = 0
    if (bot.state.world.dimension !== D.dim) return ''
    for (let y = D.y1; y <= D.y2; y++) for (let x = D.x1; x <= D.x2; x++) for (let z = D.z1; z <= D.z2; z++) {
      const i = infoAt({ x, y, z }); if (!i || i.air) continue
      if (CONTAINER.test(i.name)) kept.push(`${bot.itemLabel(i.name)}(${x}, ${y}, ${z})`); else if (!LIQUID.test(i.name) && unbreakable(i)) hard.set(i.name, (hard.get(i.name) || 0) + 1); else rest++
    }
    const parts = []
    if (kept.length) parts.push(`${kept.slice(0, 5).join(', ')}${kept.length > 5 ? ` 등 상자류 ${kept.length}개` : ''}`)
    for (const [n, k] of hard) parts.push(`부술 수 없는 ${bot.itemLabel(n)} ${k}개`)
    if (rest) parts.push(`못 캔 블록 ${rest}개`)
    return parts.length ? ` 남긴 것: ${parts.join(', ')}` : ''
  }
  // lava in reach that feeds what's on us (the road's fleeLava)
  function areaLava () {
    const f = bot.feetCell(); let best = null
    for (let dx = -4; dx <= 4; dx++) for (let dy = -3; dy <= 5; dy++) for (let dz = -4; dz <= 4; dz++) {
      const c = { x: f.x + dx, y: f.y + dy, z: f.z + dz }
      if (/lava/.test(nameAt(c)) && bot.isLavaSource(c) && bot.placeable(c) && (!best || bot.reach(c) < bot.reach(best))) best = { ...c, src: true }
    }
    return best
  }

  // ---- commands ----
  const boxText = D => `(${D.x1}, ${D.y1}, ${D.z1}) ~ (${D.x2}, ${D.y2}, ${D.z2})`
  const digProgress = D => `${boxText(D)} ${D.unstep ? '계단 치우는 중' : `${D.y2 - D.y + 1}/${D.y2 - D.y1 + 1}층`}, ${D.stats.dug || 0}블록 캠`
  const digUsage = () => `사용법: ${bot.PREFIX}dig <x1> <y1> <z1> <x2> <y2> <z2> [버리기|보관] [지상|지옥|엔드] (두 점 사이의 모든 블록을 파요. 비우면 버리기, 봇이 있는 차원) / ${bot.PREFIX}dig stop|status|cancel / ${bot.PREFIX}dig chest <보급 상자...> / ${bot.PREFIX}dig to <보관 상자...>`
  function setupDig (words, reply) {
    const nums = words.filter(w => /^-?\d+(\.\d+)?$/.test(w)).map(w => Math.floor(Number(w))); const rest = words.filter(w => !/^-?\d+(\.\d+)?$/.test(w))
    const keep = rest.some(w => /^(보관|keep|store)$/i.test(w)); const asked = Object.keys(DIMS).find(k => rest.some(w => DIMS[k].test(w)))
    if (nums.length !== 6 || !rest.every(w => /^(보관|keep|store|버리기|drop)$/i.test(w) || Object.values(DIMS).some(re => re.test(w)))) return reply(digUsage())
    const dim = asked || bot.state.world.dimension
    const [x1, x2] = [nums[0], nums[3]].sort((a, b) => a - b); const [y1, y2] = [nums[1], nums[4]].sort((a, b) => a - b); const [z1, z2] = [nums[2], nums[5]].sort((a, b) => a - b)
    const [w, h, l] = [x2 - x1 + 1, y2 - y1 + 1, z2 - z1 + 1]
    const [lo, hi] = dim === 'overworld' ? [-64, 319] : dim === 'nether' ? [0, 127] : [0, 255]
    if (y1 < lo || y2 > hi) return reply(`${bot.DIM_KO[dim]}의 높이는 ${lo}~${hi} 사이예요`)
    if (Math.max(Math.abs(x1), Math.abs(x2), Math.abs(z1), Math.abs(z2)) > 30000000) return reply('좌표가 월드 밖이에요')
    if (w > MAX_SIDE || l > MAX_SIDE || w * h * l > MAX_BLOCKS) return reply(`범위가 너무 커요 (${w}×${l}×${h} = ${w * h * l}칸). 가로·세로 ${MAX_SIDE}칸, 모두 ${MAX_BLOCKS}칸까지 돼요`)
    if (keep && !bot.jobChests('digTo').length) return reply(`보관 상자가 아직 없어요: ${bot.PREFIX}dig to <상자 이름> [이름...] 으로 먼저 정해 주세요`)
    bot.cancelTasks(); bot.pauseWork()
    const D = bot.data.dig = { kind: 'area', worldKey: bot.shared.worldKey, dim, x1, y1, z1, x2, y2, z2, y: y2, mode: keep ? 'keep' : 'drop', base: {}, active: true, startedAt: Date.now(), stats: {} }
    for (const it of bot.state.inventory.slice(0, 36)) if (it && isLoot(it)) D.base[it.name] = (D.base[it.name] || 0) + it.count
    bot.saveData()
    reply(`${bot.DIM_KO[dim]} ${boxText(D)} 범위를 모두 팔게요: 가로 ${w} × 세로 ${l} × 높이 ${h}, ${w * h * l}칸. 나온 블록은 ${keep ? `보관 상자(${bot.jobChests('digTo').join(', ')})에 넣어요` : '버려요 (귀한 것은 가방에 남겨요)'}. 상자류와 기반암은 남겨요${h > 3 && !hasStairs(D) ? '. 폭이 1칸이라 계단을 만들 자리가 없어서, 드나들 때 범위 밖 땅을 조금 팔 수 있어요' : ''}`)
    if (!digChests().length) reply(`보급 상자가 아직 없어요: ${bot.PREFIX}dig chest <상자 이름> [이름...] (곡괭이·음식을 꺼내 와요)`)
  }
  function digStatus () {
    const D = bot.data.dig
    if (!D || !digHere()) return '파기 작업이 없어요'
    const R = bot.state.road
    const how = D.finishedAt ? '완료' : !D.active ? '멈춤' : R?.waitUntil > Date.now() ? '보급 기다리는 중' : R?.why === 'supply' ? (R.bagFull ? '보관하러 가는 중' : '보급 중') : '작업 중'
    return `${D.finishedAt ? `${boxText(D)} ${D.stats.dug || 0}블록 캠` : digProgress(D)} (${how}) / ${D.mode === 'keep' ? `보관 상자: ${bot.jobChests('digTo').join(', ') || '없음'}` : '나온 블록은 버리기'} / 보급 상자: ${(bot.jobChests('dig').length ? bot.jobChests('dig') : bot.jobChests('road')).join(', ') || '없음'}`
  }
  function digCommand (arg, reply) { // !dig [x1 y1 z1 x2 y2 z2 …] | stop | status | cancel | chest <names> | to <names>
    const words = arg ? arg.split(/\s+/) : []; const sub = (words[0] || '').toLowerCase(); const D = digHere() ? bot.data.dig : null
    if (!sub) {
      if (!D || D.finishedAt) return reply(digUsage())
      bot.cancelTasks(); bot.pauseWork(); D.active = true; bot.saveData()
      return reply(`이어서 할게요: ${digProgress(D)}`)
    }
    if (['stop', '멈춰', '정지', 'pause'].includes(sub)) {
      if (!D?.active) return reply('하고 있는 파기 작업이 없어요')
      bot.stopRoad(true); return reply(`멈췄어요: ${digProgress(D)}. ${bot.PREFIX}dig 로 이어서 해요`)
    }
    if (['status', '상태'].includes(sub)) return reply(digStatus())
    if (['cancel', '취소', '삭제'].includes(sub)) { if (D?.active) bot.stopRoad(true); bot.data.dig = null; bot.saveData(); return reply('파기 작업을 지웠어요') }
    const which = ['chest', '상자', '보급'].includes(sub) ? ['dig', '보급 상자', 'chest'] : ['to', '보관'].includes(sub) ? ['digTo', '보관 상자', 'to'] : null
    if (!which) return setupDig(words, reply)
    const [job, ko, cmd] = which; const list = words.slice(1).join(' ').split(/\s*,\s*|\s+/).filter(Boolean)
    if (!list.length) return reply(`파기 ${ko}: ${bot.jobChests(job).join(', ') || '없음'} (바꾸기: ${bot.PREFIX}dig ${cmd} <상자 이름> [이름...], 지우기: ${bot.PREFIX}dig ${cmd} none)`)
    if (/^(none|없음)$/i.test(list[0])) { bot.setJobChests(job, [], '!dig'); return reply(`파기 ${ko}를 지웠어요`) }
    const real = list.map(n => bot.findChestName(n)); const bad = list.filter((n, i) => !real[i])
    if (bad.length) return reply(`없는 상자예요: ${bad.join(', ')} (${bot.PREFIX}chest add <이름> 으로 먼저 정해요)`)
    bot.setJobChests(job, real, '!dig')
    reply(`파기 ${ko}: ${bot.jobChests(job).map(n => `${n}(${bot.DIM_KO[bot.data.chests[n].dim || 'overworld']})`).join(', ')}. ${job === 'dig' ? '곡괭이·음식 등을 여기서 꺼내 와요' : '보관을 고르면 파낸 블록을 여기에 넣어요'}`)
  }
  if (process.env.BOT_TEST) global.__botArea = { stepCell, mayDig }

  return { AREA, areaHoming, areaLava, areaTick, digChests, digCommand, digHere, digIsJunk, digJunk, digNeeds, digProgress, digStatus, lootSlots, mayDig }
}
