// mine (!mine): gathering an ore: ancient debris in the nether, diamonds in the overworld (KINDS). The digging itself (lava, fights, supplies,
// deaths, retreating, the trail) is the nether road's loop (tasks/road.js): while a mine is active it works on data.mine
// instead of data.road. Here: the shape of the tunnel, what may be broken, and going home at the end.
//
// data.mine (saved) = one leg of the tunnel in the road's terms { axis, dir, sx, sz, lat, y, len, done } plus the job:
// { kind: a key of KINDS, want (in the bag), laneLen, ls (±1: which side, on the other axis), d0
// (the first lane's direction), la (the lanes' axis), a0 (where the lanes start on it), start (the cell we work from
// first), lane, laneLat, laneDir, turn, back (the lowest slice before this leg that's dug too), link (joining the
// lane's end to the last lane: the lane to go on from after it), linked, home, … }
//
// 5 wide × 5 high, no walls. Lanes run there and back (ㄹ), 7 apart: the two blocks left between them are each seen
// from one side, so no debris is passed by. A lane ends where something built comes up; the next one starts from there.
const WIDE = 2 // laterals -2..2
const HIGH = 4 // heights y..y+4
// diamonds: first a staircase from the start down to the tunnels' height, 2 wide (laterals 0..1), a step a block, in the lanes'
// direction. It is a leg like the others with a slope: D.y is the floor of slice D.done and moves with it (floorAt). Each
// step is dug 4 high, so 3 stay free where it goes down one: enough to ride through on a horse (asked for)
const STAIR = { lo: 0, hi: 1, high: 3 }
const LEVEL = { lo: -WIDE, hi: WIDE, high: HIGH }
const PITCH = 7
// what the nether is made of by itself, and may be broken (asked for: nothing else, and no glowstone)
const NETHER_NATURAL = /^(netherrack|ancient_debris|quartz_ore|nether_gold_ore|gravel|soul_sand|soul_soil|basalt|blackstone|magma|(crimson|warped)_(nylium|stem|fungus|roots)|nether_wart_block|warped_wart_block|shroomlight|nether_sprouts|weeping_vines|twisting_vines|brown_mushroom|red_mushroom|fire|soul_fire)$/
// … but bastions and people build with these too: only broken with nothing built close by
const ALSO_BUILT = /^(basalt|blackstone|(crimson|warped)_stem|nether_wart_block|warped_wart_block|shroomlight)$/
const AIR_OR_LIQUID = /^(air|cave_air|void_air|(flowing_)?(lava|water)|bubble_column)$/
// the overworld's ground, plants and ores. Not in it, so left alone: mineshafts, trial chambers, ancient cities (sculk too: it
// calls the warden), strongholds, dungeons, amethyst (budding blocks can't be got back) and everything people make
const OVERWORLD_NATURAL = /^(stone|deepslate|tuff|granite|diorite|andesite|calcite|smooth_basalt|dripstone_block|pointed_dripstone|sulfur|cinnabar|sulfur_spike|infested_(stone|deepslate)|dirt|coarse_dirt|dirt_with_roots|grass_block|podzol|mycelium|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|(\w+_)?terracotta|hardened_clay|moss_block|moss_carpet|magma|bone_block|snow|snow_layer|powder_snow|ice|packed_ice|blue_ice|icicle|(lit_)?(deepslate_)?(coal|iron|copper|gold|redstone|lapis|diamond|emerald)_ore|raw_(iron|copper)_block|(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_(log|leaves)|poplar_log|\w+_poplar_leaves|shelf_mushroom|potent_sulfur|azalea|flowering_azalea|azalea_leaves\w*|mangrove_roots|short_grass|tall_grass|fern|large_fern|deadbush|dandelion|poppy|vine|cave_vines\w*|glow_lichen|hanging_roots|spore_blossom|big_dripleaf|small_dripleaf_block|seagrass|kelp|brown_mushroom|red_mushroom|(brown_|red_)mushroom_block|mushroom_stem|leaf_litter|bush|firefly_bush|(short|tall)_dry_grass|azure_bluet|oxeye_daisy|cornflower|allium|blue_orchid|(red|orange|white|pink)_tulip|lily_of_the_valley|sunflower|lilac|rose_bush|peony|wildflowers|pink_petals|(open|closed)_eyeblossom|cactus|cactus_flower|reeds|bamboo|waterlily|sweet_berry_bush|pumpkin|pale_moss_block|pale_moss_carpet|pale_hanging_moss|fire)$/
const OVERWORLD_ALSO_BUILT = /^(\w+_log|\w*terracotta|sandstone|red_sandstone|raw_\w+_block|bone_block|packed_ice|blue_ice|snow|clay|calcite|smooth_basalt)$/
// what can be gathered. floor: the tunnels' height unless told (diamonds, measured in 17,900 chunks of a real world: a tunnel on
// -58 meets the most, 0.080 a block, with one block in 60 lava — asked for; on -53, just above the lava lakes, 0.071 and one in 2,500).
// leave: stays where it is, in our way it ends the lane. fill: what floors and seals are made of
const KINDS = {
  debris: {
    ko: '고대의 잔해', dim: 'nether', floor: 14, min: 7, max: 116, ore: /^ancient_debris$/, item: /^ancient_debris$/, words: /^(debris|ancient_debris|고대의?|(고대의?)?잔해)$/i,
    natural: NETHER_NATURAL, alsoBuilt: ALSO_BUILT, leave: /^glowstone$/, junkKo: '지옥 부산물', store: true,
    // (any stone out of the supply chests, else the netherrack it digs: asked for 2027-01-02, one stood waiting for cobblestone. stock: how much stone to take along)
    fill: /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|blackstone)$/, fillLast: /^netherrack$/, fillKo: '돌 블록', keep: 256, stock: 256
  },
  diamond: {
    ko: '다이아몬드', dim: 'overworld', floor: -58, min: -59, max: 14, stairs: true, ore: /^(deepslate_)?diamond_ore$/, item: /^(diamond|(deepslate_)?diamond_ore)$/, words: /^(diamonds?|다이아|다이아몬드)$/i,
    natural: OVERWORLD_NATURAL, alsoBuilt: OVERWORLD_ALSO_BUILT, leave: /^(obsidian|crying_obsidian|bedrock)$/, water: true, // (water is shut out like lava)
    fill: /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff)$/, fillLast: /^(dirt|coarse_dirt)$/, fillKo: '돌 블록', keep: 256, junkKo: '남는 돌', // (keep: of the stone it digs, the rest goes when the bag is full)
    store: true, // (both kinds: what's gathered goes into a chest on every supply trip, `!mine to`'s or else the supply chest, and still counts: hours of it in the bag were one lava death from gone)
    junk: /^(cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|calcite|smooth_basalt|dripstone_block|pointed_dripstone|sulfur|cinnabar|dirt|coarse_dirt|gravel|flint|sand|red_sand|sandstone|red_sandstone|clay|clay_ball|mud|moss_block|moss_carpet|magma|snowball|\w+_sapling|azalea|glow_lichen|wheat_seeds)$/,
    extra: /^(coal|raw_(iron|copper|gold)|redstone|lapis_lazuli|emerald|amethyst_shard)$/ // (into the supply chest)
  }
}
const leg = (axis, dir, from, lat, len) => ({ axis, dir, sx: axis === 'x' ? from : lat, sz: axis === 'x' ? lat : from, lat, len, done: 0 })

