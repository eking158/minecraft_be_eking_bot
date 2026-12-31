// The 3D view's blocks (status.html, the map's 3D side; api/voxels): the blocks round the bot that you could see — those with a
// neighbour that doesn't cover them (air, water, glass, a slab, a plant…). Buried blocks are left out. Like movement,
// this is the whole received map (no "can the bot see it"). Each block is named by its Java state
// ("oak_stairs[facing=east,…]"), which the page asks the shape of (mc/model/block/<state>.json, models.js); what joins
// its neighbours (fences, walls, doors, chests…) and what is in its block data (colours, heads' angles) is worked out here.
// This runs in the bot's process, beside its 50ms tick: it is done 16×16×16 section by section, each kept until a
// block in it (or beside it) changes, and it gives the tick its turn every few ms. The page is sent only the sections
// it doesn't have yet.
const { isAirLike } = require('./world')
const { blockModel, javaState, stateString, hasBlock, DYE } = require('./models')

const SIDES = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] }
const LEFT = { north: 'west', west: 'south', south: 'east', east: 'north' } // (turned counter-clockwise)
const RIGHT = { west: 'north', south: 'west', east: 'south', north: 'east' }
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' }
const FENCE = /_fence$|^fence$/; const PANE = /_pane$|_bars$/; const LIQUID = /^(water|lava)$/; const WALL = /_wall$/
const GROWS = { weeping_vines: -1, cave_vines: -1, twisting_vines: 1, kelp: 1 } // (which way the tip is)
const HEAD = /^(skeleton|wither_skeleton|zombie|creeper|player|dragon|piglin)_(head|skull)$/
const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black']
const BUDGET = 4 // ms of work before the bot's own timers get their turn

const infos = new WeakMap() // registry → state id → null (air) | { name, props, full }
function infoOf (w, sid) {
  let m = infos.get(w.registry); if (!m) infos.set(w.registry, m = [])
  let i = m[sid]
  if (i === undefined) {
    const b = w.registry.blockStates[sid]
    if (!b || isAirLike(String(b.name).replace(/^minecraft:/, ''))) i = null
    else { const j = javaState(b); i = { ...j, full: blockModel(stateString(j)).full } }
    m[sid] = i
  }
  return i
}
// (undefined: not loaded)
const at = (w, x, y, z) => { const sid = w.stateIdAt(x, y, z); return sid === null || sid === undefined ? undefined : infoOf(w, sid) }
// does the neighbour n hide b's face towards it? (not loaded counts as hiding; leaves hide leaves, or a forest is all of them)
const covers = (n, b) => n === undefined || (n !== null && (n.full || (n.name === b.name && /water|lava|glass|ice$|leaves$/.test(b.name))))

