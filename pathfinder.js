// A* pathfinding over the blocks world.js knows about.
//
// A "node" is a spot the bot can stand: a column (x, z) and the height of the floor under its feet (F).
// Standing needs something solid underneath (or a low block like a slab/bed in the feet cell) and 1.8 blocks of
// free space above F. Moves go to the 8 neighbouring columns: walking up small steps (<= 0.6, Bedrock auto-steps),
// jumping up to 1.25 (needs headroom), dropping up to 3. Diagonals only when both sides are clear (no corner cutting).
// Lava, fire, cactus, berry bushes, powder snow, cobwebs etc. are never entered; fences/walls (1.5 tall) are
// never climbed. Water is swum through at the surface when `swim` is on (slower, so it costs more), else avoided. Chunks we don't have count as blocked; if the goal can't be reached we return the path to the
// closest spot found ("partial"), and the caller plans again from there.

const AVOID = new Set([
  'water', 'flowing_water', 'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma', 'cactus', 'sweet_berry_bush',
  'powder_snow', 'campfire', 'soul_campfire', 'wither_rose', 'web', 'cobweb', 'pointed_dripstone', 'bubble_column',
  'end_portal', 'portal', 'end_gateway'
])

const WATER = new Set(['water', 'flowing_water'])
const SWIM_COST = 2.5 // swimming is about half walking speed, and we'd rather keep dry
const HIGH_EXIT_COST = 25 // swim up to 10 more blocks to find a low bank rather than try a high one
// natural ground: a column with this somewhere over our head means we're under the ground (a cave), not under a
// tree or a roof. Logs, leaves and building blocks don't count
const GROUND = /^(stone|deepslate|tuff|andesite|diorite|granite|calcite|dripstone_block|smooth_basalt|dirt|coarse_dirt|rooted_dirt|dirt_with_roots|grass_block|podzol|mycelium|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|moss_block|bedrock|netherrack|\w+_ore|\w*terracotta|amethyst_block|budding_amethyst|packed_ice|blue_ice|snow_block|powder_snow)$/
const CAVE_SCAN = 80 // how far up we look for ground over a spot
const CAVE_ROOF = 3 // this many ground blocks over us: a cave (a stone lintel over a door or a thin overhang isn't)
const CAVE_COST = 2 // already in a cave: moving through it costs more per block, so we head for the way out
const LEAF_COST = 3 // per leaf block we'd break to get through (a moment's digging, and we'd rather walk round)
const EDGE_COST = 3 // standing next to a drop deeper than we'd ever jump down: one slip and we're in a pit
const EDGE_DEPTH = 3 // a drop this deep (or more) next to a node counts as a cliff edge (3: deeper than we can climb out of)
const DROP_GAIN = 8 // a partial path ends past a drop we can't climb back up only when that gets us this much closer
const SHUT_AFTER = 3000 // nodes searched without finding the goal: time to look whether it can be reached at all
const SHUT_NODES = 5000 // … and when it can't, this many more to find the best spot near it
const SHUT_AREA = 400 // a goal with more room than this around it counts as open
const SWIM_LIFT = 0.6 // floating at the surface: feet this far above the bottom of the top water cell

const WALL = { collide: true, top: 1, tall: false, bad: false }
const OPEN = { collide: false, top: 0, tall: false, bad: false }

class MinHeap {
  constructor () { this.a = [] }
  get size () { return this.a.length }
  push (n) {
    const a = this.a; a.push(n)
    let i = a.length - 1
    while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= a[i].f) break; [a[p], a[i]] = [a[i], a[p]]; i = p }
  }
  pop () {
    const a = this.a; const top = a[0]; const last = a.pop()
    if (a.length) {
      a[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1; const r = l + 1; let m = i
        if (l < a.length && a[l].f < a[m].f) m = l
        if (r < a.length && a[r].f < a[m].f) m = r
        if (m === i) break
        ;[a[m], a[i]] = [a[i], a[m]]; i = m
      }
    }
    return top
  }
}

