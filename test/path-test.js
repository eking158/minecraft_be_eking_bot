// Offline tests for pathfinder.js on hand-built terrain.  Run: node test/path-test.js
const BOT = require('path').join(__dirname, '..')
const { World } = require(BOT + '/world.js')
const { Pathfinder } = require(BOT + '/pathfinder.js')
let fails = 0
const check = (l, ok, x = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'} ${l}${x ? '  → ' + x : ''}`) }

function makeWorld (build) {
  const w = new World({ version: '1.26.60', log: () => {} })
  w.handleStartGame({ dimension: 'overworld', block_network_ids_are_hashes: false })
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) w.columns.set(`${cx},${cz}`, w.newColumn(cx, cz))
  const reg = w.registry
  const set = (x, y, z, name, states) => {
    let sid = reg.blocksByName[name].defaultState
    if (states) {
      for (let s = reg.blocksByName[name].minStateId; s <= reg.blocksByName[name].maxStateId; s++) {
        const st = reg.blockStates[s].states
        if (Object.entries(states).every(([k, v]) => st[k]?.value === v)) { sid = s; break }
      }
    }
    w.columns.get(`${x >> 4},${z >> 4}`).setBlockStateId({ x: x & 15, y, z: z & 15, l: 0 }, sid)
  }
  for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) set(x, 63, z, 'grass_block') // ground: floor F=64
  build(set)
  return w
}
const feet = (x, z) => ({ x: x + 0.5, y: 64, z: z + 0.5 })
const onPath = (r, pred) => r.path.some(pred)