module.exports = function install (bot) {
  const kindOf = D => (D?.kind === 'area' ? bot.AREA : KINDS[D?.kind] || null) // (area: tasks/area.js)
  // ground nobody built, whatever stands near it
  const isGround = (n, dim) => { const K = Object.values(KINDS).find(k => k.dim === dim); return K ? K.natural.test(n) && !K.alsoBuilt.test(n) : /^end_stone$/.test(n) }
  const shapeOf = D => (D.slope ? STAIR : LEVEL)
  const floorAt = (D, s) => (D.slope ? D.y + D.slope * (s - D.done) : D.y) // slice s's floor
  // in this leg's tunnel, up to the slice being dug
  function inLeg (D, c) {
    const a = (D.axis === 'x' ? c.x - D.sx : c.z - D.sz) * D.dir; const l = (D.axis === 'x' ? c.z : c.x) - D.lat
    const { lo, hi, high } = shapeOf(D); const h = c.y - floorAt(D, a)
    return a >= Math.min(D.back || 0, -1) && a <= D.done && l >= lo && l <= hi && h >= 0 && h <= high
  }
  const nameAt = c => bot.blockInfo(c.x, c.y, c.z)?.name
  const keyOf = c => `${c.x},${c.y},${c.z}`
  const mineHere = () => !!bot.data.mine && bot.data.mine.worldKey === bot.shared.worldKey
  const mineGot = D => bot.state.inventory.reduce((n, it) => n + (it && kindOf(D).item.test(it.name) ? it.count : 0), D.stored || 0) // (all that's in the bag, what it started with too, and what this job put in the chest)
  const storedKo = D => (D.stored ? ` (${D.stored}개는 상자에)` : '')
  function noteStored (put) { // put: what a chest job put away, { item: count }
    const D = bot.data.mine; if (!D?.active || !kindOf(D).store) return
    for (const [name, n] of Object.entries(put)) if (kindOf(D).item.test(name)) D.stored = (D.stored || 0) + n
    bot.saveData()
  }
  const mineChests = () => { const own = bot.jobChests('mine'); return own.length ? own : bot.jobChests('road') }

  // ---- what may be broken ----
  // the blocks we put down ourselves (kept over a restart; live: a seal of dirt, taken for someone's), and after the job: a
  // new one down the same stairs met its own cobblestone and stopped
  function ourBlocks () {
    const D = bot.data.mine; const k = `${D.worldKey}:${kindOf(D).dim}`
    if (bot.state.minePlaced?.k !== k) bot.state.minePlaced = { k, set: new Set([...(bot.data.minePlaced?.[k] || []), ...(D.placed || [])]) }
    return bot.state.minePlaced
  }
  function noteMinePlaced (c) {
    const P = ourBlocks()
    if (P.set.has(keyOf(c))) return
    P.set.add(keyOf(c)); if (P.set.size > 20000) P.set.delete(P.set.values().next().value)
    bot.data.minePlaced = { ...bot.data.minePlaced, [P.k]: [...P.set] }
  }
  // this world's nether road (its 7×6, also where it's still only planned or dug)
  function inRoadBox (c) {
    const Q = bot.data.road
    if (!Q || !bot.roadHere() || kindOf(bot.data.mine)?.dim !== 'nether') return false
    const a = (Q.axis === 'x' ? c.x - Q.sx : c.z - Q.sz) * Q.dir; const l = (Q.axis === 'x' ? c.z : c.x) - Q.lat
    return a >= -1 && a <= Q.len && Math.abs(l) <= 3 && c.y >= Q.y - 1 && c.y <= Q.y + 4
  }
  // (cobblestone that water and lava made between them is as natural as stone; without either beside it, it's someone's)
  const byLiquids = (c, n) => n === 'cobblestone' && kindOf(bot.data.mine).water && bot.FACE_DIRS.some(([dx, dy, dz]) => /lava|water/.test(nameAt({ x: c.x + dx, y: c.y + dy, z: c.z + dz }) || ''))
  const foreign = (c, n) => { const K = kindOf(bot.data.mine); return !!n && !AIR_OR_LIQUID.test(n) && !K.leave.test(n) && !K.natural.test(n) && !ourBlocks().set.has(keyOf(c)) && !byLiquids(c, n) }
  // (nor do the job's own supply chests: live, one behind the start in natural blackstone ended the job at once. A big chest is saved as one of its halves)
  const ourChest = (q, n) => /chest|barrel|shulker/.test(n) && mineChests().some(k => { const s = bot.data.chests[k]; return (s.dim || 'overworld') === kindOf(bot.data.mine).dim && s.y === q.y && Math.abs(s.x - q.x) + Math.abs(s.z - q.z) <= 1 })
  // (a nether portal alone doesn't count: live, one that opened inside a basalt delta left the bot no way out)
  const nearCache = new Map() // cell → { at, v }
  function builtNearby (c) {
    const k = keyOf(c); const was = nearCache.get(k)
    if (was && Date.now() - was.at < 60000) return was.v
    let v = false
    for (let dx = -3; dx <= 3 && !v; dx++) for (let dy = -3; dy <= 3 && !v; dy++) for (let dz = -3; dz <= 3 && !v; dz++) { const q = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const n = nameAt(q); v = !/^(obsidian|portal)$/.test(n || '') && foreign(q, n) && !ourChest(q, n) }
    if (nearCache.size > 5000) nearCache.clear()
    nearCache.set(k, { at: Date.now(), v })
    return v
  }
  // part of something built (a road, a fortress, a bastion, someone's base …)
  function isBuilt (c) {
    if (inRoadBox(c)) return true
    const n = nameAt(c)
    return foreign(c, n) || (kindOf(bot.data.mine).alsoBuilt.test(n || '') && builtNearby(c))
  }
  const mayMine = c => { const n = nameAt(c); return !!n && !AIR_OR_LIQUID.test(n) && !kindOf(bot.data.mine).leave.test(n) && !isBuilt(c) }

  // ---- the shape ----
  // something built in or right round slice s (or the one behind it): the cell, else null. Glowstone stays where it is;
  // in our way it ends the lane too
  function blockedIn (D, s) {
    const { lo, hi, high } = shapeOf(D)
    for (const ds of [0, 1]) {
      const y = floorAt(D, s + ds)
      for (let l = lo - 1; l <= hi + 1; l++) {
        for (let h = y - 1; h <= y + high + 1; h++) { const c = bot.roadCell(D, s + ds, l, h); if (isBuilt(c)) return c }
      }
    }
    for (const h of [0, 1]) { const c = bot.roadCell(D, s, 0, floorAt(D, s) + h); if (kindOf(D).leave.test(nameAt(c) || '')) return c }
    return null
  }
  // the sea, a river or a flooded cave ahead (most of the next three slices): no shutting that out block by block (live:
  // stairs from a beach ran into the sea at y 52, the water swept the bot out of them and a drowned did the rest). Lava
  // lakes too: below -54 every cave is one
  function floodAt (D, s) {
    if (!kindOf(D).water) return null
    const { lo, hi, high } = shapeOf(D); let first = null; let wet = 0; let all = 0
    for (let ds = 0; ds < 3; ds++) for (let l = lo; l <= hi; l++) for (let h = 0; h <= high; h++) { const c = bot.roadCell(D, s + ds, l, floorAt(D, s + ds) + h); all++; if (/water|lava/.test(nameAt(c) || '')) { wet++; first = first || c } }
    return wet * 3 >= all * 2 ? first : null
  }
  // why slice s can't be dug, in words that go before "있어서 …"; null: it can
  function stopAt (D, s) {
    const w = floodAt(D, s); if (w) return { cell: w, why: `(${w.x}, ${w.y}, ${w.z})에 넓은 ${/lava/.test(nameAt(w)) ? '용암이' : '물이'}` }
    const b = blockedIn(D, s)
    return b && { cell: b, why: `(${b.x}, ${b.y}, ${b.z})에 ${bot.withI(inRoadBox(b) ? '지옥 도로' : bot.itemLabel(nameAt(b)))}` }
  }
  // the end of lane n joined to lane n - 1 too, so both ends are ways across (asked for: walking home it had to follow the ㄹ):
  // through the wall between them, as near this end as both are dug, on to the middle of that lane. null: nothing to join
  function linkLeg (D) {
    if (D.turn || D.lane < 2 || D.linked === D.lane) return null
    const from = D.axis === 'x' ? D.sx : D.sz
    for (let c = D.done - WIDE - 1; c >= PITCH + WIDE; c--) { // (nearer its start the way over from the last lane is there already)
      const T = { ...leg(D.la === 'x' ? 'z' : 'x', -D.ls, D.laneLat - (WIDE + 1) * D.ls, from + c * D.laneDir, PITCH - WIDE), y: D.y, kind: D.kind }
      const open = [0, 1].every(h => AIR_OR_LIQUID.test(nameAt(bot.roadCell(T, PITCH - 2 * WIDE - 1, 0, D.y + h)) || ''))
      if (open && ![0, 1].some(s => stopAt(T, s))) return T
    }
    return null
  }
  // the leg after this one, into D: lane → (joined to the last lane) → across to the next lane's place → back the other way.
  // false: no way across
  function nextLeg (D) {
    if (D.link) Object.assign(D, D.link, { link: null }) // (joined: on from the lane's end)
    else {
      const T = linkLeg(D); D.linked = D.lane
      if (T) { const { axis, dir, sx, sz, lat, len, done, back } = D; Object.assign(D, T, { link: { axis, dir, sx, sz, lat, len, done, back }, back: -5 }); return true }
    }
    if (D.slope) { // down the stairs: the lanes start here
      Object.assign(D, leg(D.la, D.d0, D.a0, D.laneLat, D.laneLen), { slope: 0, y: D.floor, back: 0 })
      return true
    }
    if (D.turn) {
      const dir = -D.laneDir; const lat = D.laneLat + PITCH * D.ls; const from = D.lat + (WIDE + 1) * dir
      const bound = dir === D.d0 ? D.a0 + D.d0 * (D.laneLen - 1) : D.a0
      Object.assign(D, leg(D.la, dir, from, lat, Math.max(0, (bound - from) * dir + 1)), { turn: false, lane: D.lane + 1, laneLat: lat, laneDir: dir, back: -5 })
      return true
    }
    const min = D.back ? -3 : 0 // (as far back as we've dug)
    if (!D.back && !D.done) return false
    const from = D.axis === 'x' ? D.sx : D.sz
    for (let c = Math.max(min, D.done - WIDE - 1); c >= min; c--) { // at the lane's end, else further back in it
      const T = { ...leg(D.la === 'x' ? 'z' : 'x', D.ls, D.laneLat + (WIDE + 1) * D.ls, from + c * D.laneDir, PITCH), y: D.y, kind: D.kind }
      if ([...Array(PITCH).keys()].some(s => stopAt(T, s))) continue
      Object.assign(D, T, { turn: true, back: -5 })
      return true
    }
    return false
  }
  // what's to do for slice s (the road's roadNext): lava, debris in sight, dig, pick up, floor; null = step onto it
  function mineNext (D, s) {
    const R = bot.state.road
    const flood = floodAt(D, s) && stopAt(D, s)
    if (flood) return { type: 'blocked', ...flood }
    const lava = bot.lavaToSeal(D, s)
    if (lava) return { type: 'seal', cell: lava }
    const dig = c => { const L = bot.lavaBehind(c, q => inLeg(D, q)); return L?.fill ? { type: 'seal', cell: L.fill } : { type: 'dig', cell: c, held: !!L, wet: L?.wet } } // (the lava or water on it first)
    const debris = bot.debrisInSight(D, s)
    if (debris?.through) return dig(debris.through) // (rock between it and where we reach it from)
    if (debris) { const a = debris.standAt ? null : dig(debris); return a?.cell.wet ? a : { type: 'debris', cell: debris } } // (lava behind it: shut right after, by the hole it leaves)
    const { lo, hi, high } = shapeOf(D); const y = floorAt(D, s)
    const toDig = c => mayMine(c) && !R.skipDig?.has(keyOf(c))
    for (let ps = Math.max(D.back, s - 3); ps < s; ps++) { // gravel that fell in behind
      const py = floorAt(D, ps)
      for (let l = lo; l <= hi; l++) for (let h = py + high; h >= py; h--) { const c = bot.roadCell(D, ps, l, h); if (toDig(c) && bot.reach(c) <= 5.3) { const a = dig(c); if (!a.held) return a } } // (held: lava or water on it we can't get at, it stays)
    }
    const b = stopAt(D, s)
    if (b) return { type: 'blocked', ...b }
    for (let i = lo; i <= hi; i++) { // side to side, each column top to bottom
      for (let h = y + high; h >= y; h--) {
        const l = s % 2 ? lo + hi - i : i; const c = bot.roadCell(D, s, l, h)
        if (nameAt(c) == null) return { type: 'unknown', cell: c }
        if (!toDig(c)) continue
        const a = dig(c)
        if (!a.wet || (!l && h <= y + 2)) return a // (water on it we can't shut: it stays as the wall, unless it's right where we walk)
      }
    }
    const item = bot.debrisItemNear(D, s)
    if (item) return { type: 'collect', item }
    const put = c => ({ type: toDig(c) ? 'dig' : 'place', cell: c }) // (a mushroom or the like growing there comes out first. Live: nothing goes into its cell, and the job stopped)
    for (const l of [0, -1, 1, -2, 2].filter(v => v >= lo && v <= hi)) { // the floor, where it's missing or hurts: cobblestone, the middle first
      const c = bot.roadCell(D, s, l, y - 1); const under = { ...c, y: c.y - 1 }
      if (bot.blockInfo(c.x, c.y, c.z)?.solid) { if (bot.hurtFloor(c) && toDig(c)) return { type: 'dig', cell: c }; continue }
      if (bot.placeable(c)) return put(c)
      // (stairs down through the open: a block under the step we stand on first, the next step hangs on that)
      const below = bot.roadCell(D, s - 1, l, y - 1)
      if (D.slope && !bot.blockInfo(below.x, below.y, below.z)?.solid && bot.placeable(below)) return put(below)
      if (!l) return bot.placeable(under) ? put(under) : { type: 'blocked', cell: c, why: `(${c.x}, ${c.y}, ${c.z})에 발판을 놓을 수 없는 빈 곳이` }
    }
    // water just shut out: on once the tunnel is dry (what's shut in one place may come in by the next hole, and behind us we'd miss it)
    if (kindOf(D).water && Date.now() - (R.shutAt || 0) < 6000) {
      for (let ps = Math.max(D.back || 0, s - 3); ps <= s; ps++) for (let l = lo; l <= hi; l++) for (let h = 0; h <= high; h++) { const c = bot.roadCell(D, ps, l, floorAt(D, ps) + h); if (/water/.test(nameAt(c) || '')) return { type: 'unknown', cell: c } }
    }
    // lava still running where we'd walk, or water at head height: it dries up once its source is shut. It doesn't: this lane ends here
    const hot = [-1, 0, 1].flatMap(l => [y, y + 1].map(h => bot.roadCell(D, s, l, h))).find(c => /lava/.test(nameAt(c) || '') || (c.y > y && kindOf(D).water && /water/.test(nameAt(c) || '')))
    if (!hot) { R.hotSince = 0; return null }
    R.hotSince = R.hotSince || Date.now()
    if (Date.now() - R.hotSince < 20000) return { type: 'unknown', cell: hot }
    R.hotSince = 0
    return { type: 'blocked', cell: hot, why: `(${hot.x}, ${hot.y}, ${hot.z})에 막지 못한 ${/lava/.test(nameAt(hot)) ? '용암이' : '물이'}` }
  }

  // ---- going home ----
  // out of the tunnels to where they start (straight through the lanes' walls when the way round is much longer; walked
  // once, it's a shortcut in the trail; with a pickaxe nearly worn out always the way round). Everything after that knows the way from there. false: already out
  function leaveMine (R, D, then) {
    const f = bot.feetCell(); const K = kindOf(D)
    if (D.approach || bot.state.world.dimension !== K.dim || Date.now() - (R.leftAt || 0) < 60000 || bot.dist3d(f, D.start) <= 3 || !inMine(D, f)) return false // (well away from the tunnels: live, on its way home it was sent back to them)
    bot.roadBusy(R, 'travel')
    // (stuck on the way: go on from there. Live: taken for out, it dropped 900 stone on the stairs and picked them up again)
    const out = r => { if (bot.state.road !== R) return; if (r === 'ok' || noHeadway(R)) R.leftAt = Date.now(); bot.roadFree(R); then?.() }
    const direct = bot.goodPick() // (live 2027-01-01: straight through and up to the top, 439 blocks dug with the pickaxe it was going to change)
    if (!K.stairs) bot.digWalkTo(D.start, out, { direct })
    else if (onStairs(D, f)) bot.digWalkTo(D.start, out)
    else bot.digWalkTo(D.foot, r => { if (bot.state.road === R && r === 'ok') bot.digWalkTo(D.start, out); else out(r) }, { direct }) // to the foot of the stairs, then up them (not from where falling gravel stopped it. Live: a new way to the top from there)
    return true
  }
  // a way that ended short: true once it got us nowhere three times running (live: given up 20 steps below the chest, two
  // steps further up each time)
  function noHeadway (R) {
    const f = bot.feetCell(); const w = R.short; const n = w && bot.dist3d(w.at, f) < 1.5 ? w.n + 1 : 1
    R.short = { at: f, n, all: (w?.all || 0) + 1 }
    return n >= 3 || R.short.all >= 60
  }
  const onStairs = (D, f) => { // on the staircase from the start to the tunnels (or right beside it)
    if (!D.foot) return false
    const a = (f[D.la] - D.start[D.la]) * D.d0; const n = Math.abs(D.foot[D.la] - D.start[D.la]); const l = f[D.la === 'x' ? 'z' : 'x'] - D.laneLat0
    return a >= 0 && a < n && l >= -1 && l <= 2 && Math.abs(f.y - (D.start.y + Math.sign(D.foot.y - D.start.y) * a)) <= 2
  }
  // where stone thrown away would be walked over again: the stairs, and the way from them to the chest
  function onOurWay (c) {
    const D = bot.data.mine
    if (!mineHere() || !D.foot || !kindOf(D).stairs) return false
    const near = (a, b) => { // (seen from above, 3 blocks either side)
      const dx = b.x - a.x; const dz = b.z - a.z; const t = Math.max(0, Math.min(1, ((c.x - a.x) * dx + (c.z - a.z) * dz) / (dx * dx + dz * dz || 1)))
      return Math.hypot(c.x - a.x - t * dx, c.z - a.z - t * dz) < 3.5
    }
    const chest = bot.data.chests[mineChests()[0]]
    return near(D.start, D.foot) || (!!chest && near(D.start, chest))
  }
  // down in what the job has dug
  const inMine = (D, f) => (Math.abs(f.y - (D.floor ?? D.y)) <= HIGH && bot.dist2d(f, D.foot || D.start) <= Math.hypot(D.laneLen, D.lane * 7) + 10) || onStairs(D, f)

  // ---- getting to a mine with stairs ----
  // out in the open (not in its tunnels, nor fallen into a cave below): there we only walk, never dig
  function aboveMine () {
    const D = bot.data.mine
    if (!mineHere() || !kindOf(D).stairs || bot.state.world.dimension !== kindOf(D).dim) return false
    const f = bot.feetCell()
    if (D.approach || f.y > D.start.y - 3) return true
    if (inMine(D, f)) return false
    for (let y = f.y + 2; y < f.y + 200 && y < 320; y++) { const b = bot.blockInfo(f.x, y, f.z); if (b?.solid && !/leaves/.test(b.name)) return false }
    return true
  }
  // down in the job's tunnels (also while it's stopped), or anywhere in the nether for the debris: no pit to climb out of
  const inTunnels = () => mineHere() && !bot.data.mine.finishedAt && bot.state.world.dimension === kindOf(bot.data.mine).dim && !aboveMine()
  // down in the mine, going to `to` outside it: the way we made to the foot of the stairs, then up them (live 2027-01-01: our trail
  // all the way to the top took an older hole beside the stairs, a few cells shorter and filled in since: so only the tunnels). The debris mine has
  // no one way out: all the way there, if we've walked it, e.g. to the portal. null: no such way
  function wayOut (to) {
    const D = bot.data.mine; const f = bot.feetCell()
    if (!mineHere() || D.approach || bot.state.world.dimension !== kindOf(D).dim) return null
    if (!kindOf(D).stairs) return inMine(D, f) && to.y != null && bot.dist2d(f, to) > 64 ? bot.trailRoute(to) : null
    if (!D.foot || bot.dist3d(f, D.start) <= 3 || (to.y != null && to.y < D.start.y - 3 && inMine(D, to))) return null
    const on = onStairs(D, f)
    const way = on || bot.dist3d(f, D.foot) <= 3 ? [] : f.y < D.start.y - 10 ? bot.trailRoute(D.foot, c => inMine(D, c) || c.y <= f.y) : null // (10 down: not from a cellar by the chests)
    if (!way) return null
    const down = Math.sign(D.foot.y - D.start.y)
    for (let n = Math.abs((on ? f : D.foot)[D.la] - D.start[D.la]); n >= 0; n--) way.push({ ...D.start, y: D.start.y + down * n, [D.la]: D.start[D.la] + D.d0 * n })
    return way
  }
  // above ground we only walk: to the start, then the way we made. done('arrived' | why not)
  function mineEntry (done) {
    const D = bot.data.mine; const f = bot.feetCell()
    if (!D?.active || D.approach || !aboveMine() || onStairs(D, f) || bot.dist3d(f, D.start) <= 3) return false
    walkToStart(D, done)
    return true
  }
  // back to where we died in the tunnels: to the stairs on foot, the rest the way we made. false: not our tunnels
  function mineReturn (t, done, keepOn = null) {
    const D = bot.data.mine
    if (!mineHere() || !D.active || D.approach || bot.state.world.dimension !== kindOf(D).dim || (kindOf(D).stairs && !inMine(D, t))) return false
    const dig = () => bot.digWalkTo(t, r => done(r === 'ok' ? 'arrived' : 'noway'), { maxSteps: 600, keepOn })
    if (!mineEntry(r => (r === 'arrived' ? dig() : done(r)))) dig()
    return true
  }
  function walkToStart (D, done) {
    const S = D.start
    bot.startGoto({ x: S.x + 0.5, y: S.y ?? undefined, z: S.z + 0.5 }, { silent: true, task: true, yTol: 1.5, timeoutSec: Math.max(120, Math.ceil(bot.dist2d(bot.state.me.pos, S) * 1.5)), onDone: done })
  }
  // the first time: the stairs are laid out from where we come to stand
  function mineApproach (R, D) {
    const f = bot.feetCell(); const S = D.start
    if (bot.blockInfo(f.x, f.y, f.z)?.solid) f.y++ // (halfway up a step: our height is still inside the block we're getting onto)
    if (bot.dist2d(bot.state.me.pos, { x: S.x + 0.5, z: S.z + 0.5 }) < 1.5 && (S.y == null || Math.abs(f.y - S.y) <= 1.5) && bot.blockInfo(f.x, f.y - 1, f.z)?.solid) {
      const s = { x: S.x, y: f.y, z: S.z } // (from the very cell asked for, unless there's no standing on it)
      return layStairs(D, bot.blockInfo(s.x, s.y - 1, s.z)?.solid && !bot.blockInfo(s.x, s.y, s.z)?.solid ? s : f)
    }
    bot.roadBusy(R, 'travel')
    walkToStart(D, r => {
      if (bot.state.road !== R) return
      bot.roadFree(R)
      if (r === 'arrived') return
      R.entryFails = (R.entryFails || 0) + 1
      if (R.entryFails >= 3) { bot.roadSay(`시작할 곳 (${S.x}, ${S.z})까지 걸어갈 길이 없어서 멈췄어요. 그 자리로 데려다 주고 ${bot.PREFIX}mine 으로 이어서 해요`); bot.stopRoad(true) }
    })
  }
  // the staircase from f that way, and the first thing in its way (as far as the received map goes)
  function stairsFrom (D, f, la, d0) {
    const n = Math.abs(D.floor - f.y); const slope = Math.sign(D.floor - f.y); const lat = la === 'x' ? f.z : f.x
    const T = { kind: D.kind, ...leg(la, d0, f[la] + d0, lat, n), slope, y: f.y + slope }
    for (let s = 0; s < n; s++) { const stop = stopAt(T, s); if (stop) return { T, stop } }
    const L = { kind: D.kind, ...leg(la, d0, f[la] + d0 * (n + 1), lat, D.laneLen), y: D.floor } // (and the first of the lane: a lava lake at the foot ends the job at once)
    for (let s = 0; s <= WIDE; s++) { const stop = stopAt(L, s); if (stop) return { T, stop } }
    return { T }
  }
  function layStairs (D, f) {
    const { T, stop } = stairsFrom(D, f, D.la, D.d0); const n = T.len
    if (stop) { // (said before a block is dug, with the ways that are free)
      const free = Object.keys(DIR_KO).filter(k => !stairsFrom(D, f, k[0], Number(k.slice(1))).stop).map(k => DIR_KO[k])
      bot.roadSay(`(${f.x}, ${f.y}, ${f.z})에서 ${DIR_KO[D.la + D.d0]}으로는 계단을 못 만들어요: ${stop.why} 있어요. ${free.length ? `${free.join('·')}은 비어 있으니 그 방향으로 다시 시켜 주세요` : '다른 자리에서 다시 시켜 주세요'}`)
      return bot.stopRoad(true)
    }
    const foot = { ...f, y: D.floor }; foot[D.la] += D.d0 * n; const lat = T.lat
    Object.assign(D, T, n ? {} : { slope: 0, len: D.laneLen }, { approach: false, start: { ...f }, foot, a0: foot[D.la] + D.d0, laneLat: lat, laneLat0: lat })
    bot.saveData()
    if (n) bot.roadSay(`(${f.x}, ${f.y}, ${f.z})에서 높이 ${D.floor}까지 계단 ${n}칸을 만들게요 (폭 2칸, 높이 3칸)`)
  }
  // enough gathered (or a tool about to break): back to the supply chest and report. true: we're on it
  function mineHoming (R, D) {
    const now = Date.now(); const got = mineGot(D)
    if (!D.home && got >= D.want) { // (what we picked up is partly a guess until the server sends the inventory)
      if (!R.sureAt) { R.sureAt = now + 2000; bot.askInventory() }
      if (now < R.sureAt) return true
      goHome(D, 'done'); bot.roadSay(`${got}개를 다 모았어요. ${mineChests().length ? '보급 상자로' : '시작한 곳으로'} 돌아갈게요`)
    }
    if (D.home === 'done' && got < D.want && !bot.state.deathLoot) { D.home = null; R.sureAt = 0; bot.saveData() } // (lost some on the way)
    if (!D.home) return false
    if (leaveMine(R, D)) return true
    if (D.home === 'stop' && bot.storeGathered(R)) return true
    const c = bot.data.chests[mineChests()[0]]; const dim = c?.dim || 'overworld'
    if (!c || R.homeFails >= 3 || (dim === bot.state.world.dimension && bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 4)) { finishMine(D, c && !(R.homeFails >= 3)); return true }
    bot.roadBusy(R, 'travel')
    if (dim !== bot.state.world.dimension) { R.homeFails = (R.homeFails || 0) + 1; bot.roadTrip(R, dim, 'toChest', { c }); return true }
    const cell = bot.chestStandCell(c) || { x: c.x + 1, y: c.y, z: c.z }
    bot.digWalkTo({ x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) }, r => { if (r !== 'ok') { if (noHeadway(R)) R.homeFails = 3; bot.log('warn', `[${bot.workName()}] 보급 상자로 못 갔어요: ${r}`) } bot.roadFree(R) })
    return true
  }
  function goHome (D, why) { D.home = why; bot.saveData() }
  function finishMine (D, atChest) {
    const st = D.stats; const got = mineGot(D); const done = D.home === 'done'; const left = got - (D.stored || 0)
    const where = atChest ? '보급 상자 앞에 있어요' : `지금 위치: ${bot.fmt(bot.toFeet(bot.state.me.pos))}`
    if (D.home === 'stop') bot.roadSay(`멈췄어요 (${got}/${D.want}개${storedKo(D)}). ${left ? `${left}개는 상자에 못 넣어서 가방에 있어요. ` : ''}${where}. ${bot.PREFIX}mine 으로 이어서 해요`)
    else if (!done) bot.roadSay(`도구가 거의 닳아서 멈췄어요 (${got}/${D.want}개${storedKo(D)}). ${where}. 새 도구를 주고 ${bot.PREFIX}mine 으로 이어서 해요`)
    else bot.say(`${kindOf(D).ko} ${got}개를 다 모았어요${storedKo(D)}! ${Math.round((Date.now() - D.startedAt) / 60000)}분 동안 ${D.lane}줄, ${st.slices || 0}칸을 팠어요${st.lava ? `, 용암 ${st.lava}번 막음` : ''}${st.water ? `, 물 ${st.water}번 막음` : ''}${st.deaths ? `, ${st.deaths}번 죽음` : ''}. ${where}`)
    bot.stopRoad(true)
    D.home = null; if (done) { D.finishedAt = Date.now() }
    bot.saveData()
  }

  // ---- commands ----
  const mineUsage = () => `사용법: ${bot.PREFIX}mine <잔해|다이아> <모을 개수> <직진 칸수> [왼쪽|오른쪽] [동|서|남|북] [x z | x y z] [높이 <굴 높이>] (비우면 왼쪽, 봇이 보는 방향, 봇 자리, 높이는 잔해 ${KINDS.debris.floor}·다이아 ${KINDS.diamond.floor}. 다이아는 그 자리에서 굴 높이까지 계단을 만들어요) / ${bot.PREFIX}mine 개수 <개수> / ${bot.PREFIX}mine stop|status|cancel / ${bot.PREFIX}mine chest <상자 이름...> / ${bot.PREFIX}mine to <보관 상자 이름...>`
  const DIRS = { x1: /^(동|동쪽|east|e)$/i, 'x-1': /^(서|서쪽|west|w)$/i, z1: /^(남|남쪽|south|s)$/i, 'z-1': /^(북|북쪽|north|n)$/i }
  const DIR_KO = { x1: '동쪽', 'x-1': '서쪽', z1: '남쪽', 'z-1': '북쪽' }
  function setupMine (words, reply) {
    const kind = Object.keys(KINDS).find(k => words.some(w => KINDS[k].words.test(w))); const K = KINDS[kind]
    if (!K) return reply(mineUsage())
    const h = words.findIndex(w => /^(높이|height)$/i.test(w)); const floorAsked = h < 0 ? null : Math.floor(Number(words[h + 1] || NaN))
    const rest = words.filter((w, i) => !K.words.test(w) && !(h >= 0 && (i === h || i === h + 1)))
    const right = rest.some(w => /^(right|오른쪽|오른|우)$/i.test(w))
    const way = Object.keys(DIRS).find(k => rest.some(w => DIRS[k].test(w)))
    const nums = rest.filter(w => /^-?\d+(\.\d+)?$/.test(w)).map(w => Math.floor(Number(w)))
    const known = w => /^-?\d+(\.\d+)?$/.test(w) || /^(right|오른쪽|오른|우|left|왼쪽|왼|좌)$/i.test(w) || Object.values(DIRS).some(re => re.test(w))
    if (Number.isNaN(floorAsked) || !rest.every(known) || ![2, 4, 5].includes(nums.length)) return reply(mineUsage())
    const [want, laneLen] = nums
    if (want < 1 || want > 640) return reply('모을 개수는 1~640개 사이로 적어주세요')
    if (laneLen < 8 || laneLen > 500) return reply('직진 칸수는 8~500칸 사이로 적어주세요')
    const where = bot.DIM_KO[K.dim]
    if (nums.length === 2 && (bot.state.world.dimension !== K.dim || !bot.state.me.pos)) return reply(`지금 ${K.dim === 'nether' ? '지옥에' : '지상에'} 있지 않아서 시작할 ${where} 좌표가 필요해요 (끝에 x z 또는 x y z)`)
    const f = bot.state.me.pos && bot.feetCell()
    // (debris: the start is on the tunnels' height. Diamonds: the start is where the stairs begin, its height found by standing there)
    const [x, sy, z] = nums.length === 5 ? nums.slice(2) : nums.length === 4 ? [nums[2], null, nums[3]] : [f.x, K.stairs ? f.y : null, f.z]
    const y = floorAsked ?? (K.stairs ? K.floor : sy ?? K.floor)
    if (Math.abs(x) > 3750000 || Math.abs(z) > 3750000) return reply('좌표가 월드 밖이에요')
    if (y < K.min || y > K.max) return reply(K.stairs ? `${K.ko}는 높이 ${K.min}~${K.max} 사이에서 캐요` : `높이가 지옥 기반암에 너무 가까워요 (y ${K.min}~${K.max} 사이로 해주세요)`)
    const have = mineGot({ kind }); if (have >= want) return reply(`가방에 이미 ${bot.withI(K.ko)} ${have}개 있어요. 가방에 든 개수로 세니 그보다 많이 적어 주세요`)
    const yaw = (((bot.state.me.yaw || 0) % 360) + 360) % 360 // 0 south, 90 west, 180 north, 270 east
    const to = way || ['z1', 'x-1', 'z-1', 'x1'][Math.round(yaw / 90) % 4]
    const la = to[0]; const d0 = Number(to.slice(1))
    const ls = (la === 'x' ? -d0 : d0) * (right ? -1 : 1) // (left of east is north, left of south is east)
    const a0 = (la === 'x' ? x : z) + d0; const lat = la === 'x' ? z : x
    bot.cancelTasks()
    bot.pauseWork()
    bot.data.mine = { kind, worldKey: bot.shared.worldKey, want, laneLen, ls, d0, la, a0, start: { x, y: K.stairs ? sy : y, z }, ...(K.stairs ? { approach: true, floor: y } : {}), lane: 1, laneLat: lat, laneDir: d0, turn: false, back: 0, y, ...leg(la, d0, a0, lat, laneLen), active: true, startedAt: Date.now(), stats: {} }
    bot.saveData()
    const at = `${where} (${[x, K.stairs ? sy : y, z].filter(v => v != null).join(', ')})에서 `
    reply(`${K.ko} ${want}개를 모을게요: ${at}${K.stairs ? `높이 ${y}까지 계단(폭 2칸, 높이 3칸)을 만든 뒤 ` : ''}${DIR_KO[to]}으로 ${laneLen}칸씩, 줄이 끝나면 ${right ? '오른쪽' : '왼쪽'}(${DIR_KO[(la === 'x' ? 'z' : 'x') + ls]})으로 옮겨 가며 5×5 굴을 파요`)
    if (!mineChests().length) reply(`보급 상자가 아직 없어요: ${bot.PREFIX}mine chest <상자 이름> [이름...] (${K.stairs ? '' : '돌·'}곡괭이·음식·무기·방어구를 꺼내 와요)`)
  }
  const mineProgress = D => `${kindOf(D).ko} ${mineGot(D)}/${D.want}개${storedKo(D)}, ${D.approach ? '시작할 곳으로 가는 중' : D.slope ? `계단 ${D.done}/${D.len}칸` : `${D.lane}번째 줄 ${D.link ? '끝을 옆 줄과 잇는 중' : D.turn ? '끝에서 옆으로 옮기는 중' : `${D.done}/${D.len}칸`}`}`
  function mineStatus () {
    const D = bot.data.mine
    if (!D || !mineHere()) return '광물 모으기 작업이 없어요'
    const how = D.finishedAt ? '완료' : !D.active ? '멈춤' : bot.state.road?.waitUntil > Date.now() ? '보급 기다리는 중' : D.home ? '돌아가는 중' : '작업 중'
    return `${mineProgress(D)} (${how}) / 지금까지 ${D.stats.slices || 0}칸 / ${kindOf(D).fillKo} ${bot.cobbleCount()}개 / 보급 상자: ${mineChests().join(', ') || '없음'} / 보관 상자: ${bot.jobChests('mineTo').join(', ') || '없음 (모은 것은 보급 상자에 넣어요)'}`
  }
  function mineCommand (arg, reply) { // !mine [잔해 …] | stop | status | cancel | count <n> | chest <names> | to <names>
    const words = arg ? arg.split(/\s+/) : []; const sub = (words[0] || '').toLowerCase(); const D = mineHere() ? bot.data.mine : null
    if (!sub) {
      if (!D || D.finishedAt) return reply(mineUsage())
      bot.cancelTasks(); bot.pauseWork()
      D.active = true; if (D.home === 'stop') D.home = null
      bot.saveData()
      return reply(`이어서 할게요: ${mineProgress(D)}`)
    }
    if (['stop', '멈춰', '정지', 'pause'].includes(sub)) {
      if (!D?.active) return reply('하고 있는 광물 모으기 작업이 없어요')
      // (asked for: back to the supply chest first, with everything gathered into the chests. Told again on the way, or !stop: right here)
      const here = D.home === 'stop' || !mineChests().length
      bot.stopRoad(true)
      if (here) { D.home = null; bot.saveData(); return reply(`멈췄어요: ${mineProgress(D)}. ${bot.PREFIX}mine 으로 이어서 해요`) }
      D.active = true; goHome(D, 'stop')
      return reply(`그만 캐고 보급 상자로 돌아가서 모은 것을 넣은 뒤 멈출게요: ${mineProgress(D)}. 여기서 바로 멈추려면 ${bot.PREFIX}mine stop 을 한 번 더 해요`)
    }
    if (['status', '상태'].includes(sub)) return reply(mineStatus())
    if (['cancel', '취소', '삭제'].includes(sub)) { if (D?.active) bot.stopRoad(true); bot.data.mine = null; bot.saveData(); return reply('광물 모으기 작업을 지웠어요') }
    if (['count', '개수'].includes(sub)) { // (only how many: the place, the lanes dug and what's in the chests stay)
      if (!D) return reply('광물 모으기 작업이 없어요')
      const n = Number(words[1]); const got = mineGot(D)
      if (!words[1]) return reply(`모을 개수: ${D.want}개 (지금 ${got}개, 바꾸기: ${bot.PREFIX}mine 개수 <개수>)`)
      if (!Number.isInteger(n) || n < 1 || n > 9999) return reply('모을 개수는 1~9999개 사이로 적어주세요')
      if (n <= got) return reply(`벌써 ${got}개를 모았어요. 그보다 많이 적어 주세요 (그만하려면 ${bot.PREFIX}mine stop)`)
      D.want = n; D.finishedAt = null; if (D.home === 'done') D.home = null
      bot.saveData()
      return reply(`모을 개수를 바꿨어요: ${mineProgress(D)}${D.active ? '' : `. ${bot.PREFIX}mine 으로 이어서 해요`}`)
    }
    const to = ['to', '보관'].includes(sub)
    if (to || ['chest', '상자'].includes(sub)) {
      const list = words.slice(1).join(' ').split(/\s*,\s*|\s+/).filter(Boolean)
      if (to && !list.length) return reply(`광물 모으기 보관 상자: ${bot.jobChests('mineTo').join(', ') || '없음'} (바꾸기: ${bot.PREFIX}mine to <상자 이름> [이름...], 지우기: ${bot.PREFIX}mine to none. 안 정하면 모은 것을 보급 상자에 넣어요)`)
      if (!list.length) return reply(`광물 모으기 보급 상자: ${mineChests().join(', ') || '없음'} (바꾸기: ${bot.PREFIX}mine chest <상자 이름> [이름...], 지우기: ${bot.PREFIX}mine chest none. 안 정하면 지옥 도로 보급 상자를 써요)`)
      if (/^(none|없음)$/i.test(list[0])) { bot.setJobChests(to ? 'mineTo' : 'mine', [], '!mine'); return reply(`광물 모으기 ${to ? '보관' : '보급'} 상자를 지웠어요`) }
      const real = list.map(n => bot.findChestName(n)); const bad = list.filter((n, i) => !real[i])
      if (bad.length) return reply(`없는 상자예요: ${bad.join(', ')} (${bot.PREFIX}chest add <이름> 으로 먼저 정해요)`)
      bot.setJobChests(to ? 'mineTo' : 'mine', real, '!mine')
      if (to) return reply(`광물 모으기 보관 상자: ${bot.jobChests('mineTo').map(n => `${n}(${bot.DIM_KO[bot.data.chests[n].dim || 'overworld']})`).join(', ')}. 보급하러 갈 때마다 모은 잔해·다이아를 여기에 먼저 넣어요`)
      return reply(`광물 모으기 보급 상자: ${mineChests().map(n => `${n}(${bot.DIM_KO[bot.data.chests[n].dim || 'overworld']})`).join(', ')}. 조약돌·다이아몬드 곡괭이·음식·무기·방어구를 여기서 꺼내 오고, 다 모으면 여기로 돌아와요`)
    }
    setupMine(words, reply)
  }
  if (process.env.BOT_TEST) global.__botMine = { nextLeg, isBuilt, mayMine }

  return { aboveMine, floorAt, goHome, inLeg, inTunnels, isGround, kindOf, leaveMine, mayMine, mineApproach, mineChests, mineCommand, mineEntry, mineGot, mineHere, mineHoming, mineNext, mineProgress, mineReturn, mineStatus, nextLeg, noteMinePlaced, noteStored, onOurWay, shapeOf, wayOut }
}
