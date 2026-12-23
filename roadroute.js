// The nether road as a way to walk (asked for 2026-12-22: bot_3 going to the taiga portal walked straight at it,
// ended at a walled-off tunnel 290 blocks short — the real road went 10 blocks east… 730 blocks round). The walk's own
// path search only sees the ~170 blocks the server sends and heads for whatever gets closest in a straight line; this
// plans the long way on the whole-world map's road layer (worldmap.js: the nether cut at the road's height, every
// block any bot has seen there) and hands back points along it to walk to one after another.
// Pure (tests load it directly): roadRoute(map, from, to) → { points: [{x, y, z}], length } | null
const { isRoadBlock, ROAD_Y, colIndex, colHeight, NONE } = require('./worldmap')

const ROAD = 3 // (worldmap.js: dimension index of the nether's road layer)
const SOLID = 255
const START_R = 24 // the road must be this close to where we start
const STEP = 24 // a point every this many road cells

const GAP = 8 // a stretch of another floor this long (at the road's height) still joins the road

// the road's cells: "x,z" → stand y (one above the floor block). Plus short stretches of another floor at the road's
// height that join it (live, 2026-12-22: five cells of stone bricks across the main road split it in two, and the walk
// to the snowfield portal went to a dead end on the near side): open floor within GAP / 2 cells of the road
function roadCells (map) {
  const cells = new Map(); const open = new Map()
  for (const [k, c] of map.chunks) {
    if (!k.startsWith(`${ROAD}:`)) continue
    const [cx, cz] = k.slice(2).split(',').map(Number)
    for (let i = 0; i < 256; i++) {
      const pi = colIndex(c, i); const h = colHeight(c, i)
      if (pi === NONE || h === SOLID) continue
      const name = map.palette[pi] || ''; const y = h - 64; const key = `${cx * 16 + (i & 15)},${cz * 16 + (i >> 4)}`
      if (isRoadBlock(name) && Math.abs(y + 1 - ROAD_Y) <= 3) cells.set(key, y + 1) // (a road block elsewhere under the cut: not the road)
      else if (Math.abs(y + 1 - ROAD_Y) <= 1 && !/lava|water|fire|magma|cactus|berry_bush/.test(name)) open.set(key, y + 1)
    }
  }
  let front = [...cells.keys()]; const near = new Set(front)
  for (let d = 1; d <= GAP / 2 && front.length; d++) {
    const next = []
    for (const k of front) {
      const [x, z] = k.split(',').map(Number)
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) { const n = `${x + dx},${z + dz}`; if (open.has(n) && !near.has(n)) { near.add(n); cells.set(n, open.get(n)); next.push(n) } }
    }
    front = next
  }
  return cells
}

function roadRoute (map, from, to) {
  if (!map) return null
  const cells = roadCells(map)
  if (!cells.size) return null
  const d2 = (x, z, p) => (x - p.x) ** 2 + (z - p.z) ** 2
  let start = null; let best = Infinity
  for (const k of cells.keys()) { const [x, z] = k.split(',').map(Number); const d = d2(x + 0.5, z + 0.5, from); if (d < best) { best = d; start = k } }
  if (best > START_R ** 2) return null // not on (or next to) the road
  // breadth first along the road (8 ways); the cell reached nearest the goal is where we leave it
  const prev = new Map([[start, null]]); const queue = [start]; let end = start; let endD = Infinity
  for (let qi = 0; qi < queue.length; qi++) {
    const k = queue[qi]; const [x, z] = k.split(',').map(Number)
    const d = d2(x + 0.5, z + 0.5, to); if (d < endD) { endD = d; end = k }
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const n = `${x + dx},${z + dz}`
        if ((dx || dz) && cells.has(n) && !prev.has(n)) { prev.set(n, k); queue.push(n) }
      }
    }
  }
  // worth it only when the road takes us a good deal nearer than we are
  if (Math.sqrt(endD) > Math.sqrt(d2(from.x, from.z, to)) - 32) return null
  const path = []
  for (let k = end; k; k = prev.get(k)) path.push(k)
  path.reverse()
  const points = []
  for (let i = STEP; i < path.length; i += STEP) points.push(path[i])
  if (points[points.length - 1] !== end) points.push(end)
  return { points: points.map(k => { const [x, z] = k.split(',').map(Number); return { x: x + 0.5, y: cells.get(k), z: z + 0.5 } }), length: path.length }
}

module.exports = { roadRoute, roadCells }
