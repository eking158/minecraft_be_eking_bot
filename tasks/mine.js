// mine (!mine): gathering an ore in the nether, ancient debris first. The digging itself (lava, fights, supplies,
// deaths, retreating, the trail) is the nether road's loop (tasks/road.js): while a mine is active it works on data.mine
// instead of data.road. Here: the shape of the tunnel, what may be broken, and going home at the end.
//
// data.mine (saved) = one leg of the tunnel in the road's terms { axis, dir, sx, sz, lat, y, len, done } plus the job:
// { kind: 'debris', want, base (debris carried at the start), laneLen, ls (±1: which side, on the other axis), d0
// (the first lane's direction), la (the lanes' axis), a0 (where the lanes start on it), start (the cell we work from
// first), lane, laneLat, laneDir, turn, back (the lowest slice before this leg that's dug too), placed, home, … }
//
// 5 wide × 5 high, no walls. Lanes run there and back (ㄹ), 7 apart: the two blocks left between them are each seen
// from one side, so no debris is passed by. A lane ends where something built comes up; the next one starts from there.
const WIDE = 2 // laterals -2..2
const HIGH = 4 // heights y..y+4
const PITCH = 7
const DEBRIS_Y = 14 // the floor: most ancient debris lies round y 16, the middle of the 5 high
// what the nether is made of by itself, and may be broken (asked for: nothing else, and no glowstone)
const NETHER_NATURAL = /^(netherrack|ancient_debris|quartz_ore|nether_gold_ore|gravel|soul_sand|soul_soil|basalt|blackstone|magma|(crimson|warped)_(nylium|stem|fungus|roots)|nether_wart_block|warped_wart_block|shroomlight|nether_sprouts|weeping_vines|twisting_vines|brown_mushroom|red_mushroom|fire|soul_fire)$/
// … but bastions and people build with these too: only broken with nothing built close by
const ALSO_BUILT = /^(basalt|blackstone|(crimson|warped)_stem|nether_wart_block|warped_wart_block|shroomlight)$/
const NOTHING = /^(air|cave_air|void_air|(flowing_)?(lava|water)|glowstone)$/
const leg = (axis, dir, from, lat, len) => ({ axis, dir, sx: axis === 'x' ? from : lat, sz: axis === 'x' ? lat : from, lat, len, done: 0 })