// climbable blocks: you can go up and down inside them
const CLIMB = new Set(['ladder', 'vine', 'weeping_vines', 'twisting_vines', 'cave_vines', 'cave_vines_body_with_berries', 'cave_vines_head_with_berries'])
// which way to push to climb a ladder (toward the wall it hangs on), by facing_direction
const LADDER_PUSH = { 2: [0, 1], 3: [0, -1], 4: [1, 0], 5: [-1, 0] }
// trapdoors the bot can open by hand (used as hatches over/under ladders)
const isHatch = name => /trapdoor$/.test(name) && !/iron/.test(name)
// doors the bot can open by hand (not iron doors; trapdoors are handled as hatches)
const isOpenable = name => (/_door$/.test(name) && name !== 'iron_door' && !/trapdoor$/.test(name)) || /fence_gate$/.test(name)

class Pathfinder {
  constructor (world, { openDoors = true, swim = true } = {}) {
    this.world = world
    this.openDoors = openDoors
    this.swim = swim // can be switched at any time
    // climbing out of water onto a bank higher than ~1 block above the water: allowed (at a high cost) until the
    // bot has failed at it once; then the bot switches this off for a while
    this.highWaterExit = true
    this.breakLeaves = false // leaves in the way count as passable: the bot breaks them as it goes
    this.locked = new Map() // "x,y,z" -> until (ms): doors that wouldn't open, treated as walls until then
    this.avoid = new Map() // "x,y,z" node -> until (ms): spots the bot got stuck trying to reach; not used until then
    this.infoCache = new Map() // stateId -> { collide, top, tall, bad, door }
    this.caveCache = new Map() // "x,z" -> { from, ground, at }: lowest y scanned from, and the first ground y found (or null)
  }

  // what a block state means for walking
  stateInfo (sid) {
    let info = this.infoCache.get(sid)
    if (info) return info
    const reg = this.world.registry
    const block = reg.blocksByStateId[sid]
    const name = block?.name || 'air'
    const shapes = reg.blockCollisionShapes
    let ids = shapes.blocks[name]
    let boxes = []
    if (ids !== undefined && block) {
      const id = Array.isArray(ids) ? ids[sid - block.minStateId] ?? ids[0] : ids
      boxes = shapes.shapes[id] || []
    } else if (block && !/air/.test(name)) {
      boxes = [[0, 0, 0, 1, 1, 1]] // unknown shape: assume a full block
    }
    // doors and trapdoors are thin panels at the edge of their cell: open → you can walk through
    if (/(_door$|^wooden_door$|trapdoor$)/.test(name)) {
      const open = reg.blockStates[sid]?.states?.open_bit?.value
      if (open === 1 || open === true) boxes = []
    }
    // ladders/vines: the body can be inside them; climbing is handled by the vertical moves in find()
    if (CLIMB.has(name)) {
      const facing = reg.blockStates[sid]?.states?.facing_direction?.value
      info = { collide: false, top: 0, tall: false, bad: false, climb: true, push: LADDER_PUSH[facing] || null }
      this.infoCache.set(sid, info)
      return info
    }
    // a closed trapdoor stays solid (you can stand on it), but marked as a hatch we can open to climb through
    if (isHatch(name) && boxes.length) {
      const top = boxes.reduce((m, b) => Math.max(m, b[4]), 0)
      info = { collide: true, top, tall: false, bad: false, hatch: true }
      this.infoCache.set(sid, info)
      return info
    }
    // a closed door/gate we can open: walkable (the bot opens it on the way), marked so it costs a bit more
    if (this.openDoors && isOpenable(name) && boxes.length) {
      info = { collide: false, top: 0, tall: false, bad: false, door: true }
      this.infoCache.set(sid, info)
      return info
    }
    const top = boxes.reduce((m, b) => Math.max(m, b[4]), 0)
    info = { collide: boxes.length > 0, boxes, portal: name === 'portal' || name === 'end_portal', top, tall: top > 1.05, bad: AVOID.has(name) || /_campfire$/.test(name), water: WATER.has(name), leaves: /leaves\d?$/.test(name) }
    this.infoCache.set(sid, info)
    return info
  }