// what a block is as the game would draw it: the properties the server doesn't keep (what it joins to) and its data
function joined (w, b, x, y, z) {
  const { name, props } = b
  const side = d => at(w, x + SIDES[d][0], y, z + SIDES[d][1])
  const data = () => w.blockEntityAt(x, y, z) || {}
  const done = (p, n = name) => ({ name: n, props: p })
  if (FENCE.test(name) || PANE.test(name) || name === 'redstone_wire' || name === 'tripwire') {
    const p = { ...props }
    for (const d in SIDES) {
      const n = side(d)
      const yes = !!n && (FENCE.test(name) ? ((FENCE.test(n.name) && (n.name === 'nether_brick_fence') === (name === 'nether_brick_fence')) || /_fence_gate$/.test(n.name) || n.full)
        : PANE.test(name) ? (PANE.test(n.name) || WALL.test(n.name) || /glass$/.test(n.name) || n.full)
          : name === 'tripwire' ? (n.name === 'tripwire' || (n.name === 'tripwire_hook' && n.props.facing === OPPOSITE[d]))
            : /redstone|repeater|comparator/.test(n.name))
      p[d] = name === 'redstone_wire' ? (yes ? 'side' : 'none') : String(yes)
      // (redstone also runs up the side of a block to wire on top of it, and down to wire a step below)
      if (name === 'redstone_wire' && n !== undefined) {
        const [dx, dz] = SIDES[d]
        if (n?.full && !at(w, x, y + 1, z)?.full && at(w, x + dx, y + 1, z + dz)?.name === name) p[d] = 'up'
        else if (!n?.full && at(w, x + dx, y - 1, z + dz)?.name === name) p[d] = 'side'
      }
    }
    return done(p)
  }
  if (WALL.test(name)) {
    const above = at(w, x, y + 1, z)
    const p = { ...props }
    for (const d in SIDES) {
      const n = side(d)
      const yes = !!n && (WALL.test(n.name) || PANE.test(n.name) || /_fence_gate$/.test(n.name) || n.full)
      p[d] = !yes ? 'none' : above?.full ? 'tall' : 'low'
    }
    // (a post, unless it is a straight run with nothing on top)
    const straight = (p.north === 'none') === (p.south === 'none') && (p.east === 'none') === (p.west === 'none') && (p.north === 'none') !== (p.east === 'none')
    p.up = String(!straight || !!above)
    return done(p)
  }
  if (name === 'vine') { // (no side stored: it hangs from the ceiling; under a block it lies on that too)
    const above = at(w, x, y + 1, z)
    return done({ ...props, up: String(!!above?.full || !Object.keys(SIDES).some(d => props[d] === 'true')) })
  }
  if (name === 'fire') { // (nothing to stand on: it licks the blocks beside it)
    if (at(w, x, y - 1, z)?.full) return b
    return done({ ...props, ...Object.fromEntries(Object.keys(SIDES).map(d => [d, String(!!side(d)?.full)])), up: String(!!at(w, x, y + 1, z)?.full) })
  }
  const vine = /^(weeping_vines|twisting_vines|kelp|cave_vines)(_plant)?$/.exec(name)
  if (vine) { // (the tip and the stalk are two looks; which this is shows in what comes after it)
    const next = at(w, x, y + GROWS[vine[1]], z)
    return done(props, next?.name.replace(/_plant$/, '') === vine[1] ? `${vine[1]}_plant` : vine[1])
  }
  if (/^(sticky_)?piston$/.test(name)) { // (its own state doesn't say it is out: the arm in front of it does)
    const [dx, dy, dz] = { up: [0, 1, 0], down: [0, -1, 0] }[props.facing] || [SIDES[props.facing][0], 0, SIDES[props.facing][1]]
    const arm = at(w, x + dx, y + dy, z + dz)
    return arm?.name === 'piston_head' && arm.props.facing === props.facing ? done({ ...props, extended: 'true' }) : b
  }
  if (name === 'scaffolding') return done({ ...props, bottom: String(Number(props.distance) > 0 && !at(w, x, y - 1, z)?.full) })
  if (name === 'chorus_plant') {
    const p = {}
    for (const [d, dx, dy, dz] of [['north', 0, 0, -1], ['east', 1, 0, 0], ['south', 0, 0, 1], ['west', -1, 0, 0], ['up', 0, 1, 0], ['down', 0, -1, 0]]) {
      const n = at(w, x + dx, y + dy, z + dz)
      p[d] = String(!!n && (/^chorus_(plant|flower)$/.test(n.name) || (d === 'down' && n.name === 'end_stone')))
    }
    return done(p)
  }
  if (/_stairs$/.test(name)) {
    const { facing, half } = props; if (!SIDES[facing]) return b
    const plain = { ...props, shape: 'straight' } // (the table's shape is any one of them)
    const stair = n => n && /_stairs$/.test(n.name) && n.props.half === half
    const across = d => d !== facing && d !== OPPOSITE[facing]
    const same = d => { const n = side(d); return stair(n) && n.props.facing === facing }
    const front = side(facing); const back = side(OPPOSITE[facing])
    if (stair(front) && across(front.props.facing) && !same(OPPOSITE[front.props.facing])) return done({ ...plain, shape: front.props.facing === LEFT[facing] ? 'outer_left' : 'outer_right' })
    if (stair(back) && across(back.props.facing) && !same(back.props.facing)) return done({ ...plain, shape: back.props.facing === LEFT[facing] ? 'inner_left' : 'inner_right' })
    return done(plain)
  }
  if (/_door$/.test(name)) { // (the lower half knows the way it faces and whether it's open, the upper one its hinge)
    const upper = props.half === 'upper'
    const other = at(w, x, y + (upper ? -1 : 1), z)
    if (other?.name !== name) return b
    return done(upper ? { ...props, facing: other.props.facing, open: other.props.open } : { ...props, hinge: other.props.hinge })
  }
  if (/^(grass_block|podzol|mycelium)$/.test(name)) {
    const above = at(w, x, y + 1, z)
    return done({ ...props, snowy: String(!!above && /^snow(_block)?$/.test(above.name)) })
  }
  if (/chest$/.test(name) && name !== 'ender_chest') { // (a double chest: each half knows where the other is)
    const e = data()
    const dir = Object.keys(SIDES).find(d => x + SIDES[d][0] === e.pairx && z + SIDES[d][1] === e.pairz)
    return dir ? done({ ...props, pair: dir === RIGHT[props.facing] ? 'left' : 'right' }) : b
  }
  if (/_bed$/.test(name)) { const c = COLORS[data().color ?? -1]; return c ? done(props, `${c}_bed`) : b }
  if (/^potted_|^flower_pot$/.test(name)) { // (what's planted is in the pot's data)
    const plant = data().PlantBlock?.name
    const p = plant ? javaState({ name: plant }).name : ''
    const potted = `potted_${p.replace(/^(azalea|flowering_azalea)$/, '$1_bush')}`
    return done({}, p && hasBlock(potted) ? potted : 'flower_pot')
  }
  if (/item_frame$/.test(name)) {
    const item = String(data().Item?.Name || '').replace(/^minecraft:/, '')
    return /^[a-z0-9_]+$/.test(item) ? done({ ...props, item }) : b
  }
  // a banner's colours and a floor head's angle are in the block's data, not its state
  if (/_banner$/.test(name)) {
    const e = data()
    if (e.Type === 1) return done({ ...props, base: '15', ominous: '1' })
    const patterns = (e.Patterns || []).filter(p => /^[a-z]+$/.test(p.Pattern)).slice(0, 16).map(p => `${p.Pattern}.${Number(p.Color) || 0}`).join('-')
    return done({ ...props, base: String(Number(e.Base) || 0), ...(patterns ? { patterns } : {}) })
  }
  if (HEAD.test(name)) {
    const e = data()
    return done({ rot: String(Math.round(Number(e.Rotation ?? (e.Rot || 0) * 22.5) || 0)) })
  }
  return b
}

