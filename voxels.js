// The 3D view's blocks (view3d.html, api/voxels): every block in a box round the bot that has a face you could see —
// a neighbour that is air or see-through (water, leaves, glass, small plants). Buried blocks are left out, so the page
// draws a few thousand cubes, not the whole box. Like movement, this is the whole received map (no "can the bot see it").
// Answer: { x0, y0, z0, sx, sy, sz, palette: [name], idx: [delta-coded cell index], pal: [palette index] };
// cell index = (y - y0) * sz * sx + (z - z0) * sx + (x - x0), counted up from the previous one (smaller numbers to send).
const { isAirLike } = require('./world')

const short = s => String(s || '').replace(/^minecraft:/, '')
// not drawn at all, and you can see through them (shortcut: by name; a block's real shape is not known here)
const PLANT = /^(short_grass|tall_grass|grass|fern|large_fern|.*_flower|dandelion|poppy|.*_tulip|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|.*sapling|dead_bush|.*_bush|vine|.*_vines|torch|.*_torch|snow_layer|.*carpet|rail|.*_rail|.*_button|.*sign|lever|redstone_wire|tripwire|seagrass|tall_seagrass|kelp|kelp_plant|.*_mushroom|.*_roots|.*_fungus|sugar_cane|reeds|wheat|carrots|potatoes|beetroot|nether_sprouts|ladder|web|cobweb|structure_void|barrier)$/
// drawn, but the block behind still shows
const SEE_THROUGH = /water|leaves|glass|ice$|^ice|lava|slab|stairs|fence|door|pane|bars|wall$/

function surfaceVoxels (w, cx, cy, cz, r, ry) {
  const x0 = cx - r; const y0 = cy - ry; const z0 = cz - r
  const sx = 2 * r + 1; const sy = 2 * ry + 1; const sz = sx
  const kind = new Map() // state id → 0 air/plant · 1 see-through · 2 solid
  const name = new Map()
  const kindOf = sid => {
    if (sid === null || sid === undefined) return 2 // (not loaded: treat as solid, so no face shows against it)
    let k = kind.get(sid)
    if (k === undefined) {
      const n = short(w.registry.blockStates[sid]?.name || 'unknown')
      k = isAirLike(n) || PLANT.test(n) ? 0 : SEE_THROUGH.test(n) ? 1 : 2
      kind.set(sid, k); name.set(sid, n)
    }
    return k
  }
  const palette = []; const byName = new Map(); const idx = []; const pal = []
  let last = 0
  for (let y = y0; y < y0 + sy; y++) {
    for (let z = z0; z < z0 + sz; z++) {
      for (let x = x0; x < x0 + sx; x++) {
        const sid = w.stateIdAt(x, y, z)
        if (sid === null || sid === undefined) continue
        const k = kindOf(sid); if (k === 0) continue
        let open = false
        for (const [dx, dy, dz] of [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
          const nsid = w.stateIdAt(x + dx, y + dy, z + dz); const nk = kindOf(nsid)
          if (nk === 0 || (nk === 1 && nsid !== sid)) { open = true; break } // (water next to water: no face between)
        }
        if (!open) continue
        const n = name.get(sid)
        let pi = byName.get(n); if (pi === undefined) { pi = palette.length; palette.push(n); byName.set(n, pi) }
        const i = (y - y0) * sz * sx + (z - z0) * sx + (x - x0)
        idx.push(i - last); last = i; pal.push(pi)
      }
    }
  }
  return { x0, y0, z0, sx, sy, sz, palette, idx, pal }
}

module.exports = { surfaceVoxels }
