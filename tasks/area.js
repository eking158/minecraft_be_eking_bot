// area: everything inside a box dug away (!dig), made into one block (!fill), one block in it changed for another (!replace), or
// every log in it cut (!chop).
// What goes on around it (lava on us, fights, supplies, deaths) is the nether road's loop (tasks/road.js): while data.dig,
// data.fill or data.chop is active it works on that, and areaTick decides what to do next.
//
// data.dig (saved) = { kind: 'area', worldKey, dim, x1..z2 (lowest and highest cells), mode: 'drop' | 'keep' (into the digTo
// chests), base: { item: count } (carried at the start, ours), y (the layer being dug, to show), unstep, home, … }
//
// Layer by layer from the top, always looking from the top again when a layer is done: gravel that fell in, or a restart,
// needs nothing special. Nothing is remembered about what's dug: the world says so.
// A staircase stays along the box's inner edge, one step a layer (stepCell), so we can come and go without touching the
// ground outside. Once all else is gone it is taken away from the bottom up, from the step above (unstep).
//
// data.fill (saved) = the same and { block, from (!replace: only this one is changed), marks (!replace: a bit for each cell
// that was `from`, so one we've dug still gets its block after a restart), up }. Two passes: from the top down only what
// buries a cell still to be done is dug (covers), the way !dig does it; then (up) from the bottom up each cell gets its
// block, one that's in the way dug and replaced at once. Our own cell comes last: we jump and put the block under us, so we
// rise with the work. Under a roof the cells farthest from the way out come first (wayOut), so we don't wall ourselves in.
// A cell we can't get at any more: a staircase is dug to it through what's done (wayInside), or for !fill the ground outside;
// what that took in the box is undone again and gets its block, the ground outside (ways: { 'x,y,z': name }; 'air': a step we laid) is put back at the end.
//
// data.chop (saved) = { …, chop: true, mode: 'keep', ways ('air': a log we stood on to get up), seen: { 'chunk x,z': logs left there } }.
// The box may be far wider than what's loaded round us: chunk by chunk, the nearest first, and one with nothing (more) to cut is
// noted in seen, or it would be a place to go and look at again once it's out of sight. The nearest log first. What's too
// high from the ground: a pillar of the logs we've cut, up from the ground under it (chopBase, climb), and down again by cutting
// it away under us (comeDown), so all of it comes back.
//
// shortcut: 1 block wide there's no room for a staircase, we climb out by digging or pillaring; dig two wide if that matters
const MAX_SIDE = 128
const MAX_BLOCKS = 100000
const CHOP_SIDE = 512 // (!chop, as high as you like: it only goes through the sections with logs in them, 60 ms for a forest this wide)
const AIR = /^(air|cave_air|void_air)$/
const LIQUID = /^((flowing_)?(lava|water)|bubble_column)$/
// may hold someone's things: left where they are and told of at the end (asked for)
const CONTAINER = /(chest|barrel|shulker_box|furnace|smoker)$|^(hopper|dispenser|dropper|crafter|brewing_stand)$/
const FALLS = /^(sand|red_sand|suspicious_sand|suspicious_gravel|gravel|\w*concrete_powder|\w*anvil|dragon_egg|pointed_dripstone|scaffolding)$/
const NO_STEP = /slab|stairs|fence|wall|door|leaves|carpet|bed$|snow_layer|magma|cactus|campfire|cake|glass_pane|bars$/
const STONES = /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|blackstone)$/ // (to shut out liquids and to stand on)
const LAST_STONES = /^(dirt|coarse_dirt|netherrack|end_stone|sandstone|red_sandstone)$/
const EARTH = /^(dirt|grass_block)$/ // (the one turns into the other by itself)
const LOG = /_log$/ // (stripped ones too; the nether's stems are no logs)
const DIMS = { overworld: /^(지상|오버월드|overworld)$/i, nether: /^(지옥|네더|nether)$/i, end: /^(엔드|end)$/i }