// water and lava as the game draws them: only the faces with no more of it (nor a whole block) behind them, and a top
// that slopes to the blocks beside it. near(j), liquid(j): the block, and the liquid in it, at a cell of the grid.
const FACES = { up: 324, down: -324, north: -18, south: 18, west: -1, east: 1 }
const WATER = { name: 'water', props: { level: '0' } }
function liquidState (near, liquid, i) {
  const { name } = liquid(i)
  const same = j => liquid(j)?.name === name
  const faces = Object.keys(FACES).filter(d => { const j = i + FACES[d]; const n = near(j); return n !== undefined && !n?.full && !same(j) })
  if (!faces.length) return null
  // (16ths; -1: a block that isn't liquid, which leaves the height alone; air pulls it down)
  const height = j => {
    if (!same(j)) return near(j) === null ? 0 : -1
    if (same(j + FACES.up)) return 16
    const level = Number(liquid(j).props.level) || 0 // (0 a source, 1…7 further and further from it, 8 and up falling)
    return (level < 8 ? 8 - level : 8) * 16 / 9
  }
  // (a corner is the four blocks round it, the nearly full ones counting ten times: the game's own sum)
  // shortcut: a section isn't made again when only the column diagonal to it changes; add those to its stamp if seams show
  const own = height(i)
  const corner = (dx, dz) => {
    const a = height(i + dx); const b = height(i + dz)
    const all = [own, a, b, a > 0 || b > 0 ? height(i + dx + dz) : -1]
    if (all.includes(16)) return 16
    let sum = 0; let n = 0
    for (const h of all) if (h >= 0) { const k = h >= 12.8 ? 10 : 1; sum += h * k; n += k }
    return Math.round(sum / n)
  }
  const { north, south, west, east } = FACES
  return stateString({ name, props: { f: faces.join('-'), h: [corner(west, north), corner(east, north), corner(east, south), corner(west, south)].join('.') } })
}

