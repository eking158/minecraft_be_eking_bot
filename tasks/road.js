// road: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job, Phases } = require('../brain')
const { Pathfinder } = require('../pathfinder')

module.exports = function install (bot) {
  // ---- nether road (!road): a straight 5 wide × 4 high corridor in the nether, walled with cobblestone ----
  // data.road (saved): { worldKey, axis: 'x'|'z', dir: ±1, sx, sz (start), lat (the other coordinate), y (floor we
  // walk on), len (slices), done (slices finished), chests: [names], active, stats }. Slice s is the 7×6 cross-section
  // at sx/sz + s·dir: laterals -3..3, heights y-1..y+4. The middle 5×4 is dug out; the ring around it (floor y-1,
  // ceiling y+4, walls ±3, corners too) ends up all cobblestone. We stand in the finished slice s-1 (middle, feet at
  // y) and work on slice s, one action at a time, in this order of priority:
  //   1. lava in or around the slice: fill it with cobblestone (cells next to our open space first, sources too)
  //   2. ancient debris we can see from the opening: dig it (diamond pickaxe), tell, pick up what drops
  //   3. dig everything in the 7×6 (top to bottom; gravel that falls in is dug again), the ring's cobblestone stays
  //   4. floor ring, then walls (bottom up), then ceiling: cobblestone
  //   5. step forward onto the new slice
  // Before each slice: enough cobblestone, a pickaxe that mines ancient debris and food, else fetch them from the
  // road's chests (through the portal if they're in the overworld); missing everywhere: ask every 15 minutes.
  // Fights only what comes within reach (state.road counts as "on the move"), drops nether junk behind it.
  bot.state.road = null // runtime: { busy, why, waitUntil, supply, fails, ... }
  const ROAD_MIN_COBBLE = 30 // one slice's ring is 22, plus some for lava
  const ROAD_JUNK = /^(netherrack|soul_sand|soul_soil|basalt|smooth_basalt|polished_basalt|blackstone|gilded_blackstone|gravel|flint|magma|magma_block|quartz|nether_quartz_ore|quartz_ore|gold_nugget|glowstone|glowstone_dust|nether_gold_ore|crimson_\w+|warped_\w+|nether_wart_block|warped_wart_block|shroomlight|weeping_vines|twisting_vines|nether_sprouts|crimson_roots|warped_roots|bone_block)$/
  const AIRISH = /^(air|cave_air|void_air)$/
  // blocks that hurt us standing on them: never stood on, replaced when there's no way round (asked for)
  const HURT_FLOOR = /^(magma|campfire|soul_campfire|cactus|pointed_dripstone|sweet_berry_bush|wither_rose)$/
  const hurtFloor = c => HURT_FLOOR.test(nameAt(c) || '')
  const isLavaName = n => /^(flowing_)?lava$/.test(n || '')
  const isWaterName = n => /^((flowing_)?water|bubble_column)$/.test(n || '')
  const isLiquidName = n => /^(flowing_)?(lava|water)$/.test(n || '')
  const isLavaSource = c => { const sid = bot.state.world.stateIdAt(c.x, c.y, c.z); return sid != null && bot.state.world.registry.blockStates[sid]?.states?.liquid_depth?.value === 0 }
  const invCount = test => bot.state.inventory.reduce((n, it) => n + (it && test(it.name) ? it.count : 0), 0)
  // what floors and seals are made of: cobblestone; the diamond mine any stone it digs (asked for)
  const fill = () => {
    const K = bot.kindOf(workData()); if (!K?.fillLast) return K?.fill || 'cobblestone'
    return !invCount(n => K.fill.test(n)) && invCount(n => K.fillLast.test(n)) ? K.fillLast : K.fill // (dirt: a cave right under the grass, before any stone was dug)
  }
  const fillKo = () => bot.kindOf(workData())?.fillKo || '조약돌'
  const cobbleCount = () => { const f = fill(); return invCount(n => (f instanceof RegExp ? f.test(n) : n === f)) }
  const debrisPick = () => { const t = bot.bestToolFor(workData()?.kind === 'diamond' ? 'deepslate_diamond_ore' : 'ancient_debris'); return t && t.canHarvest ? t : null }
  // a diamond/netherite pickaxe with more than 10% left: below that the road swaps it for a fresh one at the
  // supply chest (the worn one goes into the chest) before the 5% stop rule would end the work
  const WORN_SWAP = 0.10
  const goodPick = () => bot.state.inventory.some(it => it && (bot.kindOf(workData())?.pick || (workData()?.kind === 'diamond' ? /^(iron|diamond|netherite)_pickaxe$/ : /^(diamond|netherite)_pickaxe$/)).test(it.name) && !(bot.toolLeft(it) <= WORN_SWAP)) // (diamonds: an iron one will do)
  const swordWorn = () => { const w = bot.bestWeapon(); return !!w && bot.toolLeft(w.it) <= WORN_SWAP }
  const roadHere = () => bot.data.road && bot.data.road.worldKey === bot.shared.worldKey
  // what this loop works on: the area being filled, cut or dug away (!fill, !replace, !chop, !dig: tasks/area.js) or the mine (!mine, tasks/mine.js) while that's active in this world, else the road
  const workData = () => (bot.data.fill?.active && bot.digHere('fill') ? bot.data.fill : bot.data.chop?.active && bot.digHere('chop') ? bot.data.chop : bot.data.dig?.active && bot.digHere() ? bot.data.dig : bot.data.mine?.active && bot.mineHere() ? bot.data.mine : bot.data.road)
  const workHere = () => !!workData() && workData().worldKey === bot.shared.worldKey
  const isArea = D => D?.kind === 'area'
  const isMine = D => !!D?.kind && !isArea(D)
  const workProgress = D => (isArea(D) ? bot.digProgress(D) : D.kind ? bot.mineProgress(D) : `${D.done}/${D.len}블록`)
  // one of them at a time: the others wait until they're told to go on
  const pauseWork = () => { for (const k of ['road', 'mine', 'dig', 'fill', 'chop']) if (bot.data[k] && bot.data[k].worldKey === bot.shared.worldKey) bot.data[k].active = false }
  const workName = () => bot.kindOf(workData())?.name || (workData()?.kind ? `${bot.kindOf(workData()).ko} 모으기` : '지옥 도로')
  const workDim = () => bot.kindOf(workData())?.dim || 'nether'
  const isOre = n => (bot.kindOf(workData())?.ore || /^ancient_debris$/).test(n || '')
  const isOreItem = n => (bot.kindOf(workData())?.item || /^ancient_debris$/).test(n || '')
  const oreKo = () => bot.kindOf(workData())?.ko || '고대의 잔해'
  const floorAt = (D, s) => (D.kind ? bot.floorAt(D, s) : D.y) // (the diamond mine's stairs go down as they go)
  const workCmd = () => `${bot.PREFIX}${isArea(workData()) ? bot.AREA.cmd : workData()?.kind ? 'mine' : 'road'}`
  const workChests = () => (isArea(workData()) ? bot.digChests() : workData()?.kind ? bot.mineChests() : bot.jobChests('road'))
  // standing inside this world's road tunnel (finished or not): its 5 wide × 4 high inside, one below for the ground of a
  // slice still only dug out. (A finished road is a closed tube between two portals — the walkable-area check calls
  // that a pit: live, chasing a zombified piglin it pillared 4 cobblestones up inside the finished road.)
  function inRoad (pos = bot.state.me.pos && bot.toFeet(bot.state.me.pos)) {
    const D = bot.data.road
    if (!pos || !roadHere() || bot.state.world.dimension !== 'nether' || !D.len) return false
    const along = (D.axis === 'x' ? Math.floor(pos.x) - D.sx : Math.floor(pos.z) - D.sz) * D.dir
    const lat = (D.axis === 'x' ? Math.floor(pos.z) : Math.floor(pos.x)) - D.lat
    const y = Math.floor(pos.y + 0.05)
    return along >= -1 && along <= D.len && Math.abs(lat) <= 2 && y >= D.y - 1 && y <= D.y + 3
  }
  // world cell of slice s, lateral l, height h
  const roadCell = (D, s, l, h) => (D.axis === 'x' ? { x: D.sx + s * D.dir, y: h, z: D.lat + l } : { x: D.lat + l, y: h, z: D.sz + s * D.dir })
  // where we stand to work on slice s: the middle of slice s-1 — on its floor (feet at y) once that's there, else on
  // the ground of the dug-out 7×6 one lower (feet at y-1) while we're still only digging
  const roadStand = (D, s) => { const y = floorAt(D, s - 1); const c = roadCell(D, s - 1, 0, y); return s - 1 < D.done || bot.blockInfo(c.x, y - 1, c.z)?.solid ? c : { ...c, y: y - 1 } } // (walkway placed over bad ground: on it)
  // two passes (asked for): first the whole 7×6 dug out to the end (D.dug), then back to the start and the
  // cobblestone ring put in slice by slice (D.done). Where the dug-out ground under the middle is missing we put a
  // cobblestone at floor height (y-1) on the way — one up, so it already is the road's floor later
  const roadPhase = D => ((D.dug ?? D.done) < D.len ? 'dig' : 'line')
  const LAT_ORDER = [0, -1, 1, -2, 2, -3, 3]
  function sliceParts (D, s) {
    const y = D.y; const out = { interior: [], floor: [], walls: [], ceiling: [] }
    for (let h = y + 3; h >= y; h--) for (const l of LAT_ORDER.slice(0, 5)) out.interior.push(roadCell(D, s, l, h))
    for (const l of LAT_ORDER) out.floor.push(roadCell(D, s, l, y - 1))
    for (let h = y; h <= y + 3; h++) for (const l of [-3, 3]) out.walls.push(roadCell(D, s, l, h))
    for (const l of LAT_ORDER) out.ceiling.push(roadCell(D, s, l, y + 4))
    return out
  }
  const nameAt = c => bot.blockInfo(c.x, c.y, c.z)?.name
  const reach = c => bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 })
  // the cells our body is in (0.6 wide, 1.8 high)
  function bodyCells () {
    const f = bot.state.me.pos; const y = Math.floor(f.y - bot.EYE_HEIGHT + 0.05); const both = v => [...new Set([Math.floor(v - 0.29), Math.floor(v + 0.29)])]
    return both(f.x).flatMap(x => both(f.z).flatMap(z => [y, y + 1].map(h => ({ x, y: h, z }))))
  }
  // a cell a block could be put into from here: some solid (non-liquid) neighbour face within 4.5 of our eyes
  function placeable (c) {
    for (const [dx, dy, dz] of bot.FACE_DIRS) {
      const info = bot.blockInfo(c.x - dx, c.y - dy, c.z - dz)
      if (!info?.solid || isLiquidName(info.name) || bot.takesUse(info.name)) continue
      if (bot.dist3d(bot.state.me.pos, { x: c.x + 0.5 - dx * 0.5, y: c.y + 0.5 - dy * 0.5, z: c.z + 0.5 - dz * 0.5 }) <= 4.5) return true
    }
    return false
  }
  // lava that could flow into our open space: lava in slices s-1..s's 7×6, or right next to an open (not solid)
  // cell of it (slice s+1's lava touching slice s's front too). From those we follow the connected lava a few
  // cells back to find its source and fill that first when we can reach it, then the rest, nearest first.
  // (Live: sealing every lava cell in a 9×8 box had it trying to fill whole lava lakes beside the road.)
  // the source those lava cells are fed from: the connected lava (up to 6 steps), the nearest source we can fill
  // (is: the liquid, lava unless told)
  function lavaFrom (cells, skip = () => false, is = isLavaName) {
    const queue = cells.map(c => ({ c, d: 0 })); const visited = new Set(cells.map(c => `${c.x},${c.y},${c.z}`))
    let best = null
    while (queue.length) {
      const { c, d } = queue.shift()
      if (isLavaSource(c) && placeable(c) && !skip(`${c.x},${c.y},${c.z}`) && (!best || reach(c) < reach(best))) best = c
      if (d >= 6) continue
      for (const [dx, dy, dz] of bot.FACE_DIRS) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const k = `${n.x},${n.y},${n.z}`
        if (visited.has(k) || !is(nameAt(n))) continue
        visited.add(k); queue.push({ c: n, d: d + 1 })
      }
    }
    return best
  }
  // what holds lava back is only dug once that lava is gone. null: no lava on block c; else fill: the cell to fill first,
  // its source if we get at it (null: none in reach). (Live, 2026-12-31: the mine tidied up its own seals two slices back, the lake
  // behind them ran in and killed it)
  // ours(cell): open space of our own beside c. Water running there isn't what c holds back (only the mine with water to shut out looks for
  // any: wet; its touching cell is filled, a whole pool's sources would be a lot of stone)
  function lavaBehind (c, ours = () => false) {
    const R = bot.state.road; const D = workData(); const us = bodyCells().map(b => `${b.x},${b.y},${b.z}`)
    const skip = k => R?.sealSkip?.get(k) > Date.now() || us.includes(k)
    const beside = bot.FACE_DIRS.map(([dx, dy, dz]) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz })); const lava = beside.filter(n => isLavaName(nameAt(n)))
    if (!lava.length) {
      const water = isMine(D) && bot.kindOf(D).water ? beside.filter(n => isWaterName(nameAt(n)) && (isLavaSource(n) || !ours(n))) : []
      const w = water.find(n => placeable(n) && !skip(`${n.x},${n.y},${n.z}`))
      return water.length ? { wet: true, fill: w ? { ...w, src: isLavaSource(w), wet: true } : null } : null
    }
    const src = lavaFrom(lava, skip); if (src) return { fill: { ...src, src: true } }
    return { fill: lava.find(n => placeable(n) && !skip(`${n.x},${n.y},${n.z}`)) || null }
  }
  // (not: cells to leave open)
  function lavaToSeal (D, s, not = null) {
    const R = bot.state.road
    const now = Date.now()
    const us = bodyCells().map(c => `${c.x},${c.y},${c.z}`) // (nothing can be put where we stand)
    const skip = k => R?.sealSkip?.get(k) > now || us.includes(k) || !!not?.has(k)
    const { lo, hi, high } = D.kind ? bot.shapeOf(D) : { lo: -3, hi: 3, high: 4 }; const under = D.kind ? 0 : 1 // (the mine: 5×5; and the holes where it took debris out of the walls)
    const holes = D.kind ? (R?.holes || []).filter(c => reach(c) <= 6) : []
    const behind = D.kind && !D.slope ? Math.min(-1, Math.max(-3, (D.back || 0) - s)) : -1 // (the mine tidies up three slices back: mineNext)
    const inRegion = c => { if (holes.some(o => o.x === c.x && o.y === c.y && o.z === c.z)) return true; for (let ds = behind; ds <= 0; ds++) { const y = floorAt(D, s + ds); for (let l = lo; l <= hi; l++) for (let h = y - under; h <= y + high; h++) { const r = roadCell(D, s + ds, l, h); if (r.x === c.x && r.y === c.y && r.z === c.z) return true } } return false }
    const open = c => { const n = nameAt(c); return n != null && (AIRISH.test(n) || isLiquidName(n) || !bot.blockInfo(c.x, c.y, c.z)?.solid) }
    const touching = []; const wet = []; const edge = new Map() // edge: what isn't rock right round our open space, by cell (water: it runs in there)
    const leaks = c => bot.FACE_DIRS.some(([dx, dy, dz]) => { const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; return inRegion(n) && open(n) })
    for (let ds = behind; ds <= 1; ds++) {
      const y = floorAt(D, s + ds)
      for (let l = lo - 1; l <= hi + 1; l++) {
        for (let h = y - under - 1; h <= y + high + 1; h++) {
          const c = roadCell(D, s + ds, l, h)
          if (bot.kindOf(D)?.water && open(c) && !isLavaName(nameAt(c)) && s + ds >= 0) { // (not in the tunnel this one starts from. What's running in our own space dries up by itself once it's shut out)
            if (inRegion(c) ? isWaterName(nameAt(c)) && isLavaSource(c) : leaks(c)) { edge.set(`${c.x},${c.y},${c.z}`, c); if (isWaterName(nameAt(c))) wet.push(c) }
            continue
          }
          if (!isLavaName(nameAt(c))) continue
          if (inRegion(c) || leaks(c)) touching.push(c)
        }
      }
    }
    for (const o of holes) for (const [dx, dy, dz] of [[0, 0, 0], ...bot.FACE_DIRS]) { const c = { x: o.x + dx, y: o.y + dy, z: o.z + dz }; if (isLavaName(nameAt(c)) && open(o) && !touching.some(t => t.x === c.x && t.y === c.y && t.z === c.z)) touching.push(c) }
    if (bot.kindOf(D)?.water) for (const o of holes) for (const [dx, dy, dz] of bot.FACE_DIRS) { const c = { x: o.x + dx, y: o.y + dy, z: o.z + dz }; if (isWaterName(nameAt(c)) && open(o) && !inRegion(c)) wet.push(c) }
    // a dry hole into a cave with water at its height or above: that's where it runs once the wet holes are shut (live, 2027-01-01: it came
    // in four slices back, for good). shortcut: looks through 600 cells of a cave, water further off is shut out when it comes
    const seen = new Set()
    for (const [k, e] of edge) {
      if (seen.has(k)) continue
      const part = [e]; seen.add(k); let top = -Infinity
      for (let i = 0; i < part.length && i < 600; i++) {
        const c = part[i]; if (isWaterName(nameAt(c))) top = Math.max(top, c.y)
        for (const [dx, dy, dz] of bot.FACE_DIRS) { const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const nk = `${n.x},${n.y},${n.z}`; if (!seen.has(nk) && open(n) && !bot.inLeg(D, n)) { seen.add(nk); part.push(n) } }
      }
      wet.push(...part.filter(c => c.y <= top && edge.has(`${c.x},${c.y},${c.z}`) && !isWaterName(nameAt(c))))
    }
    const can = c => placeable(c) && !skip(`${c.x},${c.y},${c.z}`)
    const byDist = list => list.sort((a, b) => reach(a) - reach(b))
    const src = lavaFrom(touching, skip)
    if (src) return { ...src, src: true }
    // (debris just dug out, lying in lava that ran in from behind: with the source shut that dries up by itself. A block
    //  put there pushed the item out through the rock, live)
    const holdsItem = c => D.kind && !isLavaSource(c) && holes.some(o => o.at > now - 8000 && o.x === c.x && o.y === c.y && o.z === c.z)
    const fill = byDist(touching.filter(c => can(c) && !holdsItem(c)))[0]
    if (fill) return { ...fill, src: isLavaSource(fill) }
    let w = byDist(wet.filter(can)).sort((a, b) => b.y - a.y)[0] || // (from the top down: what runs below comes from there)
      lavaFrom(wet, skip, isWaterName)
    // water running through the open with nothing beside it to put a block against (live, 2027-01-01: a stream in a cave right over the
    // lane, passed over without a word: the tunnel flooded): the hole it comes through closed from its edge, nearest to the water first
    for (const q = [...wet], seen = new Set(q.map(c => `${c.x},${c.y},${c.z}`)); !w && q.length;) {
      const c = q.shift(); if (can(c)) { w = c; break }
      for (const [dx, dy, dz] of bot.FACE_DIRS) { const k = `${c.x + dx},${c.y + dy},${c.z + dz}`; if (edge.has(k) && !seen.has(k)) { seen.add(k); q.push(edge.get(k)) } }
    }
    return w ? { ...w, wet: true, src: isLavaSource(w) } : null
  }
  // the mine: the first block on the way from eye to ore c, if we may and can dig it from where we are (not the floor, nor
  // with lava or water on it that can't be shut); else null
  function inTheWay (D, c, eye) {
    let b = null
    bot.clearLine(eye, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }, 12, (x, y, z) => { if (AIRISH.test(nameAt({ x, y, z }) || '')) return false; b = { x, y, z }; return true })
    if (!b || b.y < D.y || reach(b) > 5.3 || !bot.mayMine(b) || bot.state.road?.skipDig?.has(`${b.x},${b.y},${b.z}`)) return null
    const L = lavaBehind(b, q => bot.inLeg(D, q))
    return L && !L.fill ? null : b
  }
  const oreWalk = (c, st) => `${c.x},${c.y},${c.z}@${st.x},${st.y},${st.z}`
  // ancient debris we can actually see (not through blocks) around the dug-out part near us: 12 slices back to 1
  // ahead, 2 past the walls, from below the floor to above the ceiling. Out of reach: a cell in the dug-out tunnel
  // to stand in where we reach it (asked for: always dig it — one high up on the wall was passed by, 5.7 away) and see it
  // too, or could after digging `through` (live, 2027-01-02: hidden from there, over and back for 47 minutes)
  function debrisInSight (D, s) {
    const lo = Math.max(0, s - 12)
    for (let ds = lo - s; ds <= 1; ds++) {
      const y = floorAt(D, s + ds)
      for (let l = -5; l <= 5; l++) {
        for (let h = y - 3; h <= y + 6; h++) {
          const c = roadCell(D, s + ds, l, h)
          if (!isOre(nameAt(c)) || !bot.canSeeBlock(c, 12)) continue
          if (reach(c) <= 5.3) return c
          // somewhere in the dug-out part to reach it from
          let best = null
          for (let ps = Math.max(-1, s + ds - 2); ps <= Math.min(s - 1, s + ds + 2); ps++) {
            for (let pl = -3; pl <= 3; pl++) {
              for (const fy of [floorAt(D, ps) - 1, floorAt(D, ps)]) {
                const st = roadCell(D, ps, pl, fy)
                if (!standable(st)) continue
                const eye = { x: st.x + 0.5, y: st.y + bot.EYE_HEIGHT, z: st.z + 0.5 }
                const d = bot.dist3d(eye, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 })
                if (d > 4.8 || bot.state.road?.oreWalks?.get(oreWalk(c, st)) >= 3) continue
                const sees = bot.canSeeBlock(c, 12, eye)
                if (best && (sees ? !best.through && d >= best.d : !best.through || d >= best.d)) continue
                const through = sees ? null : D.kind && inTheWay(D, c, eye)
                if (sees || through) best = { ...st, d, through }
              }
            }
          }
          if (best) return { ...c, standAt: best, through: best.through }
        }
      }
    }
    return null
  }
  // what still has to be done for slice s (null = finished)
  // (onlyRepair: past the end, just the last slices' check before reporting)
  function roadNext (D, s, onlyRepair = false) {
    const digging = !onlyRepair && roadPhase(D) === 'dig'
    const lava = lavaToSeal(D, s)
    if (lava) return { type: 'seal', cell: lava }
    const debris = !onlyRepair && debrisInSight(D, s)
    if (debris) return { type: 'debris', cell: debris }
    // the last two finished slices: a cobblestone the server took back (live: now and then a placed block
    // turned back into air a moment later) is put in again
    const f = bot.toFeet(bot.state.me.pos); const under = { x: Math.floor(f.x), y: Math.floor(f.y + 0.05) - 1, z: Math.floor(f.z) }
    for (let ps = Math.max(0, (digging ? D.done : s) - 2); ps < (digging ? D.done : s); ps++) {
      const Q = sliceParts(D, ps)
      for (const c of [...Q.floor, ...Q.walls, ...Q.ceiling]) {
        if (c.x === under.x && c.y === under.y && c.z === under.z) continue
        const n = nameAt(c)
        if (n != null && (AIRISH.test(n) || isLiquidName(n)) && placeable(c)) return { type: 'place', cell: c, repair: true }
      }
    }
    if (onlyRepair) return null
    const P = sliceParts(D, s)
    // gravel / sand that fell into the last slices we dug (from above them): everything in the 7×6 goes, whatever
    // fell in (asked for) — only our cobblestone floor stays
    for (let ps = Math.max(0, s - 3); ps < s; ps++) {
      if (!digging && ps < D.done) continue // (lined slices are checked by the repair above)
      for (let l = -3; l <= 3; l++) {
        for (let h = D.y + 4; h >= D.y - 1; h--) {
          const c = roadCell(D, ps, l, h); const n = nameAt(c)
          if (n && !AIRISH.test(n) && !isLiquidName(n) && n !== 'cobblestone' && reach(c) <= 5.3) return { type: 'dig', cell: c }
        }
      }
    }
    if (digging) { // first pass: sweep from one side to the other, each column top to bottom (gravel falls into
      // what's still to be dug), every other slice the other way round — no turning back and forth (asked for: faster)
      const ls = s % 2 ? [3, 2, 1, 0, -1, -2, -3] : [-3, -2, -1, 0, 1, 2, 3]
      for (const l of ls) {
        for (let h = D.y + 4; h >= D.y - 1; h--) {
          const c = roadCell(D, s, l, h); const n = nameAt(c)
          if (n == null) return { type: 'unknown', cell: c }
          const ring = Math.abs(l) === 3 || h === D.y - 1 || h === D.y + 4
          if (!AIRISH.test(n) && !isLiquidName(n) && !(ring && n === 'cobblestone')) return { type: 'dig', cell: c }
        }
      }
    }
    for (const c of P.interior) { const n = nameAt(c); if (n == null) return { type: 'unknown', cell: c }; if (!AIRISH.test(n) && !isLiquidName(n)) return { type: 'dig', cell: c } }
    for (const c of [...P.ceiling, ...P.walls, ...P.floor]) { const n = nameAt(c); if (n == null) return { type: 'unknown', cell: c }; if (!AIRISH.test(n) && !isLiquidName(n) && n !== 'cobblestone') return { type: 'dig', cell: c } }
    const item = debrisItemNear(D, s)
    if (item) return { type: 'collect', item }
    if (digging) { // first pass: no ring yet; floor blocks only where the ground under the dug-out 7×6 is missing
      // (or is magma etc.) — across all 7, not just where we walk (asked for), middle first so each one hangs on
      // the one before; nothing to attach one to: a block under it first, against the ground below
      for (const l of LAT_ORDER) {
        const mid = roadCell(D, s, l, D.y - 1)
        const under = { x: mid.x, y: mid.y - 1, z: mid.z }
        if (bot.blockInfo(mid.x, mid.y, mid.z)?.solid) continue
        if (bot.blockInfo(under.x, under.y, under.z)?.solid && !hurtFloor(under)) continue
        if (!placeable(mid) && !bot.blockInfo(under.x, under.y, under.z)?.solid && placeable(under)) return { type: 'place', cell: under, walkway: true }
        if (placeable(mid) || l === 0) return { type: 'place', cell: mid, walkway: true } // (the middle, where we walk, must get one)
      }
      return null
    }
    for (const c of [...P.floor, ...P.walls, ...P.ceiling]) if (nameAt(c) !== 'cobblestone') return { type: 'place', cell: c }
    const wet = P.interior.find(c => isLiquidName(nameAt(c)))
    if (wet) return { type: 'stuck', why: `(${wet.x}, ${wet.y}, ${wet.z}) 의 ${nameAt(wet)}을(를) 막을 수가 없어요` }
    return null
  }
  // an ancient debris item lying around the work area that we haven't given up on
  function debrisItemNear (D, s) {
    const R = bot.state.road
    for (const [id, it] of bot.state.droppedItems) {
      if (!isOreItem(it.name) || (R.gaveUp && R.gaveUp.has(id))) continue
      // lying in a slice we haven't dug yet: no way there now — picked up once we've dug that far (live: walked at it
      // for over a minute and gave up)
      const a = Math.floor((D.axis === 'x' ? it.pos.x - D.sx : it.pos.z - D.sz) * D.dir)
      if (a > s) continue
      if (bot.dist3d(it.pos, roadStand(D, s)) < 10) return { id, ...it }
    }
    return null
  }
  // the mine: an ore that lies at our height two or more blocks inside the tunnel's wall: the next block to dig on the way in to
  // it (null: none, or not ours to dig)
  function inWall (D, pos) {
    const cx = Math.floor(pos.x); const cz = Math.floor(pos.z); const l = (D.axis === 'x' ? cz : cx) - D.lat
    if (D.slope || Math.abs(l) < 4 || pos.y < D.y - 0.2 || pos.y > D.y + 1.3) return null
    for (let i = 3; i < Math.abs(l); i++) {
      for (const y of [D.y + 1, D.y]) {
        const c = D.axis === 'x' ? { x: cx, y, z: D.lat + i * Math.sign(l) } : { x: D.lat + i * Math.sign(l), y, z: cz }
        if (bot.blockInfo(c.x, c.y, c.z)?.solid) return bot.mayMine(c) && reach(c) <= 5.3 && !bot.state.road?.skipDig?.has(`${c.x},${c.y},${c.z}`) ? c : null
      }
    }
    return null
  }
  // a stack of `name` into the hotbar: true when it's there now
  function toHotbar (name) {
    const i = bot.state.inventory.findIndex(it => it && (name instanceof RegExp ? name.test(it.name) : it.name === name))
    if (i < 0) return false
    if (i < 9) return true
    bot.holdWeapon({ slot: i, it: bot.state.inventory[i] })
    return false
  }
  // a tool (pickaxe, sword, shield...) we carry with 5% or less durability left: { it, pct } or null
  const TOOL_RE = /_(pickaxe|axe|shovel|hoe|sword)$|^(shears|bow|crossbow|flint_and_steel|fishing_rod|trident|shield)$/
  function wornOutTool (limit = 0.05) {
    for (const it of [...bot.state.inventory, ...(bot.state.windows.offhand || [])]) {
      if (!it || !TOOL_RE.test(it.name) || (workData()?.kind && /_shovel$|^shield$/.test(it.name)) || (workData()?.chop && !/_axe$/.test(it.name))) continue // (!mine goes on without a shovel or a shield; !chop needs only the axe — live 2026-12-31: a worn shield ended it)
      const max = bot.state.world.registry.itemsByName[it.name]?.maxDurability
      if (!max) continue
      const left = (max - (Number(bot.nbtVal(bot.itemNbt(it.raw).Damage)) || 0)) / max
      if (left <= limit && !bot.state.inventory.some(o => o && o.name.split('_').pop() === it.name.split('_').pop() && bot.toolLeft(o) > WORN_SWAP)) return { it, pct: Math.max(0, Math.round(left * 100)) }
    }
    return null
  }
  // what to throw away when the bag is full: slots. The diamond mine keeps some of its stone to build with; its other ores go
  // into a chest (bagFull), and out too once there's no room for them there
  const isJunk = n => { const K = bot.kindOf(workData()); if (isArea(workData())) return bot.digIsJunk(n); return K?.junk ? K.junk.test(n) || !!(bot.state.road?.chestFull && K.extra.test(n)) : ROAD_JUNK.test(n) }
  function junkSlots () {
    if (isArea(workData())) return bot.digJunk()
    const f = fill(); let keep = bot.kindOf(workData())?.keep || 0; const out = []
    bot.state.inventory.forEach((it, i) => {
      if (i >= 36 || !it || !isJunk(it.name)) return
      if (keep > 0 && f instanceof RegExp && f.test(it.name)) { keep -= it.count; return }
      out.push({ slot: i, count: it.count })
    })
    return out
  }
  const freeSlots = () => bot.state.inventory.slice(0, 36).filter(x => !x).length
  const extraSlots = () => { if (isArea(workData())) return bot.state.road?.bagFull ? bot.lootSlots().map(s => s.slot) : []; const K = bot.kindOf(workData()); return K?.store ? bot.state.inventory.flatMap((it, i) => (i < 36 && it && (K.extra?.test(it.name) || K.item.test(it.name)) ? [i] : [])) : [] }
  const junkKo = () => bot.kindOf(workData())?.junkKo || '지옥 부산물'
  const roadSay = msg => { bot.log('info', `[${workName()}] ${msg}`); bot.notify(`${workName()}: ${msg}`) }
  // blocks we put down ourselves on the way (lava fills, floors): ours to dig again if they're in the way
  bot.state.myPlaced = new Set()
  function notePlaced (c) { if (bot.state.myPlaced.size > 5000) bot.state.myPlaced.clear(); bot.state.myPlaced.add(`${c.x},${c.y},${c.z}`); if (isMine(workData())) bot.noteMinePlaced(c) }
  function roadBusy (R, why) { R.busy = true; R.why = why; R.busySince = Date.now() }
  function roadFree (R) { if (bot.state.road === R) { R.busy = false; R.why = null } }

  // ---- the trail: every cell we've stood in while working on the road (nether, this world) ----
  // The path search often finds no way through our own stairs and tunnels (and we then dug a new straight tunnel
  // every trip). So we remember where we've walked and, going to the supply chests or back to work, follow that:
  // a breadth-first search over the remembered cells (steps of one block across, up or down one, or a level corner).
  const ROAD_TRAIL_MAX = 30000
  // (not each new cell, the list is long: 30 s after the last time, and when we leave the dimension or the world. Live, 2027-01-02: the
  // last cells before a supply trip weren't, and after a restart the way back to the work was gone)
  function saveTrail () {
    const T = bot.state.trail; if (!T?.dirty) return
    bot.state.trailSaveAt = Date.now(); T.dirty = false
    bot.data.roadTrails = { ...bot.data.roadTrails, [T.key]: [...T.set] }; bot.saveData()
  }
  function trailMap () {
    const k = `${bot.shared.worldKey || '?'}:${bot.state.world.dimension}`
    bot.data.roadTrails = bot.data.roadTrails || {}
    if (bot.state.trail?.key !== k) saveTrail()
    if (!bot.state.trail || bot.state.trail.key !== k) bot.state.trail = { key: k, set: new Set(bot.data.roadTrails[k] || []), dirty: false }
    return bot.state.trail
  }
  function noteTrail () {
    if (!(bot.state.trailSaveAt > Date.now() - 30000)) saveTrail()
    if (!bot.state.me.pos || bot.state.dead || bot.state.dimChange) return
    if (!(bot.state.world.dimension === 'nether' && (roadHere() || bot.mineHere())) && !(workHere() && workData().active && workDim() === bot.state.world.dimension)) return
    const f = bot.state.me.pos; const x = Math.floor(f.x); const y = Math.floor(f.y - bot.EYE_HEIGHT + 0.05); const z = Math.floor(f.z)
    const k = `${x},${y},${z}`
    if (bot.state.lastTrail === k) return
    bot.state.lastTrail = k
    if (!bot.blockInfo(x, y - 1, z)?.solid || hurtFloor({ x, y: y - 1, z }) || /shulker_box$|chest$|barrel$/.test(nameAt({ x, y: y - 1, z }) || '')) return // only cells we stood in on solid, safe ground (not on top of chests)
    const T = trailMap()
    if (T.set.has(k)) return
    T.set.add(k); T.dirty = true
    if (T.set.size > ROAD_TRAIL_MAX) { const first = T.set.values().next().value; T.set.delete(first) }
  }
  const standable = c => { const a = bot.blockInfo(c.x, c.y, c.z); const b = bot.blockInfo(c.x, c.y + 1, c.z); const fl = bot.blockInfo(c.x, c.y - 1, c.z); return !!a && !!b && !a.solid && !b.solid && !isLiquidName(a.name) && !isLiquidName(b.name) && !!fl?.solid && !hurtFloor({ x: c.x, y: c.y - 1, z: c.z }) && !/shulker_box$|chest$|barrel$/.test(fl.name) }
  // cells from the trail cell nearest us to the one nearest `to` (both within 3 blocks), or null. may(cell): only over these
  // (far: how near to `to` the trail has to come. unseen: corners too in terrain we don't have yet — live, 2027-01-02: one such corner
  // 200 blocks off was all that joined a nether road to the rest)
  function trailRoute (to, may = null, far = 4, unseen = false) {
    const T = trailMap(); if (T.set.size < 2) return null
    const f = bot.toFeet(bot.state.me.pos); const me = { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) }
    const parse = k => { const [x, y, z] = k.split(',').map(Number); return { x, y, z } }
    const cells = may ? new Set([...T.set].filter(k => may(parse(k)))) : T.set
    let start = null; let goal = null; let ds = 4; let dg = far
    for (const k of cells) {
      const c = parse(k)
      const a = Math.abs(c.x - me.x) + Math.abs(c.z - me.z) + Math.abs(c.y - me.y); if (a < ds) { ds = a; start = k }
      const b = Math.abs(c.x - to.x) + Math.abs(c.z - to.z) + Math.abs(c.y - to.y); if (b < dg) { dg = b; goal = k }
    }
    if (!start || !goal || start === goal) return null
    const passable = c => standable(c) || (unseen && !bot.blockInfo(c.x, c.y, c.z))
    const prev = new Map([[start, null]]); const q = [start]
    while (q.length) {
      const k = q.shift(); if (k === goal) break
      const c = parse(k)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        for (const dy of [0, 1, -1]) {
          const n = `${c.x + dx},${c.y + dy},${c.z + dz}`
          if (!prev.has(n) && cells.has(n)) { prev.set(n, k); q.push(n) }
        }
      }
      for (const [dx, dz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) { // (walked across a corner: on the level, both sides of it open)
        const n = `${c.x + dx},${c.y},${c.z + dz}`
        if (!prev.has(n) && cells.has(n) && passable({ ...c, x: c.x + dx }) && passable({ ...c, z: c.z + dz })) { prev.set(n, k); q.push(n) }
      }
    }
    if (!prev.has(goal)) return null
    const out = []; for (let k = goal; k; k = prev.get(k)) out.unshift(parse(k))
    return out
  }
  // walk the trail route cell by cell; done(true) when at its end, done(false, the next one's index) when a cell isn't walkable any more
  // (a wall went up there: the cell is dropped from the trail)
  function followTrail (route, done) {
    const owner = () => bot.state.road || bot.state.recover; const R = owner()
    let i = 0
    const next = () => {
      if (owner() !== R) return
      if (i >= route.length) return done(true)
      const c = route[i++]
      if (!standable(c)) { trailMap().set.delete(`${c.x},${c.y},${c.z}`); return done(false, i) }
      // couldn't get onto it: drop it from the trail so the next try takes another way (live: the same blocked cell
      // made every trip fail and the bot stood by the chests)
      bot.walkOnto(c, r => { if (r === 'arrived') return next(); bot.log('move', `발자취 (${c.x}, ${c.y}, ${c.z}) 로 못 가서 빼요 (${i}/${route.length}번째, 내 위치 ${bot.fmt(bot.toFeet(bot.state.me.pos))})`); trailMap().set.delete(`${c.x},${c.y},${c.z}`); done(false, i) }, { quick: true })
    }
    bot.log('move', `발자취를 따라가요 (${route.length}칸)`)
    next()
  }

  // ---- getting somewhere: a path if there is one, else dig our own 1×2 way there (with a floor) ----
  // done('ok' | reason)
  // noWalk: dig our own way from the start (there's no path to a cell inside the ground)
  // direct: our trail only when it isn't much longer than the straight way
  // keepOn: called before each step, false stops it (quietly)
  function digWalkTo (to, done, { maxSteps = 400, noWalk = false, keepOn = null, direct = false } = {}) {
    // whoever asked (the road's work, or going back for our things after a death): stop when that's over
    const owner = () => bot.state.road || bot.state.recover
    const laid = c => { notePlaced(c); if (workHere() && isArea(workData())) bot.noteWay(c, true) } // (a step, not what shuts out lava)
    const digIt = (c, cb) => { if (workHere() && isArea(workData())) bot.noteWay(c); bot.digBlock(c, r => { opened.add(`${c.x},${c.y},${c.z}`); cb(r) }) }
    const R = owner()
    if (workHere() && workData().active && workData().kind) { const f = bot.feetCell(); maxSteps = 200 + 4 * (Math.abs(to.x - f.x) + Math.abs(to.y - f.y) + Math.abs(to.z - f.z)) } // (the mine may be far off; blocked, it doesn't go round for ever)
    let steps = 0; let tried = noWalk; let trailTried = noWalk
    const visited = new Set() // cells we stood in (detours don't go back and forth)
    let trailGaps = 0
    let swims = 0
    const opened = new Set() // what this walk dug: our way in from outside the tunnel stays open till we're in (live, 2027-01-01: the water in there ran out by it, so it was shut and dug again 80 times)
    let again = 0 // steps back onto cells we'd been on (mining: hemmed in by things we don't break)
    let lastDir = null // the way the last step went (stairs keep going straight)
    const floorFails = new Map() // floor blocks the server refused, by cell
    const step = () => {
      if (owner() !== R || R.flee || (keepOn && !keepOn())) return // (lava on us: this walk is over, the work starts it anew)
      if (R.resting) return setTimeout(step, 300)
      const f = bot.state.me.pos; const fy = Math.floor(f.y - bot.EYE_HEIGHT + 0.05)
      const cx = Math.floor(f.x); const cz = Math.floor(f.z)
      if (cx === to.x && cz === to.z && fy === to.y) return bot.walkOnto(to, () => done('ok'))
      if (cx === to.x && cz === to.z && fy < to.y && !bot.blockInfo(to.x, to.y - 1, to.z)?.solid) { // in the hole where the floor should be: pillar up
        if (!toHotbar(fill())) return cobbleCount() ? setTimeout(step, 400) : done(`놓을 ${bot.withI(fillKo())} 없어요`)
        return bot.placeUnderFeet(r => setTimeout(r === 'ok' ? step : () => done(`블록을 쌓지 못했어요 (${r})`), 300), { block: fill() })
      }
      const M = workData() // swept away from the work by water: shut out from wherever we are, then a moment for it to run dry (live, 2027-01-01: it laid steps in the water and dug its own seals out again, until it gave up)
      if (workHere() && M.active && isMine(M) && bot.kindOf(M).water && !M.approach && bot.dist3d(bot.feetCell(), roadStand(M, M.done)) <= 12) {
        if (bot.inLeg(M, bot.feetCell())) opened.clear()
        const w = lavaToSeal(M, M.done, opened)
        if (w && (bot.placeableSlot() || toHotbar(fill()))) { swims = 0; return sealCell(R, M, w, () => setTimeout(step, 100)) }
        // none in reach: swim straight to the work, till one is or the water has run off (live, 2027-01-01: by the trail or a step at a time the
        // current kept it for a minute, until a skeleton shot it; standing still it was swept off again)
        if (bodyCells().some(c => isWaterName(nameAt(c))) && swims++ < 6) {
          bot.startGoto({ x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, { silent: true, task: true, yTol: 1.5, timeoutSec: 10, onDone: () => { clearInterval(look); setTimeout(step, 200) } })
          const swim = bot.gotoTarget
          const look = setInterval(() => {
            if (bot.gotoTarget !== swim || !swim) return clearInterval(look)
            if (lavaToSeal(M, M.done, opened)) { clearInterval(look); bot.gotoTarget = null; bot.state.nav = null; step() }
          }, 250)
          return
        }
      }
      if (!tried && !trailTried && (bot.state.world.dimension === 'nether' || bot.state.world.dimension === workDim())) { // our own trail first (stairs and tunnels we've dug)
        trailTried = true
        const route = trailRoute(to) || (workData()?.kind ? trailRoute(to, null, 16, true) : null) // (the mine: its last cells missing, we dig or walk on from there)
        if (route && route.length > 3 && !(direct && route.length > 20 + 2 * (Math.abs(to.x - cx) + Math.abs(to.z - cz)))) {
          // (the mine: where a cell of it is blocked now, dig on to the next one we can stand in and follow the rest. Live: it
          // left the trail for good at a gravel slope and dug straight to the outside of the wall the portal stands behind)
          const follow = cells => followTrail(cells, (ok, at) => (ok || !workData()?.kind ? setTimeout(step, 100) : over(cells, at)))
          const over = (cells, at) => { // to the first cell from there on that we can get to
            const k = ++trailGaps > 20 ? -1 : cells.findIndex((c, n) => n >= at && standable(c))
            if (k < 0) return setTimeout(step, 100)
            digWalkTo(cells[k], r => (r === 'ok' ? follow(cells.slice(k)) : over(cells, k + 1)), { noWalk: true, keepOn })
          }
          return follow(route)
        }
      }
      // in the nether, for the road: no path search across the terrain (live: it led up to the lava sea at y32, where
      // the bot burned) — our own trail above, else dig our own way at the road's level
      if (!tried && bot.state.world.dimension === 'nether' && workHere()) tried = true
      // (nor from down in the diamond mine: live, fallen two blocks off the stairs into a cave it set off on a 150 block way round)
      if (!tried && workHere() && workData().active && isMine(workData()) && bot.inTunnels()) tried = true
      if (!tried) { // try walking first
        tried = true
        return bot.startGoto({ x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, { silent: true, task: true, yTol: 0.5, timeoutSec: Math.max(30, Math.ceil(bot.dist3d(f, to) * 1.5)), onDone: r => { if (owner() !== R) return; if (r === 'arrived') bot.walkOnto(to, () => setTimeout(step, 200)); else if (bot.kindOf(workData())?.stairs && workData().active && bot.aboveMine()) done('걸어갈 길이 없어요'); else step() } })
      }
      if (steps++ >= maxSteps) return done('너무 멀어요')
      const dx = to.x - cx; const dz = to.z - cz
      // the height is only matched once we're about as close as it is high: until then we follow the ground as it is
      // (live: it held the target's height from the start and laid a 40-block line of cobblestone to walk on)
      let dy = Math.abs(to.y - fy) >= Math.abs(dx) + Math.abs(dz) - 1 ? Math.sign(to.y - fy) : 0
      // straight up: pillar up. Straight down is never dug (live: the floor dug out from under us opened a 20 block
      // drop into lava): we go down a staircase beside it instead (the step below, dy = -1 with a floor check)
      if (!dx && !dz) {
        if (dy > 0) {
          const head = { x: cx, y: fy + 2, z: cz }
          if (!AIRISH.test(nameAt(head) || 'air')) return digIt(head, () => setTimeout(step, 150))
          if (!toHotbar(fill())) return cobbleCount() ? setTimeout(step, 400) : done(`놓을 ${bot.withI(fillKo())} 없어요`)
          return bot.placeUnderFeet(r => setTimeout(r === 'ok' ? step : () => done(`블록을 쌓지 못했어요 (${r})`), 300), { block: fill() })
        }
      }
      // the step: along the longer way first, else the other way, else sideways around what's in the way (we only
      // dig natural ground; live: the straight way ran into another road's cobblestone walls and the bot gave up)
      let ny = fy + dy
      const cellsFor = n => { const c = [{ ...n, y: ny }, { ...n, y: ny + 1 }]; if (dy > 0) c.push({ x: cx, y: fy + 2, z: cz }); if (dy < 0) c.push({ ...n, y: ny + 2 }); return c }
      // (inside our own road's 7×6, the stand before it included, everything gets dug anyway: not "built" for us —
      //  live: our own lava-fill cobblestone on the start cell kept the bot walking round it for 400 steps)
      const inOwnRoad = c => { const D = workData(); if (!D || D.kind || !workHere()) return false; const a = (D.axis === 'x' ? c.x - D.sx : c.z - D.sz) * D.dir; const l = (D.axis === 'x' ? c.z : c.x) - D.lat; if (a === D.done - 1) return Math.abs(l) <= 2 && c.y >= D.y && c.y <= D.y + 3; if (c.y === D.y - 1 && nameAt(c) === 'cobblestone') return false /* the walkway floor stays */; return a >= D.done && a < D.len && Math.abs(l) <= 3 && c.y >= D.y - 1 && c.y <= D.y + 4 } // (the finished part's walls stay)
      const mining = workHere() && workData().active && workData().kind // (!mine, !dig: only what tasks/mine.js, tasks/area.js allow)
      const may = isArea(workData()) ? bot.mayDig : bot.mayMine
      const builtIn = c => { const nm = nameAt(c); if (mining) return !!nm && !AIRISH.test(nm) && !isLiquidName(nm) && !may(c); return !!nm && !AIRISH.test(nm) && !isLiquidName(nm) && !bot.state.myPlaced.has(`${c.x},${c.y},${c.z}`) && !inOwnRoad(c) && (nm === 'cobblestone' || !(bot.NATURAL.test(nm) || ROAD_JUNK.test(nm) || /^(ancient_debris|glowstone|\w+_nylium|\w+_wart_block|shroomlight)$/.test(nm))) }
      const sx = Math.sign(dx); const sz = Math.sign(dz)
      const down = !dx && !dz // right above (or below) the target: a stair step beside it
      const major = down ? [1, 0] : Math.abs(dx) >= Math.abs(dz) ? [sx, 0] : [0, sz]
      const minor = down ? [0, 1] : major[0] ? (sz ? [0, sz] : null) : (sx ? [sx, 0] : null)
      const side = down ? [[-1, 0], [0, -1]] : major[0] ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]]
      visited.add(`${cx},${fy},${cz}`)
      // more to go down/up than across: keep the stair going the same way (a straight stair is a way back too;
      // turning round every step made a cramped zigzag shaft)
      const steep = dy && Math.abs(to.y - fy) > Math.abs(dx) + Math.abs(dz)
      const options = [steep && lastDir, major, minor, ...side].filter(Boolean).map(([ax, az]) => ({ x: cx + ax, z: cz + az }))
      const badFloor = o => hurtFloor({ x: o.x, y: ny - 1, z: o.z })
      let n = options.find(o => !cellsFor(o).some(builtIn) && !visited.has(`${o.x},${ny},${o.z}`) && !badFloor(o)) || options.find(o => !cellsFor(o).some(builtIn) && !badFloor(o)) ||
        options.find(o => !cellsFor(o).some(builtIn) && !visited.has(`${o.x},${ny},${o.z}`)) || options.find(o => !cellsFor(o).some(builtIn))
      // no stair step anywhere (e.g. right under the bedrock roof, no room to step down): one level step sideways first
      if (!n && dy) { const keep = { dy, ny }; dy = 0; ny = fy; n = options.find(o => !cellsFor(o).some(builtIn)); if (!n) { dy = keep.dy; ny = keep.ny } }
      if (!n) { const b = cellsFor(options[0]).find(builtIn); return done(`가는 길에 ${bot.withI(bot.itemLabel(nameAt(b)))} 막고 있어요 (${b.x}, ${b.y}, ${b.z})`) }
      if (mining && visited.has(`${n.x},${ny},${n.z}`) && ++again > 10) return done('부수면 안 되는 블록에 둘러싸여 있어요')
      const clear = cellsFor(n)
      lastDir = [n.x - cx, n.z - cz]
      for (const c of [...clear, { ...n, y: ny - 1 }]) { // lava where we'd open up: fill it first
        for (const [ax, ay, az] of [[0, 0, 0], ...bot.FACE_DIRS]) {
          const l = { x: c.x + ax, y: c.y + ay, z: c.z + az }
          if (isLavaName(nameAt(l)) && placeable(l)) { if (!bot.placeableSlot() && !toHotbar(fill())) return setTimeout(step, 400); return bot.placeAt(l, r => { if (r === 'ok') notePlaced(l); setTimeout(step, 200) }) } // (lava: any block we hold)
        }
      }
      const solid = clear.find(c => { const nm = nameAt(c); return nm && !AIRISH.test(nm) && !isLiquidName(nm) })
      const L = solid && mining && !isArea(workData()) && lavaBehind(solid, c => bot.inLeg(workData(), c) || clear.some(q => q.x === c.x && q.y === c.y && q.z === c.z)) // (water on the far side of it: that first)
      if (L?.wet && L.fill && (bot.placeableSlot() || toHotbar(fill()))) return sealCell(R, workData(), L.fill, () => setTimeout(step, 100))
      if (solid) return digIt(solid, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`길을 못 팠어요 (${r})`), 150))
      let floor = { ...n, y: ny - 1 }
      // level step onto nothing, but there's ground one lower: step down onto it instead of laying a block
      if (dy === 0 && !bot.blockInfo(floor.x, floor.y, floor.z)?.solid && bot.blockInfo(n.x, fy - 2, n.z)?.solid && !hurtFloor({ x: n.x, y: fy - 2, z: n.z }) && !isLiquidName(nameAt(floor))) {
        dy = -1; ny = fy - 1; floor = { ...n, y: ny - 1 }
        clear.length = 0; clear.push(...cellsFor(n))
        const s2 = clear.find(c => { const nm = nameAt(c); return nm && !AIRISH.test(nm) && !isLiquidName(nm) })
        if (s2) return digIt(s2, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`길을 못 팠어요 (${r})`), 150))
      }
      if (hurtFloor(floor)) { // no way round it: dig the magma (etc.) out — the floor check below puts a block in its place
        return digIt(floor, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`${bot.itemLabel(nameAt(floor) || '?')}을(를) 못 바꿨어요 (${r})`), 150))
      }
      // going down into open air with nothing to put the step's floor against (a big cave): build the stair out of
      // blocks — first one under the block we stand on, then the step next to it hangs on that (asked for: when
      // there's nothing to dig on the way down, make the stairs from blocks)
      const helper = { x: cx, y: fy - 2, z: cz }
      if (dy < 0 && !bot.blockInfo(floor.x, floor.y, floor.z)?.solid && !placeable(floor) && bot.blockInfo(cx, fy - 1, cz)?.solid &&
          !bot.blockInfo(helper.x, helper.y, helper.z)?.solid && placeable(helper)) {
        if (!toHotbar(fill())) return cobbleCount() ? setTimeout(step, 400) : done(`놓을 ${bot.withI(fillKo())} 없어요`)
        return bot.placeAt(helper, r => { if (r === 'ok') laid(helper); setTimeout(r === 'ok' ? step : () => done(`계단 블록을 못 놓았어요 (${r})`), 200) }, { block: fill() })
      }
      // still nowhere to attach it: bridge across at our own level and go down further on
      if (dy < 0 && !bot.blockInfo(floor.x, floor.y, floor.z)?.solid && !placeable(floor)) {
        dy = 0; ny = fy; floor = { ...n, y: fy - 1 }
        clear.length = 0; clear.push(...cellsFor(n))
        const solid2 = clear.find(c => { const nm = nameAt(c); return nm && !AIRISH.test(nm) && !isLiquidName(nm) })
        if (solid2) return digIt(solid2, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`길을 못 팠어요 (${r})`), 150))
      }
      if (!bot.blockInfo(floor.x, floor.y, floor.z)?.solid) {
        // the mine, with nothing left to lay (back for our things after a death; live: a creeper's hole one block deep in
        // the stairs, and everything was given up): down into it, if it's a fall that doesn't hurt
        if (mining && dy <= 0 && !cobbleCount()) {
          const at = d => ({ x: n.x, y: floor.y - d, z: n.z }); const open = d => AIRISH.test(nameAt(at(d)) || '')
          const d = open(0) && (bot.blockInfo(n.x, floor.y - 1, n.z)?.solid ? 1 : open(1) && fy - ny < 1 && bot.blockInfo(n.x, floor.y - 2, n.z)?.solid ? 2 : 0)
          if (d && !hurtFloor(at(d))) return bot.walkOnto({ ...n, y: ny - d }, r => setTimeout(r === 'arrived' ? step : () => done(`구멍 아래로 못 내려갔어요 (${r})`), 200), { quick: true })
        }
        if (!toHotbar(fill())) return cobbleCount() ? setTimeout(step, 400) : done(`놓을 ${bot.withI(fillKo())} 없어요`)
        return bot.placeAt(floor, r => {
          if (r === 'ok') { laid(floor); return setTimeout(step, 200) }
          // refused (live: the server still had us partly in that cell): stand in the middle of ours and try once more,
          // then give up on that way and take another
          const fk = `${floor.x},${floor.y},${floor.z}`
          floorFails.set(fk, (floorFails.get(fk) || 0) + 1)
          if (floorFails.get(fk) === 1) return bot.walkOnto({ x: cx, y: fy, z: cz }, () => setTimeout(step, 200))
          if (floorFails.get(fk) > 4) return done(`발판을 못 놓았어요 (${r})`)
          visited.add(`${n.x},${ny},${n.z}`)
          setTimeout(step, 200)
        }, { block: fill() })
      }
      // straight on to the next step, no stopping at every block (asked for: moving to a place should be quick)
      bot.walkOnto({ ...n, y: ny }, r => (r === 'arrived' ? step() : setTimeout(() => done(`한 칸 앞 (${n.x}, ${ny}, ${n.z}) 으로 못 갔어요`), 200)), { quick: true })
    }
    step()
  }

  // ---- supplies ----
  // armor pieces we don't have in iron or better (worn or carried) — asked for: iron at least
  const GOOD_ARMOR = /^(iron|diamond|netherite)_/
  function armorGaps () {
    const have = [...(bot.state.windows.armor || []), ...bot.state.inventory].filter(it => it && GOOD_ARMOR.test(it.name))
    return ['helmet', 'chestplate', 'leggings', 'boots'].filter(p => !have.some(it => it.name.endsWith('_' + p)))
  }
  // stone in and out of the supply chests: what the diamond mine has too much of goes into the one for cobblestone, if there's room
  // (asked for 2027-01-02); the debris mine looks for some before it sets off, once: without, the netherrack it digs does
  const STONE = /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff)$/
  const stoneChest = () => workChests().find(n => /조약돌|cobble/i.test(n) || bot.data.chests[n]?.put?.includes('cobblestone'))
  const spareStone = R => (isMine(workData()) && stoneChest() && !(Date.now() - (R?.stoneFullAt || 0) < 30 * 60000) ? junkSlots().filter(s => STONE.test(bot.state.inventory[s.slot].name)) : [])
  const fewStones = () => !!bot.kindOf(workData())?.stock && invCount(n => STONE.test(n)) < ROAD_MIN_COBBLE
  const lacksStone = R => !!R && !R.stoneLooked && fewStones() && workChests().some(n => (bot.data.chests[n]?.dim || 'overworld') === bot.state.world.dimension)
  // nothing to shut a hole with: a block out of the wall beside us
  function stoneFromWall (R) {
    const K = bot.kindOf(workData()); const f = bot.feetCell(); const wet = c => bot.FACE_DIRS.some(([dx, dy, dz]) => isLiquidName(nameAt({ x: c.x + dx, y: c.y + dy, z: c.z + dz })))
    if (!isMine(workData()) || !goodPick() || (R.wallDigs = (R.wallDigs || 0) + 1) > 6) return false
    const open = q => AIRISH.test(nameAt(q) || '?'); const has = q => { const n = nameAt(q) || ''; return (K.fill.test(n) || K.fillLast.test(n)) && bot.mayMine(q) && !wet(q) }
    let c = null // the nearest wall at our feet's height, straight over a floor (a lane is 5 wide), with ground under it: what it drops is walked to
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (let d = 1; d <= 3; d++) {
        const q = { x: f.x + dx * d, y: f.y, z: f.z + dz * d }; if (!bot.blockInfo(q.x, q.y - 1, q.z)?.solid) break
        if (open(q)) continue
        if (has(q) && (!c || d < c.d)) c = { ...q, d }
        break
      }
    }
    if (!c) return false
    roadBusy(R, 'dig'); bot.log('info', `[${workName()}] 막을 블록이 없어서 옆 벽을 파서 써요 (${c.x}, ${c.y}, ${c.z})`)
    const free = () => setTimeout(() => roadFree(R), 800) // (a moment to pick it up)
    bot.digBlock(c, () => { if (c.d < 2) return free(); bot.startGoto({ x: c.x + 0.5, y: c.y, z: c.z + 0.5 }, { silent: true, task: true, timeoutSec: 8, onDone: free }) })
    return true
  }
  function roadNeeds () {
    if (isArea(workData())) return bot.digNeeds()
    const need = []
    const R = bot.state.road
    if (bot.kindOf(workData())?.keep ? (R?.wantFill && cobbleCount() < 8) || lacksStone(R) : cobbleCount() < ROAD_MIN_COBBLE) need.push('cobblestone')
    else if (R) R.wantFill = false
    if (R?.bagFull && freeSlots() <= 2) need.push('space')
    if (!goodPick()) need.push('diamond_pickaxe')
    if (bot.foodCount() < 2) need.push('food')
    if (swordWorn() || (bot.combatOn() && !(bot.bestWeapon()?.tier >= 4))) need.push('diamond_sword') // (unarmed it only runs: died again and again to magma cubes)
    if (armorGaps().length >= 2) need.push('armor')
    return need
  }
  const NEED_KO = { cobblestone: '조약돌', log: '원목', diamond_pickaxe: '다이아몬드(이상) 곡괭이', pickaxe: '곡괭이', axe: '철 이상 도끼', shovel: '삽', food: '음식', diamond_sword: '다이아몬드(이상) 검', armor: '철 이상 방어구', space: '가방 빈칸' }
  const FOOD_FULL = 16
  const foodTake = () => (bot.foodCount() < FOOD_FULL ? Object.fromEntries(['cooked_beef', 'cooked_porkchop', 'golden_carrot', 'cooked_mutton', 'cooked_chicken', 'bread', 'baked_potato', 'cooked_salmon', 'cooked_cod'].map(f => [f, FOOD_FULL])) : {})
  // what to take out of the road's chests: fill up, not just the minimum
  function roadTakeList () {
    const take = {}
    const free = freeSlots() + Math.floor(cobbleCount() / 64)
    if (!bot.kindOf(workData())?.keep) take.cobblestone = Math.max(64, Math.min(64 * 12, (free - 6) * 64)) // (12 stacks a trip: the bots share the chests)
    else if (fewStones()) take._stone = bot.kindOf(workData()).stock
    else if (cobbleCount() < 30 && !workData().chop) take.cobblestone = 64
    if (!goodPick()) take[workData().chop ? '_axe' : '_pickaxe'] = 1
    Object.assign(take, foodTake())
    if (!(bot.bestWeapon()?.tier >= 4) || swordWorn()) take._sword = 1
    if (workData()?.kind && !workData().chop && !bot.state.inventory.some(it => it && /_shovel$/.test(it.name))) take._shovel = 1 // (if there is one: a gravel pit by hand is a second a block)
    if (isMine(workData()) && !bot.hasShieldOff() && !bot.state.inventory.some(it => it?.name === 'shield')) take.shield = 1 // (if there is one: arrows)
    // one per missing piece, whichever iron-or-better one the chest has (live: one key per material took three
    // helmets per bot and the chest's armor ran out at once)
    for (const piece of armorGaps()) take['_' + piece] = 1
    if (isArea(workData()) && !workData().chop) for (const k of ['shovel', 'axe']) if (!bot.fitTool(k)) take['_' + k] = 1 // (each block with the tool it takes)
    if (isArea(workData())) Object.assign(take, bot.areaTake()) // (!fill, !replace: the block itself)
    return take
  }
  // an empty armour slot we carry a piece for
  const armorToPutOn = () => bot.data.settings.autoArmor !== false && !!bot.state.windows?.armor && [0, 1, 2, 3].some(s => !bot.state.windows.armor[s] && bot.state.inventory.some(it => it && bot.armorScore(it)?.slot === s && bot.armorScore(it).score > 0))
  // the road's supply trip as a Brain job (docs/statemachine-plan.md, step 6), chest after chest of the list until
  // nothing is missing: travel (other dimension: the trip there on top of this job) → walk (next to the chest, our
  // own stairs if need be) → chest (the chest job on top) → pause → the next one. The jobs on top hand back in
  // resume(). At the end: back to work, or wait for a refill (roadMissing). The road (running alongside) waits
  // meanwhile (busy 'supply') and is freed when this ends, however it ends.
  class SupplyJob extends Job {
    constructor (R, names, stopping = false) {
      super('보급', { everyTicks: 5, offset: 2 })
      this.stopping = stopping // (!mine stop: only what's gathered into the chests)
      this.store = stopping || (isArea(workData()) && !!R.bagFull) // (!dig: only to put things into the storage chests)
      this.R = R; this.names = names; this.i = 0; this.order = 1.5; this.result = null
      this.full = 0 // (how many chests had no room: one that couldn't be opened may still have some)
      this.to = isMine(workData()) ? bot.jobChests('mineTo') : [] // (!mine: what's gathered into these first; what doesn't fit goes into the supply chests)
      this.been = new Set() // the chests gone to on this trip
      this.mendAt = [] // the chests with worn pickaxes that can be mended (tasks/mend.js)
      this.ph = new Phases({
        next: { tick: () => this.next() },
        travel: {}, // (resume moves on)
        walk: { enter: () => this.walk() }, // (the walk's callback moves on)
        chest: { enter: () => this.open() }, // (resume moves on)
        // (the armour just taken out goes on first, a piece at a time: live, it set off with one piece on and died in it)
        pause: { tick: () => (this.ph.in() >= (armorToPutOn() ? 15000 : 500) ? 'next' : undefined) }
      }, 'next', { log: msg => bot.log('brain', `보급 단계: ${msg}`) })
    }

    tick () {
      if (bot.state.road !== this.R) return { result: 'failed', why: `${workName()} 작업이 멈췄어요` }
      if (this.result) return this.result
      if (!bot.state.dead) { this.watchWalk(); this.ph.tick() }
      return this.result || 'running'
    }

    next () {
      // (got what we came for, but short of food: into the other chests close by for that. Live: four trips for a pickaxe, which
      // lay in a chest before the food's, and the food went from 14 to 4)
      // (the spare stone first: it makes room for what we came for)
      this.stones = !this.store && !this.been.has(stoneChest()) && spareStone(this.R).length > 0
      this.putting = !this.stones && this.to.length > 0 && extraSlots().length > 0
      if (!this.stones && !this.putting && !(this.stopping ? extraSlots() : roadNeeds()).length) this.i = bot.foodCount() < FOOD_FULL && !this.store ? this.names.findIndex((n, i) => i >= this.i && this.closeBy(bot.data.chests[n])) : -1
      const done = !this.stones && !this.putting && (this.i < 0 || this.i >= this.names.length)
      this.returning = done && !this.store ? this.wornHome() : null // (the worn tools whose own chest we haven't been to)
      if (done && !this.returning) return this.finish()
      if (this.returning) this.i = this.names.length // (nothing more to get after it)
      const name = this.cur = this.stones ? stoneChest() : this.returning || (this.putting ? this.to.shift() : this.names[this.i++])
      if (!this.putting) this.been.add(name) // (also when we don't get there: not for ever)
      const c = this.c = bot.data.chests[name]
      if (!c) { bot.log('warn', `[${workName()}] 상자 보급 실패: '${name}' 상자가 없어요`); return 'pause' }
      const r = bot.travelDim(c.dim || 'overworld', null, { parent: this, near: c })
      if (r === null) return 'travel'
      if (r !== 'ok') { bot.log('warn', `[${workName()}] 상자 보급 실패: ${r}`); return 'pause' }
      return 'walk'
    }

    worn () { return bot.state.inventory.flatMap((it, i) => (i < 36 && it && /_(pickaxe|sword|axe|shovel)$/.test(it.name) && bot.toolLeft(it) <= WORN_SWAP ? [i] : [])) }

    // the chest a worn tool came out of, not gone to yet on this trip: one of this work's, or another not far from here
    wornHome () {
      const homes = bot.toolHomes(this.names); const near = c => (c.dim || 'overworld') === bot.state.world.dimension && bot.dist3d(bot.state.me.pos, c) < 64
      return this.worn().map(i => homes.get(i)).find(n => n && !this.been.has(n) && (this.names.includes(n) || near(bot.data.chests[n]))) || null
    }

    // a walk to the chest that nothing drives any more (cleared by a rest at low health, its "done" never comes): set off again
    // (live 2026-12-31: stood there with a full bag; the road's own check leaves supply trips alone for 30 minutes)
    watchWalk () {
      const f = bot.feetCell(); const at = `${f.x},${f.y},${f.z}`; const now = Date.now()
      if (at !== this.at || this.ph.name !== 'walk' || this.R.retreat || bot.brain.any('roadStallOk')) { this.at = at; this.atSince = now; return }
      if (now - this.atSince < 20000) return
      this.atSince = now; bot.log('warn', `[${workName()}] 상자로 가다가 멈춰 있어서 다시 가요`); this.walk()
    }

    closeBy (c) { return !!c && (c.dim || 'overworld') === bot.state.world.dimension && bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 16 }

    resume (ctx, child) {
      if (!child || this.result) return
      if (child.job instanceof bot.TravelJob && this.ph.name === 'travel') {
        if (child.result === 'done') return this.ph.go('walk')
        bot.log('warn', `[${workName()}] 상자 보급 실패: ${child.why || child.result}`); return this.ph.go('pause')
      }
      if (child.job instanceof bot.ChestJob && this.ph.name === 'chest') {
        bot.noteStored(child.job.T.put); if (child.job.T.full) { if (this.stones) this.R.stoneFullAt = Date.now(); else this.full++ }
        bot.noteStock(this.cur, child.job.T)
        if (child.job.T.left?.some(bot.mendable) && !this.mendAt.includes(this.cur)) this.mendAt.push(this.cur)
        this.ph.go('pause') // (its report is in the log)
      }
    }

    walk () {
      const c = this.c
      if (bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 5) return this.ph.go('chest')
      // a path if there is one, else our own stairs up/down (live: from deep in the stairs the walk to the chest
      // found no way and the supply failed again and again)
      const cell = bot.chestStandCell({ x: c.x, y: c.y, z: c.z }) || { x: c.x + 1, y: c.y, z: c.z }
      digWalkTo({ x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) }, () => { if (bot.brain.isRunning(this) && this.ph.name === 'walk') this.ph.go('chest') })
    }

    open () {
      const c = this.c; const name = this.cur
      const take = this.store || this.putting || this.returning || this.stones ? {} : roadTakeList()
      const putSlots = []; let likeSlots = [] // nearly broken tools go back into the chest they came out of
      if (!this.putting && !this.store && !this.stones) {
        const homes = bot.toolHomes(this.names); const worn = this.worn()
        putSlots.push(...worn.filter(i => homes.get(i) === name || (!homes.has(i) && this.names.length === 1)))
        likeSlots = worn.filter(i => !homes.has(i))
      }
      putSlots.push(...(this.stones ? spareStone(this.R).map(s => s.slot) : extraSlots())) // (the debris or diamonds, and the coal, iron … the diamond mine came by)
      bot.log('info', `[${workName()}] '${name}' 상자${this.stones ? '에 남는 돌 넣기' : this.returning ? '에 닳은 도구 돌려놓기' : this.putting ? '에 보관' : '에서 보급'}: ${Object.entries(take).map(([k, v]) => `${k} ${v}`).join(', ')}`)
      bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, put: [], putSlots, likeSlots, take }, reply: msg => bot.log('info', `[${workName()}] ${msg}`) }, { parent: this })
    }

    finish () {
      const R = this.R
      this.result = 'done'
      bot.brain.end(this, 'done') // first: waiting for a refill may walk to the chest (a job of its own)
      if (this.stopping) return roadFree(R)
      if (this.store) {
        if (roadNeeds().includes('space') && this.full === this.names.length && !workData().chop) { bot.storeFull(R); return roadFree(R) }
        if (roadNeeds().includes('space')) return roadMissing(R, ['space'], '보관 상자가 꽉 찼어요')
        R.bagFull = false; roadSay('보관 상자에 넣었어요. 작업하러 돌아가요'); return roadFree(R)
      }
      if (R.bagFull) { R.bagFull = false; if (freeSlots() <= 2) R.chestFull = true }
      if (isArea(workData())) bot.toolNotFound(R)
      R.stoneLooked = true
      const still = roadNeeds()
      if (still.includes('diamond_pickaxe') && bot.mendForWork(R, this.mendAt, roadJob)) return // (no good pickaxe anywhere, but worn ones to mend)
      if (bot.stockForWork(R, roadJob)) return // (a supply chest out of armour: off to buy some. tasks/stock.js)
      if (still.length) return roadMissing(R, still)
      roadSay(`보급 끝: ${fillKo()} ${cobbleCount()}개${debrisPick() ? `, ${bot.itemLabel(debrisPick().it.name)}` : ''}, 음식 ${bot.foodCount()}개. 작업하러 돌아가요`)
      roadFree(R)
    }

    status () { return this.cur ? `'${this.cur}' 상자로 ${this.returning ? '도구를 돌려놓으러' : this.store || this.putting ? '보관하러' : '보급하러'} 가는 중${this.putting || this.returning ? '' : ` (${this.i}/${this.names.length})`}` : '보급하러 가는 중' }
  }
  // !mine stop, out of the tunnels: what's gathered into the chests. false: nothing (more) to put away, or they won't take it
  function storeGathered (R) {
    if (!extraSlots().length || (R.storeTries = (R.storeTries || 0) + 1) > 2) return false
    roadBusy(R, 'supply')
    bot.brain.start(new SupplyJob(R, workChests(), true), { parent: roadJob })
    return true
  }
  function roadResupply (R, D) {
    const names = workChests()
    const need = roadNeeds()
    // (live: handed what it needed while it waited, it then asked for "" and waited on)
    if (!need.length) { bot.log('info', `[${workName()}] 모자란 게 없어요. 작업하러 돌아가요`); return roadFree(R) }
    if (!names.length && isArea(D) && R.bagFull) return roadMissing(R, need, `보관 상자가 정해지지 않았어요 (${workCmd()} to <상자 이름>)`)
    if (!names.length) return roadMissing(R, need, `보급 상자가 정해지지 않았어요 (${workCmd()} chest <상자 이름>)`)
    if (isMine(D) && bot.leaveMine(R, D, () => roadResupply(R, D))) return // (out of the tunnels first)
    roadBusy(R, 'supply')
    // a full inventory can't take anything out: the nether junk goes first, right here (live: "inventory full", no
    // pickaxe taken, the bot waited for one forever)
    const toDrop = () => { const keep = new Set(spareStone(R).map(s => s.slot)); return junkSlots().filter(s => !keep.has(s.slot)) } // (spare stone goes into its chest)
    const junk = toDrop()
    if (junk.length && bot.state.inventory.slice(0, 36).filter(x => !x).length <= 3 && !R.supplyDropped) {
      R.supplyDropped = true
      // dropped where we stand it was picked straight back up (live: 653 dropped and picked up again every minute):
      // walk 5–8 blocks off, drop it there, and come back for the chest
      const pf = bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
      const f = bot.toFeet(bot.state.me.pos); const fx = Math.floor(f.x); const fy = Math.floor(f.y + 0.05); const fz = Math.floor(f.z)
      let spot = null
      for (let r = 6; r <= 8 && !spot; r++) for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, r], [r, -r], [-r, -r]]) {
        if (isMine(D) && bot.onOurWay({ x: fx + dx, z: fz + dz })) continue
        for (const dy of [0, -1, 1, -2, 2]) { if (pf.floorAt(fx + dx, fy + dy, fz + dz) != null) { spot = { x: fx + dx, y: fy + dy, z: fz + dz }; break } }
        if (spot) break
      }
      const drop = () => {
        if (bot.state.invScreen == null) bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false })
        const list = toDrop()
        setTimeout(() => bot.dropSlots(list, junkKo(), msg => { bot.log('info', `[${workName()}] ${msg}`); bot.closeInvScreen(); setTimeout(() => roadFree(R), 300) }), 300)
      }
      if (!spot) { drop(); return }
      return bot.startGoto({ x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, { silent: true, task: true, yTol: 2, timeoutSec: 20, onDone: () => { if (bot.state.road === R) drop() } })
    }
    R.supplyDropped = false
    bot.brain.start(new SupplyJob(R, names), { parent: roadJob })
  }
  // missing everywhere: ask (game chat too: it's an item request) now and every 15 minutes, look again then
  // missing everywhere: ask (game chat too: it's an item request) now and every 15 minutes. Meanwhile we wait right
  // at the (first) supply chest and look in it again every minute, so a refill gets used at once (asked for: the
  // bots used to sit out the whole 15 minutes wherever they were)
  function roadMissing (R, need, why) {
    // waiting for supplies after a death: don't let our things vanish meanwhile (5 minutes) — go and get them now
    if (bot.state.recoverAfterSupply && bot.state.deathLoot) { bot.state.recoverAfterSupply = false; R.busy = false; if (bot.startRecover()) return }
    const list = need.map(n => NEED_KO[n] || bot.itemLabel(n)).join(', ')
    const full = !why && !bot.freeSlots()
    const now = Date.now()
    if (!R.askedAt || now - R.askedAt >= 15 * 60000 || R.askedWhat !== list) {
      R.askedAt = now; R.askedWhat = list
      bot.say(`${bot.withEul(workName())} 계속하려면 ${bot.withI(list)} 필요한데 ${why || (full ? '없어요. 가방이 꽉 차서 보급 상자에 있어도 못 꺼내요' : '인벤토리에도 보급 상자에도 없어요')}. ${full ? '자리가 나면 꺼내서 이어서 할게요' : isArea(workData()) && R.bagFull ? '자리가 나면 넣고 이어서 할게요' : '보급 상자 앞에서 기다리다가 채워지면 바로 가져갈게요'}`)
    }
    R.busy = false; R.waitUntil = now + 60000; R.waitWhy = 'supply'
    const c = bot.data.chests[workChests()[0]]
    if (!c) return
    const near = (c.dim || 'overworld') === bot.state.world.dimension && bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 6
    if (near) return
    roadBusy(R, 'travel')
    roadTrip(R, c.dim || 'overworld', 'toChest', { c })
  }
  // at the chest's side (its dimension reached): wait right in front of it
  function waitAtChest (R, c) {
    const cell = bot.chestStandCell({ x: c.x, y: c.y, z: c.z })
    bot.startGoto(cell ? { x: cell.x, y: cell.y, z: cell.z } : { x: c.x + 0.5, z: c.z + 0.5 }, { silent: true, task: true, yTol: 2, timeoutSec: 1800, onDone: () => { if (bot.state.road === R) { roadFree(R); bot.log('info', `[${workName()}] 보급 상자 앞에서 기다려요`) } } })
  }
  // a trip to another dimension for the road, as a job on top of it (docs/statemachine-plan.md: the road hears
  // how it went in RoadJob.resume, like any job that starts another): kind 'toNether' | 'home' | 'toChest'
  function roadTrip (R, dim, kind, extra = {}) {
    const r = bot.travelDim(dim, null, { parent: roadJob, near: extra.c })
    if (r !== null) return roadTripDone(R, kind, r, extra) // (nothing to do / no way: right away)
    roadJob.trip = { kind, R, ...extra }
  }
  function roadTripDone (R, kind, r, extra) {
    if (kind === 'home') return bot.notify(r === 'ok' ? `오버월드로 돌아왔어요: ${bot.fmt(bot.toFeet(bot.state.me.pos))}` : `오버월드로 못 돌아갔어요: ${r}`)
    if (bot.state.road !== R) return
    if (kind === 'toChest') return r === 'ok' ? waitAtChest(R, extra.c) : roadFree(R)
    roadFree(R) // toNether
    if (r !== 'ok') { roadSay(`${bot.withRo(bot.DIM_KO[workDim()])} 못 가요: ${r}. 5분 뒤에 다시 해볼게요`); R.waitUntil = Date.now() + 5 * 60000; R.waitWhy = 'trip' }
  }

  // ---- the work loop ----
  function hostileClose (r) {
    const f = bot.toFeet(bot.state.me.pos)
    for (const [id, m] of bot.state.mobs) if (bot.HOSTILE_IDS.includes(bot.shortName(m.type)) && !m.named && bot.dist3d(m.pos, f) < r && !((bot.state.huntGaveUp?.get(id) || 0) > Date.now()) && !bot.offLevel(m) && bot.canSeeMob(m)) return m
    return null
  }
  // lava right under our feet or beside them (feet/head level, and the cells below those): put a block into the lava
  // cell itself at once, whatever we're doing (walking, digging our way) — asked for after bots walked into lava
  function lavaGuard (R) {
    if (bot.state.place || bot.state.dig || bot.state.dead || bot.state.dimChange || !bot.state.me.pos) return false
    const f = bot.state.me.pos; const fy = Math.floor(f.y - bot.EYE_HEIGHT + 0.05); const x = Math.floor(f.x); const z = Math.floor(f.z)
    const cells = [{ x, y: fy - 1, z }]
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [-1, 0, 1]) cells.push({ x: x + dx, y: fy + dy, z: z + dz })
    const lava = cells.find(c => isLavaName(nameAt(c)) && placeable(c) && !(R.sealSkip?.get(`${c.x},${c.y},${c.z}`) > Date.now()))
    if (!lava) return false
    if (workData()?.kind && cobbleCount() && !toHotbar(fill())) return true
    if (!bot.placeableSlot() && !toHotbar(fill()) && !toHotbar('netherrack')) return true
    // (a walk in progress just pauses: placing comes before walking in the tick, and it re-plans afterwards)
    bot.state.holdUntil = Date.now() + 1500; bot.state.nav = null
    if (!R.lavaSaidAt || Date.now() - R.lavaSaidAt > 30000) { R.lavaSaidAt = Date.now(); roadSay(`${lava.y < fy ? '발밑' : '바로 옆'}에 용암이 있어서 블록으로 막아요 (${lava.x}, ${lava.y}, ${lava.z})`) }
    bot.placeAt(lava, r => {
      if (r === 'ok') return notePlaced(lava)
      const k = `${lava.x},${lava.y},${lava.z}`
      R.sealFails = R.sealFails || new Map(); R.sealFails.set(k, (R.sealFails.get(k) || 0) + 1)
      if (R.sealFails.get(k) >= 2) { R.sealSkip = R.sealSkip || new Map(); R.sealSkip.set(k, Date.now() + 30000); R.sealFails.delete(k) }
    }, { quick: true, ...(bot.placeableSlot(fill()) ? { block: fill() } : {}) })
    return true
  }
  // a block into a cell lava or water comes from (with one on our hotbar)
  function sealCell (R, D, c, then) {
    const now = Date.now(); const what = c.wet ? 'water' : 'lava'; R.sealSaid = R.sealSaid || {}
    if (!R.sealSaid[what] || now - R.sealSaid[what] > 60000) { R.sealSaid[what] = now; roadSay(`${c.wet ? '물이' : '용암이'} 나와서 블록으로 막아요${c.src ? ' (근원지)' : ''} (${c.x}, ${c.y}, ${c.z})`) }
    D.stats[what] = (D.stats[what] || 0) + 1
    bot.placeAt(c, r => {
      if (r === 'ok') { notePlaced(c); if (c.wet) R.shutAt = Date.now() }
      if (r !== 'ok') { // don't keep trying the same cell: leave it for a minute
        bot.log('warn', `[${workName()}] ${c.wet ? '물' : '용암'} 막기 실패: ${r}`)
        const k = `${c.x},${c.y},${c.z}`
        R.sealFails = R.sealFails || new Map(); R.sealFails.set(k, (R.sealFails.get(k) || 0) + 1)
        if (R.sealFails.get(k) >= 4) { R.sealSkip = R.sealSkip || new Map(); R.sealSkip.set(k, Date.now() + 60000); R.sealFails.delete(k) }
      }
      then()
    }, { quick: true, ...(bot.placeableSlot(fill()) ? { block: fill() } : {}) }) // (cobblestone first: a seal in the ring's place can stay)
  }
  // ---- lava on us ----
  // the way to the nearest cell with no lava within 2 blocks: through what's dug, out through blocks we put there ourselves
  // too. [cells] ([] = we're there), null: none within 14 steps. bad: cells we didn't get into
  function wayOutOfLava (bad) {
    const key = c => `${c.x},${c.y},${c.z}`; const solid = c => !!bot.blockInfo(c.x, c.y, c.z)?.solid
    const shut = c => solid(c) && !bot.state.myPlaced.has(key(c))
    const hot = c => isLavaName(nameAt(c)) || isLavaName(nameAt({ ...c, y: c.y + 1 }))
    // a seal of ours with lava on its other side: dug out, that comes in after us (live, 2026-12-31: a dozen in a row, 17 s in lava, dead)
    const holds = (c, from) => solid(c) && bot.FACE_DIRS.some(([dx, dy, dz]) => { const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; return isLavaName(nameAt(n)) && !(n.x === from.x && n.z === from.z) })
    const clear = c => { for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = 0; dy <= 2; dy++) if (isLavaName(nameAt({ x: c.x + dx, y: c.y + dy, z: c.z + dz }))) return false; return true }
    const from = bot.feetCell(); const best = new Map([[key(from), 0]]); const open = [{ c: from, cost: 0, way: [] }]
    while (open.length) {
      const o = open.splice(open.reduce((m, x, i) => (x.cost < open[m].cost ? i : m), 0), 1)[0]
      if (o.cost > best.get(key(o.c))) continue
      if (clear(o.c)) return o.way
      if (o.way.length >= 14) continue
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        for (const dy of [0, 1, -1]) {
          const n = { x: o.c.x + dx, y: o.c.y + dy, z: o.c.z + dz }; const up = { ...n, y: n.y + 1 }
          if (bad.has(key(n)) || shut(n) || shut(up) || !solid({ ...n, y: n.y - 1 }) || hurtFloor({ ...n, y: n.y - 1 })) continue
          if (dy && solid(dy > 0 ? { ...o.c, y: o.c.y + 2 } : { ...n, y: n.y + 2 })) continue // (a step up or down: room over our head)
          // (up out of lava: a jump doesn't lift us there. Live, 2026-12-30: 20 s in front of its own cobblestone, digging it is quicker)
          const cost = o.cost + 1 + (hot(n) ? 2 : 0) + (dy > 0 && hot(o.c) ? 12 : 0) + [n, up].filter(solid).length * 2 + [n, up].filter(b => holds(b, o.c)).length * 12
          if (cost >= (best.get(key(n)) ?? Infinity)) continue
          best.set(key(n), cost); open.push({ c: n, cost, way: [...o.way, n] })
        }
      }
    }
    return null
  }
  // lava reached us (run in from above): its source shut if that's in reach, then out of it and back to work once we're no
  // longer on fire. (Live, 2026-12-30: it stayed where it was and put blocks round itself, the lava in its own cell stayed in
  // there with it: 20 to 3.6 health.) true: busy with that
  function fleeLava (R, D, now) {
    if (!R.flee) {
      if (R.why === 'supply' || R.why === 'drop' || roadJob.trip || R.noFlee > now || !bodyCells().some(c => isLavaName(nameAt(c)))) return false
      R.flee = { since: now, bad: new Set() }
      bot.state.hunt = null; bot.state.dig = null; bot.state.place = null; bot.state.stepIn = null; bot.gotoTarget = null; bot.state.nav = null
      roadBusy(R, 'flee')
      if (!(now - R.fleeSaidAt < 30000)) { R.fleeSaidAt = now; roadSay(`용암이 몸에 닿아서 굴 뒤쪽으로 물러나요 ${bot.fmt(bot.toFeet(bot.state.me.pos))}`) }
    }
    const F = R.flee; const on = () => { if (bot.state.road === R && R.flee === F) setImmediate(roadTick) }
    const over = () => { R.flee = null; roadFree(R) }
    if (bot.state.dig || bot.state.place || bot.state.stepIn) return true
    if ((F.seals = (F.seals || 0) + 1) <= 4) { // (the sources feeding it, four at most: then out)
      const c = isArea(D) ? bot.areaLava() : lavaFrom(bodyCells().filter(b => isLavaName(nameAt(b))), k => bodyCells().some(b => `${b.x},${b.y},${b.z}` === k)); if (!c) F.seals = 4
      if (c && (bot.placeableSlot() || toHotbar(fill()))) { bot.placeAt(c, r => { if (r === 'ok') notePlaced(c); else F.seals = 4; on() }, { quick: true, ...(bot.placeableSlot(fill()) ? { block: fill() } : {}) }); return true }
    }
    const way = now - F.since < 60000 ? wayOutOfLava(F.bad) : null
    if (!way) { over(); R.noFlee = now + 5000; return false } // (nowhere to go: shut out what we can from here)
    if (!way.length) {
      F.dryAt = F.dryAt || now
      if (/onfire/.test(bot.state.selfFlagsKey || '') && now - F.dryAt < 20000) return true
      if ((bot.state.me.health ?? 20) < 14) R.retreat = { since: now } // (eats and heals here first)
      over(); return true
    }
    F.dryAt = 0
    const [n] = way; const block = [{ ...n, y: n.y + 1 }, n].find(c => bot.blockInfo(c.x, c.y, c.z)?.solid)
    if (block) bot.digBlock(block, on); else bot.walkOnto(n, r => { if (r !== 'arrived') F.bad.add(`${n.x},${n.y},${n.z}`); on() }, { quick: true })
    return true
  }
  // hurt again and again and none of our hits get through, whatever it is (a blaze in the air, something across a gap, too many): don't
  // stand there down to 8 health — away from it at 12, and leave those alone a while
  function losing () {
    const S = bot.state; const now = Date.now()
    if (now - (S.landedAt || 0) < 10000 || (S.hurtLog || []).filter(h => now - h.at < 10000).length < 4) return false
    S.huntGaveUp = S.huntGaveUp || new Map(); const f = bot.toFeet(S.me.pos)
    for (const [id, m] of S.mobs) if (bot.HOSTILE_IDS.includes(bot.shortName(m.type)) && bot.dist3d(m.pos, f) < 16) S.huntGaveUp.set(id, now + 120000)
    return true
  }
  // healing in the mine with something shooting at us: a block into each open side (feet and head), nearest the shooter first; they come
  // out again after (live, 2027-01-02: piglins with crossbows shot it from 20 to 0 while it "rested" in the open). true: at it
  function wallUp (R) {
    const S = bot.state
    if (S.dig || S.place || S.stepIn || S.eat) return true
    const foe = bot.archerOnUs()?.mob || hostileClose(16)
    if ((!foe && !(S.hurtLog || []).some(h => Date.now() - h.at < 6000)) || bot.mobOnUs()) return false // (one right on us: guardTick hits it)
    const f = bot.feetCell(); const W = R.retreat
    if (!W.centred) { W.centred = true; bot.walkOnto(f, () => {}, { quick: true }); return true }
    const to = foe ? foe.pos : S.me.pos
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: f.x + dx, y: f.y, z: f.z + dz })).sort((a, b) => bot.dist2d(a, to) - bot.dist2d(b, to))
    W.skip = W.skip || new Set()
    const c = [...sides.flatMap(s => [s, { ...s, y: s.y + 1 }]), { ...f, y: f.y + 2 }].find(c => !bot.blockInfo(c.x, c.y, c.z)?.solid && !W.skip.has(`${c.x},${c.y},${c.z}`))
    if (!c || !(bot.placeableSlot() || toHotbar(fill()))) return false
    bot.placeAt(c, r => { if (r === 'ok') { notePlaced(c); (R.box = R.box || []).push(c) } else W.skip.add(`${c.x},${c.y},${c.z}`) }, { quick: true, ...(bot.placeableSlot(fill()) ? { block: fill() } : {}) })
    return true
  }
  // how long the last slices must stay whole after the last cobblestone before the road counts as finished
  const ROAD_END_SETTLE_MS = 15000
  // back along what's dug: straight, but up or down the diamond mine's stairs step by step
  // (far from it, e.g. hurt on the way down to the mine: our own way too. Live: a creeper had blown a hole in the stairs, the
  // path search found no way and it wandered off upwards)
  function backTo (D, cell, done) { if (D.slope || (D.kind && bot.dist3d(bot.feetCell(), cell) > 12)) digWalkTo(cell, r => done(r === 'ok' ? 'arrived' : r)); else bot.walkOnto(cell, done) }
  function roadTick () {
    if (!bot.state.road && workHere() && workData().active && bot.state.spawned && !bot.state.dead) startRoadRuntime()
    if (bot.state.pf) bot.state.pf.maxDrop = workData()?.active && workHere() ? 1.25 : undefined // (also while getting our things back)
    const R = bot.state.road
    if (!R || bot.state.dead || bot.state.dimChange || !bot.state.me.pos) return
    const D = workData()
    if (!workHere() || !D.active) { bot.state.road = null; return }
    // walking for the road: never drop down further than we can climb back up (asked for: the way down must also be
    // a way back up — the bots had jumped down ledges they could never climb again)
    if (bot.state.pf) bot.state.pf.maxDrop = 1.25
    const now = Date.now()
    const mending = R.why === 'mend' || R.why === 'stock' // (tasks/mend.js, tasks/stock.js: nowhere near the work, and a farm may have lava that belongs there)
    if (bot.state.world.dimension === workDim() && !mending && (fleeLava(R, D, now) || lavaGuard(R))) return
    // low on health (magma cubes come in swarms when they split): back off 6 blocks into what's already dug, eat
    // there and wait for the health to come back, then carry on (asked for: it fought on until it died)
    const hp = bot.state.me.health
    if (hp != null && !R.retreat && !mending && bot.state.world.dimension === workDim() && !D.approach && (hp <= 8 || (hp <= 12 && isMine(D) && losing()))) {
      const cur = !D.kind && roadPhase(D) === 'dig' ? D.dug : D.done
      // (the mine, at the start of a lane, on the way or getting our things back: no dug lane behind us, so right here)
      if (isMine(D) && (cur <= 3 || bot.state.recover || bot.dist3d(bot.feetCell(), roadStand(D, cur)) > 12)) {
        R.retreat = { since: now }
        roadSay(`체력이 ${Math.round(hp)}밖에 없어서 그 자리를 블록으로 막고 회복할게요`)
      } else if (isArea(D) || cur > 3) {
        R.retreat = { since: now }
        bot.state.hunt = null; bot.state.dig = null; bot.state.place = null; bot.state.stepIn = null; if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null }
        roadSay(`체력이 ${Math.round(hp)}밖에 없어서 ${isArea(D) ? '잠깐 쉬면서' : '뒤로 물러나'} 회복할게요`)
        if (isArea(D)) return // (no tunnel behind us to back into)
        roadBusy(R, 'retreat')
        return backTo(D, roadStand(D, Math.max(0, cur - 6)), () => roadFree(R))
      }
    }
    R.resting = isMine(D) && !!(R.retreat || R.box?.length) && !(R.why === 'retreat' && R.busy && now - R.busySince < 15000)
    if (R.retreat) {
      if ((hp ?? 20) >= (R.box?.length ? 18 : 14) || now - R.retreat.since > 90000) { bot.log('info', `[${workName()}] 회복했어요 (체력 ${Math.round(hp ?? 0)}). 작업으로 돌아가요`); R.busySince += now - R.retreat.since; R.lastMoveAt = now; R.retreat = null } else {
        // (R.busy says nothing here: what we dropped to rest never says it's done. Live, 2027-01-01: at 1.7 health it stood beside 10 golden carrots)
        const backing = R.why === 'retreat' && (bot.gotoTarget || bot.state.nav || bot.state.stepIn || bot.state.dig)
        if (R.resting && wallUp(R)) return
        if (!backing && !bot.state.eat && (bot.state.me.hunger ?? 20) < 20) bot.startEat('auto')
        return
      }
    }
    if (R.box?.length) { // healed: our blocks out again, then on
      if (bot.state.dig || bot.state.place || bot.state.stepIn || bot.state.eat) return
      const c = R.box.at(-1)
      if (!bot.blockInfo(c.x, c.y, c.z)?.solid || reach(c) > 5 || (c.tries = (c.tries || 0) + 1) > 5) R.box.pop(); else bot.digBlock(c, () => {})
      return
    }
    if (mending) return // (frees the road itself, however it ends)
    if (R.busy) {
      // a walk that nothing drives any more (its target was cleared by a fight, a retreat...): its "done" never
      // comes — free it after 20s of standing still with nothing going on (live: stood there 20 minutes)
      const fk = `${Math.floor(bot.state.me.pos.x)},${Math.floor(bot.state.me.pos.y)},${Math.floor(bot.state.me.pos.z)}`
      if (fk !== R.lastPosKey) { R.lastPosKey = fk; R.lastMoveAt = now }
      if (R.why !== 'supply' && !bot.brain.any('roadStallOk') && now - (R.lastMoveAt || now) > 20000 && now - R.busySince > 20000) {
        bot.log('warn', `[${workName()}] '${R.why}' 단계가 멈춰 있어서 다시 시작해요`); roadFree(R); return
      }
      if (now - R.busySince > (R.why === 'supply' || R.why === 'travel' ? 30 * 60000 : 90000)) { bot.log('warn', `[${workName()}] '${R.why}' 단계가 너무 오래 걸려서 다시 시작해요`); roadFree(R); bot.state.dig = null; bot.state.place = null; bot.state.stepIn = null; bot.gotoTarget = null; bot.state.nav = null }
      return
    }
    // (sent over after all, just after giving up: on at once. Live, 2026-12-31: it stood in the nether for those 5 minutes)
    if (R.waitUntil && now < R.waitUntil && !(R.waitWhy === 'trip' && bot.state.world.dimension === workDim())) return
    if (R.waitUntil) { R.waitUntil = 0; if (R.waitWhy === 'supply') return roadResupply(R, D) }
    if (Date.now() - (bot.state.aliveAt || 0) < 5000) return // just respawned
    if (bot.state.deathLoot && !bot.state.recoverAfterSupply) return // getting our things back comes first
    if (bot.state.deathLoot && bot.state.recoverAfterSupply && !roadNeeds().length && !R.busy) { // supplied: now back for our things
      bot.state.recoverAfterSupply = false
      if (bot.startRecover()) return
    }
    if (bot.brain.any('roadWaits')) return
    if (bot.combatOn() && (bot.bestWeapon()?.tier >= 4 || bot.hasBow()) && (hostileClose(10) || (isMine(D) && bot.archerOnUs()))) return // a mob close by (or shooting at us): the fight comes first (huntTick), then we carry on
    // the end: the last slices checked again until they've stayed whole for a while after the last block we put in
    // (live: the server took back a floor block right after the last one was placed; on 2026-12-11 it took one back
    // 6s after it had confirmed it, and once more after a 4s check had passed — the road was reported finished with
    // a hole in its last floor corner), then the report
    if (isArea(D) ? bot.areaHoming(R, D) : D.kind && bot.mineHoming(R, D)) return // (gathered enough: on the way back to the supply chest)
    if (!D.kind && D.done >= D.len && !roadNext(D, D.len, true)) {
      if (!R.endCheckAt) { R.endCheckAt = Math.max(now + 4000, (R.lastPlaceAt || 0) + ROAD_END_SETTLE_MS); return }
      if (now < R.endCheckAt) return
      return finishRoad(R, D)
    }
    if (!D.kind && D.done >= D.len) R.endCheckAt = 0 // something to fix: fix it, then wait and look again
    // a tool about to break: stop the work and go back to the overworld (asked for: don't lose it in the nether)
    // (a mine's pickaxe or sword is changed at the supply chest instead, as soon as there's no better one: roadNeeds. Live 2027-01-01: at 2% it stopped right in front of the chest)
    let worn = wornOutTool()
    if (worn && isMine(D) && workChests().length && /_(pickaxe|sword)$/.test(worn.it.name)) worn = null
    if (worn && D.kind) { roadSay(`${bot.itemLabel(worn.it.name)} 내구도가 ${worn.pct}%밖에 안 남아서 멈추고 돌아갈게요`); return bot.goHome(D, 'worn') }
    if (worn) {
      roadSay(`${bot.itemLabel(worn.it.name)} 내구도가 ${worn.pct}%밖에 안 남아서 작업을 멈추고 오버월드로 돌아가요 (${D.done}/${D.len}블록, ${bot.PREFIX}road 로 이어서 해요)`)
      stopRoad(true)
      if (bot.state.world.dimension !== 'overworld') roadTrip(R, 'overworld', 'home')
      return
    } // (else: the last slices' fix-ups below first)
    // in the overworld (died, or just started there): to the nether (the diamond mine: the other way round)
    if (bot.state.world.dimension !== workDim()) {
      if (roadNeeds().length) return roadResupply(R, D)
      roadBusy(R, 'travel')
      return roadTrip(R, workDim(), 'toNether')
    }
    if (isArea(D)) return bot.areaTick(R, D)
    if (D.approach) return roadNeeds().length ? roadResupply(R, D) : bot.mineApproach(R, D) // (a mine with stairs: to where they start)
    if (D.kind && D.done >= D.len) { // this leg of the mine is dug: across to the next lane, or back along it
      if (!bot.nextLeg(D)) { roadSay(`(${D.start.x}, ${D.start.y}, ${D.start.z}) 쪽에서 더 옆으로 갈 자리가 없어서 멈췄어요 (${bot.mineProgress(D)}). 다른 자리에서 다시 시켜 주세요`); return stopRoad(true) }
      bot.saveData()
      if (D.link) roadSay(`${D.lane}번째 줄 끝을 ${D.lane - 1}번째 줄과 이어요 (오갈 때 지름길)`)
      if (D.turn) roadSay(`${D.lane}번째 줄을 다 팠어요. 옆으로 옮겨서 반대로 팔게요 (${bot.mineGot(D)}/${D.want}개)`)
      return
    }
    if (D.dug == null && !D.kind) D.dug = D.done // (roads started before the two passes: carry on from there)
    const phase = D.kind ? 'dig' : roadPhase(D)
    if (phase === 'line' && !R.lineSaid && D.done === 0) { R.lineSaid = true; roadSay(`굴을 끝까지 팠어요 (${D.len}블록). 시작점으로 돌아가서 바닥·벽·천장을 조약돌로 만들게요`) }
    const s = phase === 'dig' && !D.kind ? D.dug : D.done
    const stand = roadStand(D, s)
    const f = bot.state.me.pos; const fy = Math.floor(f.y - bot.EYE_HEIGHT + 0.05)
    // within a block of the middle of the work spot, at its height: close enough to reach the whole slice (live: the
    // server kept putting us back 0.8 short of the middle, and the bot walked there again and again for minutes)
    const atStand = fy === stand.y && bot.dist2d(f, { x: stand.x + 0.5, z: stand.z + 0.5 }) < 1.0
    // supplies (checked where we stand between slices, and after coming back)
    const need = roadNeeds()
    if (need.length) { if (!R.toldNeed) { R.toldNeed = true; roadSay(`${bot.withI(need.map(n => NEED_KO[n]).join(', '))} 모자라서 보급하러 가요`) } return roadResupply(R, D) }
    R.toldNeed = false
    // walked over to some ancient debris we couldn't reach from the work spot: dig it from here before going back
    if (!atStand) {
      const dn = debrisInSight(D, s)
      if (dn && !dn.standAt && goodPick()) {
        const L = D.kind && lavaBehind(dn, c => bot.inLeg(D, c))
        if (L?.wet && L.fill && (bot.placeableSlot() || toHotbar(fill()))) { roadBusy(R, 'seal'); return sealCell(R, D, L.fill, () => setTimeout(() => roadFree(R), 100)) }
        roadBusy(R, 'debris')
        return bot.digBlock(dn, r => { if (r === 'ok') { D.stats.debris = (D.stats.debris || 0) + 1; bot.saveData() } setTimeout(() => roadFree(R), 600) })
      }
    }
    if (!atStand) {
      // fell below the road: say so (the walk back pillars up / digs its own way)
      if (fy < floorAt(D, s - 1) - 1 && !R.fellSaid && !(D.kind && bot.aboveMine())) { R.fellSaid = true; roadSay(`${D.kind ? '굴' : '도로'} 아래로 떨어졌어요 (${bot.fmt(bot.toFeet(f))}). 블록을 쌓고 올라갈게요`) }
      roadBusy(R, 'travel')
      if (D.kind && bot.mineEntry(r => { // (above ground: on foot to where our stairs start)
        if (bot.state.road !== R) return
        roadFree(R)
        if (r === 'arrived') { R.entryFails = 0; return }
        if ((R.entryFails = (R.entryFails || 0) + 1) >= 3) { roadSay(`계단 입구 (${D.start.x}, ${D.start.y}, ${D.start.z})까지 걸어갈 길이 없어서 멈췄어요`); stopRoad(false) }
      })) return
      // outside the finished part of the road: get to its entrance first (the walls are never dug through), then
      // walk in along it
      const inRoad = (() => {
        const a = D.axis === 'x' ? (Math.floor(f.x) - D.sx) * D.dir : (Math.floor(f.z) - D.sz) * D.dir
        const l = D.axis === 'x' ? Math.floor(f.z) - D.lat : Math.floor(f.x) - D.lat
        return a >= -1 && a <= s && Math.abs(l) <= 3 && Math.abs(fy - D.y) <= 1 // (the slice being worked on too)
      })()
      const target = !D.kind && s > 0 && !inRoad && !R.triedDirect ? roadStand(D, 0) : stand
      if (target !== stand) bot.log('info', `[${workName()}] 도로 입구 (${target.x}, ${target.y}, ${target.z}) 로 먼저 가요`)
      return digWalkTo(target, r => {
        if (bot.state.road !== R) return
        if (target !== stand) { roadFree(R); if (r !== 'ok') R.triedDirect = true; return } // at the entrance: next tick walks in
        R.triedDirect = false
        roadFree(R)
        if (r === 'ok') { R.fellSaid = false; R.walkFails = 0; R.walkedRound = false; return }
        R.walkFails = (R.walkFails || 0) + 1
        bot.log('warn', `[${workName()}] 작업 자리 (${stand.x}, ${stand.y}, ${stand.z}) 로 못 갔어요: ${r}`)
        // the mine: shut in by something built (live: the portal it came through stood inside an old nether road): out on
        // foot, along that road if there is one, then on from the nearest place it got to
        if (D.kind && !R.walkedRound) {
          R.walkedRound = true; roadBusy(R, 'travel')
          roadSay('부수면 안 되는 블록으로 막혀 있어서 걸어서 돌아가 볼게요')
          return bot.startGoto({ x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 }, { silent: true, task: true, yTol: 3, timeoutSec: 300, onDone: () => { if (bot.state.road === R) roadFree(R) } })
        }
        if (R.walkFails >= 3) { roadSay(`작업 자리로 돌아가지 못해서 멈췄어요 (${r}). ${workCmd()} 로 다시 시작해요`); stopRoad(false) }
      })
    }
    // junk out (facing back the way we came, so we don't walk over it again)
    const junk = junkSlots()
    // (only when the inventory is full — 2 free slots or fewer; asked for. Ancient debris is never junk)
    if (junk.length && !(R.dropPauseUntil > now) && bot.state.inventory.slice(0, 36).filter(x => !x).length <= 2) {
      // picked-up stacks have guessed ids until the server resends the inventory (dropping them was refused live)
      if (!R.invAskedAt || now - R.invAskedAt > 20000) { R.invAskedAt = now; bot.askInventory(); roadBusy(R, 'drop'); return setTimeout(() => roadFree(R), 1500) }
      // dropped at our feet it was picked straight back up, and fell into the floor hole we were about to fill (the
      // block was then refused there): drop it 3 blocks back in the finished road and walk away before it can be
      // picked up again
      if (s < 4 && !(D.kind && D.back)) { R.dropPauseUntil = now + 120000 } else {
        roadBusy(R, 'drop')
        // (the mine's 5 wide tunnel: against its wall, we come by here on the way home)
        const aside = l => { const c = roadCell(D, s - 4, l, D.y); return AIRISH.test(nameAt(c) || '') && !!bot.blockInfo(c.x, c.y - 1, c.z)?.solid }
        const side = D.kind && !D.slope && s >= 4 ? [1, -1].find(l => aside(l) && aside(2 * l)) || 0 : 0
        const back = side ? roadCell(D, s - 4, side, D.y) : roadStand(D, s - 3)
        return backTo(D, back, r => {
          if (bot.state.road !== R) return
          if (r !== 'arrived') { R.dropPauseUntil = Date.now() + 60000; return roadFree(R) }
          bot.state.me.yaw = side ? bot.yawTo(back, roadCell(D, s - 4, 2 * side, D.y)) : (D.axis === 'x' ? (D.dir > 0 ? 90 : -90) : (D.dir > 0 ? 180 : 0)); bot.state.me.pitch = 0; bot.state.faceUntil = Date.now() + 3000
          const list = junkSlots()
          // with our inventory screen open (moves in our own inventory needed it)
          if (bot.state.invScreen == null) bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false })
          setTimeout(() => bot.dropSlots(list, junkKo(), msg => {
            bot.log('info', `[${workName()}] ${msg}`)
            bot.closeInvScreen()
            if (/못|실패/.test(msg)) R.dropPauseUntil = Date.now() + 60000
            bot.walkOnto(stand, () => roadFree(R)) // back to work at once, away from what we dropped
          }), 300)
        })
      }
    }
    if (!junk.length && freeSlots() <= 2 && extraSlots().length && !R.chestFull) { // only what's gathered left to put away: into the chests
      if (!workChests().length) { R.chestFull = true; return }
      R.bagFull = true; roadSay('가방이 꽉 차서 모은 것을 상자에 넣고 올게요'); return roadResupply(R, D)
    }
    // cobblestone at hand before anything is opened up: lava is only shut with that (live: a stack of netherrack that
    // grew with every block we dug was refused, 3s each time, and the bot stood in the lava down to 3 health)
    if (D.kind && cobbleCount() && !toHotbar(fill())) return
    const a = D.kind ? bot.mineNext(D, s) : roadNext(D, s, phase === 'line' && s >= D.len)
    if (!a) { // slice finished: step onto it
      roadBusy(R, 'advance')
      const to = roadStand(D, s + 1)
      if (D.kind) return bot.walkOnto(to, r => { if (bot.state.road !== R) return; roadFree(R); if (r !== 'arrived') return; D.done = s + 1; D.y += D.slope || 0; D.stats.slices = (D.stats.slices || 0) + 1; bot.saveData() })
      if (phase === 'dig' && s + 1 >= D.len) { D.dug = D.len; bot.saveData(); return roadFree(R) } // dug to the end: back to the start next
      return bot.walkOnto(to, r => {
        if (bot.state.road !== R) return
        roadFree(R)
        if (r !== 'arrived') return
        if (phase === 'dig') {
          D.dug = s + 1; bot.saveData()
          if (D.dug % 16 === 0) roadSay(`굴 ${D.dug}/${D.len}블록 (${Math.round(D.dug / D.len * 100)}%) 팠어요`)
        } else {
          D.done = s + 1; D.stats.slices = (D.stats.slices || 0) + 1; bot.saveData()
          if (D.done % 16 === 0) roadSay(`벽 ${D.done}/${D.len}블록 (${Math.round(D.done / D.len * 100)}%) 만들었어요. 조약돌 ${cobbleCount()}개 남음`)
        }
      })
    }
    R.lastAction = a
    if (a.type === 'stuck') { roadSay(`${a.why}. 멈췄어요`); return stopRoad(false) }
    if (a.type === 'blocked') { // (the mine: something built, or no way on) this lane ends here
      roadSay(`${a.why} 있어서 ${D.slope ? '계단을 더 못 만들고 멈춰요. 다른 자리나 방향으로 다시 시켜 주세요' : D.turn ? '옆으로 못 가고 멈춰요' : '이 줄은 여기까지만 파요'}`)
      if (D.turn || D.slope) return stopRoad(false)
      D.len = D.done; return bot.saveData()
    }
    if (a.type === 'unknown') { roadBusy(R, 'wait'); return setTimeout(() => roadFree(R), 1000) } // terrain not here yet
    if (a.type === 'seal') { // (any block we hold does for lava; cobblestone when there's no other)
      if (!bot.placeableSlot() && !cobbleCount()) { if (stoneFromWall(R)) return; R.wantFill = true; return roadResupply(R, D) } // (nothing at all to shut it with. Live, 2026-12-31: it stood there without a word)
      if (!bot.placeableSlot() && !toHotbar(fill())) return
      roadBusy(R, 'seal')
      return sealCell(R, D, a.cell, () => setTimeout(() => roadFree(R), 100))
    }
    if (a.type === 'debris') {
      const key = `${a.cell.x},${a.cell.y},${a.cell.z}`
      if (!R.debrisSaid?.has(key)) { R.debrisSaid = R.debrisSaid || new Set(); R.debrisSaid.add(key); roadSay(`${bot.withEul(oreKo())} 찾았어요! (${key.replace(/,/g, ', ')}) 캐서 가져갈게요`) }
      roadBusy(R, 'debris')
      if (a.cell.standAt) { // walk to where we reach it first (the next tick digs it, then we go back to work)
        const st = a.cell.standAt
        const k = oreWalk(a.cell, st); R.oreWalks = R.oreWalks || new Map(); R.oreWalks.set(k, (R.oreWalks.get(k) || 0) + 1) // (three times to no avail: not there again)
        bot.log('info', `[${workName()}] ${bot.withI(oreKo())} 손에 안 닿아서 (${st.x}, ${st.y}, ${st.z}) 로 가서 캐요`)
        return bot.walkOnto({ x: st.x, y: st.y, z: st.z }, () => setTimeout(() => roadFree(R), 200))
      }
      return bot.digBlock(a.cell, r => {
        if (r === 'ok' && D.kind) { R.holes = [...(R.holes || []), { ...a.cell, at: Date.now() }].slice(-20); if (lavaToSeal(D, s)) { roadFree(R); return setImmediate(roadTick) } } // (lava behind it: at once)
        if (r === 'ok') { D.stats.debris = (D.stats.debris || 0) + 1; bot.saveData() } else bot.log('warn', `[${workName()}] ${oreKo()} 캐기 실패: ${r}`)
        setTimeout(() => roadFree(R), 600) // let the drop appear
      })
    }
    if (a.type === 'dig') {
      // only with a diamond-or-better pickaxe in the inventory (asked for): none → fetch one first, never by hand
      if (!goodPick()) return roadResupply(R, D)
      const key = `${a.cell.x},${a.cell.y},${a.cell.z}`
      R.digTries = R.digKey === key ? (R.digTries || 0) + 1 : 1; R.digKey = key
      if (R.digTries > 40) { roadSay(`(${key.replace(/,/g, ', ')}) 블록이 계속 다시 생겨서(자갈?) 멈췄어요`); return stopRoad(false) }
      roadBusy(R, 'dig')
      return bot.digBlock(a.cell, r => {
        if (r !== 'ok' && r !== '비어 있어요') bot.log('warn', `[${workName()}] 캐기 실패 (${key}): ${r}`)
        if (r !== 'ok' && /캘 수 없어요/.test(r)) { roadSay(`길에 캘 수 없는 블록(${nameAt(a.cell)})이 있어서 멈췄어요: (${key.replace(/,/g, ', ')})`); return stopRoad(false) }
        if (r === 'refused' && D.kind) { R.refused = R.refused || new Map(); R.refused.set(key, (R.refused.get(key) || 0) + 1); if (R.refused.get(key) >= 3) (R.skipDig = R.skipDig || new Set()).add(key) }
        // next block right away (not on the next road tick); falling blocks get a moment to land
        if (/gravel|sand/.test(nameAt(a.cell) || '')) return setTimeout(() => roadFree(R), 400)
        roadFree(R); setImmediate(roadTick)
      })
    }
    if (a.type === 'collect') {
      R.gaveUp = R.gaveUp || new Map()
      roadBusy(R, 'collect')
      const it = a.item
      const missed = () => {
        const n = (R.collectTries?.get(it.id) || 0) + 1
        R.collectTries = R.collectTries || new Map(); R.collectTries.set(it.id, n)
        if (n >= 5) { R.gaveUp.set(it.id, true); roadSay(`${bot.withEul(oreKo())} 캤는데 주울 수 없는 곳에 떨어졌어요 (${bot.fmt(it.pos)})`) }
      }
      // dig c to get at it, what holds lava or water (`over`: the cell it would fall through to) only once that is shut
      const digFor = (c, over = c) => {
        const ours = q => !!D.kind && bot.inLeg(D, q); const L = lavaBehind(c, ours) || (over !== c && lavaBehind(over, ours))
        const k = `work ${it.id}`; R.collectTries = R.collectTries || new Map(); R.collectTries.set(k, (R.collectTries.get(k) || 0) + 1) // (never for ever: 40 blocks an ore)
        if (R.collectTries.get(k) > 40 || (L && (!L.fill || (!bot.placeableSlot() && !cobbleCount())))) { missed(); return setTimeout(() => roadFree(R), 1000) }
        if (L) { if (!bot.placeableSlot() && !toHotbar(fill())) return setTimeout(() => roadFree(R), 300); roadBusy(R, 'seal'); return sealCell(R, D, L.fill, () => setTimeout(() => roadFree(R), 100)) }
        return bot.digBlock(c, r => { if (r === 'ok') { if (D.kind) R.holes = [...(R.holes || []), { ...c, at: Date.now() }].slice(-20) } else missed(); setTimeout(() => roadFree(R), 1200) })
      }
      // lying in a hole above our reach (a wall's debris high up): dig what's under it so it drops down to us
      // (live: one stayed 2 above the floor in its hole and was given up) — only natural blocks outside the road
      if (it.pos.y > D.y + 1.3) {
        const below = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.05) - 1, z: Math.floor(it.pos.z) }
        const n = nameAt(below)
        if (n && !AIRISH.test(n) && (D.kind || n !== 'cobblestone') && (D.kind ? bot.mayMine(below) : bot.NATURAL.test(n) || ROAD_JUNK.test(n)) && reach(below) <= 5.3) {
          bot.log('info', `[${workName()}] ${bot.withI(oreKo())} 높은 곳에 있어서 아래 ${bot.withEul(bot.itemLabel(n))} 파서 떨어뜨려요`)
          const low = { ...below }; while (below.y - low.y < 8 && AIRISH.test(nameAt({ ...low, y: low.y - 1 }) || '')) low.y-- // (live, 2027-01-02: 12 diamonds fell into the lava under it)
          return digFor(below, low.y < below.y ? low : below)
        }
      }
      // down at our height, but inside the wall: a way in to it, 2 high
      const shutIn = D.kind && inWall(D, it.pos)
      if (shutIn) { bot.log('info', `[${workName()}] ${bot.withI(oreKo())} 벽 안에 있어서 (${shutIn.x}, ${shutIn.y}, ${shutIn.z}) 를 파고 주워요`); return digFor(shutIn) }
      bot.log('info', `[${workName()}] ${oreKo()} 주우러 가요 (${bot.fmt(it.pos)})`)
      return bot.startGoto({ x: it.pos.x, y: Math.round(it.pos.y), z: it.pos.z }, {
        silent: true, task: true, yTol: 2, timeoutSec: 15,
        onDone: () => setTimeout(function look (tried) {
          if (bot.state.road !== R) return
          // in the hole an ore of the floor left: out of reach from its edge, so down into it (live: a diamond given up one
          // block below the floor); the way back up is the same as after any fall
          const hole = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.2), z: Math.floor(it.pos.z) }
          if (!tried && D.kind && bot.state.droppedItems.has(it.id) && hole.y < D.y && hole.y >= D.y - 3 && bot.blockInfo(hole.x, hole.y - 1, hole.z)?.solid &&
            Array.from({ length: D.y - hole.y }, (_, i) => nameAt({ ...hole, y: hole.y + i })).every(n => n && AIRISH.test(n))) { R.fellSaid = true; return bot.walkOnto(hole, () => setTimeout(look, 800, true)) } // (not a fall to tell of)
          if (bot.state.droppedItems.has(it.id)) missed() // (picked up: announced where the pickup is seen)
          roadFree(R)
        }, 800)
      })
    }
    if (a.type === 'place') {
      if (!cobbleCount()) { if (stoneFromWall(R)) return; R.wantFill = true; return roadResupply(R, D) } // (the diamond mine digs its own stone, but none yet)
      if (!toHotbar(fill())) return
      roadBusy(R, 'place')
      const key = `${a.cell.x},${a.cell.y},${a.cell.z}`
      R.placeTries = R.placeKey === key ? (R.placeTries || 0) + 1 : 1; R.placeKey = key
      if (R.placeTries > 6) { roadSay(`(${key.replace(/,/g, ', ')}) 에 ${bot.withEul(fillKo())} 못 놓아서 멈췄어요`); return stopRoad(false) }
      return bot.placeAt(a.cell, r => {
        if (r === 'ok' && D.kind) notePlaced(a.cell)
        if (r === 'ok') { R.wallDigs = 0; D.stats.cobble = (D.stats.cobble || 0) + 1; R.lastPlaceAt = Date.now() } else bot.log('warn', `[${workName()}] ${fillKo()} 놓기 실패 (${key}): ${r}`)
        setTimeout(() => roadFree(R), 80)
      }, { block: fill() })
    }
  }
  // the road as a Brain job running alongside (docs/statemachine-plan.md, step 5): it starts itself whenever this
  // world's road is active (roadTick), and keeps ticking under the jobs it starts — the supply chest, the portal,
  // getting our things back — so the lava guard and the stall checks never stop. !stop / a new order pauses it.
  class RoadJob extends Job {
    constructor () {
      super('지옥 도로', { everyTicks: 5, offset: 4 }) // (the old roadTick's cadence)
      this.order = 1
      this.tags = new Set(['work'])
    }

    get name () { return workName() } // (in the log's job path: the mine or the road)
    set name (v) {}

    on () { return bot.roadHereActive() }
    tick () { roadTick() }
    // a job the road started ended: its supply trip, or a trip to another dimension (roadTrip)
    resume (ctx, child) {
      const R = bot.state.road
      if (child.job instanceof SupplyJob) { // (it reports and frees the road itself when it gets to the end)
        if (child.result !== 'done' && R && R === child.job.R && R.why === 'supply') roadFree(R) // stopped half way: try again
        return
      }
      const t = this.trip
      if (!(child.job instanceof bot.TravelJob) || !t) return
      this.trip = null
      if (child.result === 'cancelled') { if (t.kind !== 'home' && R === t.R && R.why === 'travel') roadFree(R); return }
      roadTripDone(t.R, t.kind, child.result === 'done' ? 'ok' : child.why || child.result, t)
    }
    cancel () { if (bot.state.road) { bot.log('info', `${workName()} 작업 멈춤`); stopRoad(true) } }
    text () { const D = workData(); const R = bot.state.road; return `${D.kind ? workProgress(D) : `지옥 도로 ${D.done}/${D.len}블록`} (${fillKo()} ${cobbleCount()}개${!D.kind && D.stats?.debrisPicked ? `, 고대의 잔해 ${D.stats.debrisPicked}개` : ''}${R?.waitUntil > Date.now() ? ', 보급 기다리는 중' : R?.why === 'supply' ? ', 보급 중' : R?.retreat ? ', 물러나서 회복 중' : D.home ? ', 돌아가는 중' : ''})` }
  }
  const roadJob = bot.brain.alongside(new RoadJob(), { after: true })
  function startRoadRuntime () {
    bot.state.road = { busy: false, startedAt: Date.now() }
    const D = workData()
    bot.log('info', `[${workName()}] 작업 시작/계속: ${isArea(D) ? workProgress(D) : `${D.done}/${D.len}블록`}`)
  }
  function stopRoad (byUser) {
    if (bot.state.pf) bot.state.pf.maxDrop = undefined
    const D = workData(); const name = workName(); const cmd = workCmd() // (stopped, the mine isn't what we work on any more)
    if (D) { D.active = false; bot.saveData() }
    const R = bot.state.road
    bot.state.road = null
    if (R) { bot.state.dig = null; bot.state.place = null; bot.state.stepIn = null; if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } }
    if (!byUser && D) { const msg = `작업을 멈췄어요 (${workProgress(D)}). ${cmd} 로 이어서 할 수 있어요`; bot.log('info', `[${name}] ${msg}`); bot.notify(`${name}: ${msg}`) }
  }
  function finishRoad (R, D) {
    bot.state.road = null
    if (bot.state.pf) bot.state.pf.maxDrop = undefined
    D.active = false; D.finishedAt = Date.now(); bot.saveData()
    const mins = Math.round((Date.now() - D.startedAt) / 60000)
    const a = roadCell(D, 0, 0, D.y); const b = roadCell(D, D.len - 1, 0, D.y)
    const st = D.stats || {}
    bot.say(`지옥 도로 완성! (${a.x}, ${a.y}, ${a.z}) → (${b.x}, ${b.y}, ${b.z}) ${D.len}블록, ${mins}분 걸렸어요. 조약돌 ${st.cobble || 0}개 사용, 고대의 잔해 ${st.debrisPicked || 0}개 주움${st.lava ? `, 용암 ${st.lava}번 막음` : ''}${st.deaths ? `, ${st.deaths}번 죽음` : ''}`)
  }
  // !road x1 y z1 x2 z2 [over]
  function setupRoad (args, reply) {
    const over = args.some(a => /^(over|overworld|오버월드)$/i.test(a))
    const nums = args.filter(a => Number.isFinite(Number(a))).map(Number)
    if (nums.length !== 5) return reply(`사용법: ${bot.PREFIX}road <x1> <y> <z1> <x2> <z2> (지옥 좌표, y는 걸을 바닥 높이. 오버월드 좌표면 끝에 over)`)
    let [x1, y, z1, x2, z2] = nums
    if (over) { x1 = Math.floor(x1 / 8); z1 = Math.floor(z1 / 8); x2 = Math.floor(x2 / 8); z2 = Math.floor(z2 / 8) }
    x1 = Math.floor(x1); z1 = Math.floor(z1); x2 = Math.floor(x2); z2 = Math.floor(z2); y = Math.floor(y)
    if (y - 2 < 5 || y + 5 > 122) return reply('높이가 지옥 기반암에 너무 가까워요 (y 7~117 사이로 해주세요)')
    const axis = Math.abs(x2 - x1) >= Math.abs(z2 - z1) ? 'x' : 'z'
    const len = Math.abs(axis === 'x' ? x2 - x1 : z2 - z1) + 1
    if (len < 2) return reply('시작점과 끝점이 너무 가까워요')
    if (len > 4000) return reply('한 번에 4000블록까지만 할 수 있어요')
    const off = axis === 'x' ? z2 - z1 : x2 - x1
    bot.cancelTasks()
    pauseWork()
    bot.data.road = { worldKey: bot.shared.worldKey, axis, dir: Math.sign(axis === 'x' ? x2 - x1 : z2 - z1), sx: x1, sz: z1, lat: axis === 'x' ? z1 : x1, y, len, done: 0, active: true, startedAt: Date.now(), stats: {} }
    bot.saveData()
    const end = roadCell(bot.data.road, len - 1, 0, y)
    reply(`지옥 도로를 팔게요: (${x1}, ${y}, ${z1}) → (${end.x}, ${y}, ${end.z}), ${len}블록, ${axis === 'x' ? 'x' : 'z'}축 일직선${off ? ` (끝점이 일직선에서 ${Math.abs(off)}블록 벗어나서 시작점에 맞췄어요)` : ''}. 안쪽 5×4, 벽은 모두 조약돌이에요`)
    if (!bot.jobChests('road').length) reply(`보급 상자가 아직 없어요: ${bot.PREFIX}road chest <상자 이름> [이름...] (조약돌·곡괭이·음식을 꺼내 와요)`)
  }
  function roadStatus () {
    const D = bot.data.road
    if (!D || !roadHere()) return '지옥 도로 작업이 없어요'
    const a = roadCell(D, 0, 0, D.y); const b = roadCell(D, D.len - 1, 0, D.y)
    const R = bot.state.road
    const st = D.stats || {}
    return `지옥 도로 (${a.x}, ${a.y}, ${a.z}) → (${b.x}, ${b.y}, ${b.z}): 굴 ${D.dug ?? D.done}/${D.len}, 벽 ${D.done}/${D.len}블록 ${D.finishedAt ? '완성' : D.active ? (R?.waitUntil > Date.now() ? '(보급 기다리는 중)' : '(작업 중)') : '(멈춤)'} / 조약돌 ${cobbleCount()}개, 고대의 잔해 ${st.debrisPicked || 0}개 / 보급 상자: ${(bot.data.roadChests || []).join(', ') || '없음'}`
  }

  if (process.env.BOT_TEST) global.__botRoad = { wayOutOfLava }

  return { bodyCells, fill, foodTake, freeSlots, goodPick, isLavaSource, pauseWork, roadResupply, roadTick, standable, toHotbar, workCmd, workProgress, cobbleCount, debrisInSight, debrisItemNear, digWalkTo, hurtFloor, inRoad, isJunk, isOreItem, lavaBehind, lavaToSeal, noteTrail, saveTrail, placeable, reach, roadBusy, roadCell, roadFree, roadHere, roadNeeds, roadSay, roadStatus, roadTrip, setupRoad, stopRoad, storeGathered, trailRoute, workData, workDim, workHere, workName }
}