{ // a stone ridge with a tunnel through it (a cave): by default walks round the ridge; through the tunnel only when
  // caves are allowed; starting inside the tunnel, it still gets out
  const w = makeWorld(set => {
    for (let x = 4; x <= 6; x++) for (let z = -10; z <= 10; z++) for (let y = 64; y <= 70; y++) set(x, y, z, 'stone')
    for (let x = 4; x <= 6; x++) { set(x, 64, 0, 'air'); set(x, 65, 0, 'air') }
  })
  const pf = new Pathfinder(w)
  const goal = { x: 10.5, y: 64, z: 0.5 }
  const off = pf.find(feet(0, 0), goal, { maxNodes: 20000, caves: false })
  const on = pf.find(feet(0, 0), goal, { maxNodes: 20000 })
  const inTunnel = r => r.path.some(p => p.x >= 4 && p.x <= 6 && p.z === 0)
  check('cave tunnel: by default goes round, never in the tunnel', off.complete && !inTunnel(off), `len ${off.path.length}`)
  check('cave tunnel: allowed → straight through it', on.complete && inTunnel(on), `len ${on.path.length}`)
  check('underground(): tunnel yes, open ground no', pf.underground(5, 64, 0) && !pf.underground(0, 64, 0))
  const out = pf.find(feet(5, 0), goal, { maxNodes: 20000, caves: false })
  check('cave tunnel: starting inside it, still finds the way out', out.complete, `len ${out.path.length}`)
}
{ // a wall of leaves across the way: with breakLeaves the path goes straight through (marking the leaves to break)
  const w = makeWorld(set => { for (let z = -30; z <= 30; z++) for (let y = 64; y <= 66; y++) set(4, y, z, 'oak_leaves') })
  const off = new Pathfinder(w).find(feet(0, 0), { x: 9.5, y: 64, z: 0.5 }, { maxNodes: 3000 })
  const on = Object.assign(new Pathfinder(w), { breakLeaves: true }).find(feet(0, 0), { x: 9.5, y: 64, z: 0.5 }, { maxNodes: 3000 })
  const leafStep = on.path.find(p => p.leaves)
  check('leaf wall: no way through without breaking leaves', !off.complete)
  check('leaf wall: breakLeaves goes through, marking the two leaf blocks', on.complete && leafStep && leafStep.x === 4 && leafStep.leaves.length === 2, JSON.stringify(leafStep))
}
{ // leaves at head height beside the way: no diagonal step past them (we'd hang on their corner — live 2026-12-31, in a wood)
  const w = makeWorld(set => { for (let i = 0; i < 6; i++) set(i + 1, 65, i, 'oak_leaves') })
  const r = Object.assign(new Pathfinder(w), { breakLeaves: true }).find(feet(0, 0), { x: 6.5, y: 64, z: 6.5 }, { maxNodes: 3000 })
  const leaf = (x, z) => z >= 0 && z < 6 && x === z + 1
  const clip = r.path.find((p, i) => { const q = r.path[i - 1] || { x: 0, z: 0 }; return p.x !== q.x && p.z !== q.z && (leaf(p.x, q.z) || leaf(q.x, p.z)) })
  check('leaves beside the way: never diagonally past their corner', r.complete && !clip, JSON.stringify(clip || r.path.length))
}
{ // the search a slice at a time gives the same answer as all at once, and a deep budget finds a long detour
  const w = makeWorld(set => { for (let z = -29; z <= 29; z++) if (z !== 28) for (let y = 64; y <= 66; y++) set(5, y, z, 'stone') })
  const pf = new Pathfinder(w)
  const all = pf.find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 }, { maxNodes: 80000 })
  const it = pf.search(feet(0, 0), { x: 10.5, y: 64, z: 0.5 }, { maxNodes: 80000, slice: 500 })
  let slices = 0; let r
  for (;;) { const s = it.next(); if (s.done) { r = s.value; break } slices++ }
  check('sliced search: same path as all at once, in several slices', all.complete && r.complete && r.path.length === all.path.length && slices > 1, `${slices} slices, ${r.path.length} vs ${all.path.length}`)
}
{ // goal out of reach behind a high wall, a 3-deep pit right in front of it: the partial path stops beside the pit, not in it
  const w = makeWorld(set => {
    for (let z = -30; z <= 30; z++) for (let y = 64; y <= 67; y++) set(9, y, z, 'stone')
    for (let x = 6; x <= 8; x++) for (let z = -1; z <= 1; z++) { set(x, 60, z, 'stone'); for (let y = 61; y <= 63; y++) set(x, y, z, 'air') }
  })
  const r = new Pathfinder(w).find(feet(0, 0), { x: 25.5, y: 64, z: 0.5 }, { maxNodes: 3000 })
  const end = r.path.at(-1)
  check('partial path: never ends down in a pit it can\'t climb out of', !r.complete && end && end.F >= 64, JSON.stringify(end))
}
{ // open field
  const r = new Pathfinder(makeWorld(() => {})).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 })
  check('open field: complete, ~10 steps', r.complete && r.path.length >= 9 && r.path.length <= 11, `${r.path.length} steps`)
}
{ // wall with one gap
  const w = makeWorld(set => { for (let z = -10; z <= 10; z++) if (z !== 6) for (let y = 64; y <= 66; y++) set(5, y, z, 'stone') })
  const r = new Pathfinder(w).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 })
  check('wall with gap: goes through the gap', r.complete && onPath(r, n => n.x === 5 && n.z === 6) && !onPath(r, n => n.x === 5 && n.z !== 6))
}
{ // fence line
  const w = makeWorld(set => { for (let z = -10; z <= 10; z++) set(5, 64, z, 'oak_fence') })
  const r = new Pathfinder(w).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 })
  check('fence: goes around, never through', r.complete && !onPath(r, n => n.x === 5 && Math.abs(n.z) <= 10))
}
{ // steps
  const w = makeWorld(set => { for (let z = -30; z <= 30; z++) set(5, 64, z, 'stone') })
  const r = new Pathfinder(w).find(feet(0, 0), { x: 5.5, y: 65, z: 0.5 }, { radius: 0.3 })
  check('1-block step: jumps up onto it', r.complete && r.path.at(-1).F === 65)
  const w2 = makeWorld(set => { for (let z = -30; z <= 30; z++) { set(5, 64, z, 'stone'); set(5, 65, z, 'stone') } })
  check('2-block wall: no way', !new Pathfinder(w2).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 }, { maxNodes: 4000 }).complete)
}
{ // staircases
  const w = makeWorld(set => { for (let i = 1; i <= 5; i++) { for (let y = 64; y < 64 + i; y++) for (let z = -1; z <= 1; z++) set(i, y, z, 'cobblestone'); for (let z = -1; z <= 1; z++) set(i, 64 + i + 3, z, 'stone') } for (let z = -1; z <= 1; z++) set(0, 67, z, 'stone') })
  const r = new Pathfinder(w).find(feet(0, 0), { x: 5.5, y: 69, z: 0.5 }, { radius: 0.4 })
  check('block staircase under a low ceiling: climbable', r.complete && r.path.at(-1).F === 69, JSON.stringify(r.path.map(n => [n.x, n.F])))
  const w2 = makeWorld(set => { for (let i = 1; i <= 5; i++) { for (let y = 64; y < 64 + i; y++) for (let z = -1; z <= 1; z++) set(i, y, z, 'cobblestone'); for (let z = -1; z <= 1; z++) set(i, 64 + i + 2, z, 'stone') } for (let z = -1; z <= 1; z++) set(0, 66, z, 'stone') })
  check('staircase with only 2 blocks of room: not climbable', !new Pathfinder(w2).find(feet(0, 0), { x: 5.5, y: 69, z: 0.5 }, { radius: 0.4, maxNodes: 3000 }).complete)
  const w3 = makeWorld(set => { for (let i = 1; i <= 4; i++) { for (let y = 64; y < 63 + i; y++) set(i, y, 0, 'cobblestone'); set(i, 63 + i, 0, 'stone_stairs', { weirdo_direction: 1 }) } })
  check('stair blocks: climbable', new Pathfinder(w3).find(feet(0, 0), { x: 4.5, y: 68, z: 0.5 }, { radius: 0.4 }).complete)
}
{ // water and lava
  const w = makeWorld(set => { for (let x = 3; x <= 7; x++) for (let z = -4; z <= 4; z++) set(x, 63, z, 'water') })
  const r = new Pathfinder(w, { swim: false }).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 })
  check('water pool (swimming off): walks around it', r.complete && !onPath(r, n => n.x >= 3 && n.x <= 7 && Math.abs(n.z) <= 4))
  const wl = makeWorld(set => { for (let z = -1; z <= 1; z++) set(2, 63, z, 'lava'); set(2, 63, 0, 'grass_block') })
  check('lava beside the path never entered', !onPath(new Pathfinder(wl).find(feet(0, 0), { x: 4.5, y: 64, z: 0.5 }), n => n.x === 2 && n.z !== 0))
}
{ // swimming
  // a river across the whole map: 3 deep, banks 1 block above the water surface
  const river = makeWorld(set => { for (let x = 4; x <= 9; x++) for (let z = -30; z <= 30; z++) { for (let y = 60; y <= 62; y++) set(x, y, z, 'water'); set(x, 63, z, 'air'); set(x, 59, z, 'stone') } })
  const r = new Pathfinder(river).find(feet(0, 0), { x: 12.5, y: 64, z: 0.5 })
  check('river: swims across', r.complete && r.path.some(n => n.swim && Math.abs(n.F - 62.6) < 0.01), JSON.stringify(r.path.map(n => [n.x, n.F, n.swim ? 's' : ''])))
  check('river: climbs out onto the bank', r.complete && r.path.at(-1).F === 64 && !r.path.at(-1).swim)
  check('river, swimming off: no way', !new Pathfinder(river, { swim: false }).find(feet(0, 0), { x: 12.5, y: 64, z: 0.5 }, { maxNodes: 4000 }).complete)
  // the far bank is high (1 block above the water) except a low beach 6 blocks to the side: swims to the beach
  const beach = makeWorld(set => { for (let x = 4; x <= 9; x++) for (let z = -30; z <= 30; z++) { for (let y = 60; y <= 62; y++) set(x, y, z, 'water'); set(x, 63, z, 'air'); set(x, 59, z, 'stone') } for (let z = 5; z <= 8; z++) { set(10, 63, z, 'air'); set(10, 62, z, 'sand') } })
  const rb = new Pathfinder(beach).find(feet(0, 0), { x: 14.5, y: 64, z: 0.5 })
  const out = rb.path.findIndex(n => !n.swim && n.x >= 10)
  check('high bank vs low beach: climbs out at the beach', rb.complete && out >= 0 && rb.path[out].z >= 5 && rb.path[out].F === 63, JSON.stringify(rb.path.slice(out - 1, out + 1)))
  const strict = new Pathfinder(river); strict.highWaterExit = false
  check('high banks switched off (after getting stuck): no way out of the river', !strict.find(feet(0, 0), { x: 12.5, y: 64, z: 0.5 }, { maxNodes: 4000 }).complete)
  const pond = makeWorld(set => { for (let x = 3; x <= 5; x++) for (let z = -1; z <= 1; z++) set(x, 63, z, 'water') })
  const rp = new Pathfinder(pond).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 })
  check('small pond: walks around instead of wading', rp.complete && !rp.path.some(n => n.swim))
  const deep = makeWorld(set => { for (let x = 4; x <= 9; x++) for (let z = -30; z <= 30; z++) { for (let y = 58; y <= 63; y++) set(x, y, z, 'water'); set(x, 64, z, 'water') } })
  check('water up to the brim (no air above until y=65): surface is at 64', new Pathfinder(deep).find(feet(0, 0), { x: 12.5, y: 64, z: 0.5 }).path.some(n => n.swim && Math.abs(n.F - 64.6) < 0.01))
  const lavaLake = makeWorld(set => { for (let x = 4; x <= 9; x++) for (let z = -30; z <= 30; z++) set(x, 63, z, 'lava') })
  check('lava lake: never "swum"', !new Pathfinder(lavaLake).find(feet(0, 0), { x: 12.5, y: 64, z: 0.5 }, { maxNodes: 4000 }).complete)
}
{ // keeping away from mobs
  const w = makeWorld(() => {})
  const plain = new Pathfinder(w).find(feet(0, 0), { x: 16.5, y: 64, z: 0.5 })
  const r = new Pathfinder(w).find(feet(0, 0), { x: 16.5, y: 64, z: 0.5 }, { danger: [{ x: 8.5, z: 0.5, r: 7, w: 6 }] })
  const closest = Math.min(...r.path.map(n => Math.hypot(n.x + 0.5 - 8.5, n.z + 0.5 - 0.5)))
  check('creeper on the straight line: path swings around it', r.complete && closest >= 5, `closest ${closest.toFixed(1)}, ${r.path.length} vs ${plain.path.length} steps`)
}
{ // drops
  const mk = depth => { const w = makeWorld(set => { for (let x = 5; x <= 30; x++) for (let z = -30; z <= 30; z++) { for (let y = 63 - depth + 1; y <= 63; y++) set(x, y, z, 'air'); set(x, 63 - depth, z, 'stone') } }); return w }
  check('3-block drop: allowed', new Pathfinder(mk(3)).find(feet(0, 0), { x: 8.5, z: 0.5 }).complete)
  check('5-block drop: refused', !new Pathfinder(mk(5)).find(feet(0, 0), { x: 8.5, z: 0.5 }, { maxNodes: 4000 }).complete)
}
{ // doors
  const door = (name, open) => makeWorld(set => { for (let z = -30; z <= 30; z++) if (z !== 0) for (let y = 64; y <= 66; y++) set(5, y, z, 'stone'); set(5, 64, 0, name, { open_bit: open, upper_block_bit: 0 }); set(5, 65, 0, name, { open_bit: 0, upper_block_bit: 1 }); set(5, 66, 0, 'stone') })
  const pc = new Pathfinder(door('wooden_door', 0))
  const rc = pc.find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 })
  check('closed wooden door: passable (opened on the way)', rc.complete && onPath(rc, n => n.x === 5 && n.z === 0) && pc.doorIn(5, 64, 0)?.y === 64)
  check('open door: upper half judged by the lower half', new Pathfinder(door('wooden_door', 1)).doorIn(5, 64, 0) === null)
  const pl = new Pathfinder(door('wooden_door', 0)); pl.lockDoor('5,64,0')
  check('locked door: no way through', !pl.find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 }, { maxNodes: 4000 }).complete)
  check('iron door: wall', !new Pathfinder(door('iron_door', 0)).find(feet(0, 0), { x: 10.5, y: 64, z: 0.5 }, { maxNodes: 4000 }).complete)
}
{ // low floors and slabs
  const w = makeWorld(set => { for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) set(x, 63, z, 'water'); for (let x = -1; x <= 12; x++) { set(x, 63, 0, x % 3 === 0 ? 'grass_path' : x % 3 === 1 ? 'soul_sand' : 'farmland'); set(x, 64, -1, 'birch_fence'); set(x, 64, 1, 'birch_fence') } })
  const r = new Pathfinder(w, { swim: false }).find({ x: 0.5, y: 63.94, z: 0.5 }, { x: 11.5, y: 63.9, z: 0.5 }, { radius: 0.5 })
  check('dirt path / soul sand / farmland bridge over water', r && r.complete && r.path.length === 11, `${r?.path.length} steps`)
  const ws = makeWorld(set => { set(3, 64, 0, 'oak_slab'); set(4, 64, 0, 'bed') })
  const rs = new Pathfinder(ws).find(feet(0, 0), { x: 4.5, y: 64.56, z: 0.5 }, { radius: 0.3 })
  check('slab then bed: walkable steps', rs.complete && Math.abs(rs.path.at(-1).F - 64.5625) < 0.01)
}
{ // ladders and hatches
  const w = makeWorld(set => { for (let x = 5; x <= 10; x++) for (let z = -3; z <= 3; z++) for (let y = 64; y <= 67; y++) set(x, y, z, 'stone'); for (let y = 64; y <= 67; y++) set(4, y, 0, 'ladder', { facing_direction: 4 }) })
  const pf = new Pathfinder(w)
  const r = pf.find(feet(0, 0), { x: 7.5, y: 68, z: 0.5 }, { radius: 0.5 })
  check('ladder: climbs onto a 4-high block', r.complete && r.path.some(n => n.climb === 'up' && n.x === 4) && r.path.at(-1).F === 68)
  check('ladder: push toward its wall', JSON.stringify(pf.cell(4, 65, 0).push) === '[1,0]')
  check('ladder: climbs back down', pf.find({ x: 7.5, y: 68, z: 0.5 }, { x: 0.5, y: 64, z: 0.5 }, { radius: 0.5 }).complete)
  const hw = makeWorld(set => { for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) set(x, 67, z, 'stone'); set(0, 67, 0, 'trapdoor', { open_bit: 0, upside_down_bit: 0 }); for (let y = 64; y <= 66; y++) { set(-1, y, 0, 'stone'); set(0, y, 0, 'ladder', { facing_direction: 5 }) } })
  const ph = new Pathfinder(hw)
  const up = ph.find(feet(3, 3), { x: 2.5, y: 68, z: 0.5 }, { radius: 0.5 })
  check('hatch: climbs up through a closed trapdoor', up.complete && up.path.some(n => n.door && n.door.y === 67 && n.climb === 'up'))
  const down = ph.find({ x: 2.5, y: 68, z: 0.5 }, { x: 3.5, y: 64, z: 3.5 }, { radius: 0.5 })
  check('hatch: goes down through it too', down.complete && down.path.some(n => n.door && n.door.y === 67 && n.climb === 'down'))
}
{ // a tower with two ladders: the one up its outer wall passes right by a middle floor with no way off, the one inside leads to it
  const w = makeWorld(set => {
    for (let y = 64; y <= 84; y++) for (let x = 0; x <= 12; x++) for (let z = 0; z <= 12; z++) if (x === 0 || x === 12 || z === 0 || z === 12 || y === 70 || y === 76 || y === 82) set(x, y, z, 'stone')
    for (const y of [64, 65]) set(6, y, 12, 'air')
    for (let y = 64; y <= 82; y++) { set(-1, y, 6, 'ladder', { facing_direction: 4 }); if (y <= 76) { set(9, y, 3, 'ladder', { facing_direction: 5 }); set(8, y, 3, 'stone') } }
    for (const y of [77, 78]) for (let x = 1; x <= 3; x++) for (const z of [5, 7]) set(x, y, z, 'stone') // a stall by the outer wall …
    for (const y of [77, 78]) set(3, y, 6, y === 77 ? 'stone' : 'oak_fence') // … shut by a counter
    for (let x = 1; x <= 3; x++) for (let z = 5; z <= 7; z++) set(x, 79, z, 'stone')
  })
  const pf = new Pathfinder(w); const from = feet(-3, 9)
  const onOuter = n => n.x === -1 && n.climb
  const r = pf.find(from, { x: 4.5, y: 77, z: 6.5 }, { radius: 0.5, maxNodes: 80000 })
  check('two ladders: up the one that leads to the floor', r.complete && !r.path.some(onOuter) && r.path.some(n => n.x === 9 && n.climb === 'up'))
  const stall = { x: 1.5, y: 77, z: 6.5 }
  const s = pf.find(from, stall, { radius: 0.5, maxNodes: 80000 })
  check('goal shut in: to the floor in front of it, not up the ladder behind its wall', !s.complete && !s.path.some(onOuter) && s.path.at(-1)?.F === 77, JSON.stringify(s.path.at(-1)))
  const again = pf.find({ x: s.path.at(-1).x + 0.5, y: 77, z: s.path.at(-1).z + 0.5 }, stall, { radius: 0.5, maxNodes: 80000 })
  check('goal shut in: once there, it stays', again.path.length === 0 && !again.complete)
  check('goal shut in: stops searching early', s.expanded <= 8000, `${s.expanded}`)
  check('goal shut in: from halfway up the outer ladder too', !(p => p && p.x === -1)(pf.find({ x: -0.5, y: 77, z: 6.5 }, stall, { radius: 0.5, maxNodes: 80000 }).path.at(-1)))
  check('shutIn: the stall yes, the floor in front / a spot reached by a drop / unloaded land no', pf.shutIn(stall, 0.5) && !pf.shutIn({ x: 4.5, y: 77, z: 6.5 }, 0.5) && !pf.shutIn({ x: 200.5, y: 64, z: 0.5 }) &&
    !new Pathfinder(makeWorld(set => { for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) for (let y = 64; y <= 66; y++) if (Math.max(Math.abs(x), Math.abs(z)) > 0) set(x, y, z, 'stone') })).shutIn(feet(0, 0), 0.5))
}
{ // unloaded land and speed
  const r = new Pathfinder(makeWorld(() => {})).find(feet(0, 0), { x: 200.5, y: 64, z: 0.5 })
  check('goal beyond loaded chunks: partial path toward it', !r.complete && r.path.at(-1).x >= 29)
  // on a hill (3 blocks up, no way back up), the goal far off in unloaded land: the partial path goes down and on
  // (it used to end on the hill: shorter and shorter paths, then "no way" — the map's black area)
  const hill = makeWorld(set => { for (let x = -30; x <= 0; x++) for (let z = -30; z <= 30; z++) for (let y = 64; y <= 66; y++) set(x, y, z, 'stone') })
  const rh = new Pathfinder(hill).find({ x: -3.5, y: 67, z: 0.5 }, { x: 200.5, y: 64, z: 0.5 })
  check('goal beyond loaded chunks, from a hill: partial path down the drop toward it', !rh.complete && rh.path.at(-1)?.x >= 29, JSON.stringify(rh.path.at(-1)))
  const w = makeWorld(set => { for (let z = -29; z <= 29; z++) { set(0, 64, z, 'stone'); set(0, 65, z, 'stone') } })
  const t = Date.now(); new Pathfinder(w).find(feet(-5, 0), { x: 5.5, y: 64, z: 0.5 })
  check('big search finishes quickly', Date.now() - t < 1500, `${Date.now() - t}ms`)
}