// one section's exposed blocks: {"p":[state],"c":[step, palette index, …]} (cell = y*256 + z*16 + x, each counted from
// the one before), or '' when it has none. A block standing in water is two: the water, then the block
const grid = new Int32Array(18 * 18 * 18)
function sectionJson (w, col, cx, sy, cz) {
  if (!col.sections[col.co + sy]) return ''
  // the section and one block round it, as state ids (-1: not loaded)
  const x0 = cx * 16; const y0 = sy * 16; const z0 = cz * 16
  let any = false
  for (let y = -1, i = 0; y <= 16; y++) {
    for (let z = -1; z <= 16; z++) {
      for (let x = -1; x <= 16; x++, i++) {
        const sid = w.stateIdAt(x0 + x, y0 + y, z0 + z)
        grid[i] = sid === null || sid === undefined ? -1 : sid
        if (!any && x >= 0 && x < 16 && y >= 0 && y < 16 && z >= 0 && z < 16 && infoOf(w, grid[i])) any = true
      }
    }
  }
  if (!any) return ''
  const near = j => grid[j] < 0 ? undefined : infoOf(w, grid[j])
  // (layer 1 is the water a fence, a stair or a sea plant stands in; bubbles are drawn as water)
  const liquid = j => {
    const b = near(j)
    if (!b || b.full || LIQUID.test(b.name)) return b && !b.full ? b : null
    if (b.name === 'bubble_column') return WATER
    const sid = w.stateIdAt(x0 + j % 18 - 1, y0 + Math.floor(j / 324) - 1, z0 + Math.floor(j / 18) % 18 - 1, 1)
    const l = sid === null || sid === undefined ? null : infoOf(w, sid)
    return l && LIQUID.test(l.name) ? l : null
  }
  const palette = []; const byName = new Map(); const cells = []
  let last = 0
  const add = (cell, state) => {
    let pi = byName.get(state); if (pi === undefined) { pi = palette.length; palette.push(state); byName.set(state, pi) }
    cells.push(cell - last, pi); last = cell
  }
  for (let y = 0; y < 16; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const i = (y + 1) * 324 + (z + 1) * 18 + x + 1
        const b = near(i)
        if (!b) continue
        if (covers(near(i + 324), b) && covers(near(i - 324), b) && covers(near(i + 1), b) && covers(near(i - 1), b) && covers(near(i + 18), b) && covers(near(i - 18), b)) continue
        const cell = y * 256 + z * 16 + x
        const wet = liquid(i) && liquidState(near, liquid, i)
        if (wet) add(cell, wet)
        if (LIQUID.test(b.name) || b.name === 'bubble_column') continue
        add(cell, stateString(joined(w, b, x0 + x, y0 + y, z0 + z)))
      }
    }
  }
  return cells.length ? `{"p":${JSON.stringify(palette)},"c":[${cells}]}` : ''
}

const boot = Date.now().toString(36) // (a page's sections from before a restart are all sent again)
let rev = 0
const kept = new WeakMap() // column → Map(sy → { stamp, json, rev })
// a section as it is now: from the store while neither its column nor the four beside it has changed
function section (w, cx, sy, cz) {
  const col = w.columns.get(`${cx},${cz}`)
  if (!col) return null
  const stamp = [col, w.columns.get(`${cx + 1},${cz}`), w.columns.get(`${cx - 1},${cz}`), w.columns.get(`${cx},${cz + 1}`), w.columns.get(`${cx},${cz - 1}`)].flatMap(c => [c, c?.mapRev])
  let m = kept.get(col); if (!m) kept.set(col, m = new Map())
  const old = m.get(sy)
  if (old && old.stamp.every((v, i) => v === stamp[i])) return old
  const json = sectionJson(w, col, cx, sy, cz)
  const e = { stamp, json, rev: old && old.json === json ? old.rev : ++rev }
  m.set(sy, e)
  return e
}