  cell (x, y, z) {
    const sid = this.world.stateIdAt(x, y, z)
    if (sid === null) return null // chunk not loaded
    const info = this.stateInfo(sid)
    if (info.door) {
      // a door is 2 blocks, and Bedrock keeps open_bit on the LOWER half only: judge the upper half by the lower one
      const st = this.world.registry.blockStates[sid]?.states
      const upper = !!st?.upper_block_bit?.value
      if (this.locked.get(`${x},${upper ? y - 1 : y},${z}`) > Date.now()) return WALL
      if (upper) {
        const lsid = this.world.stateIdAt(x, y - 1, z)
        if (lsid !== null && this.world.registry.blockStates[lsid]?.states?.open_bit?.value) return OPEN
      }
    }
    if (!info.bad && !info.collide) { // waterlogged (water in layer 1) counts as water
      const s1 = this.world.stateIdAt(x, y, z, 1)
      if (s1 !== null && s1 !== this.world.airState && this.stateInfo(s1).bad) return this.stateInfo(s1)
    }
    return info
  }

  // a spot under the ground (CAVE_ROOF+ natural ground blocks over our head): a cave. Unloaded terrain above: not a cave
  underground (x, F, z) {
    const y0 = Math.floor(F + 0.01) + 2
    const k = `${x},${z}`; const now = Date.now()
    let c = this.caveCache.get(k)
    if (!c || now - c.at > 60000 || y0 < c.from || (c.ground == null && y0 > c.from)) {
      let ground = null; let n = 0
      const reg = this.world.registry
      for (let y = y0; y < y0 + CAVE_SCAN; y++) {
        const sid = this.world.stateIdAt(x, y, z)
        if (sid === null) break
        const name = reg.blocksByStateId[sid]?.name
        if (name && GROUND.test(name) && ++n >= CAVE_ROOF) { ground = y; break }
      }
      c = { from: y0, ground, at: now }
      if (this.caveCache.size > 200000) this.caveCache.clear()
      this.caveCache.set(k, c)
    }
    return c.ground != null && c.ground >= y0
  }

  // the body can be in this cell: nothing solid (or only leaves, when we break those)
  passable (h) { return !!h && !h.bad && (!h.collide || (this.breakLeaves && !!h.leaves)) }
  // leaf blocks in column x,z from y0 to y1 that we'd have to break (only when breakLeaves)
  leafCells (x, y0, y1, z) {
    const out = []
    if (!this.breakLeaves) return out
    for (let y = y0; y <= y1; y++) if (this.cell(x, y, z)?.leaves) out.push({ x, y, z })
    return out
  }

  // floor height if a bot can stand with its feet in cell (x, y, z), else null
  floorAt (x, y, z) {
    let c = this.cell(x, y, z)
    if (c?.leaves && this.breakLeaves) c = OPEN // leaves where our feet go: broken on the way
    if (c?.water && this.swim) return this.waterFloor(x, y, z)
    if (!c || c.bad) return null
    let F
    if (c.collide) {
      if (c.tall || c.top > 0.6) return null
      F = y + c.top // low block in the feet cell (slab, bed, carpet ...)
    } else {
      const b = this.cell(x, y - 1, z)
      if (b && b.collide && !b.bad && !b.tall && b.top >= 0.6) F = y - 1 + b.top
      else if (c.climb || (b && b.climb)) F = y // holding on to a ladder (or standing in the hole at its top)
      else return null
    }
    // 1.8 blocks of room above the floor, starting at the feet cell (a floor like dirt path / farmland / soul sand
    // is a bit lower than a full block, so F sits inside the block below; that block is the floor, not an obstacle)
    for (let cy = y; cy <= Math.floor(F + 1.79); cy++) {
      if (cy === y && c.collide) continue
      if (!this.passable(this.cell(x, cy, z))) return null
    }
    return F
  }