module.exports = function install (bot) {
  // what the road's loop asks of a job (tasks/mine.js KINDS)
  const AREA = {
    get name () { return nameOf(job()) }, get cmd () { return cmdOf(job()) }, ko: '블록', get dim () { return job()?.dim }, ore: /(?!)/, item: /(?!)/, get pick () { return job()?.chop ? /_axe$/ : /_pickaxe$/ }, water: true,
    get fill () { if (job()?.chop) return LOG; const b = job()?.block; return b && !FALLS.test(b) ? new RegExp(`${STONES.source}|^${b}$`) : STONES }, fillLast: LAST_STONES, get fillKo () { return job()?.chop ? '원목' : '돌 블록' }, keep: 128, junkKo: '파낸 블록'
  }
  const nameOf = D => (D?.chop ? '벌목' : D?.from ? '블록 교체' : D?.block ? '채우기' : '파기')
  const cmdOf = D => (D?.chop ? 'chop' : D?.from ? 'replace' : D?.block ? 'fill' : 'dig')
  const keyFor = cmd => (cmd === 'replace' ? 'fill' : cmd) // where a command's job is saved (data[…]), and whose chests it uses
  const keyOf = c => `${c.x},${c.y},${c.z}`
  const infoAt = c => bot.blockInfo(c.x, c.y, c.z)
  const nameAt = c => infoAt(c)?.name || ''
  const solid = c => { const i = infoAt(c); return !!i?.solid && !LIQUID.test(i.name) }
  const digHere = (key = 'dig') => !!bot.data[key] && bot.data[key].worldKey === bot.shared.worldKey
  const job = () => bot.data[['fill', 'chop'].find(k => bot.data[k]?.active && digHere(k)) || 'dig'] // the one being worked on
  const inside = (D, c) => c.x >= D.x1 && c.x <= D.x2 && c.z >= D.z1 && c.z <= D.z2
  const inBox = (D, c) => inside(D, c) && c.y >= D.y1 && c.y <= D.y2
  const unbreakable = i => !i.diggable || !(i.hardness >= 0)
  const stays = i => CONTAINER.test(i.name) || unbreakable(i)

  // what our own ways (digWalkTo) may break: all of the box but what stays (or is right already), outside it only natural ground
  function mayDig (c) {
    const i = infoAt(c); if (!i || i.air || LIQUID.test(i.name) || stays(i)) return false
    const D = job(); const ours = bot.state.myPlaced.has(keyOf(c))
    if (D.chop) return ours || (LOG.test(i.name) ? inBox(D, c) && bot.goodPick() : choppable(D, c) || bot.isGround(i.name, D.dim)) // (no log without an axe, on the way to one either)
    if (inBox(D, c)) return D.from ? marked(D, c) && (i.name === D.block || undone(D, c)) && !(FALLS.test(nameAt({ ...c, y: c.y + 1 })) && !undone(D, { ...c, y: c.y + 1 })) : !D.block || ours || undone(D, c)
    return ours || (!bot.state.road?.inOnly && bot.isGround(i.name, D.dim))
  }

  // our own way is about to break c, or has laid a step there (tasks/road.js digWalkTo): the ground outside is put back at the end
  function noteWay (c, laid = false) {
    const D = job(); if (D?.chop && D.active && laid) { (D.ways = D.ways || {})[keyOf(c)] = 'air'; bot.saveData() } // (cut down again later)
    if (!D?.block || !D.active || inBox(D, c) || (!laid && (bot.state.myPlaced.has(keyOf(c)) || !infoAt(c)?.solid))) return
    D.ways = D.ways || {}; if (!D.ways[keyOf(c)]) { D.ways[keyOf(c)] = laid ? 'air' : nameAt(c); bot.saveData() }
  }
  const dropOf = n => ({ grass_block: 'dirt', stone: 'cobblestone', deepslate: 'cobbled_deepslate' }[n] || n)
  const holding = n => bot.state.inventory.some(it => it?.name === n)
  // what goes into cell c: the block, or in the ground outside what was there (else what it dropped, else any stone)
  function blockFor (D, c) { if (inBox(D, c)) return D.block; const was = D.ways[keyOf(c)]; return [was, dropOf(was)].find(holding) || (bot.cobbleCount() ? bot.fill() : D.block) }
  const wayCells = D => Object.keys(D.ways || {}).map(k => { const [x, y, z] = k.split(',').map(Number); return { x, y, z } }).filter(c => jobAt(D, c))

  // ---- what we carry ----
  // into the storage chests with it? Once they're all full: no, thrown out like 버리기 and on with the work (asked for 2027-01-01),
  // and the chests looked in again when the bag is next full after 10 minutes (by then what we threw out is gone too)
  const storing = D => D.mode === 'keep' && (!!D.chop || !(bot.state.road?.storeFullUntil > Date.now()))
  function storeFull (R) { R.bagFull = false; R.storeFullUntil = Date.now() + 10 * 60000; bot.roadSay('보관 상자가 꽉 차서, 가방에 든 파낸 블록은 버리고 계속할게요 (귀한 것은 남겨요)') }
  const isLoot = it => !bot.state.world.registry.itemsByName[it.name]?.maxDurability && !bot.FOOD.has(it.name) && it.name !== job().block && !(!storing(job()) && bot.valuableMatch(it))
  function lootSlots () {
    const D = job(); const ours = { ...D.base }; for (const n of Object.values(D.ways || {})) if (n !== 'air') ours[dropOf(n)] = (ours[dropOf(n)] || 0) + 1 // (what goes back into the ground)
    let keep = D.home ? 0 : AREA.keep; const out = []
    bot.state.inventory.forEach((it, i) => {
      if (i >= 36 || !it || !isLoot(it)) return
      if (ours[it.name] > 0) { // (a stack partly ours stays whole; only at the end is the rest of it thrown out)
        const over = it.count - ours[it.name]; ours[it.name] = -over
        if (over > 0 && D.home && !storing(D)) out.push({ slot: i, count: over })
        return
      }
      if (keep > 0 && AREA.fill.test(it.name)) { keep -= it.count; return }
      out.push({ slot: i, count: it.count })
    })
    return out
  }
  // (a bag full of our own things, with room for a slot or two: not off with every block, once a minute)
  const bagIsFull = R => { const n = lootSlots().length; const free = bot.freeSlots(); return free <= 2 && (n > 2 || (n > 0 && !free && !(Date.now() - R.unloadAt < 60000))) }
  const digIsJunk = n => !storing(job()) && n !== job().block && !bot.state.world.registry.itemsByName[n]?.maxDurability && !bot.FOOD.has(n)
  const digJunk = () => (!storing(job()) ? lootSlots() : [])
  // a full bag goes to the storage chests, everything else comes from the supply chests (none: the road's, like !mine)
  function digChests () {
    const key = keyFor(cmdOf(job()))
    if (bot.state.road?.bagFull) return bot.jobChests(`${key}To`)
    const own = bot.jobChests(key)
    if (key === 'chop') return bot.state.road?.wantFill ? [...bot.jobChests('chopTo'), ...own] : own // (logs to climb on: those we've put away)
    return own.length ? own : bot.jobChests('road')
  }
  const matCount = () => bot.state.inventory.reduce((n, it) => n + (it?.name === job().block ? it.count : 0), 0)
  // what a supply trip takes besides the tools and food: the block, as much as is still needed and there's room for
  function areaTake () {
    const D = job(); const R = bot.state.road
    if (D.chop && R?.wantFill) { R.wantFill = false; return { log: 64 } } // (asked for once: none there, and we carry on without)
    if (!D.block) return {}
    const have = matCount(); return { [`=${D.block}`]: have + Math.min(leftCount(D).n || 64, Math.max(1, bot.freeSlots() - 6) * 64) }
  }
  // the shovel or axe block c is broken with, when there's no fit one in the bag ('shovel' | 'axe' | null). We go and look for one
  // first (live 2027-01-01: a hill of dirt by hand, with a shovel in the supply chests), but go on by hand if there's none
  const fitTool = kind => bot.state.inventory.some(it => it?.name.endsWith('_' + kind) && !(bot.toolLeft(it) <= 0.10))
  function toolMissing (c) {
    const i = infoAt(c); if (!(i?.hardness >= 0.3)) return null // (plants and the like: as quick by hand)
    const kind = /mineable\/(shovel|axe)/.exec(bot.state.world.registry.blocksByName[i.name]?.material || '')?.[1]
    return kind && !fitTool(kind) ? kind : null
  }
  // back from the supply chests without it: on by hand, and another look in 15 minutes
  function toolNotFound (R) {
    const kind = R.wantTool; if (!kind || fitTool(kind)) return
    R.wantTool = null; (R.noTool = R.noTool || {})[kind] = Date.now() + 15 * 60000
    const ko = kind === 'axe' ? '도끼' : '삽'
    bot.roadSay(`쓸 만한 ${bot.withI(ko)} 보급 상자에도 없어서 없이 계속할게요. ${bot.withEul(ko)} 주거나 보급 상자에 넣어 주면 바꿔서 캐요`)
  }
  function digNeeds () {
    const R = bot.state.road; const D = job(); const need = []
    if (R?.bagFull && lootSlots().length && (D.home || bot.freeSlots() <= 2)) need.push('space')
    if (D.home) return need
    if (R?.wantFill && bot.cobbleCount() < 8) need.push(D.chop ? 'log' : 'cobblestone'); else if (R) R.wantFill = false
    if (D.block && R) { if (R.wantMat && !matCount()) need.push(D.block); else R.wantMat = false }
    if (!bot.goodPick() && (!D.block || R?.wantPick)) need.push(D.chop ? 'axe' : 'pickaxe'); else if (R) R.wantPick = false // (filling a hole takes none)
    if (R?.wantTool && !fitTool(R.wantTool)) need.push(R.wantTool); else if (R) R.wantTool = null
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
    if (D.chop) return !i.air && !LIQUID.test(i.name) && (D.ways?.[keyOf(c)] || (inBox(D, c) && LOG.test(i.name))) ? 'dig' : null
    if (D.block && !inBox(D, c)) {
      const was = D.up && D.ways?.[keyOf(c)]; const open = i.air || LIQUID.test(i.name)
      return !was || open === (was === 'air') ? null : open ? 'put' : 'dig'
    }
    if (D.block) return fillJobAt(D, c, i)
    if (LIQUID.test(i.name)) return 'seal'
    if (isStep(D, c) && stepWanted(D, c)) {
      if (goodStep(i)) return null
      if (i.air) return (D.fixStep === c.y || solid(stepCell(D, c.y + 1))) && bot.cobbleCount() ? 'place' : null
    }
    return i.air || !inBox(D, c) || stays(i) ? null : 'dig'
  }
  // !fill, !replace: also 'put' (its block goes there)
  function fillJobAt (D, c, i) {
    if (!undone(D, c)) return null
    const up = { ...c, y: c.y + 1 }
    if (D.from && FALLS.test(nameAt(up)) && !undone(D, up)) return null // (the sand on it would come down: that's not ours to touch)
    if (D.up) return i.air || LIQUID.test(i.name) ? (FALLS.test(D.block) && !solid({ ...c, y: c.y - 1 }) ? null : 'put') : 'dig'
    if (LIQUID.test(i.name)) return D.from ? null : 'seal'
    if (!D.from && isStep(D, c) && stepWanted(D, c)) {
      if (goodStep(i)) return null
      if (i.air) return (D.fixStep === c.y || solid(stepCell(D, c.y + 1))) && bot.cobbleCount() ? 'place' : null
    }
    return !i.air && covers(D, c) ? 'dig' : null
  }
  // cell c still has to become D.block
  function undone (D, c) {
    const i = inBox(D, c) && infoAt(c); if (!i) return false
    const wet = LIQUID.test(i.name)
    if (i.name === D.block || (EARTH.test(i.name) && EARTH.test(D.block))) return !D.up && !!bot.state.road?.temp?.has(keyOf(c)) && undone(D, { ...c, y: c.y - 1 }) // (put there to shut out water)
    if (!i.air && !wet && stays(i)) return false
    return !D.from || i.name === D.from || (marked(D, c) && (i.air || wet || STONES.test(i.name) || LAST_STONES.test(i.name)))
  }
  // c is in the way of what's under it: nothing open beside that, or (a high wall) too far down to get at from the side
  function covers (D, c) {
    const at = n => ({ ...c, y: c.y - n }); const todo = n => undone(D, at(n)) && !bot.state.road.skip?.has(keyOf(at(n)))
    if (!todo(1)) return false
    if (!solid(at(1))) return true // (dug already: what's left over it would be a roof on the work)
    return bot.FACE_DIRS.every(([dx, dy, dz]) => solid({ x: c.x + dx, y: c.y - 1 + dy, z: c.z + dz })) || (!D.from && todo(2) && todo(3) && todo(4))
  }
  // !replace: which cells were the old block
  let marks = null // { D, bits }
  const cellNo = (D, c) => ((c.y - D.y1) * (D.z2 - D.z1 + 1) + c.z - D.z1) * (D.x2 - D.x1 + 1) + c.x - D.x1
  function bitsOf (D) {
    if (marks?.D !== D) marks = { D, bits: D.marks ? Buffer.from(D.marks, 'base64') : Buffer.alloc(Math.ceil((cellNo(D, { x: D.x2, y: D.y2, z: D.z2 }) + 1) / 8)) }
    return marks.bits
  }
  const marked = (D, c) => { const n = cellNo(D, c); return !!(bitsOf(D)[n >> 3] & (1 << (n & 7))) }
  function eachCell (D, f) { for (let y = D.y1; y <= D.y2; y++) for (let x = D.x1; x <= D.x2; x++) for (let z = D.z1; z <= D.z2; z++) f({ x, y, z }) }
  function markAll (D) {
    let fresh = false
    eachCell(D, c => { if (nameAt(c) === D.from && !marked(D, c)) { const n = cellNo(D, c); bitsOf(D)[n >> 3] |= 1 << (n & 7); fresh = true } })
    if (fresh) { D.marks = bitsOf(D).toString('base64'); bot.saveData() }
  }
  // how many cells are still to be done, and how many we can't see yet
  function leftCount (D) {
    let n = 0; let unknown = 0
    if (D.chop) { for (const col of chunksOf(D)) { const logs = logsIn(D, col); if (logs) n += logs.length; else if (D.seen?.[col.k] >= 0) n += D.seen[col.k]; else unknown++ } return { n, unknown } } // (unknown: chunks)
    eachCell(D, c => { if (!infoAt(c)) unknown++; else if (undone(D, c)) n++ }); return { n, unknown }
  }
  // !chop: the box's chunks, and the logs in one of them that aren't ours to stand on; null: not loaded
  function chunksOf (D) { const out = []; for (let x = D.x1 >> 4; x <= D.x2 >> 4; x++) for (let z = D.z1 >> 4; z <= D.z2 >> 4; z++) out.push({ x, z, k: `${x},${z}` }); return out }
  const logsIn = (D, col) => (bot.state.world.dimension === D.dim ? bot.state.world.cellsIn(col.x, col.z, LOG, D)?.filter(c => !D.ways?.[keyOf(c)]) : null)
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
  function nextLayer (D) { // from the top; the staircase, and what's put in, from the bottom
    if (D.from) markAll(D)
    for (let n = 0; n <= D.y2 - D.y1; n++) { const y = D.unstep || D.up ? D.y1 + n : D.y2 - n; const list = layerJobs(D, y); if (list.length) return D.up ? underRoof(D, { y, list }) : { y, list } }
    if (D.up) { const back = wayCells(D); if (back.length) { const y = Math.min(...back.map(c => c.y)); return { y, list: back.filter(c => c.y === y).map(c => ({ ...c, type: jobAt(D, c) })), back: true } } }
    return null
  }
  // (!replace: nor any way up there once the edge is closed, we neither dig nor pillar)
  // no room to stand on top of these: the cell above comes along, and the farthest from the way out goes first
  function underRoof (D, W) {
    const shut = W.list.filter(c => solid({ ...c, y: c.y + 1 }) || solid({ ...c, y: c.y + 2 }) || (D.from && c.type === 'put')); if (!shut.length) return W
    W.shut = new Set(shut.map(keyOf))
    for (const c of shut) { const up = { x: c.x, y: c.y + 1, z: c.z }; const type = jobAt(D, up); if (type) { W.list.push({ ...up, type }); W.shut.add(keyOf(up)) } }
    return Object.assign(W, wayOut(D, W.y))
  }
  // how far each column is from outside the box, on foot: { far: Map 'x,z' → steps, out (shut in: the ground outside to dig into at the end) }
  function wayOut (D, y) {
    const near = c => c.x >= D.x1 - 2 && c.x <= D.x2 + 2 && c.z >= D.z1 - 2 && c.z <= D.z2 + 2 && Math.abs(c.y - y) <= 2
    const open = c => bot.standable(c) || /door$/.test(nameAt(c))
    const flood = from => {
      const seen = new Map(from.map(c => [keyOf(c), 0])); const far = new Map(from.map(c => [`${c.x},${c.z}`, 0])); const q = [...from]
      for (let i = 0; i < q.length; i++) {
        const c = q[i]; const d = seen.get(keyOf(c)) + 1
        for (const [dx, dz] of bot.DIRS4) for (const dy of [0, 1, -1]) {
          const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
          if (seen.has(keyOf(n)) || !near(n) || !open(n)) continue
          seen.set(keyOf(n), d); q.push(n); if (!far.has(`${n.x},${n.z}`)) far.set(`${n.x},${n.z}`, d)
        }
      }
      return { seen, far, q }
    }
    const edge = []; const f = bot.feetCell()
    for (let x = D.x1 - 2; x <= D.x2 + 2; x++) for (let z = D.z1 - 2; z <= D.z2 + 2; z++) for (let dy = -2; dy <= 2; dy++) { const c = { x, y: y + dy, z }; if (!inside(D, c) && open(c)) edge.push(c) }
    const F = flood(edge); if (!inside(D, f) || F.seen.has(keyOf(f))) return F
    // shut in with us: out at the nearest place where there's only ground beside us
    const free = c => { const i = infoAt(c); return !!i && (i.air || mayDig(c)) }
    for (const c of flood([f]).q) for (const [dx, dz] of bot.DIRS4) { const o = { x: c.x + dx, y: c.y, z: c.z + dz }; if (!inside(D, o) && free(o) && free({ ...o, y: o.y + 1 })) return { ...flood([c]), out: o } }
    return flood([f])
  }
  const FROM = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
  // a liquid that would run into cell c once it's open
  const wetBeside = c => FROM.map(([dx, dy, dz]) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz })).find(n => LIQUID.test(nameAt(n)) && !bot.state.road.skip?.has(keyOf(n)))
  // a cell still to be done that only c opens up (under a block that stays, say): it goes before c is shut
  const shutBy = (D, c) => bot.FACE_DIRS.map(([dx, dy, dz]) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz })).find(n => inBox(D, n) && jobAt(D, n) && bot.FACE_DIRS.every(([dx, dy, dz]) => { const o = { x: n.x + dx, y: n.y + dy, z: n.z + dz }; return keyOf(o) === keyOf(c) || solid(o) }))
  const underUs = c => { const f = bot.feetCell(); return c.x === f.x && c.z === f.z && c.y === f.y - 1 }
  const touching = c => bot.FACE_DIRS.some(([dx, dy, dz]) => solid({ x: c.x + dx, y: c.y + dy, z: c.z + dz }))
  function pick (list) {
    let best = null; const W = bot.state.road.area; const body = W && job().up && new Set(bot.bodyCells().map(keyOf))
    for (const c of list) {
      const s = body ? (W.shut?.has(keyOf(c)) && (!job().from || W.far.has(`${c.x},${c.z}`)) ? 10000 - 20 * (W.far.get(`${c.x},${c.z}`) ?? 400) + c.y - W.y : bot.reach(c) + (c.type === 'dig' ? 1000 : 0) + (underUs(c) ? 300 : 0) + (body.has(keyOf(c)) ? 600 : 0)) + (touching(c) ? 0 : 20000) : bot.reach(c) + (c.type === 'dig' || c.type === 'unknown' ? 1000 : c.type === 'place' ? 500 : (bot.isLavaSource(c) ? 0 : 200) + (touching(c) ? 0 : 100)) + (underUs(c) ? 300 : 0)
      if (!best || s < best.s) best = { c, s }
    }
    return best?.c
  }
  // taking the stairs away: we stand outside, or on a higher step
  const isHigh = (D, st, c) => !inside(D, st) || (st.y - 1 > c.y && isStep(D, { ...st, y: st.y - 1 }))
  // a stand that won't do for long: also one beside a high thing being built, whose top we'd not reach
  const badFrom = (D, st, c) => (D.unstep ? !isHigh(D, st, c) : !!D.up && D.y2 - st.y >= 5 && !inside(D, st))
  const eyeAt = st => ({ x: st.x + 0.5, y: st.y + bot.EYE_HEIGHT, z: st.z + 0.5 })
  // where to stand to get at c, the best first
  function standFor (D, c) {
    const R = bot.state.road; const me = bot.toFeet(bot.state.me.pos); let best = null
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        for (let dy = -4; dy <= 3; dy++) {
          const own = !dx && !dz && !dy && c.type === 'put' && !solid({ ...c, y: c.y + 1 }) && !solid({ ...c, y: c.y + 2 }) // (in it: the block goes under us)
          if (!dx && !dz && dy >= -1 && dy <= 1 && !own) continue // (in it, or on top of it)
          const st = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
          const d = Math.hypot(dx, dy + bot.EYE_HEIGHT - 0.5, dz)
          if (d > 4.3 || R.badStand?.has(keyOf(st)) || !bot.standable(st)) continue
          const s = bot.dist3d(me, { x: st.x + 0.5, y: st.y, z: st.z + 0.5 }) + Math.abs(d - 2.5) + (badFrom(D, st, c) ? 1000 : 0) + (own ? 3 : 0)
          if ((!best || s < best.s) && (own || !(D.block || D.chop) || !/dig|put/.test(c.type) || bot.canSeeBlock(c, 8, eyeAt(st))) && !(D.chop && /leaves/.test(nameAt({ ...st, y: st.y - 1 })))) best = { st, s }
        }
      }
    }
    return best && { ...best.st, low: best.s >= 1000 }
  }
  // nobody walks to st (the top of a high block, say): looked at from there back, before we set off. That and all round it is a bad
  // stand then. Not sure (a ladder or water about, or too big to tell): false, we try
  function cutOff (st) {
    const f = keyOf(bot.feetCell()); const seen = new Set([keyOf(st)]); const q = [st]
    for (let i = 0; i < q.length; i++) {
      if (q.length > 400) return false
      for (const [dx, dz] of bot.DIRS4) for (let dy = -1; dy <= 3; dy++) {
        const n = { x: q[i].x + dx, y: q[i].y + dy, z: q[i].z + dz }; const k = keyOf(n)
        if (k === f) return false
        if (seen.has(k)) continue
        if (/ladder|vine|scaffolding|water/.test(nameAt(n))) return false
        if (bot.standable(n) || /door$|gate$/.test(nameAt(n))) { seen.add(k); q.push(n) }
      }
    }
    if (seen.has(f)) return false
    for (const k of seen) bot.state.road.badStand.add(k)
    return true
  }
  // something that dropped here, for the storage chests (r: how far away at most)
  function itemNear (D, r) {
    const R = bot.state.road; if (D.mode !== 'keep' || D.unstep || !bot.freeSlots()) return null
    let best = null
    for (const [id, it] of bot.state.droppedItems) {
      if (R.gaveUp?.get(id) >= 2 || (D.chop && !LOG.test(it.name)) || (!storing(D) && !bot.valuableMatch(it))) continue // (saplings keep falling for minutes)
      const c = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.1), z: Math.floor(it.pos.z) }
      if (c.x < D.x1 - 1 || c.x > D.x2 + 1 || c.z < D.z1 - 1 || c.z > D.z2 + 1 || (c.y < D.y1 - 1 && !D.chop) || c.y > D.y2 + 1) continue
      const d = bot.dist3d(it.pos, bot.toFeet(bot.state.me.pos)); if (d <= r && (!best || d < best.d) && bot.standable(c)) best = { id, c, d }
    }
    return best
  }

  // ---- doing it ----
  function areaTick (R, D) {
    const now = Date.now(); R.skip = R.skip || new Set(); R.inOnly = false
    const full = bagIsFull(R)
    if (D.chop && (full || digNeeds().length) && comeDown(R, D)) return // (nobody walks off the top of a pillar)
    if (full && storing(D)) return unload(R, D) // (first: a full bag can't take a pickaxe out either)
    const need = digNeeds()
    if (need.length) { if (!R.toldNeed) { R.toldNeed = true; bot.roadSay('모자란 것이 있어서 보급하러 가요') } return bot.roadResupply(R, D) }
    R.toldNeed = false
    const at = bot.feetCell(); const byBox = at.x >= D.x1 - 8 && at.x <= D.x2 + 8 && at.z >= D.z1 - 8 && at.z <= D.z2 + 8 // (not at the chests)
    if (full && byBox && !(R.dropPauseUntil > now)) return unload(R, D)
    if (D.chop) return chopTick(R, D)
    if (D.block ? matCount() && !bot.toHotbar(D.block) : bot.cobbleCount() && !bot.toHotbar(bot.fill())) return
    let W = R.area
    // (looked at again: what's close, and what we pick. The whole layer each time is too much for a big one)
    const f = bot.feetCell(); const near = c => Math.abs(c.x - f.x) <= 6 && Math.abs(c.z - f.z) <= 6
    if (W) W.list = W.list.filter(c => !near(c) || (c.type = jobAt(D, c)))
    if (!W?.list.length) {
      if (R.settleAt > now) return
      const it = W && itemNear(D, Infinity); if (it) return collect(R, it) // (the layer's done: what still lies about)
      W = R.area = nextLayer(D); R.badStand = new Set()
      if (!W && D.block) {
        if (!D.up) { D.up = true; R.skip.clear(); bot.saveData(); return } // (what was shut in on all sides gets opened on the way up)
        // (what we couldn't get at: once more, now that the rest is done. And the server may take a block back)
        if (R.skip.size && !(R.again >= 2) && R.placedThen !== D.stats.placed) { R.again = (R.again || 0) + 1; R.placedThen = D.stats.placed; R.skip.clear(); R.areaTries?.clear(); return }
        if (!R.settleAt) { R.settleAt = now + 4000; return }
        return bot.goHome(D, 'done')
      }
      R.settleAt = 0
      if (!W) {
        if (hasStairs(D) && !D.unstep) { D.unstep = true; bot.saveData(); return bot.roadSay('다 팠어요. 드나들던 계단을 치우면서 올라갈게요') }
        return bot.goHome(D, 'done')
      }
      if (D.y !== W.y && !W.back) { D.y = W.y; bot.saveData() }
    }
    if (D.block && !W.back && !matCount()) { R.wantMat = true; return } // (before anything is broken)
    if (R.first && jobAt(D, R.first) !== 'dig') R.first = null
    let c = R.first || pick(W.list)
    while (c && !near(c)) {
      const t = jobAt(D, c); if (t === c.type) break
      if (t) c.type = t; else W.list.splice(W.list.indexOf(c), 1)
      c = pick(W.list)
    }
    if (!c) return
    if (c.type === 'dig' && !D.from) { const wet = wetBeside(c); if (wet) c = { ...wet, type: 'seal' } }
    if (c.type === 'seal' && D.block && inBox(D, c)) c = sink(D, c)
    if (c.type === 'put' && D.up) { const seen = new Set(); for (let n = c; n && !seen.has(keyOf(n)); n = shutBy(D, c)) { seen.add(keyOf(n)); if (n !== c) c = { ...n, type: jobAt(D, n) } } }
    if (c.type === 'unknown') return goNear(R, c)
    if (c.type === 'dig' && D.block && infoAt(c)?.needsTool && !bot.goodPick()) { if (R.area?.back) return pass(R, c, '곡괭이가 없어요'); R.wantPick = true; return } // (only a step left of our way: not waited for)
    if (c.type === 'dig' && !W.back && digChests().length) { const kind = toolMissing(c); if (kind && !(R.noTool?.[kind] > now)) { R.wantTool = kind; return } }
    // running water or lava whose source is shut dries up by itself
    if (c.type !== 'seal') R.drainAt = 0
    else if (!bot.isLavaSource(c) && !(R.driedAt > now)) {
      R.drainAt = R.drainAt || now
      if (now - R.drainAt < (/lava/.test(nameAt(c)) ? 15000 : 5000)) return
      R.driedAt = now + 20000; R.drainAt = 0
    }
    const inUs = bot.bodyCells().some(b => keyOf(b) === keyOf(c)); const own = c.type === 'put' && keyOf(c) === keyOf(f)
    if (c.type === 'put' && inUs && c.y === f.y) { // (our own cell: we jump and it goes under us; beside it we only stand over the edge)
      if (bot.dist2d(bot.state.me.pos, { x: f.x + 0.5, z: f.z + 0.5 }) > 0.15) { bot.roadBusy(R, 'travel'); return bot.walkOnto(f, () => bot.roadFree(R), { quick: true }) }
      if (own && [1, 2].every(n => infoAt({ ...f, y: f.y + n })?.air) && solid({ ...f, y: f.y - 1 })) return put(R, D, c, true)
    }
    const good = (!badFrom(D, f, c) || R.low === keyOf(c)) && (!D.block || !/dig|put/.test(c.type) || bot.canSeeBlock(c, 8))
    const here = c.type === 'dig' ? bot.reach(c) <= 4.9 && good : bot.placeable(c) && !inUs && (c.type !== 'put' || good)
    if (here && !(underUs(c) && !safeUnder(c))) return c.type === 'dig' ? dig(R, D, c) : c.type === 'put' ? put(R, D, c) : fillIn(R, D, c)
    const it = itemNear(D, 5); if (it) return collect(R, it)
    let st = bot.dist2d(bot.state.me.pos, c) < 48 ? standFor(D, c) : null
    while (st && D.block && cutOff(st)) st = standFor(D, c)
    if (!st) return goNear(R, c)
    const was = R.low; R.low = st.low ? keyOf(c) : null
    if (keyOf(f) === keyOf(st)) { if (!st.low || was === R.low) R.badStand.add(keyOf(st)); return }
    bot.roadBusy(R, 'travel')
    bot.walkOnto(st, r => { if (bot.state.road !== R) return; if (r !== 'arrived') R.badStand.add(keyOf(st)); bot.roadFree(R) }, { quick: true })
  }
  // !chop: a log we see and reach from here; else up the pillar we're on, or down from it, and over to the next one
  function chopTick (R, D) {
    const now = Date.now(); const f = bot.feetCell(); let W = R.area; const near = c => Math.abs(c.x - f.x) <= 6 && Math.abs(c.z - f.z) <= 6
    if (W) W.list = W.list.filter(c => !near(c) || jobAt(D, c))
    if (!W?.list.length) {
      if (R.settleAt > now || comeDown(R, D)) return
      const it = W && itemNear(D, Infinity); if (it) return collect(R, it)
      W = R.area = { list: chopList(D) }; R.badStand = new Set(); R.aim = null
      if (!W.list.length) {
        if (R.skip.size && !(R.again >= 2)) { R.again = (R.again || 0) + 1; lookAgain(D); R.skip.clear(); R.areaTries?.clear(); return } // (what we couldn't get at: once more, with the rest gone and logs to climb on)
        if (!R.settleAt) { R.settleAt = now + 4000; return }
        return bot.goHome(D, 'done')
      }
      R.settleAt = 0
    }
    const pillar = onPillar(D)
    const s = c => bot.reach(c) + (underUs(c) ? 10 : 0)
    const here = W.list.filter(c => bot.reach(c) <= 4.9 && jobAt(D, c) === 'dig' && bot.canSeeBlock(c, 8) && !(pillar && c.x === f.x && c.z === f.z && c.y < f.y) && !(underUs(c) && !safeUnder(c))).sort((a, b) => s(a) - s(b))[0]
    if (here) return dig(R, D, here)
    // one after the other, till it's cut or given up: else the nearest one changes as we walk, and we go to and fro
    while (!R.aim || !jobAt(D, R.aim)) {
      if (R.aim) W.list = W.list.filter(c => keyOf(c) !== keyOf(R.aim))
      R.aim = null; let best = Infinity
      for (const c of W.list) { const d = bot.reach(c) + (D.ways?.[keyOf(c)] ? 500 : 0); if (d < best) { best = d; R.aim = c } }
      if (!R.aim) return
    }
    const c = R.aim; const flat = bot.dist2d(c, f)
    if (R.climb) {
      if (R.climb.x === f.x && R.climb.z === f.z && flat <= 3 && c.y > f.y) return climb(R, D, c)
      if (R.climb.aim === keyOf(c)) R.badStand.add(R.climb.base) // (as high as it, and still not seen or reached)
    }
    if (comeDown(R, D)) return
    const it = itemNear(D, 5); if (it) return collect(R, it)
    if (jobAt(D, c) === 'unknown' || flat > 25) return goNear(R, { ...c, type: jobAt(D, c) })
    let st = standFor(D, { ...c, type: 'dig' }); while (st && cutOff(st)) st = standFor(D, { ...c, type: 'dig' })
    let base = null; if (!st) { base = chopBase(D, c); while (base && cutOff(base)) base = chopBase(D, c) }
    const to = st || base
    if (st && keyOf(st) === keyOf(f)) { R.badStand.add(keyOf(st)); return }
    if (!to || tries(R, 'stand', c) > 6) return digOut(R, c) || pass(R, c, '손이 닿는 자리가 없어요')
    bot.roadBusy(R, 'travel')
    bot.walkOnto(to, r => {
      if (bot.state.road !== R) return
      if (r !== 'arrived') R.badStand.add(keyOf(to)); else if (!st) R.climb = { x: to.x, z: to.z, base: keyOf(to), aim: keyOf(c) }
      bot.roadFree(R)
    }, { quick: true })
  }
  // the logs of the nearest chunks that have some, and what's left of our pillars; none: the nearest place we can't see yet
  function chopList (D) {
    const out = []; let far = null; let fresh = false; const f = bot.feetCell(); const seen = D.seen = D.seen || {}
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v)); const unknown = c => { if (!far || bot.reach(c) < bot.reach(far)) far = c }
    for (const c of wayCells(D)) if (jobAt(D, c) === 'dig') out.push(c); else unknown(c)
    const chunks = chunksOf(D).filter(col => !(col.k in seen)).map(col => ({ ...col, mid: { x: clamp(col.x * 16 + 8, D.x1, D.x2), y: D.y1, z: clamp(col.z * 16 + 8, D.z1, D.z2) } }))
    for (const col of chunks.map(c => ({ ...c, d: bot.dist2d(c.mid, f) })).sort((a, b) => a.d - b.d)) {
      const logs = logsIn(D, col); const whole = bot.state.world.isWhole(col.x, col.z)
      if (!whole && !bot.state.road.skip.has(keyOf(col.mid))) unknown(col.mid)
      const todo = (logs || []).filter(c => jobAt(D, c) === 'dig'); out.push(...todo)
      if (whole && !todo.length) { seen[col.k] = logs.length; fresh = true }
      if (out.length >= 64) break // (looked at every tick)
    }
    if (fresh) bot.saveData()
    return out.length || !far ? out : [far]
  }
  // the chunks where something was left: not done with yet
  function lookAgain (D) { for (const k of Object.keys(D.seen || {})) if (D.seen[k]) delete D.seen[k] }
  // in the way up a tree: leaves, plants and the logs themselves
  function choppable (D, c) { const i = infoAt(c); return !!i && !i.air && !LIQUID.test(i.name) && (/leaves/.test(i.name) || jobAt(D, c) === 'dig' || (!i.solid && bot.isGround(i.name, D.dim))) }
  // the ground to climb up from to get at c: right under it, or up to two beside, with nothing but the tree in between
  function chopBase (D, c) {
    const me = bot.toFeet(bot.state.me.pos); let best = null
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      const st = { x: c.x + dx, y: c.y, z: c.z + dz }; const open = n => !!infoAt(n)?.air || choppable(D, n)
      while (open(st) && c.y - st.y < 48) st.y--
      st.y++
      if (st.y >= c.y || bot.state.road.badStand.has(keyOf(st)) || !bot.standable(st)) continue
      const s = bot.dist3d(me, { x: st.x + 0.5, y: st.y, z: st.z + 0.5 }) + 3 * Math.hypot(dx, dz); if (!best || s < best.s) best = { st, s }
    }
    return best?.st
  }
  function climb (R, D, c) {
    const f = bot.feetCell(); const stop = () => { R.badStand.add(R.climb.base); R.climb = null }
    for (const n of [0, 1, 2].map(k => ({ ...f, y: f.y + k }))) {
      if (infoAt(n)?.air) continue
      if (!choppable(D, n)) return stop()
      if (jobAt(D, n)) return dig(R, D, n)
      bot.roadBusy(R, 'dig')
      return bot.digBlock(n, r => { if (bot.state.road !== R) return; if (r !== 'ok' && r !== '비어 있어요' && tries(R, 'clear', n) >= 3 && R.climb) stop(); bot.roadFree(R) })
    }
    if (bot.dist2d(bot.state.me.pos, { x: f.x + 0.5, z: f.z + 0.5 }) > 0.15) { bot.roadBusy(R, 'travel'); return bot.walkOnto(f, () => bot.roadFree(R), { quick: true }) }
    if (!bot.cobbleCount()) { // (none carried, after a death say: some back from the storage chest, but not again if it had none)
      if (R.askedLogs) return pass(R, c, '딛고 올라갈 원목이 없어요')
      R.askedLogs = R.wantFill = true; return
    }
    R.askedLogs = false
    if (!bot.toHotbar(bot.fill())) return
    bot.roadBusy(R, 'place')
    bot.placeUnderFeet(r => {
      if (bot.state.road !== R) return
      if (r === 'ok') { noteWay(f, true); bot.state.myPlaced.add(keyOf(f)); R.area?.list.push(f) } else if (tries(R, 'place', f) >= 4 && R.climb) stop()
      setTimeout(() => bot.roadFree(R), 50)
    }, { block: bot.fill() })
  }
  // on top of our own pillar: the block under us
  function onPillar (D) { const f = bot.feetCell(); const u = { ...f, y: f.y - 1 }; return D.ways?.[keyOf(u)] && solid(u) && safeUnder(u) ? u : null }
  function comeDown (R, D) { R.climb = null; const u = onPillar(D); if (u) dig(R, D, u); return !!u }
  // what we stand on: only down onto something safe
  const safeUnder = c => { const b = { ...c, y: c.y - 1 }; return solid(b) && !bot.hurtFloor(b) }
  function pass (R, c, why) { bot.log('info', `[${AREA.name}] (${keyOf(c)}) ${nameAt(c)} 넘어가요: ${why}`); R.skip.add(keyOf(c)) }
  // water in the box to be filled: from the bottom up with the block itself where we get at it (it stays); else a block on top, dug again
  function sink (D, c) {
    let b = c; const under = () => ({ x: b.x, y: b.y - 1, z: b.z })
    while (undone(D, under()) && LIQUID.test(nameAt(under()))) b = under()
    b = { ...b, type: 'put' }
    return !undone(D, under()) && (bot.placeable(b) || standFor(D, b)) ? b : c
  }
  function giveUp (R, c, why) {
    bot.log('warn', `[${AREA.name}] (${keyOf(c)}) ${nameAt(c)} 건너뛰어요: ${why}`); R.skip.add(keyOf(c)); R.fails = 0
    if ((R.skipped = (R.skipped || 0) + 1) < 20) return
    bot.roadSay(`계속 막혀서 멈췄어요 (${why})`); bot.stopRoad(false)
  }
  function tries (R, kind, c) { const T = R.areaTries = R.areaTries || new Map(); const k = `${kind}:${keyOf(c)}`; T.set(k, (T.get(k) || 0) + 1); return T.get(k) }
  function dig (R, D, c) {
    const name = nameAt(c)
    if (isStep(D, c) && !D.unstep && FALLS.test(name) && stepWanted(D, c)) D.fixStep = c.y // (what's under it goes too: a stone one instead)
    if (D.from && !marked(D, c)) markAll(D)
    bot.roadBusy(R, 'dig')
    bot.digBlock(c, r => {
      if (bot.state.road !== R) return
      if (r === 'ok' && D.ways?.[keyOf(c)] === 'air') { delete D.ways[keyOf(c)]; R.skipped = 0; bot.saveData() } else if (r === 'ok') { R.skipped = 0; R.fails = 0; D.stats.dug = (D.stats.dug || 0) + 1; if (D.stats.dug % 20 === 0) bot.saveData() } else if (r !== '비어 있어요' && tries(R, 'dig', c) >= 3) giveUp(R, c, r)
      if (FALLS.test(name)) return setTimeout(() => bot.roadFree(R), 400) // (what was on it lands)
      bot.roadFree(R); setImmediate(bot.roadTick)
    })
  }
  // the block itself into c (under: our own cell, jumping)
  function put (R, D, c, under = false) {
    const block = blockFor(D, c); if (!bot.toHotbar(block)) return
    bot.roadBusy(R, 'place')
    const done = r => {
      if (bot.state.road !== R) return
      if (r === 'ok') {
        R.skipped = 0; R.fails = 0
        if (inBox(D, c)) { bot.state.myPlaced.add(keyOf(c)); D.stats.placed = (D.stats.placed || 0) + 1; if (D.stats.placed % 20 === 0) bot.saveData() } else { delete D.ways[keyOf(c)]; bot.saveData() }
        if (tries(R, 'put', c) >= 5) giveUp(R, c, '놓아도 자꾸 없어져요')
      } else if (tries(R, 'place', c) >= 4) giveUp(R, c, r)
      setTimeout(() => bot.roadFree(R), 50)
    }
    if (under) bot.placeUnderFeet(done, { block }); else bot.placeAt(c, done, { block, quick: true })
  }
  function fillIn (R, D, c) {
    if (!bot.cobbleCount()) { R.wantFill = true; return }
    if (!bot.toHotbar(bot.fill())) return
    const wet = c.type === 'seal' ? (/lava/.test(nameAt(c)) ? 'lava' : 'water') : null
    bot.roadBusy(R, 'place')
    bot.placeAt(c, r => {
      if (bot.state.road !== R) return
      if (r === 'ok') { bot.state.myPlaced.add(keyOf(c)); if (D.block && wet && inBox(D, c)) (R.temp = R.temp || new Set()).add(keyOf(c)); if (wet) { D.stats[wet] = (D.stats[wet] || 0) + 1; if (tries(R, 'sealed', c) >= 4) giveUp(R, c, '막아도 자꾸 흘러들어요') } } else if (tries(R, 'place', c) >= 4) {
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
  // the way to where we get at c, digging as little as can be: [cells], stairs and all, or null. Through what's open and what
  // mayDig allows (the box first; R.inOnly off: the ground outside too)
  function wayInside (c, there = n => Math.abs(n.x - c.x) + Math.abs(n.z - c.z) === 1 && (n.y === c.y || n.y === c.y - 1)) {
    const dug = n => { const i = infoAt(n); return !i ? Infinity : i.air ? 0 : mayDig(n) ? 1 : Infinity }; const up = (n, k) => ({ ...n, y: n.y + k })
    const from = bot.feetCell(); const seen = new Map(); const queue = [[{ c: from, back: null }]]; let looked = 0
    for (let cost = 0; cost < queue.length && looked < 5000; cost++) {
      for (const N of queue[cost] || []) {
        if (seen.has(keyOf(N.c))) continue
        seen.set(keyOf(N.c), N); looked++
        if (there(N.c)) { const way = []; for (let n = N; n.back; n = n.back) way.unshift(n.c); return way }
        for (const [dx, dz] of bot.DIRS4) for (const dy of [0, 1, -1]) {
          const n = { x: N.c.x + dx, y: N.c.y + dy, z: N.c.z + dz }
          if (seen.has(keyOf(n)) || keyOf(n) === keyOf(c) || !solid(up(n, -1)) || bot.hurtFloor(up(n, -1))) continue
          const k = cost + 1 + 4 * (dug(n) + dug(up(n, 1)) + (dy ? dug(up(dy > 0 ? N.c : n, 2)) : 0))
          if (k < Infinity) (queue[k] = queue[k] || []).push({ c: n, back: N })
        }
      }
    }
    return null
  }
  // !chop: no way on foot from where we are (a ledge, a hole): the shortest way we can dig to open ground. true: we're on it
  // shortcut: a closed-off area over 1500 cells wide counts as open ground; raise it if we get stuck on a bigger one
  function digOut (R, c) {
    if (R.outAt && Date.now() - R.outAt < 60000) return false // (it didn't help)
    if (!bot.trappedHere()) return false
    const shut = new Set()
    const way = wayInside(c, n => {
      if (shut.has(keyOf(n)) || !bot.standable(n)) return false
      const A = bot.state.pf.reach({ x: n.x + 0.5, y: n.y, z: n.z + 0.5 }, 1500); if (A?.capped) return true
      for (const a of A?.nodes || [n]) shut.add(keyOf(a))
      return false
    })
    if (!way?.length) return false
    R.outAt = Date.now(); bot.log('info', `[벌목] 걸어서 나갈 길이 없어서 땅을 파고 나가요: (${keyOf(bot.feetCell())}) → (${keyOf(way.at(-1))})`)
    const done = () => { if (bot.state.road !== R) return; R.badStand = new Set(); R.fails = 0; R.areaTries?.clear(); bot.roadFree(R) }
    const walk = i => (i >= way.length ? done() : bot.digWalkTo(way[i], r => (r === 'ok' ? walk(i + 1) : done()), { noWalk: true }))
    bot.roadBusy(R, 'travel'); walk(0); return true
  }
  // nowhere known to stand near it: on foot when it's far, else our own way in
  function goNear (R, c) {
    const me = bot.state.me.pos; const far = bot.dist2d(me, { x: c.x + 0.5, z: c.z + 0.5 })
    if (c.type === 'unknown' && far < 24) { if (tries(R, 'unknown', c) > 30) giveUp(R, c, '지형을 못 받았어요'); bot.roadBusy(R, 'wait'); return setTimeout(() => bot.roadFree(R), 1000) }
    const D0 = job()
    const back = (ok, why) => {
      if (bot.state.road !== R) return
      bot.roadFree(R); R.badStand = new Set()
      if (ok) { R.fails = 0; if (tries(R, 'near', c) >= 4) giveUp(R, c, '손이 닿는 자리가 없어요'); return }
      if (D0.chop && digOut(R, c)) return
      if ((R.fails = (R.fails || 0) + 1) < 3) return
      if (far <= 24 || D0.chop) return giveUp(R, c, why) // (one tree out of reach: on to the others)
      bot.roadSay(`${D0.block || D0.chop ? '작업할' : '팔'} 곳 (${c.x}, ${c.y}, ${c.z})까지 갈 길이 없어서 멈췄어요. 그 근처로 데려다 주고 ${bot.PREFIX}${AREA.cmd} 로 이어서 해요`); bot.stopRoad(true)
    }
    bot.roadBusy(R, 'travel')
    if (far > 24) return bot.startGoto({ x: c.x + 0.5, z: c.z + 0.5 }, { silent: true, task: true, within: 8, timeoutSec: Math.max(120, Math.ceil(far * 1.5)), onDone: r => back(r === 'arrived', r) })
    const D = job(); const roof = solid({ ...c, y: c.y + 1 })
    // (no way to it, but what's over it is to be changed too: from the top of that down first; it gets its block later)
    if (D.up && roof && c.type !== 'seal') { let t = null; for (let n = 1; jobAt(D, { ...c, y: c.y + n }) === 'dig'; n++) t = { x: c.x, y: c.y + n, z: c.z, type: 'dig' }; if (t) { R.first = t; return bot.roadFree(R) } }
    if (D.block && c.type !== 'seal') {
      const out = c.type === 'put' && inside(D, bot.feetCell()) && R.area?.out
      if (!out || D.from) {
        R.inOnly = true; let way = wayInside(c)
        if (!way && !D.from) { R.inOnly = false; way = wayInside(c) } // (!replace leaves everything else as it is)
        if (!way && (D.from || roof)) { bot.roadFree(R); return pass(R, c, '손이 닿는 자리가 없어요') }
        const walk = i => (i >= way.length ? back(true) : bot.digWalkTo(way[i], r => (r === 'ok' ? walk(i + 1) : back(false, r)), { noWalk: true }))
        if (way) return walk(0)
      }
      const to = out || (c.type === 'put' ? c : { ...c, y: c.y + 1 })
      return bot.digWalkTo({ x: to.x, y: to.y, z: to.z }, r => back(r === 'ok', r))
    }
    bot.digWalkTo({ ...c, y: !roof ? c.y + 1 : c.y > D.y1 ? c.y - 1 : c.y }, r => back(r === 'ok', r))
  }
  // the bag is full: to the storage chests, or thrown away well off from what's still to be dug
  function unload (R, D) {
    const now = Date.now()
    if (!(now - R.invAskedAt < 20000)) { R.invAskedAt = now; bot.askInventory(); bot.roadBusy(R, 'drop'); return setTimeout(() => bot.roadFree(R), 1500) } // (picked-up stacks have guessed ids)
    R.unloadAt = now
    if (storing(D)) { R.bagFull = true; bot.roadSay('가방이 꽉 차서 보관 상자에 넣고 올게요'); return bot.roadResupply(R, D) }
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
      bot.dropSlots(list, AREA.junkKo, msg => { bot.log('info', `[${AREA.name}] ${msg}`); R.unloaded = !!D.home; if (/못|실패/.test(msg)) R.dropPauseUntil = Date.now() + 60000; bot.roadFree(R) })
    }, { quick: true })
  }
  // done (or a tool about to break): out of the hole, the rest of the bag away, and the report. true: we're on it
  function areaHoming (R, D) {
    if (!D.home) return false
    const f = bot.feetCell()
    if (!D.block && !D.chop && bot.state.world.dimension === D.dim && inside(D, f) && f.y <= D.y2 && (R.outTries = (R.outTries || 0) + 1) <= 3) {
      const out = rim(D, f)
      if (out) { bot.roadBusy(R, 'travel'); bot.digWalkTo(out, r => { if (r !== 'ok') bot.log('warn', `[파기] 구덩이에서 못 나왔어요: ${r}`); bot.roadFree(R) }); return true }
    }
    if (lootSlots().length && !R.unloaded) {
      if (storing(D)) { if (R.waitUntil) return true; R.bagFull = true; bot.roadResupply(R, D) } else unload(R, D)
      return true
    }
    if ((D.block || D.chop) && D.home === 'done' && wayCells(D).length && (R.tidied = (R.tidied || 0) + 1) <= 2) { D.home = null; R.area = null; R.unloaded = false; return false } // (the last trip to the chests left steps)
    const st = D.stats; const done = D.home === 'done'
    const left = D.block || D.chop ? leftCount(D) : {}; const all = left.n || (D.chop && left.unknown) ? '' : '다 ' // (left out: told at the end)
    const did = D.chop ? `범위의 원목을 ${all}캤어요!` : D.from ? `범위의 ${bot.withEul(bot.itemLabel(D.from))} ${bot.withRo(bot.itemLabel(D.block))} ${all}바꿨어요!` : D.block ? `범위를 ${bot.withRo(bot.itemLabel(D.block))} ${all}채웠어요!` : '범위를 다 팠어요!'
    if (done) bot.say(`${boxText(D)} ${did} ${Math.max(1, Math.round((Date.now() - D.startedAt) / 60000))}분 동안 ${D.block ? `${st.placed || 0}칸을 놓고 ` : ''}${D.chop ? `원목 ${st.dug || 0}개를` : `${st.dug || 0}블록을`} 캤어요${st.lava ? `, 용암 ${st.lava}번 막음` : ''}${st.water ? `, 물 ${st.water}번 막음` : ''}${st.deaths ? `, ${st.deaths}번 죽음` : ''}.${leftText(D)}`)
    else bot.roadSay(`도구가 거의 닳아서 멈췄어요 (${digProgress(D)}). 새 도구를 주고 ${bot.PREFIX}${cmdOf(D)} 로 이어서 해요`)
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
    const far = D.chop ? leftCount(D) : null; if (far) rest = far.n
    else for (let y = D.y1; y <= D.y2; y++) for (let x = D.x1; x <= D.x2; x++) for (let z = D.z1; z <= D.z2; z++) {
      const i = infoAt({ x, y, z }); if (!i) continue
      if (D.block && undone(D, { x, y, z })) { rest++; continue }
      if (i.air || D.from || i.name === D.block) continue
      if (CONTAINER.test(i.name)) kept.push(`${bot.itemLabel(i.name)}(${x}, ${y}, ${z})`); else if (!LIQUID.test(i.name) && unbreakable(i)) hard.set(i.name, (hard.get(i.name) || 0) + 1); else if (!D.block) rest++
    }
    const parts = []
    if (kept.length) parts.push(`${kept.slice(0, 5).join(', ')}${kept.length > 5 ? ` 등 상자류 ${kept.length}개` : ''}`)
    for (const [n, k] of hard) parts.push(`부술 수 없는 ${bot.itemLabel(n)} ${k}개`)
    const holes = Object.keys(D.ways || {}).filter(k => { const [x, y, z] = k.split(',').map(Number); return !!infoAt({ x, y, z })?.air !== (D.ways[k] === 'air') }).length; if (holes) parts.push(D.chop ? `못 치운 발판 ${holes}개` : `길을 내느라 바뀐 바깥 ${holes}칸`)
    if (rest) parts.push(D.chop ? `못 캔 원목 ${rest}개` : D.from ? `못 바꾼 ${bot.itemLabel(D.from)} ${rest}개` : D.block ? `못 채운 칸 ${rest}개` : `못 캔 블록 ${rest}개`)
    if (far?.unknown) parts.push(`가 보지 못한 곳 ${far.unknown}청크`)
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
  const digProgress = D => {
    const h = D.y2 - D.y1 + 1; const st = D.stats
    if (D.chop) return `${boxText(D)} 원목 ${st.dug || 0}개 캠`
    if (!D.block) return `${boxText(D)} ${D.unstep ? '계단 치우는 중' : `${D.y2 - D.y + 1}/${h}층`}, ${st.dug || 0}블록 캠`
    const what = `${D.from ? `${bot.itemLabel(D.from)} → ` : ''}${bot.itemLabel(D.block)},`
    return `${boxText(D)} ${what} ${D.up ? `${D.y - D.y1 + 1}/${h}층` : '묻힌 칸 파내는 중'}, ${st.placed || 0}칸 놓음, ${st.dug || 0}블록 캠`
  }
  const WHAT = { dig: '의 모든 블록을 파요', fill: '를 한 블록으로 채워요. 다른 블록은 부수고 놓아요', replace: '에서 원래 블록만 새 블록으로 바꿔요', chop: '의 나무 원목을 모두 캐서 보관 상자에 넣어요. 도끼가 있어야 해요' }
  const digUsage = (what = 'dig') => {
    const P = `${bot.PREFIX}${what}`; const own = { dig: '', fill: ' <블록>', replace: ' <원래 블록> <새 블록>', chop: '' }[what]; const drop = what === 'chop' ? '' : ' [버리기|보관]'
    return `사용법: ${P} <x1> <y1> <z1> <x2> <y2> <z2>${own}${drop} [지상|지옥|엔드] (두 점 사이${WHAT[what]}. 비우면 ${drop && '버리기, '}봇이 있는 차원) / ${P} stop|status|cancel / ${P} chest <보급 상자...> / ${P} to <보관 상자...>`
  }
  // a block by its id or its name in the game
  const blockNamed = text => { const B = bot.state.world.registry.blocksByName; const id = text.toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_'); if (B[id]) return id; const it = bot.itemIdOf(text); return it && B[it] ? it : null }
  // what can fill a place: a whole block we can carry and stand on
  function canFillWith (n) { const def = bot.state.world.registry.blocksByName[n]; return def.boundingBox === 'block' && def.diggable && !!bot.state.world.registry.itemsByName[n] && !NO_STEP.test(n) && !CONTAINER.test(n) && !/anvil|dripstone|scaffolding|dragon_egg|bamboo$/.test(n) }
  // the words after the numbers → { block, from } or { error }
  function blocksOf (what, words) {
    const bad = w => ({ error: `'${w}' 블록을 모르겠어요 (영어 ID로 써 보세요, 예: oak_planks)` })
    let from = null; let block
    if (what === 'fill') { block = blockNamed(words.join(' ')); if (!block) return bad(words.join(' ')) } else { // (names with a space in them: wherever both halves are blocks)
      const at = words.map((_, i) => i).slice(1).find(i => blockNamed(words.slice(0, i).join(' ')) && blockNamed(words.slice(i).join(' ')))
      if (!at) return bad(words.length === 2 && blockNamed(words[0]) ? words[1] : words.length === 2 ? words[0] : words.join(' '))
      from = blockNamed(words.slice(0, at).join(' ')); block = blockNamed(words.slice(at).join(' '))
      if (from === block || (EARTH.test(from) && EARTH.test(block))) return { error: `${bot.itemLabel(from)}, ${bot.itemLabel(block)}: 같은 블록으로 봐요. 서로 다른 블록을 적어 주세요` }
      const i = bot.state.world.registry.blocksByName[from]
      if (AIR.test(from) || LIQUID.test(from)) return { error: `빈칸·물·용암은 ${bot.PREFIX}fill 로 채워요` }
      if (stays({ name: from, diggable: i.diggable, hardness: i.hardness })) return { error: `${bot.withEun(bot.itemLabel(from))} 부수지 않는 블록이라 바꿀 수 없어요 (상자류·기반암)` }
    }
    return canFillWith(block) ? { from, block } : { error: `${bot.withRo(bot.itemLabel(block))} 채울 수 없어요. 딛고 설 수 있는 온전한 블록을 적어 주세요` }
  }
  function setupDig (words, reply, what) {
    const isNum = w => /^-?\d+(\.\d+)?$/.test(w); const isMode = w => what !== 'chop' && /^(보관|keep|store|버리기|drop)$/i.test(w); const isDim = w => Object.values(DIMS).some(re => re.test(w))
    const nums = words.filter(isNum).map(w => Math.floor(Number(w))); const rest = words.filter(w => !isNum(w)); const names = rest.filter(w => !isMode(w) && !isDim(w))
    const chop = what === 'chop'; const keep = chop || rest.some(w => /^(보관|keep|store)$/i.test(w)); const asked = Object.keys(DIMS).find(k => rest.some(w => DIMS[k].test(w)))
    if (nums.length !== 6 || (what === 'dig' || chop ? names.length : names.length < (what === 'fill' ? 1 : 2))) return reply(digUsage(what))
    const { from, block, error } = what === 'dig' || chop ? {} : blocksOf(what, names)
    if (error) return reply(error)
    const key = keyFor(what)
    const dim = asked || bot.state.world.dimension
    const [x1, x2] = [nums[0], nums[3]].sort((a, b) => a - b); const [y1, y2] = [nums[1], nums[4]].sort((a, b) => a - b); const [z1, z2] = [nums[2], nums[5]].sort((a, b) => a - b)
    const [w, h, l] = [x2 - x1 + 1, y2 - y1 + 1, z2 - z1 + 1]
    const [lo, hi] = dim === 'overworld' ? [-64, 319] : dim === 'nether' ? [0, 127] : [0, 255]
    if (y1 < lo || y2 > hi) return reply(`${bot.DIM_KO[dim]}의 높이는 ${lo}~${hi} 사이예요`)
    if (Math.max(Math.abs(x1), Math.abs(x2), Math.abs(z1), Math.abs(z2)) > 30000000) return reply('좌표가 월드 밖이에요')
    if (chop && (w > CHOP_SIDE || l > CHOP_SIDE)) return reply(`범위가 너무 커요 (가로 ${w} × 세로 ${l}). 가로·세로 ${CHOP_SIDE}칸까지 돼요`)
    if (!chop && (w > MAX_SIDE || l > MAX_SIDE || w * h * l > MAX_BLOCKS)) return reply(`범위가 너무 커요 (${w}×${l}×${h} = ${w * h * l}칸). 가로·세로 ${MAX_SIDE}칸, 모두 ${MAX_BLOCKS}칸까지 돼요`)
    if (keep && !bot.jobChests(`${key}To`).length) return reply(`보관 상자가 아직 없어요: ${bot.PREFIX}${what} to <상자 이름> [이름...] 으로 먼저 정해 주세요`)
    if (chop && !bot.jobChests('chop').length) return reply(`보급 상자가 아직 없어요: ${bot.PREFIX}chop chest <상자 이름> [이름...] 으로 먼저 정해 주세요 (도끼·음식을 꺼내 와요)`)
    const D = { kind: 'area', worldKey: bot.shared.worldKey, dim, x1, y1, z1, x2, y2, z2, y: what === 'dig' ? y2 : y1, ...(chop ? { chop } : {}), mode: keep ? 'keep' : 'drop', ...(block ? { block } : {}), ...(from ? { from } : {}), base: {}, active: true, startedAt: Date.now(), stats: {} }
    const left = (block || chop) && dim === bot.state.world.dimension ? leftCount(D) : null // (too far off to see all of it: not told)
    if (left && !left.unknown && !left.n) return reply(chop ? '이 범위에는 나무 원목이 없어요' : from ? `이 범위에 바꿀 ${bot.withI(bot.itemLabel(from))} 없어요` : `이 범위는 이미 ${bot.withRo(bot.itemLabel(block))} 채워져 있어요`)
    bot.cancelTasks(); bot.pauseWork()
    bot.data[key] = D
    for (const it of bot.state.inventory.slice(0, 36)) if (it && isLoot(it) && !(chop && LOG.test(it.name))) D.base[it.name] = (D.base[it.name] || 0) + it.count
    bot.saveData()
    if (chop) return reply(`${bot.DIM_KO[dim]} ${boxText(D)} 범위의 나무 원목을 모두 캘게요: 가로 ${w} × 세로 ${l} × 높이 ${h}${left && !left.unknown ? `, 원목 ${left.n}개` : ''}. 캔 원목은 보관 상자(${bot.jobChests('chopTo').join(', ')})에 넣고, 도끼·음식은 보급 상자(${bot.jobChests('chop').join(', ')})에서 꺼내요${bot.goodPick() ? '' : '. 쓸 만한 도끼가 없어서 먼저 가지러 갈게요'}`)
    const stay = `나온 블록은 ${keep ? `보관 상자(${bot.jobChests(`${key}To`).join(', ')})에 넣어요` : '버려요 (귀한 것은 가방에 남겨요)'}. `
    const doing = !block ? '범위를 모두 팔게요' : from ? `범위의 ${bot.withEul(bot.itemLabel(from))} ${bot.withRo(bot.itemLabel(block))} 바꿀게요` : `범위를 ${bot.withRo(bot.itemLabel(block))} 채울게요`
    reply(`${bot.DIM_KO[dim]} ${boxText(D)} ${doing}: 가로 ${w} × 세로 ${l} × 높이 ${h}, ${w * h * l}칸. ${left && !left.unknown ? `${bot.itemLabel(block)} ${left.n}개가 들어요 (지금 ${matCount()}개). ` : ''}${stay}${from ? '다른 블록과 빈칸은 그대로 둬요' : '상자류와 기반암은 남겨요'}${!block && h > 3 && !hasStairs(D) ? '. 폭이 1칸이라 계단을 만들 자리가 없어서, 드나들 때 범위 밖 땅을 조금 팔 수 있어요' : ''}`)
    if (!digChests().length) reply(`보급 상자가 아직 없어요: ${bot.PREFIX}${what} chest <상자 이름> [이름...] (${block ? `${bot.itemLabel(block)}·` : ''}곡괭이·음식을 꺼내 와요)`)
  }
  const JOB_KO = { dig: '파기', fill: '채우기·블록 교체', chop: '벌목' }
  const supplyOf = key => (bot.jobChests(key).length || key === 'chop' ? bot.jobChests(key) : bot.jobChests('road')).join(', ') || '없음'
  function digStatus (key = 'dig') {
    const D = bot.data[key]
    if (!D || !digHere(key)) return `${JOB_KO[key]} 작업이 없어요`
    const R = bot.state.road
    const how = D.finishedAt ? '완료' : !D.active ? '멈춤' : R?.waitUntil > Date.now() ? '보급 기다리는 중' : R?.why === 'supply' ? (R.bagFull ? '보관하러 가는 중' : '보급 중') : '작업 중'
    return `${D.finishedAt && !D.block && !D.chop ? `${boxText(D)} ${D.stats.dug || 0}블록 캠` : digProgress(D)} (${how}) / ${D.mode === 'keep' ? `보관 상자: ${bot.jobChests(`${key}To`).join(', ') || '없음'}` : '나온 블록은 버리기'} / 보급 상자: ${supplyOf(key)}`
  }
  // !dig, !fill, !replace, !chop: [x1 y1 z1 x2 y2 z2 …] | stop | status | cancel | chest <names> | to <names> (!fill and !replace share one job: data.fill)
  function digCommand (arg, reply, what = 'dig') {
    const key = keyFor(what); const words = arg ? arg.split(/\s+/) : []; const sub = (words[0] || '').toLowerCase(); const D = digHere(key) ? bot.data[key] : null
    const name = nameOf(D || { chop: what === 'chop', from: what === 'replace', block: what === 'fill' }); const cmd = `${bot.PREFIX}${what}`
    if (!sub) {
      if (!D || D.finishedAt) return reply(digUsage(what))
      bot.cancelTasks(); bot.pauseWork(); D.active = true; lookAgain(D); bot.saveData()
      return reply(`이어서 할게요: ${digProgress(D)}`)
    }
    if (['stop', '멈춰', '정지', 'pause'].includes(sub)) {
      if (!D?.active) return reply(`하고 있는 ${name} 작업이 없어요`)
      bot.stopRoad(true); return reply(`멈췄어요: ${digProgress(D)}. ${cmd} 로 이어서 해요`)
    }
    if (['status', '상태'].includes(sub)) return reply(digStatus(key))
    if (['cancel', '취소', '삭제'].includes(sub)) { if (D?.active) bot.stopRoad(true); bot.data[key] = null; bot.saveData(); return reply(`${name} 작업을 지웠어요`) }
    const which = ['chest', '상자', '보급'].includes(sub) ? [key, '보급 상자', 'chest'] : ['to', '보관'].includes(sub) ? [`${key}To`, '보관 상자', 'to'] : null
    if (!which) return setupDig(words, reply, what)
    const [chests, ko, subKo] = [which[0], `${JOB_KO[key]} ${which[1]}`, which[2]]; const list = words.slice(1).join(' ').split(/\s*,\s*|\s+/).filter(Boolean)
    if (!list.length) return reply(`${ko}: ${bot.jobChests(chests).join(', ') || '없음'} (바꾸기: ${cmd} ${subKo} <상자 이름> [이름...], 지우기: ${cmd} ${subKo} none)`)
    if (/^(none|없음)$/i.test(list[0])) { bot.setJobChests(chests, [], cmd); return reply(`${ko}를 지웠어요`) }
    const real = list.map(n => bot.findChestName(n)); const bad = list.filter((n, i) => !real[i])
    if (bad.length) return reply(`없는 상자예요: ${bad.join(', ')} (${bot.PREFIX}chest add <이름> 으로 먼저 정해요)`)
    bot.setJobChests(chests, real, cmd)
    reply(`${ko}: ${bot.jobChests(chests).map(n => `${n}(${bot.DIM_KO[bot.data.chests[n].dim || 'overworld']})`).join(', ')}. ${chests !== key ? (key === 'chop' ? '캔 원목을 여기에 넣어요' : '보관을 고르면 파낸 블록을 여기에 넣어요') : `${key === 'fill' ? '채울 블록·' : ''}${key === 'chop' ? '도끼' : '곡괭이'}·음식 등을 여기서 꺼내 와요`}`)
  }
  if (process.env.BOT_TEST) global.__botArea = { stepCell, mayDig }

  return { AREA, areaHoming, areaLava, areaTake, areaTick, digChests, digCommand, digHere, digIsJunk, digJunk, digNeeds, digProgress, digStatus, fitTool, lootSlots, mayDig, noteWay, storeFull, toolNotFound }
}