{ // pressed against a fence our middle is over the fence's own cell: out on the side our body is on, never through it
  // (live 2027-01-01: the server had bot_1 on the inner face of its field's fence, every path went straight through)
  const w = makeWorld(set => {
    for (let i = 0; i <= 20; i++) { set(0, 64, i, 'oak_fence'); set(-i, 64, 0, 'oak_fence'); set(-20, 64, i, 'oak_fence'); set(-i, 64, 20, 'oak_fence') }
    set(0, 64, 5, 'fence_gate')
  })
  const pf = new Pathfinder(w); const goal = { x: 25.5, y: 64, z: 0.5 }
  const gate = r => r.path.some(p => p.x === 0 && p.z === 5)
  for (const [what, x, z, inside] of [['in the corner, inside', 0.075, 0.925, true], ['along the north fence, inside', -9.5, 0.925, true], ['along the north fence, outside', -9.5, 0.075, false], ['the east fence, outside', 0.925, 9.5, false]]) {
    const r = pf.find({ x, y: 64, z }, goal, { radius: 0.8 })
    check(`against a fence ${what}: ${inside ? 'by the gate' : 'straight on'}`, r.complete && gate(r) === inside, `len ${r.path.length}`)
  }
  const shut = new Pathfinder(makeWorld(set => { for (let i = 0; i <= 20; i++) { set(0, 64, i, 'oak_fence'); set(-i, 64, 0, 'oak_fence'); set(-20, 64, i, 'oak_fence'); set(-i, 64, 20, 'oak_fence') } }))
  check('… and reach() stays on that side', !shut.reach({ x: 0.075, y: 64, z: 0.925 }, 600).capped)
}

module.exports = { makeWorld, feet } // reused by other tests
if (require.main === module) {
  console.log(`\n${fails ? fails + ' FAILED' : 'ALL PASSED'}`)
  process.exit(fails ? 1 : 0)
}