  // standing in water: on the bottom when it's shallow, else floating at the surface (top water cell, air above)
  waterFloor (x, y, z) {
    const b = this.cell(x, y - 1, z)
    let F
    if (b && b.collide && !b.water && b.top >= 0.6 && !b.tall) F = y - 1 + b.top // wading
    else F = y + SWIM_LIFT
    for (let cy = y + 1; cy <= Math.floor(F + 1.79); cy++) { // head above water, nothing solid
      const h = this.cell(x, cy, z)
      if (!h || h.collide || h.bad) return null
    }
    if (F === y + SWIM_LIFT) { const h = this.cell(x, y + 1, z); if (!h || h.water) return null }
    return F
  }

  isWater (x, y, z) { return !!this.cell(x, y, z)?.water }

  clear (x, y0, y1, z) { // every cell in [y0, y1] free of collision and hazards
    for (let y = y0; y <= y1; y++) if (!this.passable(this.cell(x, y, z))) return false
    return true
  }

  // best floor in a neighbouring column reachable from floor F1, or null
  stepTo (x, z, y1, F1, nx, nz) {
    const fromWater = this.swim && this.isWater(x, y1, z)
    for (const dy of fromWater ? [0, 1, 2, -1, -2, -3] : [0, 1, -1, -2, -3]) {
      const ny = y1 + dy
      const F2 = this.floorAt(nx, ny, nz)
      if (F2 === null) continue
      const dh = F2 - F1
      // out of water: an easy step (bank at about water level) is fine; a higher bank only if allowed
      if (dh > (fromWater ? (this.highWaterExit ? 1.5 : 0.9) : 1.25) || dh < -(this.maxDrop ?? 3.2)) continue // (maxDrop: e.g. only drops we can climb back up)
      // headroom to jump up: above our head, room up to where our head will be on the higher step (not a full
      // 1.25 jump on top of that — a staircase under a low ceiling is still climbable)
      if (dh > 0.6 && !this.clear(x, Math.floor(F1 + 1.8), Math.floor(F2 + 1.79), z)) continue
      if (dh < -0.6 && !this.clear(nx, Math.floor(F2 + 1.8), Math.floor(F1 + 1.79), nz)) continue // room to fall into
      return { y: ny, F: F2, dh }
    }
    return null
  }

  /**
   * from: {x, y, z} feet position; goal: {x, y?, z} (y optional); radius: how close counts as arrived (horizontal)
   * returns { path: [{x, y, z, F}], complete, expanded } or null when even the start isn't standable/known
   */
  // this door ("x,y,z" of its lower half) wouldn't open: a wall for a while
  lockDoor (key, ms = 300000) { this.locked.set(key, Date.now() + ms) }
  // don't plan through this spot for a while (the bot couldn't get onto it in the real world)
  avoidNode (x, y, z, ms = 120000) { this.avoid.set(`${x},${y},${z}`, Date.now() + ms) }

  // does the straight line from a to b (feet) go through a fence, a wall or a closed door? Two solid blocks side by side are one: the line
  // crosses the one between their middles. (solid at the higher one's feet, or it's only a step up)
  wallBetween (a, b) {
    const y = Math.floor(Math.max(a.y, b.y) + 0.1)
    const solid = (x, z) => { const c = this.cell(x, y, z); return !!c && (!!c.door || (c.collide && (c.tall || c.top > 0.6))) }
    const side = (p, q, r) => Math.sign((q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x))
    for (let x = Math.floor(Math.min(a.x, b.x)) - 1; x <= Math.max(a.x, b.x); x++) {
      for (let z = Math.floor(Math.min(a.z, b.z)) - 1; z <= Math.max(a.z, b.z); z++) {
        if (!solid(x, z)) continue
        const p = { x: x + 0.5, z: z + 0.5 }
        for (const [dx, dz] of [[1, 0], [0, 1]]) {
          if (!solid(x + dx, z + dz)) continue
          const q = { x: p.x + dx, z: p.z + dz }
          if (side(a, b, p) * side(a, b, q) <= 0 && side(p, q, a) * side(p, q, b) < 0) return true
        }
      }
    }
    return false
  }