// The answer's blocks, as JSON fields: "keys" — every section with something to draw in the box (r across, ry up and
// down, round x y z) — and "data" — those the page doesn't have (have: what an earlier answer said, echoed back).
// One at a time: then everything up to the number at the end of an answer is in it or was in the one before.
let turn = Promise.resolve()
function voxelSections (...args) {
  const mine = turn.then(() => collect(...args))
  turn = mine.catch(() => {})
  return mine
}
async function collect (w, x, y, z, r, ry, have) {
  const [hBoot, hRev, ...old] = String(have || '').split('.')
  const since = hBoot === boot && old.length === 6 ? Number(hRev) : -1
  const [ax, bx, ay, by, az, bz] = since < 0 ? [1, 0, 1, 0, 1, 0] : old.map(Number)
  const box = [(x - r) >> 4, (x + r) >> 4, (y - ry) >> 4, (y + ry) >> 4, (z - r) >> 4, (z + r) >> 4]
  const list = []
  for (let cx = box[0]; cx <= box[1]; cx++) for (let cz = box[4]; cz <= box[5]; cz++) for (let sy = box[2]; sy <= box[3]; sy++) list.push([cx, sy, cz])
  const dist = ([cx, sy, cz]) => (cx * 16 + 8 - x) ** 2 + (sy * 16 + 8 - y) ** 2 + (cz * 16 + 8 - z) ** 2
  list.sort((a, b) => dist(a) - dist(b)) // (nearest first)
  const keys = []; const data = []
  let t = performance.now()
  for (const [cx, sy, cz] of list) {
    const e = section(w, cx, sy, cz)
    if (e?.json) {
      const key = `"${cx},${sy},${cz}"`
      keys.push(key)
      if (e.rev > since || cx < ax || cx > bx || sy < ay || sy > by || cz < az || cz > bz) data.push(`${key}:${e.json}`)
    }
    if (performance.now() - t > BUDGET) { await new Promise(resolve => setImmediate(resolve)); t = performance.now() }
  }
  return `"have":"${boot}.${rev}.${box.join('.')}","keys":[${keys}],"data":{${data}}`
}

// active beacons in every loaded column: a full 3×3 of iron, gold, diamond, emerald or netherite blocks right under it
// and nothing above that stops the light (the block's own data doesn't say it is on). The beam takes the colour of the
// stained glass above, averaged as the game does. → { x, y, z, top, parts: [[from height, colour (0: white)]] }
const BASE = /^(iron|gold|diamond|emerald|netherite)_block$/
function beacons (w) {
  const out = []
  for (const col of w.columns.values()) {
    for (const tag of Object.values(col.blockEntities || {})) {
      if (tag?.value?.id?.value !== 'Beacon') continue
      const x = tag.value.x.value; const y = tag.value.y.value; const z = tag.value.z.value
      if (at(w, x, y, z)?.name !== 'beacon') continue
      let base = true
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) base = base && BASE.test(at(w, x + dx, y - 1, z + dz)?.name || '')
      if (!base) continue
      const parts = [[y + 1, 0]]
      let color = null; let blocked = false
      for (let yy = y + 1; yy < col.maxY && !blocked; yy++) {
        const b = at(w, x, yy, z)
        if (!b) continue
        const glass = /^(\w+?)_stained_glass(_pane)?$/.exec(b.name)
        if (glass) {
          const c = DYE[15 - COLORS.indexOf(glass[1])]
          color = color === null ? c : [16, 8, 0].reduce((t, s) => t | ((((color >> s & 255) + (c >> s & 255)) >> 1) << s), 0)
          if (color !== parts[parts.length - 1][1]) parts.push([yy, color])
        } else blocked = (b.full && b.name !== 'bedrock') || b.name === 'tinted_glass'
      }
      if (!blocked) out.push({ x, y, z, top: col.maxY, parts })
    }
  }
  return out
}

// a block's Java state from its id on the wire (a falling block's); undefined: air or unknown
function stateName (w, rid) { const i = infoOf(w, w.runtimeToState[rid]); return i ? stateString(i) : undefined }

module.exports = { voxelSections, beacons, stateName }
