// The 3D view's blocks (status.html "3D 주변", api/voxels): every block in a box round the bot that you could see — one
// with a neighbour that doesn't cover it (air, water, glass, leaves, a slab, a plant…). Buried blocks are left out, so
// the page draws a few thousand, not the whole box. Like movement, this is the whole received map (no "can the bot see
// it"). Each block is named by its Java state ("oak_stairs[facing=east,…]"), which the page asks the shape of
// (mc/model/block/<state>.json, models.js); what joins its neighbours (fences, panes, stair corners) is worked out here.
// Answer: { x0, y0, z0, sx, sy, sz, palette: [state], idx: [delta-coded cell index], pal: [palette index] };
// cell index = (y - y0) * sz * sx + (z - z0) * sx + (x - x0), counted up from the previous one (smaller numbers to send).
const { isAirLike } = require('./world')
const { blockModel, javaState, stateString } = require('./models')

const SIDES = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] }
const LEFT = { north: 'west', west: 'south', south: 'east', east: 'north' } // (turned counter-clockwise)
const OPPOSITE = { north: 'south', south: 'north', east: 'west', west: 'east' }
const FENCE = /_fence$|^fence$/; const PANE = /_pane$|_bars$/; const LIQUID = /^(water|lava)$/

function surfaceVoxels (w, cx, cy, cz, r, ry) {
  const x0 = cx - r; const y0 = cy - ry; const z0 = cz - r
  const sx = 2 * r + 1; const sy = 2 * ry + 1; const sz = sx
  const info = new Map() // state id → null (air) | { name, props, full }
  const at = (x, y, z) => {
    const sid = w.stateIdAt(x, y, z)
    if (sid === null || sid === undefined) return undefined // not loaded
    let i = info.get(sid)
    if (i === undefined) {
      const b = w.registry.blockStates[sid]
      if (!b || isAirLike(String(b.name).replace(/^minecraft:/, ''))) i = null
      else { const j = javaState(b); i = { ...j, full: blockModel(stateString(j)).full } }
      info.set(sid, i)
    }
    return i
  }
  // does the neighbour n hide b's face towards it? (not loaded counts as hiding)
  const covers = (n, b) => n === undefined || (n !== null && (n.full || (n.name === b.name && /water|lava|glass|ice$/.test(b.name))))
  // the properties the server doesn't keep: what a block joins to
  const joined = (b, x, y, z) => {
    const { name } = b
    const side = d => at(x + SIDES[d][0], y, z + SIDES[d][1])
    if (FENCE.test(name) || PANE.test(name) || name === 'redstone_wire') {
      const props = { ...b.props }
      for (const d in SIDES) {
        const n = side(d)
        const yes = !!n && (FENCE.test(name) ? (FENCE.test(n.name) || /_fence_gate$/.test(n.name) || n.full)
          : PANE.test(name) ? (PANE.test(n.name) || /_wall$/.test(n.name) || /glass$/.test(n.name) || n.full)
            : /redstone|repeater|comparator/.test(n.name))
        props[d] = name === 'redstone_wire' ? (yes ? 'side' : 'none') : String(yes)
      }
      return props
    }
    if (/_stairs$/.test(name)) {
      const { facing, half } = b.props; if (!SIDES[facing]) return b.props
      const plain = { ...b.props, shape: 'straight' } // (the table's shape is any one of them)
      const stair = n => n && /_stairs$/.test(n.name) && n.props.half === half
      const across = d => d !== facing && d !== OPPOSITE[facing]
      const same = d => { const n = side(d); return stair(n) && n.props.facing === facing }
      const front = side(facing); const back = side(OPPOSITE[facing])
      if (stair(front) && across(front.props.facing) && !same(OPPOSITE[front.props.facing])) return { ...plain, shape: front.props.facing === LEFT[facing] ? 'outer_left' : 'outer_right' }
      if (stair(back) && across(back.props.facing) && !same(back.props.facing)) return { ...plain, shape: back.props.facing === LEFT[facing] ? 'inner_left' : 'inner_right' }
      return plain
    }
    if (LIQUID.test(name)) return at(x, y + 1, z)?.name === name ? { under: 'true' } : {}
    // a banner's colours and a floor head's angle are in the block's data, not its state
    if (/_banner$/.test(name)) {
      const e = w.blockEntityAt(x, y, z) || {}
      if (e.Type === 1) return { ...b.props, base: '15', ominous: '1' }
      const patterns = (e.Patterns || []).filter(p => /^[a-z]+$/.test(p.Pattern)).slice(0, 16).map(p => `${p.Pattern}.${Number(p.Color) || 0}`).join('-')
      return { ...b.props, base: String(Number(e.Base) || 0), ...(patterns ? { patterns } : {}) }
    }
    if (/^(skeleton|wither_skeleton|zombie|creeper|player|dragon|piglin)_(head|skull)$/.test(name)) {
      const e = w.blockEntityAt(x, y, z) || {}
      return { rot: String(Math.round(Number(e.Rotation ?? (e.Rot || 0) * 22.5) || 0)) }
    }
    return b.props
  }
  const palette = []; const byName = new Map(); const idx = []; const pal = []
  let last = 0
  for (let y = y0; y < y0 + sy; y++) {
    for (let z = z0; z < z0 + sz; z++) {
      for (let x = x0; x < x0 + sx; x++) {
        const b = at(x, y, z)
        if (!b) continue
        if (covers(at(x, y + 1, z), b) && covers(at(x, y - 1, z), b) && covers(at(x + 1, y, z), b) && covers(at(x - 1, y, z), b) && covers(at(x, y, z + 1), b) && covers(at(x, y, z - 1), b)) continue
        const state = stateString({ name: b.name, props: joined(b, x, y, z) })
        let pi = byName.get(state); if (pi === undefined) { pi = palette.length; palette.push(state); byName.set(state, pi) }
        const i = (y - y0) * sz * sx + (z - z0) * sx + (x - x0)
        idx.push(i - last); last = i; pal.push(pi)
      }
    }
  }
  return { x0, y0, z0, sx, sy, sz, palette, idx, pal }
}

module.exports = { surfaceVoxels }