  // the node a body at `from` stands on, or null when the terrain there isn't known
  startNode (from) {
    const fx = Math.floor(from.x); const fz = Math.floor(from.z); const fy = Math.floor(from.y + 0.01)
    const at = (x, z) => { for (const y of [fy, fy + 1, fy - 1]) { const F = this.floorAt(x, y, z); if (F !== null) return { x, y, z, F } } return null }
    const here = at(fx, fz)
    if (here) return here
    // pressed against a fence or wall our middle is over its cell, and from there a path could leave on either side: start
    // from the cell our body (0.3 each side) reaches into, which is on our side of it (live 2027-01-01: bot_1 inside its
    // field's fence planned straight through it, 30 s at a time)
    if (this.cell(fx, fy, fz)?.tall) {
      const off = n => Math.hypot(n.x + 0.5 - from.x, n.z + 0.5 - from.z)
      const beside = [-0.3, 0.3].flatMap(a => [-0.3, 0.3].map(b => at(Math.floor(from.x + a), Math.floor(from.z + b)))).filter(Boolean).sort((a, b) => off(a) - off(b))
      if (beside.length) return beside[0]
    }
    return this.world.stateIdAt(fx, fy, fz) === null ? null : { x: fx, y: fy, z: fz, F: from.y }
  }

  // A* to the goal; returns { path, complete, expanded } or null (start unknown). Runs to the end in one go.
  find (from, goal, opts = {}) {
    const it = this.search(from, goal, opts)
    for (;;) { const r = it.next(); if (r.done) return r.value }
  }
  // the same search, a slice at a time: a generator that yields after every `slice` expanded nodes, and returns the
  // result (as find) at the end. Lets the bot spread a long search over several ticks instead of freezing.
  * search (from, goal, { radius = 1, maxNodes = 12000, danger = [], slice = Infinity, caves = true } = {}) {
    const now = Date.now()
    for (const [k, t] of this.avoid) if (t < now) this.avoid.delete(k)
    const avoided = n => this.avoid.size > 0 && this.avoid.has(`${n.x},${n.y},${n.z}`)
    // danger: [{x, z, r, w}] spots to keep away from: each node within r costs w per block closer
    const dangerCost = (x, z) => {
      let c = 0
      for (const d of danger) { const dist = Math.hypot(x + 0.5 - d.x, z + 0.5 - d.z); if (dist < d.r) c += (d.r - dist) * d.w }
      return c
    }
    const edges = new Map() // cache: node key -> cliff edge next to it?
    const edgeCost = n => {
      const k = `${n.x},${n.y},${n.z}`
      if (!edges.has(k)) edges.set(k, this.nearCliff(n.x, n.F, n.z))
      return edges.get(k) ? EDGE_COST : 0
    }
    const start = this.startNode(from)
    if (!start) return null

    // caves = false: stay out from under the ground. Already in a cave: it's allowed (we have to get out), but every
    // underground step costs more, so the path heads for the open
    const startUnder = !caves && this.underground(start.x, start.F, start.z)
    const caveCost = n => {
      if (caves || !this.underground(n.x, n.F, n.z)) return 0
      return startUnder ? CAVE_COST : Infinity
    }
    const gx = goal.x; const gz = goal.z; const gy = goal.y
    const h = n => {
      const dx = n.x + 0.5 - gx; const dz = n.z + 0.5 - gz
      return Math.sqrt(dx * dx + dz * dz) + (gy != null ? Math.abs(n.F - gy) * 0.5 : 0)
    }
    // same height tolerance as the bot's own "arrived" check (0.5), so the two never disagree
    const done = n => Math.hypot(n.x + 0.5 - gx, n.z + 0.5 - gz) <= radius && (gy == null || Math.abs(n.F - gy) <= (goal.yTolerance ?? 0.5)) &&
      (!this.hanging(n) || (n.x === Math.floor(gx) && n.z === Math.floor(gz))) // (not on the ladder beside it: we'd let go and slide down)

    const key = n => `${n.x},${n.y},${n.z}`
    const open = new MinHeap()
    const best = new Map()
    start.g = 0; start.f = h(start); start.parent = null
    open.push(start); best.set(key(start), 0)
    // partial paths (goal not found in the budget) end at the node closest to the goal that we could still walk back
    // from: one reached by dropping down further than we can jump back up may be the bottom of a pit
    // — unless only a drop gets us much closer (on a hill, the goal out in land we haven't loaded: every way there goes
    // down a step we can't climb back): then the partial path may end down there (a pit is got out of by the caller)
    // nor halfway up a ladder: it may pass right by the goal behind a wall, with no way off it there (live 2026-12-30: up
    // and down a shop's outer ladder for a minute)
    let closest = start; let closestH = this.hanging(start) ? Infinity : h(start)
    let lowest = start; let lowestH = closestH // (the same, counting nodes past such a drop too)
    let expanded = 0
    const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]