module.exports = function install (bot) {
  const nameAt = c => bot.blockInfo(c.x, c.y, c.z)?.name
  const keyOf = c => `${c.x},${c.y},${c.z}`
  const mineHere = () => !!bot.data.mine && bot.data.mine.worldKey === bot.shared.worldKey
  const mineGot = D => Math.max(0, bot.state.inventory.reduce((n, it) => n + (it?.name === 'ancient_debris' ? it.count : 0), 0) - D.base)
  const mineChests = () => (bot.data.mineChests?.length ? bot.data.mineChests : bot.data.roadChests || []).filter(n => bot.data.chests[n])

  // ---- what may be broken ----
  function ourBlocks (D) { // the blocks we put down ourselves (kept over a restart; live: a seal of dirt, taken for someone's)
    if (bot.state.minePlaced?.D !== D) bot.state.minePlaced = { D, set: new Set(D.placed || []) }
    return bot.state.minePlaced.set
  }
  function noteMinePlaced (c) {
    const D = bot.data.mine; const set = ourBlocks(D)
    if (set.has(keyOf(c))) return
    set.add(keyOf(c)); D.placed = [...(D.placed || []), keyOf(c)].slice(-5000)
  }
  // this world's nether road (its 7×6, also where it's still only planned or dug)
  function inRoadBox (c) {
    const Q = bot.data.road
    if (!Q || !bot.roadHere()) return false
    const a = (Q.axis === 'x' ? c.x - Q.sx : c.z - Q.sz) * Q.dir; const l = (Q.axis === 'x' ? c.z : c.x) - Q.lat
    return a >= -1 && a <= Q.len && Math.abs(l) <= 3 && c.y >= Q.y - 1 && c.y <= Q.y + 4
  }
  const foreign = (c, n) => !!n && !NOTHING.test(n) && !NETHER_NATURAL.test(n) && !ourBlocks(bot.data.mine).has(keyOf(c))
  // (nor do the job's own supply chests: live, one behind the start in natural blackstone ended the job at once. A big chest is saved as one of its halves)
  const ourChest = (q, n) => /chest|barrel|shulker/.test(n) && mineChests().some(k => { const s = bot.data.chests[k]; return (s.dim || 'overworld') === 'nether' && s.y === q.y && Math.abs(s.x - q.x) + Math.abs(s.z - q.z) <= 1 })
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
    return foreign(c, n) || (ALSO_BUILT.test(n || '') && builtNearby(c))
  }
  const mayMine = c => { const n = nameAt(c); return !!n && !NOTHING.test(n) && !isBuilt(c) }

  // ---- the shape ----
  // something built in or right round slice s (or the one behind it): the cell, else null. Glowstone stays where it is;
  // in our way it ends the lane too
  function blockedIn (D, s) {
    for (const ds of [0, 1]) {
      for (let l = -WIDE - 1; l <= WIDE + 1; l++) {
        for (let h = D.y - 1; h <= D.y + HIGH + 1; h++) { const c = bot.roadCell(D, s + ds, l, h); if (isBuilt(c)) return c }
      }
    }
    for (const h of [D.y, D.y + 1]) { const c = bot.roadCell(D, s, 0, h); if (nameAt(c) === 'glowstone') return c }
    return null
  }
  // the leg after this one, into D: lane → across to the next lane's place → back the other way. false: no way across
  function nextLeg (D) {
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
      const T = { ...leg(D.la === 'x' ? 'z' : 'x', D.ls, D.laneLat + (WIDE + 1) * D.ls, from + c * D.laneDir, PITCH), y: D.y }
      if ([...Array(PITCH).keys()].some(s => blockedIn(T, s))) continue
      Object.assign(D, T, { turn: true, back: -5 })
      return true
    }
    return false
  }
  // what's to do for slice s (the road's roadNext): lava, debris in sight, dig, pick up, floor; null = step onto it
  function mineNext (D, s) {
    const R = bot.state.road
    const lava = bot.lavaToSeal(D, s)
    if (lava) return { type: 'seal', cell: lava }
    const debris = bot.debrisInSight(D, s)
    if (debris) return { type: 'debris', cell: debris }
    const toDig = c => mayMine(c) && !R.skipDig?.has(keyOf(c))
    for (let ps = Math.max(D.back, s - 3); ps < s; ps++) { // gravel that fell in behind
      for (let l = -WIDE; l <= WIDE; l++) for (let h = D.y + HIGH; h >= D.y; h--) { const c = bot.roadCell(D, ps, l, h); if (toDig(c) && bot.reach(c) <= 5.3) return { type: 'dig', cell: c } }
    }
    const b = blockedIn(D, s)
    if (b) return { type: 'blocked', cell: b, why: `(${b.x}, ${b.y}, ${b.z})에 ${bot.withI(inRoadBox(b) ? '지옥 도로' : bot.itemLabel(nameAt(b)))}` }
    for (let i = -WIDE; i <= WIDE; i++) { // side to side, each column top to bottom
      for (let h = D.y + HIGH; h >= D.y; h--) {
        const c = bot.roadCell(D, s, s % 2 ? -i : i, h)
        if (nameAt(c) == null) return { type: 'unknown', cell: c }
        if (toDig(c)) return { type: 'dig', cell: c }
      }
    }
    const item = bot.debrisItemNear(D, s)
    if (item) return { type: 'collect', item }
    for (const l of [0, -1, 1, -2, 2]) { // the floor, where it's missing or hurts: cobblestone, the middle first
      const c = bot.roadCell(D, s, l, D.y - 1); const under = { ...c, y: c.y - 1 }
      if (bot.blockInfo(c.x, c.y, c.z)?.solid) { if (bot.hurtFloor(c) && toDig(c)) return { type: 'dig', cell: c }; continue }
      if (bot.placeable(c)) return { type: 'place', cell: c }
      if (!l) return bot.placeable(under) ? { type: 'place', cell: under } : { type: 'blocked', cell: c, why: `(${c.x}, ${c.y}, ${c.z})에 발판을 놓을 수 없는 빈 곳이` }
    }
    // lava still running where we'd walk: it dries up once its source is shut. It doesn't: this lane ends here
    const hot = [-1, 0, 1].flatMap(l => [D.y, D.y + 1].map(h => bot.roadCell(D, s, l, h))).find(c => /lava/.test(nameAt(c) || ''))
    if (!hot) { R.hotSince = 0; return null }
    R.hotSince = R.hotSince || Date.now()
    if (Date.now() - R.hotSince < 20000) return { type: 'unknown', cell: hot }
    R.hotSince = 0
    return { type: 'blocked', cell: hot, why: `(${hot.x}, ${hot.y}, ${hot.z})에 막지 못한 용암이` }
  }

  // ---- going home ----
  // out of the tunnels to where they start (straight through the lanes' walls when the way round is much longer; walked
  // once, it's a shortcut in the trail). Everything after that knows the way from there. false: already out
  function leaveMine (R, D, then) {
    const f = bot.feetCell()
    if (bot.state.world.dimension !== 'nether' || Date.now() - (R.leftAt || 0) < 60000 || Math.abs(f.y - D.y) > HIGH || bot.dist3d(f, D.start) <= 3 ||
      bot.dist2d(f, D.start) > Math.hypot(D.laneLen, D.lane * 7) + 10) return false // (well away from the tunnels: live, on its way home it was sent back to them)
    bot.roadBusy(R, 'travel')
    bot.digWalkTo(D.start, () => { if (bot.state.road !== R) return; R.leftAt = Date.now(); bot.roadFree(R); then?.() }, { direct: true })
    return true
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
    const c = bot.data.chests[mineChests()[0]]; const dim = c?.dim || 'overworld'
    if (!c || R.homeFails >= 3 || (dim === bot.state.world.dimension && bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 4)) { finishMine(D, c && !(R.homeFails >= 3)); return true }
    bot.roadBusy(R, 'travel')
    if (dim !== bot.state.world.dimension) { R.homeFails = (R.homeFails || 0) + 1; bot.roadTrip(R, dim, 'toChest', { c }); return true }
    const cell = bot.chestStandCell(c) || { x: c.x + 1, y: c.y, z: c.z }
    bot.digWalkTo({ x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) }, r => { if (r !== 'ok') { R.homeFails = (R.homeFails || 0) + 1; bot.log('warn', `[${bot.workName()}] 보급 상자로 못 갔어요: ${r}`) } bot.roadFree(R) })
    return true
  }
  function goHome (D, why) { D.home = why; bot.saveData() }
  function finishMine (D, atChest) {
    const st = D.stats; const got = mineGot(D); const done = D.home === 'done'
    const where = atChest ? '보급 상자 앞에 있어요' : `지금 위치: ${bot.fmt(bot.toFeet(bot.state.me.pos))}`
    if (!done) bot.roadSay(`도구가 거의 닳아서 멈췄어요 (${got}/${D.want}개). ${where}. 새 도구를 주고 ${bot.PREFIX}mine 으로 이어서 해요`)
    else bot.say(`고대의 잔해 ${got}개를 다 모았어요! ${Math.round((Date.now() - D.startedAt) / 60000)}분 동안 ${D.lane}줄, ${st.slices || 0}칸을 팠어요${st.lava ? `, 용암 ${st.lava}번 막음` : ''}${st.deaths ? `, ${st.deaths}번 죽음` : ''}. ${where}`)
    bot.stopRoad(true)
    D.home = null; if (done) { D.finishedAt = Date.now(); D.placed = [] }
    bot.saveData()
  }

  // ---- commands ----
  const mineUsage = () => `사용법: ${bot.PREFIX}mine 잔해 <모을 개수> <직진 칸수> [왼쪽|오른쪽] [동|서|남|북] [x z | x y z] (지옥 좌표. 비우면 왼쪽, 봇이 보는 방향, 봇 자리, 높이 ${DEBRIS_Y}) / ${bot.PREFIX}mine stop|status|cancel / ${bot.PREFIX}mine chest <상자 이름...>`
  const DIRS = { x1: /^(동|동쪽|east|e)$/i, 'x-1': /^(서|서쪽|west|w)$/i, z1: /^(남|남쪽|south|s)$/i, 'z-1': /^(북|북쪽|north|n)$/i }
  const DIR_KO = { x1: '동쪽', 'x-1': '서쪽', z1: '남쪽', 'z-1': '북쪽' }
  function setupMine (words, reply) {
    const ore = /^(debris|ancient_debris|고대의?|(고대의?)?잔해)$/i
    const rest = words.filter(w => !ore.test(w))
    const right = rest.some(w => /^(right|오른쪽|오른|우)$/i.test(w))
    const way = Object.keys(DIRS).find(k => rest.some(w => DIRS[k].test(w)))
    const nums = rest.filter(w => /^-?\d+(\.\d+)?$/.test(w)).map(w => Math.floor(Number(w)))
    const known = w => /^-?\d+(\.\d+)?$/.test(w) || /^(right|오른쪽|오른|우|left|왼쪽|왼|좌)$/i.test(w) || Object.values(DIRS).some(re => re.test(w))
    if (rest.length === words.length || !rest.every(known) || ![2, 4, 5].includes(nums.length)) return reply(mineUsage())
    const [want, laneLen] = nums
    if (want < 1 || want > 640) return reply('모을 개수는 1~640개 사이로 적어주세요')
    if (laneLen < 8 || laneLen > 500) return reply('직진 칸수는 8~500칸 사이로 적어주세요')
    if (nums.length === 2 && (bot.state.world.dimension !== 'nether' || !bot.state.me.pos)) return reply('지금 지옥에 있지 않아서 시작할 지옥 좌표가 필요해요 (끝에 x z 또는 x y z)')
    const f = bot.state.me.pos && bot.feetCell()
    const [x, y, z] = nums.length === 5 ? nums.slice(2) : nums.length === 4 ? [nums[2], DEBRIS_Y, nums[3]] : [f.x, DEBRIS_Y, f.z]
    if (Math.abs(x) > 3750000 || Math.abs(z) > 3750000) return reply('좌표가 월드 밖이에요')
    if (y < 7 || y > 116) return reply('높이가 지옥 기반암에 너무 가까워요 (y 7~116 사이로 해주세요)')
    const yaw = (((bot.state.me.yaw || 0) % 360) + 360) % 360 // 0 south, 90 west, 180 north, 270 east
    const to = way || ['z1', 'x-1', 'z-1', 'x1'][Math.round(yaw / 90) % 4]
    const la = to[0]; const d0 = Number(to.slice(1))
    const ls = (la === 'x' ? -d0 : d0) * (right ? -1 : 1) // (left of east is north, left of south is east)
    const a0 = (la === 'x' ? x : z) + d0; const lat = la === 'x' ? z : x
    bot.cancelTasks()
    if (bot.data.road && bot.roadHere()) bot.data.road.active = false
    bot.data.mine = { kind: 'debris', worldKey: bot.shared.worldKey, want, base: 0, laneLen, ls, d0, la, a0, start: { x, y, z }, lane: 1, laneLat: lat, laneDir: d0, turn: false, back: 0, y, ...leg(la, d0, a0, lat, laneLen), active: true, startedAt: Date.now(), stats: {}, placed: [] }
    bot.data.mine.base = mineGot(bot.data.mine)
    bot.saveData()
    reply(`고대의 잔해 ${want}개를 모을게요: 지옥 (${x}, ${y}, ${z})에서 ${DIR_KO[to]}으로 ${laneLen}칸씩, 줄이 끝나면 ${right ? '오른쪽' : '왼쪽'}(${DIR_KO[(la === 'x' ? 'z' : 'x') + ls]})으로 옮겨 가며 5×5 굴을 파요`)
    if (!mineChests().length) reply(`보급 상자가 아직 없어요: ${bot.PREFIX}mine chest <상자 이름> [이름...] (조약돌·곡괭이·음식·무기·방어구를 꺼내 와요)`)
  }
  const mineProgress = D => `고대의 잔해 ${mineGot(D)}/${D.want}개, ${D.lane}번째 줄 ${D.turn ? '끝에서 옆으로 옮기는 중' : `${D.done}/${D.len}칸`}`
  function mineStatus () {
    const D = bot.data.mine
    if (!D || !mineHere()) return '광물 모으기 작업이 없어요'
    const how = D.finishedAt ? '완료' : !D.active ? '멈춤' : bot.state.road?.waitUntil > Date.now() ? '보급 기다리는 중' : D.home ? '돌아가는 중' : '작업 중'
    return `${mineProgress(D)} (${how}) / 지금까지 ${D.stats.slices || 0}칸 / 조약돌 ${bot.cobbleCount()}개 / 보급 상자: ${mineChests().join(', ') || '없음'}`
  }
  function mineCommand (arg, reply) { // !mine [잔해 …] | stop | status | cancel | chest <names>
    const words = arg ? arg.split(/\s+/) : []; const sub = (words[0] || '').toLowerCase(); const D = mineHere() ? bot.data.mine : null
    if (!sub) {
      if (!D || D.finishedAt) return reply(mineUsage())
      bot.cancelTasks(); if (bot.data.road && bot.roadHere()) bot.data.road.active = false
      D.active = true; bot.saveData()
      return reply(`이어서 할게요: ${mineProgress(D)}`)
    }
    if (['stop', '멈춰', '정지', 'pause'].includes(sub)) {
      if (!D?.active) return reply('하고 있는 광물 모으기 작업이 없어요')
      bot.stopRoad(true); return reply(`멈췄어요: ${mineProgress(D)}. ${bot.PREFIX}mine 으로 이어서 해요`)
    }
    if (['status', '상태'].includes(sub)) return reply(mineStatus())
    if (['cancel', '취소', '삭제'].includes(sub)) { if (D?.active) bot.stopRoad(true); bot.data.mine = null; bot.saveData(); return reply('광물 모으기 작업을 지웠어요') }
    if (['chest', '상자'].includes(sub)) {
      const list = words.slice(1).join(' ').split(/\s*,\s*|\s+/).filter(Boolean)
      if (!list.length) return reply(`광물 모으기 보급 상자: ${mineChests().join(', ') || '없음'} (바꾸기: ${bot.PREFIX}mine chest <상자 이름> [이름...], 지우기: ${bot.PREFIX}mine chest none. 안 정하면 지옥 도로 보급 상자를 써요)`)
      if (/^(none|없음)$/i.test(list[0])) { bot.data.mineChests = []; bot.saveData(); return reply('광물 모으기 보급 상자를 지웠어요') }
      const real = list.map(n => bot.findChestName(n)); const bad = list.filter((n, i) => !real[i])
      if (bad.length) return reply(`없는 상자예요: ${bad.join(', ')} (${bot.PREFIX}chest add <이름> 으로 먼저 정해요)`)
      bot.data.mineChests = [...new Set(real)]; bot.saveData()
      return reply(`광물 모으기 보급 상자: ${bot.data.mineChests.map(n => `${n}(${bot.DIM_KO[bot.data.chests[n].dim || 'overworld']})`).join(', ')}. 조약돌·다이아몬드 곡괭이·음식·무기·방어구를 여기서 꺼내 오고, 다 모으면 여기로 돌아와요`)
    }
    setupMine(words, reply)
  }
  if (process.env.BOT_TEST) global.__botMine = { nextLeg, isBuilt, mayMine }

  return { goHome, leaveMine, mayMine, mineChests, mineCommand, mineGot, mineHere, mineHoming, mineNext, mineProgress, nextLeg, noteMinePlaced }
}