    while (open.size && expanded < maxNodes) {
      const cur = open.pop()
      if (cur.g > (best.get(key(cur)) ?? Infinity)) continue
      expanded++
      if (expanded % slice === 0) yield expanded
      // the goal is walled in: no use searching the whole world for a way
      if (expanded === SHUT_AFTER && this.shutIn(goal, radius)) maxNodes = Math.min(maxNodes, SHUT_AFTER + SHUT_NODES)
      if (done(cur)) return { path: this.unwind(cur), complete: true, expanded }
      const hc = h(cur)
      if (hc < lowestH && !this.hanging(cur)) { lowest = cur; lowestH = hc }
      if (!cur.oneWay && hc < closestH && !this.hanging(cur)) { closest = cur; closestH = hc }
      // climbing: up/down one cell along ladders/vines, opening trapdoor hatches on the way
      const here = this.cell(cur.x, cur.y, cur.z)
      const vertical = []
      if (here?.climb) {
        const up = this.cell(cur.x, cur.y + 1, cur.z); const head = this.cell(cur.x, cur.y + 2, cur.z)
        const okUp = up && !up.bad && (up.climb || !up.collide || up.hatch)
        const okHead = head && !head.bad && (!head.collide || head.hatch)
        if (okUp && okHead) vertical.push({ dy: 1, climb: 'up', door: up.hatch ? cur.y + 1 : head.hatch ? cur.y + 2 : null })
      }
      const below = this.cell(cur.x, cur.y - 1, cur.z)
      const below2 = this.cell(cur.x, cur.y - 2, cur.z)
      // (a floor trapdoor sits in the cell we stand in: going down means opening the one under our own feet)
      if (below?.climb || (below?.hatch && below2?.climb)) vertical.push({ dy: -1, climb: 'down', door: here?.hatch ? cur.y : below.hatch ? cur.y - 1 : null })
      for (const v of vertical) {
        const n = { x: cur.x, y: cur.y + v.dy, z: cur.z, F: cur.y + v.dy, climb: v.climb, door: v.door != null ? { x: cur.x, y: v.door, z: cur.z } : null }
        n.g = cur.g + 1.3 + (n.door ? 2 : 0) + caveCost(n); n.parent = cur; n.oneWay = cur.oneWay
        if (n.g === Infinity) continue
        const k = key(n)
        if (avoided(n) || n.g >= (best.get(k) ?? Infinity)) continue
        best.set(k, n.g); n.f = n.g + h(n); open.push(n)
      }

      for (const [dx, dz] of DIRS) {
        const nx = cur.x + dx; const nz = cur.z + dz
        const step = this.stepTo(cur.x, cur.z, cur.y, cur.F, nx, nz)
        if (!step) continue
        if (dx && dz) { // diagonal: both sides must be passable at about the same height
          const a = this.stepTo(cur.x, cur.z, cur.y, cur.F, nx, cur.z)
          const b = this.stepTo(cur.x, cur.z, cur.y, cur.F, cur.x, nz)
          if (!a || !b || Math.abs(a.F - cur.F) > 0.6 || Math.abs(b.F - cur.F) > 0.6 || Math.abs(step.dh) > 0.6) continue
          // (leaves count as passable, but only those in the way itself get broken: past these we'd hang on their corner)
          if (this.breakLeaves && [[nx, a.F, cur.z], [cur.x, b.F, nz]].some(([x, F, z]) => this.leafCells(x, Math.floor(F + 0.01), Math.floor(F + 1.79), z).length)) continue
        }
        const door = this.doorIn(nx, step.F, nz)
        if (door && dx && dz) continue // go through doors straight, not diagonally
        const swim = this.swim && this.isWater(nx, step.y, nz)
        const highExit = step.dh > 0.9 && !swim && this.swim && this.isWater(cur.x, cur.y, cur.z)
        const cost = (dx && dz ? 1.414 : 1) * (swim ? SWIM_COST : 1) + (step.dh > 0.6 ? 0.8 : 0) + (highExit ? HIGH_EXIT_COST : 0) + (step.dh < -0.6 ? -step.dh * 0.2 : 0) + (door ? 2 : 0) + (danger.length ? dangerCost(nx, nz) : 0)
        const n = { x: nx, y: step.y, z: nz, F: step.F, g: cur.g + cost, parent: cur, swim, oneWay: cur.oneWay || (!swim && step.dh < -1.3) }
        if (this.breakLeaves) { // leaves in the way (where our body goes, or the room to jump up / drop down): break them
          const lv = [...this.leafCells(nx, Math.floor(step.F + 0.01), Math.floor(step.F + 1.79), nz),
            ...(step.dh > 0.6 ? this.leafCells(cur.x, Math.floor(cur.F + 1.8), Math.floor(step.F + 1.79), cur.z) : []),
            ...(step.dh < -0.6 ? this.leafCells(nx, Math.floor(step.F + 1.8), Math.floor(cur.F + 1.79), nz) : [])]
          if (lv.length) { if (dx && dz) continue; n.leaves = lv; n.g += lv.length * LEAF_COST } // through leaves only straight
        }
        if (!swim) n.g += edgeCost(n)
        n.g += caveCost(n)
        if (n.g === Infinity) continue
        const k = key(n)
        if (avoided(n) || n.g >= (best.get(k) ?? Infinity)) continue
        best.set(k, n.g)
        n.f = n.g + h(n)
        open.push(n)
      }
    }
    const end = closestH - lowestH >= DROP_GAIN ? lowest : closest
    if (end === start) return { path: [], complete: false, expanded }
    return { path: this.unwind(end), complete: false, expanded }
  }

  // holding on to a ladder / vine, nothing to stand on under us
  hanging ({ x, y, z }) {
    const b = this.cell(x, y - 1, z)
    return !b?.collide && !!(b?.climb || this.cell(x, y, z)?.climb)
  }

  // no way in to the goal from outside (a walled-in stall, or nothing to stand on there)? Floods backwards from it, over
  // the steps that lead to each spot. False when we can't tell: any height will do, terrain not loaded, a ladder, a big area
  shutIn (goal, radius = 1) {
    if (goal.y == null) return false
    const tol = goal.yTolerance ?? 0.5; const queue = []; const seen = new Set()
    const add = (x, y, z, F) => { const k = `${x},${y},${z}`; if (!seen.has(k)) { seen.add(k); queue.push({ x, y, z, F }) } }
    for (let x = Math.floor(goal.x - radius); x <= Math.floor(goal.x + radius); x++) {
      for (let z = Math.floor(goal.z - radius); z <= Math.floor(goal.z + radius); z++) {
        if (Math.hypot(x + 0.5 - goal.x, z + 0.5 - goal.z) > radius) continue
        if (this.world.stateIdAt(x, Math.floor(goal.y), z) === null) return false
        for (let y = Math.floor(goal.y - tol); y <= Math.floor(goal.y + tol) + 1; y++) { const F = this.floorAt(x, y, z); if (F !== null && Math.abs(F - goal.y) <= tol) add(x, y, z, F) }
      }
    }
    for (let i = 0; i < queue.length; i++) {
      const { x, y, z } = queue[i]
      if (queue.length > SHUT_AREA) return false
      for (let cy = y - 2; cy <= y + 1; cy++) if (this.cell(x, cy, z)?.climb) return false
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const px = x + dx; const pz = z + dz
        if (this.world.stateIdAt(px, y, pz) === null) return false
        for (let py = y - 2; py <= y + 3; py++) { // (every height stepTo() can come from)
          const F = this.floorAt(px, py, pz)
          if (F !== null && this.stepTo(px, pz, py, F, x, z)?.y === y) add(px, py, pz, F)
        }
      }
    }
    return true
  }

  // is a column next to (x, floor F, z) a drop of EDGE_DEPTH+ blocks? (open air straight down; water or unknown
  // chunks don't count)
  nearCliff (x, F, z) {
    const fy = Math.floor(F + 0.01)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const top = this.cell(x + dx, fy, z + dz)
      if (!top || top.collide || top.water) continue // a wall, or water, or not loaded
      let deep = true
      for (let y = fy - 1; y >= fy - EDGE_DEPTH; y--) {
        const c = this.cell(x + dx, y, z + dz)
        if (!c || c.collide || c.water || c.climb) { deep = false; break }
      }
      if (deep) return true
    }
    return false
  }

  // every spot we can walk to from `from` (feet), flood-filled with the same moves as find(); stops after maxNodes.
  // returns { nodes (each with d: steps from the start), capped } or null when the start isn't known. An area that isn't capped (closed all round, no
  // unloaded terrain at its edge) is a pit / cave we're shut in, however big.
  // full: keep going past ladders and unloaded terrain (to list everything we can walk to, not to judge "shut in")
  reach (from, maxNodes = 400, { full = false } = {}) {
    const start = this.startNode(from)
    if (!start) return null
    start.d = 0
    const key = n => `${n.x},${n.y},${n.z}`
    const seen = new Set([key(start)]); const nodes = [start]; const queue = [start]
    let climb = false
    while (queue.length) {
      const cur = queue.shift()
      // a ladder / vine here: find() may climb it (only find() knows where it leads): the caller checks with find()
      if (this.cell(cur.x, cur.y, cur.z)?.climb || this.cell(cur.x, cur.y - 1, cur.z)?.climb) climb = true
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        // terrain we haven't got yet next to the area: it may well go on there, so we can't call it closed
        if (this.world.stateIdAt(cur.x + dx, cur.y, cur.z + dz) === null) { if (full) continue; return { nodes, capped: true } }
        const step = this.stepTo(cur.x, cur.z, cur.y, cur.F, cur.x + dx, cur.z + dz)
        if (!step) continue
        const n = { x: cur.x + dx, y: step.y, z: cur.z + dz, F: step.F, d: cur.d + 1 }
        if (seen.has(key(n))) continue
        seen.add(key(n)); nodes.push(n); queue.push(n)
        if (nodes.length >= maxNodes) return { nodes, capped: true, climb }
      }
    }
    return { nodes, capped: false, climb }
  }

  // the cell of a door, open or closed (not a gate or a trapdoor): its open panel takes 0.19 of one side, and we don't know which
  doorway (x, F, z) {
    const sid = this.world.stateIdAt(x, Math.floor(F + 0.01), z)
    return sid !== null && /_door$/.test(this.world.registry.blocksByStateId[sid]?.name || '')
  }

  // the closed door (lower block position) standing in the space of a node at floor F, or null
  doorIn (x, F, z) {
    for (let cy = Math.floor(F + 0.01); cy <= Math.floor(F + 1.79); cy++) {
      const sid = this.world.stateIdAt(x, cy, z)
      if (sid === null || !this.cell(x, cy, z)?.door) continue
      const st = this.world.registry.blockStates[sid]?.states
      const lower = st?.upper_block_bit?.value ? cy - 1 : cy // doors are 2 blocks; click the lower half
      return { x, y: lower, z }
    }
    return null
  }

  unwind (n) {
    const out = []
    for (let c = n; c; c = c.parent) out.push({ x: c.x, y: c.y, z: c.z, F: c.F, climb: c.climb || null, door: c.door || null, swim: !!c.swim, ...(c.leaves ? { leaves: c.leaves } : {}) })
    out.reverse()
    out.shift() // drop the start node: we're already there
    return out
  }
}

module.exports = { Pathfinder, isOpenable, CLIMB }
