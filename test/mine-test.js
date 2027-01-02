// !mine against a fake nether: ancient debris in the tunnel, in its wall and in the next lane's wall (ㄹ: there, across,
// back), a lava pocket sealed, a hole in the floor bridged, glowstone left alone, the supply chest, coming back to it and
// reporting; then something built in the way: never broken, the lane ends in front of it; and diamonds in the overworld (stairs
// down, any stone for floors and seals, water shut out). Run: node test/mine-test.js
const { loadBot, tester } = require('./mock')
const GUARD = process.env.MINE_SCENE === 'guard' // (test/mine-guard-test.js: the second half, at the same time)
const BARE = process.env.MINE_SCENE === 'bare' // (test/mine-bare-test.js)
const DIAMOND = process.env.MINE_SCENE === 'diamond' // (test/mine-diamond-test.js)
const FLOOD = process.env.MINE_SCENE === 'lava' // (test/mine-lava-test.js)
const STUCK = process.env.MINE_SCENE === 'stuck' // (test/mine-stuck-test.js)
const SWEPT = process.env.MINE_SCENE === 'swept' // (test/mine-swept-test.js)
const SIGHT = process.env.MINE_SCENE === 'sight' // (test/mine-sight-test.js)
const WET = STUCK || SWEPT || process.env.MINE_SCENE === 'water' // (test/mine-water-test.js)
const m = loadBot({ port: BARE ? 18361 : GUARD ? 18314 : DIAMOND ? 18315 : FLOOD ? 18316 : STUCK ? 18323 : SWEPT ? 18324 : WET ? 18322 : SIGHT ? 18351 : 18313 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, diamond_pickaxe: 602, bread: 603, iron_helmet: 604, iron_chestplate: 605, iron_leggings: 606, iron_boots: 607, ancient_debris: 608, diamond_sword: 609, diamond: 610, cobbled_deepslate: 611, coal: 612, dirt: 613, diamond_shovel: 614, netherrack: 615 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)
let inv = Array(36).fill(EMPTY)
let box = Array(27).fill(EMPTY)
const mainBox = box; const foodBox = Array(27).fill(EMPTY); let foodOpens = 0
const WIN = 2
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const sendBox = () => m.client.emit('inventory_content', { window_id: WIN, input: box })
// the room we start in: x -5..0, z -3..3, y 64..68 open. The first lane goes east from it at floor y 64
const CHEST = DIAMOND ? { x: -3, y: 16, z: 2 } : { x: -5, y: 64, z: 3 }
const FOOD_CHEST = { x: -5, y: 64, z: -3 } // (the lava scene's second supply chest)
const VEINS = [[5, 69, 4], [10, 69, 4]] // (the sight scene: high up in the wall, a hole beside it)
const DEBRIS = FLOOD ? [] : SIGHT ? VEINS : [[5, 67, -1], [3, 64, 3], [2, 64, -4]] // in the first lane, in its wall, in the second lane's wall
const [LAVA, HOLE, GLOW] = FLOOD || SIGHT ? [[0, 0, 0], [0, 0, 0], [0, 0, 0]] : [[7, 66, 0], [4, 63, 0], [4, 68, 2]]
const SHROOM = [6, 63, 0] // growing where the lane's floor should be, on the ground below it
const nameAt = (x, y, z) => m.botState().world.blockAt(x, y, z)?.name?.replace('minecraft:', '')
const broken = []; const at = [] // every block the bot broke
const lying = new Map(); let entity = 500n; let burnt = 0
const ORE = DIAMOND || WET ? 'diamond' : 'ancient_debris'
function give (n) {
  const i = inv.findIndex(x => nameOf(x) === n && x.count < 64)
  if (i >= 0) inv[i] = { ...inv[i], count: inv[i].count + 1 }; else inv[inv.findIndex(x => !x.network_id)] = item(n, 1)
  send()
}
function drop (x, y, z) {
  const id = entity++; lying.set(id, { x: x + 0.5, y, z: z + 0.5 })
  m.client.emit('add_item_entity', { entity_id_self: id, runtime_entity_id: id, item: item(ORE, 1), position: { x: x + 0.5, y, z: z + 0.5 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
}
setInterval(() => { // it falls once there's nothing under it; walked over: picked up
  const p = m.botState()?.me.pos; if (!p) return
  for (const [id, it] of lying) {
    if (/lava/.test(nameAt(Math.floor(it.x), it.y - 1, Math.floor(it.z)) || '')) { lying.delete(id); burnt++; m.client.emit('remove_entity', { entity_id_self: id }); continue }
    if (nameAt(Math.floor(it.x), it.y - 1, Math.floor(it.z)) === 'air') {
      it.y--; m.client.emit('move_entity', { runtime_entity_id: id, flags: { value: 0 }, position: { x: it.x, y: it.y, z: it.z }, rotation: { yaw: 0, pitch: 0, head_yaw: 0 } })
    }
    if (Math.hypot(p.x - it.x, p.z - it.z) > 1.4 || it.y - (p.y - 1.62) > 1.5 || p.y - 1.62 - it.y > 0.8) continue // (as live: from the edge of a hole a block deep it's out of reach)
    lying.delete(id)
    m.client.emit('take_item_entity', { runtime_entity_id: id, target: 1n }); m.client.emit('remove_entity', { entity_id_self: id })
    give(ORE)
  }
}, 100).unref()
const STONES = { grass_block: 'dirt', dirt: 'dirt', stone: 'cobblestone', cobblestone: 'cobblestone', deepslate: 'cobbled_deepslate', cobbled_deepslate: 'cobbled_deepslate' }
const placed = []; const refused = new Set() // refused: cells the server takes no block in
let digs = 0; let places = 0; let opens = 0
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position
      digs++
      const was = nameAt(x, y, z); broken.push(was); at.push([x, y, z])
      setTimeout(() => { m.put(x, y, z, 'air'); if (was === 'ancient_debris' || was === 'diamond_ore') drop(x, y, z); if ((DIAMOND || WET) && STONES[was]) give(STONES[was]); if (BARE && was === 'netherrack' && m.logs.some(l => l.includes('옆 벽을 파서'))) give('netherrack') }, 30) // (the rest: no drop, keeps the test simple)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data; const b = d.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) {
      opens++; box = mainBox
      setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); sendBox() }, 30)
      return
    }
    if (FLOOD && b.x === FOOD_CHEST.x && b.y === FOOD_CHEST.y && b.z === FOOD_CHEST.z) {
      foodOpens++; box = foodBox
      setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...FOOD_CHEST }, runtime_entity_id: -1n }); sendBox() }, 30)
      return
    }
    const held = inv[d.hotbar_slot]
    const block = nameOf(held); if (!/^(cobble|dirt|netherrack)/.test(block || '')) return
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.face ?? 1]
    if (nameAt(b.x + dx, b.y + dy, b.z + dz) === 'red_mushroom') return // (as live: nothing goes into its cell)
    if ((FLOOD || WET) && bodyIn({ x: b.x + dx, y: b.y + dy, z: b.z + dz })) return // (as live: nothing goes where we stand)
    if (refused.has(`${b.x + dx},${b.y + dy},${b.z + dz}`)) return
    places++
    inv[d.hotbar_slot] = held.count > 1 ? { ...held, count: held.count - 1 } : EMPTY
    const to = { x: b.x + dx, y: b.y + dy, z: b.z + dz }; placed.push(to)
    setTimeout(() => { m.put(to.x, to.y, to.z, block); send() }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const a = r.actions[0]
      const arr = side => (side.slot_type.container_id === 'container' ? box : inv)
      const src = arr(a.source); const dst = arr(a.destination)
      const s = src[a.source.slot]; const dd = dst[a.destination.slot]
      let ok = false
      if (a.type_id === 'swap') { dst[a.destination.slot] = s; src[a.source.slot] = dd; ok = true } else if (a.type_id === 'place' && s?.network_id && s.count >= a.count && (!dd?.network_id || dd.network_id === s.network_id)) {
        dst[a.destination.slot] = dd?.network_id ? { ...dd, count: dd.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }
        src[a.source.slot] = s.count - a.count > 0 ? { ...s, count: s.count - a.count } : EMPTY
        ok = true
      }
      const slotInfo = (side, slot, arrx) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot, hotbar_slot: slot, count: arrx[slot]?.count || 0, item_stack_id: arrx[slot]?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => {
        m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [slotInfo(a.source, a.source.slot, src), slotInfo(a.destination, a.destination.slot, dst)] : [] }] })
        if (ok && a.type_id === 'swap') send()
      }, 20)
    }
  }
})
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const saved = () => JSON.parse(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8'))

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200)
  if (WET) { await water(); m.cleanup(); process.exit(done() ? 1 : 0) }
  if (DIAMOND) { await diamonds(); m.cleanup(); process.exit(done() ? 1 : 0) }
  { const r = await ask('!mine 잔해 3 8', ['좌표가 필요해요', '모을게요', '사용법']); check('!mine in the overworld without coordinates: asks for them', r.includes('좌표가 필요해요'), r) }
  m.client.emit('change_dimension', { dimension: 1, position: { x: -2.5, y: 64, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.sendTerrain(-1, -2, 1, 1, (x, z) => {
    const col = []; const is = (c, y) => c[0] === x && c[1] === y && c[2] === z
    for (let y = 58; y <= 74; y++) {
      if (x >= -5 && x <= 0 && Math.abs(z) <= 3 && y >= 64 && y <= 68) continue
      if (x >= 4 && x <= 8 && z <= -4 && z >= -9 && y >= 64 && y <= 68) continue // (most of the way across is a cave: quicker)
      if (SIGHT && ((z === 3 && (x === 5 || x === 10) && (y === 68 || y === 69)) || (Math.abs(z) <= 2 && y >= 64 && y <= 68 && x >= 1 && x <= 12 && ![4, 5, 9, 10].includes(x)))) continue // (the holes; most of the lane is open: quicker)
      if (is(HOLE, y) || (is([HOLE[0], HOLE[1] - 1, HOLE[2]], y))) continue
      col.push({ y, name: DEBRIS.some(d => is(d, y)) ? 'ancient_debris' : is(LAVA, y) || (SIGHT && x === 5 && z === 4 && (y === 65 || y === 66)) ? 'lava' : !FLOOD && !SIGHT && is(SHROOM, y) ? 'red_mushroom' : is(GLOW, y) || (SIGHT && (x === 9 || x === 10) && z === 3 && (y === 66 || y === 67)) ? 'glowstone' : z === 12 ? 'nether_brick' : z === 11 || (x === -7 && z === 4 && (y === 62 || y === 66)) ? 'blackstone' : 'netherrack' })
    }
    if (x === CHEST.x && z === CHEST.z) col.push({ y: CHEST.y, name: 'chest' })
    if (FLOOD && x === FOOD_CHEST.x && z === FOOD_CHEST.z) col.push({ y: FOOD_CHEST.y, name: 'chest' })
    return col
  })
  await m.waitFor(() => !m.botState().dimChange, 10000)
  m.client.emit('move_player', { runtime_id: 1n, position: { x: -2.5, y: 64 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  inv[0] = item('diamond_pickaxe', 1); inv[1] = item('cobblestone', 20); inv[2] = item('bread', 20); inv[3] = item('diamond_sword', 1)
  inv[9] = item('iron_helmet', 1); inv[10] = item('iron_chestplate', 1); inv[11] = item('iron_leggings', 1); inv[12] = item('iron_boots', 1)
  box[0] = item('cobblestone', 64); box[1] = item('cobblestone', 64)
  send(); await m.wait(300)

  await ask('!chest add 보급 -5 64 3', ['정했어요', '없어요'])
  if (BARE) await bare(); else if (FLOOD) await flood(); else if (SIGHT) await sight(); else if (!GUARD) await gathers(); else await guards()
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })

// no stone in the bag nor in the chest (live, 2027-01-02: it stood at the chests asking for cobblestone): off all the same, and the
// netherrack it digs shuts the holes; the first one with a block out of the wall beside it
async function bare () {
  inv[1] = EMPTY; box.fill(EMPTY); send(); await m.wait(100)
  await ask('!mine chest 보급', ['보급 상자:']); await ask('!mine 잔해 3 8 동 0 64 0', ['모을게요', '사용법'])
  const end = await m.waitFor(() => nameAt(...HOLE) === 'netherrack' && !/lava/.test(nameAt(...LAVA) || '') && saved().mine.done >= 5, 90000)
  const logged = w => m.logs.filter(l => l.includes(w)).length
  check('no stone anywhere: looked in the chest once, then off; the hole and the lava shut with netherrack', !!end && opens === 1 && !logged('필요한데') && saved().mine.active, `${nameAt(...HOLE)} ${nameAt(...LAVA)} ${opens} ${saved().mine.done}\n` + m.logs.filter(l => /모으기|brain/.test(l)).slice(-15).join('\n'))
  check('… the first hole with a block out of the wall', logged('옆 벽을 파서') === 1)
}

async function gathers () {
  { // falling gravel: the server tells it with a packet of its own
    const f = m.botState().me.pos; const c = { x: Math.floor(f.x) + 3, y: Math.floor(f.y) + 4, z: Math.floor(f.z) }
    const at = y => m.botState().world.blockAt(c.x, y, c.z)?.name.replace('minecraft:', '')
    const synced = (y, name, transition_type) => m.client.emit('update_block_synced', { position: { ...c, y }, block_runtime_id: m.sid(name), flags: {}, layer: 0, entity_unique_id: 1n, transition_type })
    const was = at(c.y - 1)
    m.put(c.x, c.y, c.z, 'gravel'); synced(c.y, 'air', 'create'); synced(c.y - 1, 'gravel', 'destroy')
    check('gravel that fell: gone from where it was, there where it landed', at(c.y) === 'air' && at(c.y - 1) === 'gravel', `${at(c.y)} ${at(c.y - 1)}`)
    m.put(c.x, c.y - 1, c.z, was || 'air')
  }
  { // the order
    let r = await ask('!mine 잔해 3', ['사용법']); check('!mine with a number missing: how to use it', r.includes('사용법'), r)
    r = await ask('!mine 잔해 3 8 윗쪽', ['사용법', '모을게요']); check('… a word it does not know: the same', r.includes('사용법'), r)
    r = await ask('!mine chest 보급', ['보급 상자:', '없는 상자']); check('!mine chest: the supply chest', r.includes('보급(지옥)'), r)
    inv[20] = item('ancient_debris', 3); send(); await m.wait(100); r = await ask('!mine 잔해 3 8 동 0 64 0', ['이미', '모을게요']); inv[20] = EMPTY; send(); await m.wait(100)
    check('!mine with that many in the bag already: says so, does not start', r.includes('이미') && !saved().mine, r)
    r = await ask('!mine 고대의 잔해 3 8 동 0 64 0', ['모을게요', '사용법'])
    check('!mine: east, to the left (north) by default', r.includes('동쪽으로 8칸') && r.includes('왼쪽(북쪽)'), r)
    inv[20] = item('ancient_debris', 2); send(); await m.wait(100); r = await ask('!mine status', ['잔해']); inv[20] = EMPTY; send()
    check('… counted: all that is in the bag', r.includes('2/3개'), r)
    const D = saved().mine
    check('… first lane x 1..8, the next one 7 north', D.axis === 'x' && D.dir === 1 && D.sx === 1 && D.len === 8 && D.ls === -1, JSON.stringify(D))
  }
  { // the ㄹ, worked out on its own (nothing in the way): there, across at the end, back, across at the start, there …
    const D = { ...saved().mine }; const legs = []
    for (let i = 0; i < 6; i++) { D.done = D.len; global.__botMine.nextLeg(D); legs.push(`${D.turn ? '옆' : D.lane}:${D.axis}${D.dir > 0 ? '+' : '-'}${D.axis === 'x' ? D.sx : D.sz}@${D.lat}x${D.len}`) }
    check('ㄹ: lanes 7 apart, there and back between the two ends', legs.join(' ') === '옆:z--3@6x7 2:x-3@-7x3 옆:z--10@3x7 3:x+6@-14x3 옆:z--17@6x7 4:x-3@-21x3', legs.join(' '))
  }
  { // the end of a long second lane: joined to the first lane there, then on over to the third (asked for: the ㄹ is a long way home)
    const D = { ...saved().mine, lane: 2, laneLat: -7, laneDir: -1, lat: -7, dir: -1, sx: 28, len: 20, done: 20, back: -5 }; const legs = []
    const hole = [64, 65].map(y => [11, y, -2]); const was = hole.map(c => nameAt(...c)); hole.forEach(c => m.put(...c, 'air')) // (the first lane's edge)
    for (let i = 0; i < 3; i++) { global.__botMine.nextLeg(D); legs.push(`${D.link ? '연결' : D.turn ? '옆' : D.lane}:${D.axis}${D.dir > 0 ? '+' : '-'}${D.axis === 'x' ? D.sx : D.sz}@${D.lat}x${D.len}`); D.done = D.len }
    hole.forEach((c, i) => m.put(...c, was[i]))
    check('the end of a lane is joined to the last lane as well', legs.slice(0, 2).join(' ') === '연결:z+-4@11x5 옆:z--10@11x7' && legs[2].startsWith('3:x+'), legs.join(' '))
  }
  { // the work
    const end = await m.waitFor(() => m.chats().find(c => c.includes('분 동안')), 120000)
    check('3 debris gathered and reported', !!end && end.includes('3개'), end || m.logs.filter(l => /모으기|brain|dig/.test(l)).slice(-15).join('\n'))
    check('… back at the supply chest', !!end && end.includes('보급 상자 앞') && Math.hypot(m.botState().me.pos.x + 4.5, m.botState().me.pos.z - 3.5) < 6, JSON.stringify(m.botState().me.pos))
    check('… it took cobblestone out of the chest first (it had 20)', opens >= 1 && count(box, 'cobblestone') < 128)
    check('… in the second lane too', saved().mine.lane === 2, saved().mine.lane)
    check('… the lava pocket sealed', !/lava/.test(nameAt(...LAVA) || ''), nameAt(...LAVA))
    check('… the hole in the floor bridged with cobblestone', nameAt(...HOLE) === 'cobblestone', nameAt(...HOLE))
    check('… a mushroom in the floor picked, then bridged (live: it stopped the job)', broken.includes('red_mushroom') && nameAt(...SHROOM) === 'cobblestone', nameAt(...SHROOM))
    check('… the walls left as they are (cobblestone only for lava and floor)', placed.length <= 6, JSON.stringify(placed))
    check('… only netherrack, debris and its own cobblestone broken, the glowstone still there', broken.every(n => ['netherrack', 'ancient_debris', 'cobblestone', 'red_mushroom', 'air'].includes(n)) && nameAt(...GLOW) === 'glowstone', [...new Set(broken)].join(', '))
    check('… nothing left running', !m.botState().road && !saved().mine.active)
    const st = await ask('!mine status', ['잔해']); check('!mine status: done', st.includes('완료'), st)
  }
}

// ore high up in the wall, seen from the work spot through the hole its neighbour left, hidden by rock from the cell it is in reach of
// (live, 2027-01-02: over to that cell and back, 47 minutes long). Dug free first; what glowstone hides is passed by
async function sight () {
  await ask('!mine chest 보급', ['보급 상자:']); await ask('!mine 잔해 9 20 동 0 64 0', ['모을게요', '사용법'])
  const walks = () => m.logs.filter(l => l.includes('손에 안 닿아서')).length
  await m.waitFor(() => walks() > 12 || saved().mine?.done >= 7, 60000)
  check('ore hidden from where it is in reach: dug free and taken', nameAt(...VEINS[0]) !== 'ancient_debris' && saved().mine.done >= 7 && walks() <= 3, `${walks()} walks · ${saved().mine.done}`)
  check('… it lay two blocks inside the wall, lava under it (live: 12 diamonds burnt): the lava shut, then dug out to it and picked up', count(inv, 'ancient_debris') === 1 && !burnt, `${count(inv, 'ancient_debris')} · burnt ${burnt} · lying ${JSON.stringify([...lying.values()])}`)
  const w0 = walks(); await m.waitFor(() => walks() - w0 > 12 || saved().mine.done >= 12, 60000)
  check('… glowstone in between: no walking there and back, on with the lane', saved().mine.done >= 12 && walks() - w0 <= 6, `${walks() - w0} walks · ${saved().mine.done}`)
  check('… the glowstone still there', [[9, 66, 3], [9, 67, 3], [10, 66, 3], [10, 67, 3]].every(c => nameAt(...c) === 'glowstone'))
  await ask('!mine cancel', ['지웠어요'])
}

async function guards () {
  { // nether bricks at z 12 with blackstone in front of them: neither is touched
    const n0 = at.length; const l0 = m.logs.length
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -2.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    await ask('!mine chest 보급', ['보급 상자:'])
    const r = await ask('!mine 잔해 9 20 남 오른쪽 -2 64 3', ['모을게요', '사용법'])
    check('!mine south, over to the right (west)', r.includes('오른쪽(서쪽)'), r)
    // natural blackstone beside the supply chest (live, 2026-12-29: it ended the job at once); beside anyone else's chest it stays
    check('blackstone beside our own supply chest may be broken, the chest not', global.__botMine.mayMine({ x: -7, y: 66, z: 4 }) && !global.__botMine.mayMine(CHEST))
    await ask('!mine chest none', ['지웠어요']); check('… beside a chest that is not ours: not', !global.__botMine.mayMine({ x: -7, y: 62, z: 4 })); await ask('!mine chest 보급', ['보급 상자:'])
    const turned = await m.waitFor(() => saved().mine.turn, 90000)
    check('something built ahead: the lane ends there, over to the side', !!turned && m.logs.slice(l0).some(l => l.includes('이 줄은 여기까지만')), m.logs.slice(l0).filter(l => l.includes('모으기')).slice(-5).join('\n'))
    await m.wait(3000)
    check('… no nether brick or blackstone broken, a block left in front', at.slice(n0).every(c => c[2] <= 9) && !broken.slice(n0).some(n => /brick|blackstone/.test(n)), `furthest z ${Math.max(...at.slice(n0).map(c => c[2]))}`)
    const s = await ask('!stop', ['멈췄어요']); await m.wait(500)
    check('!stop: paused, kept', s.includes('멈췄어요') && !m.botState().road && !saved().mine.active && saved().mine.want === 9, s)
    const go = await ask('!mine', ['이어서', '사용법']); check('!mine: carries on', go.includes('이어서') && saved().mine.active, go)
    const c = await ask('!mine cancel', ['지웠어요']); check('!mine cancel: gone', c.includes('지웠어요') && !saved().mine, c)
  }
}

// is any of our body in that cell
function bodyIn (c) {
  const p = m.botState().me.pos; const y = p.y - 1.62
  return Math.abs(p.x - c.x - 0.5) < 0.79 && Math.abs(p.z - c.z - 0.5) < 0.79 && y < c.y + 0.99 && y + 1.8 > c.y + 0.01
}
// lava out of the ceiling over the bot (live, 2026-12-30: it stood in it for 20 s, walled in by its own seals, down to 3.6
// health): out of it at once, back when it's dry. And the food chest behind the one that had what it went for
async function flood () {
  inv[1] = item('cobblestone', 20); inv[2] = item('bread', 5); foodBox[0] = item('bread', 64); send()
  await ask('!chest add 식량 -5 64 -3', ['정했어요', '없어요']); await ask('!mine chest 보급 식량', ['보급 상자:'])
  await ask('!mine 잔해 9 20 동 0 64 0', ['모을게요', '사용법'])
  await m.waitFor(() => saved().mine?.done >= 1, 40000)
  check('in for cobblestone with 5 bread: on to the food chest too', opens >= 1 && foodOpens === 1 && count(inv, 'bread') >= 16, `${opens} ${foodOpens} ${count(inv, 'bread')}`)
  await m.waitFor(() => saved().mine?.done >= 7, 90000)

  // the server's lava: a block further every half second, 7 far; shut out it dries slowly (four times that, as in the game)
  const src = { x: Math.floor(m.botState().me.pos.x) + 1, y: 69, z: 0 }; const flow = new Map(); const dry = new Map()
  const isLava = c => /lava/.test(nameAt(c.x, c.y, c.z) || ''); const key = c => `${c.x},${c.y},${c.z}`
  const level = c => (key(c) === key(src) || c.y > src.y ? 0 : flow.get(key(c)) ?? 9)
  const run = () => {
    const cells = new Map()
    for (const c of [src, ...[...flow.keys()].map(k => { const [x, y, z] = k.split(',').map(Number); return { x, y, z } })]) {
      cells.set(key(c), c); if (!isLava(c)) continue
      for (const [dx, dy, dz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) { const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; cells.set(key(n), n) }
    }
    const set = []
    for (const [k, c] of cells) {
      if (k === key(src)) continue
      const n = nameAt(c.x, c.y, c.z); if (n !== 'air' && !isLava(c)) { flow.delete(k); continue }
      let want = isLava({ ...c, y: c.y + 1 }) ? 1 : 9
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const b = { ...c, x: c.x + dx, z: c.z + dz }; if (isLava(b) && !['air', undefined].includes(nameAt(b.x, b.y - 1, b.z)) && !isLava({ ...b, y: b.y - 1 })) want = Math.min(want, level(b) + 1) }
      if (want <= 7 && want <= level(c)) { dry.delete(k); if (level(c) !== want) set.push([c, want]) } else if (isLava(c)) { dry.set(k, (dry.get(k) || 0) + 1); if (dry.get(k) >= 4) { dry.delete(k); set.push([c, want <= 7 ? want : 0]) } }
    }
    for (const [c, l] of set) { if (l) { flow.set(key(c), l); m.put(c.x, c.y, c.z, 'flowing_lava', { liquid_depth: l }) } else { flow.delete(key(c)); m.put(c.x, c.y, c.z, 'air') } }
  }
  const l0 = m.logs.length; const done0 = saved().mine.done; const from = m.botState().me.pos.x
  m.put(src.x, 70, 0, 'lava'); m.put(src.x, 69, 0, 'lava')
  for (const [dx, dz] of [[-2, 0], [-1, -1], [-1, 1]]) for (const y of [64, 65]) { m.put(src.x + dx, y, dz, 'cobblestone'); m.botState().myPlaced.add(`${src.x + dx},${y},${dz}`) } // (its own seals behind and beside it)
  for (const [dx, y, l] of [[0, 68, 1], [0, 67, 1], [0, 66, 1], [0, 65, 1], [0, 64, 1], [-1, 65, 2], [-1, 64, 2]]) { flow.set(`${src.x + dx},${y},0`, l); m.put(src.x + dx, y, 0, 'flowing_lava', { liquid_depth: l }) }
  let hot = 0; let hp = 20; let last = Date.now(); let furthest = from; let cool = 0
  const spread = setInterval(run, 500)
  const burn = setInterval(() => {
    const now = Date.now(); const p = m.botState().me.pos; furthest = Math.min(furthest, p.x)
    const inIt = [0, 1].some(dy => isLava({ x: Math.floor(p.x), y: Math.floor(p.y - 1.62 + 0.05) + dy, z: Math.floor(p.z) }))
    if (inIt) { hot += now - last; cool = now + 3000 }
    if (now < cool) hp = Math.max(1, hp - (now - last) / 1000); else hp = Math.min(20, hp + (now - last) / 500)
    m.client.emit('set_health', { health: Math.round(hp) }); last = now
  }, 100)
  await m.wait(8000)
  check('lava on us: out of it within seconds', hot > 0 && hot < 3000, `${hot} ms`)
  check('… back along the tunnel, clear of it', from - furthest >= 2, `${from} → ${furthest}`)
  const on = await m.waitFor(() => saved().mine.done >= done0 + 2, 60000)
  check('… then on with the work', !!on && hot < 5000, `${hot} ms · ${saved().mine.done}/${done0}\n` + m.logs.slice(l0).filter(l => /모으기|move|dig|brain/.test(l)).slice(-25).join('\n'))
  check('… the source shut', !isLava(src), nameAt(src.x, src.y, src.z))
  clearInterval(spread); clearInterval(burn)
  { // said it could not get to the nether, and was sent there right after (live, 2026-12-31): no 5 minutes of waiting there
    const R = m.botState().road; R.waitUntil = Date.now() + 300000; R.waitWhy = 'trip'
    check('in the nether after all: on with the work at once', await m.waitFor(() => !R.waitUntil, 3000), R.waitUntil)
  }
  { // the way out: not through a seal with lava on its other side, though it's the shorter one (live, 2026-12-31: a dozen of those in a row, dead)
    const p = m.botState().me.pos; const [x, y, z] = [Math.floor(p.x), Math.floor(p.y - 1.62 + 0.05), Math.floor(p.z)]
    const cells = [[-1, 0, 0], [-1, 1, 0], [0, 0, 1], [0, 1, 1], [-1, 0, 1], [-1, 1, 1], [0, 0, -1], [0, 1, -1], [-1, 0, -1], [0, 0, 0]].map(([a, b, c]) => [x + a, y + b, z + c]); const was = cells.map(c => nameAt(...c))
    const first = () => { const w = global.__botRoad.wayOutOfLava(new Set()); return w && w[0] && [w[0].x - x, w[0].z - z].join() }
    cells.forEach((c, i) => { m.put(...c, i >= 8 ? 'lava' : i >= 6 ? 'netherrack' : 'cobblestone'); if (i < 6) m.botState().myPlaced.add(c.join()) })
    const wet = first(); cells.forEach((c, i) => m.put(...c, was[i]))
    check('the way out of lava: round a seal that holds more of it back', wet === '0,1', wet)
  }
  { // a seal of ours two slices back with lava on it (live, 2026-12-31: tidied up, the lake behind it ran in and killed the bot): the lava first
    const x = Math.floor(m.botState().me.pos.x) - 1; const seal = [x, 65, 2]; const behind = [x, 65, 3]
    const nb = at.length; let open = false
    m.put(...behind, 'lava'); m.put(...seal, 'netherrack')
    const watch = setInterval(() => { if (/lava/.test(nameAt(...behind)) && nameAt(...seal) === 'air') open = true }, 20)
    const dug = await m.waitFor(() => at.slice(nb).some(c => c.join() === seal.join()), 20000)
    clearInterval(watch)
    check('a seal behind us: the lava on it filled in before it is dug out', !!dug && !open && !/lava/.test(nameAt(...behind)), `${!!dug} ${open} ${nameAt(...behind)}`)
  }
  await ask('!mine cancel', ['지웠어요'])
}

// the ground at y 15, the tunnels asked for at floor 9: stairs x 1..7, the first lane from x 8 east, the next one north of it
async function diamonds () {
  const ORES = [[3, 14, -1], [9, 8, -1], [9, 9, 3], [8, 9, -4]] // beside the stairs, in the lane's floor, in its wall, in the second lane's wall
  const WATER = [9, 14, 0]; const LAVA2 = [15, 11, 1]; const BUILT = [-8, 13, 0]
  const is = (c, x, y, z) => c[0] === x && c[1] === y && c[2] === z
  await m.sendTerrain(-3, -2, 1, 1, (x, z) => {
    const col = []
    for (let y = 0; y <= 15; y++) {
      if (x >= 4 && x <= 5 && z >= -1 && z <= 2 && y >= 7 && y <= 12) continue // a cave across the stairs
      if (x === 13 && Math.abs(z) <= 2 && (y === 7 || y === 8)) continue // a hole under the lane
      if (y >= 9 && y <= 13 && (x >= 10 && x <= 14 && z >= -2 && z <= 2)) continue // (much of the lane and of the way across is open: quicker)
      if (y >= 9 && y <= 13 && x >= 10 && x <= 16 && z >= -9 && z <= -3) continue
      col.push({ y, name: ORES.some(o => is(o, x, y, z)) ? 'diamond_ore' : is(WATER, x, y, z) ? 'water' : is(LAVA2, x, y, z) ? 'lava' : is(BUILT, x, y, z) ? 'oak_planks' : y === 15 ? 'grass_block' : y >= 14 ? 'dirt' : y >= 10 ? 'stone' : 'deepslate' })
    }
    if (x === CHEST.x && z === CHEST.z) col.push({ y: CHEST.y, name: 'chest' })
    return col
  })
  const to = async (x, z) => { m.client.emit('move_player', { runtime_id: 1n, position: { x: x + 0.5, y: 16 + 1.62, z: z + 0.5 }, mode: 'teleport' }); await m.wait(300) }
  await to(0, 0)
  inv[0] = item('diamond_pickaxe', 1); inv[2] = item('bread', 20); inv[3] = item('diamond_sword', 1); inv[4] = item('diamond', 2); inv[5] = item('diamond_shovel', 1)
  inv[9] = item('iron_helmet', 1); inv[10] = item('iron_chestplate', 1); inv[11] = item('iron_leggings', 1); inv[12] = item('iron_boots', 1)
  send(); await m.wait(300)
  await ask('!chest add 보급 -3 16 2', ['정했어요', '없어요']); await ask('!mine chest 보급', ['보급 상자:'])
  let r = await ask('!mine 다이아 4 8 동 높이 40', ['사이에서', '모을게요', '사용법']); check('!mine diamonds, tunnels too high: refused', r.includes('-59~14'), r)
  r = await ask('!mine 다이아 4 8 동 높이', ['사용법', '모을게요']); check('… a height without its number: how to use it', r.includes('사용법'), r)
  r = await ask('!mine 다이아몬드 6 8 동 0 0 높이 9', ['모을게요', '사용법'])
  check('!mine diamonds: stairs to that height, then lanes', r.includes('다이아몬드 6개') && r.includes('높이 9까지 계단') && r.includes('왼쪽(북쪽)'), r)
  // zombies down in the cave the stairs bridge (live: it stood there 'fighting' them for minutes)
  for (let i = 0; i < 3; i++) m.client.emit('add_entity', { runtime_id: 980n + BigInt(i), unique_id: -980n - BigInt(i), entity_type: 'minecraft:zombie', position: { x: 4.5 + i * 0.5, y: 7, z: 1.9 }, metadata: [] })
  const end = await m.waitFor(() => m.chats().find(c => c.includes('분 동안')), 170000)
  check('4 diamonds gathered and reported (6 with the 2 it had)', !!end && end.includes('다이아몬드 6개') && count(inv, 'diamond') === 6, end || m.logs.filter(l => /모으기|brain|dig|move/.test(l)).slice(-25).join('\n'))
  check('… back at the supply chest', !!end && end.includes('보급 상자 앞'), JSON.stringify(m.botState().me.pos))
  const solid = (x, y, z) => !['air', undefined].includes(nameAt(x, y, z))
  const steps = [...Array(7).keys()].map(i => ({ x: i + 1, y: 15 - i }))
  const bad = steps.flatMap(s => [0, 1].flatMap(z => [!solid(s.x, s.y - 1, z) && `${s.x},${s.y - 1},${z} 바닥 없음`, ...[0, 1, 2, 3].map(h => solid(s.x, s.y + h, z) && `${s.x},${s.y + h},${z} ${nameAt(s.x, s.y + h, z)}`)])).filter(Boolean)
  check('stairs: 2 wide, a step a block, 3 free above every step (over the cave too)', !bad.length, bad.join(' / '))
  const beside = steps.slice(5).filter(s => !solid(s.x, s.y + 1, 2) || !solid(s.x, s.y + 1, -1)); check('… not wider', !beside.length, JSON.stringify(beside))
  check('… floors laid out of the stone it dug (dirt before there was any)', placed.length > 3 && placed.every(c => ['dirt', 'cobblestone', 'cobbled_deepslate', 'air'].includes(nameAt(c.x, c.y, c.z))) && ['cobblestone', 'cobbled_deepslate'].includes(nameAt(13, 8, 0)), nameAt(13, 8, 0))
  check('water and lava shut out', nameAt(...WATER) !== 'water' && nameAt(...LAVA2) !== 'lava', `${nameAt(...WATER)} ${nameAt(...LAVA2)}`)
  check('… nothing asked from the chest for that', opens === 0, opens)
  const last = saved().mine; check('… the second lane at the same height, 7 north', last.lane === 2 && last.y === 9 && last.laneLat === -7, JSON.stringify([last.lane, last.y, last.laneLat]))

  { // a new job from the same start: its own cobblestone in the stairs isn't someone's (live)
    await to(0, 0); const l0 = m.logs.length; await ask('!mine 다이아 9 8 동 높이 9', ['모을게요', '사용법'])
    const l = await m.waitFor(() => m.logs.slice(l0).find(l => l.includes('계단')), 15000); check('a second job down the same stairs: not stopped by its own cobblestone', !!l && l.includes('만들게요'), l || m.logs.slice(-6).join('\n'))
    await ask('!mine cancel', ['지웠어요']); await m.wait(300)
  }
  { // out of food with 6 diamonds in the bag: into the chest with them on that trip, and they still count (asked for: a day of them in the bag is one lava death from gone)
    await to(0, 0); inv[2] = EMPTY; mainBox.fill(EMPTY); mainBox[0] = item('bread', 32); send(); await m.wait(200)
    await ask('!mine 다이아 7 8 동 높이 9', ['모을게요', '사용법'])
    const put = await m.waitFor(() => count(mainBox, 'diamond') === 6 && count(inv, 'bread') >= 16 && saved().mine.stored === 6, 40000)
    check('a supply trip: the diamonds into the chest, food out of it', !!put && count(inv, 'diamond') === 0, `${count(mainBox, 'diamond')} ${count(inv, 'diamond')} ${count(inv, 'bread')} ${saved().mine.stored}\n` + m.logs.filter(l => /모으기|상자/.test(l)).slice(-12).join('\n'))
    const s = await ask('!mine status', ['다이아몬드']); check('… they still count, and it goes on', s.includes('다이아몬드 6/7개 (6개는 상자에)') && saved().mine.active, s)
    const n = m.chats().length; give('diamond')
    const over = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('분 동안')), 60000)
    check('… the last one found: done, with what is in the chest', !!over && over.includes('다이아몬드 7개를 다 모았어요 (6개는 상자에)'), over || m.logs.slice(-12).join('\n'))
    const h = await ask('!mine 다이아 1 8 동 높이 9', ['이미', '모을게요']); check('… a new job counts its own only: the one in the bag', h.includes('다이아몬드가 1개') || h.includes('1개 있어요'), h)
  }
  { // water right under the first step and not one block to shut it with: some fetched for it (live, 2026-12-31: it stood there without a word)
    await to(-20, 0); inv.forEach((it, i) => { if (Object.values(STONES).includes(nameOf(it))) inv[i] = EMPTY }); mainBox[1] = item('cobblestone', 64); send()
    for (const z of [0, 1]) { m.put(-21, 15, z, 'sand'); m.put(-21, 14, z, 'water') } // (sand: gives nothing here)
    await m.wait(300); await ask('!mine 다이아 9 8 서 높이 9', ['모을게요', '사용법'])
    const ok = await m.waitFor(() => saved().mine.done >= 1, 45000)
    check('nothing to shut the water with: fetched from the chest, then on', !!ok && nameAt(-21, 14, 0) === 'cobblestone', `${saved().mine.done} ${nameAt(-21, 14, 0)}\n` + m.logs.slice(-12).join('\n'))
    await ask('!mine cancel', ['지웠어요']); await m.wait(300)
  }
  { // told to start while it's still coming up a step, next to the start: from the ground, not from inside it (live: it stood there trying to get in)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -0.4, y: 15.7 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const l0 = m.logs.length; await ask('!mine 다이아 9 8 동 0 0 높이 9', ['모을게요', '사용법'])
    const l = await m.waitFor(() => m.logs.slice(l0).find(l => l.includes('계단')), 15000); check('started halfway up a step: the stairs begin on the ground asked for', !!l && l.includes('(0, 16, 0)에서 높이 9까지 계단 7칸'), l || m.logs.slice(-6).join('\n'))
    await ask('!mine cancel', ['지웠어요']); await m.wait(300)
  }
  // planks in the way of the stairs, or the sea: it says so before a block is dug, and which ways are free
  await to(-4, 0); const n0 = at.length; const l0 = m.logs.length
  r = await ask('!mine 다이아 9 8 서 높이 9', ['모을게요', '사용법']); check('!mine diamonds from where it stands', r.includes('(-4, 16, 0)'), r)
  const stop = await m.waitFor(() => m.logs.slice(l0).find(l => l.includes('계단을 못 만들어요')), 15000)
  check('planks in the way of the stairs: refused, with the ways that are free', !!stop && stop.includes('판자') && /비어 있으니/.test(stop), stop || m.logs.slice(-12).join('\n'))
  await m.wait(500)
  for (let x = -5; x >= -9; x--) for (let y = 8; y <= 15; y++) for (const z of [0, 1]) m.put(x, y, z, 'water')
  const l1 = m.logs.length; await ask('!mine', ['이어서', '사용법'])
  const sea = await m.waitFor(() => m.logs.slice(l1).find(l => l.includes('계단을 못 만들어요')), 15000)
  check('… and into deep water', !!sea && sea.includes('넓은 물'), sea || m.logs.slice(-8).join('\n'))
  check('… not broken', at.length === n0, at.length - n0)
  check('… nothing left running', !m.botState().road && !saved().mine.active)
  // a lava lake where the first lane would start: as good as in the way of the stairs (it would end the job at their foot)
  for (let x = -14; x <= -10; x++) for (let z = 8; z <= 12; z++) for (let y = 9; y <= 13; y++) m.put(x, y, z, 'lava')
  await ask('!mine cancel', ['지웠어요']); await to(-12, 0); const l2 = m.logs.length; await ask('!mine 다이아 9 8 남 높이 9', ['모을게요', '사용법'])
  const lake = await m.waitFor(() => m.logs.slice(l2).find(l => l.includes('계단')), 15000)
  check('… and onto a lava lake at their foot', !!lake && lake.includes('못 만들어요') && lake.includes('넓은 용암'), lake || m.logs.slice(-8).join('\n'))
  await ask('!mine cancel', ['지웠어요']); r = await ask('!mine 다이아 9 8 동', ['모을게요', '사용법']); check('no height told: -58', r.includes('높이 -58까지'), r)
  await ask('!mine cancel', ['지웠어요'])
}

// water (live, 2027-01-01: the lane's ceiling opened a cave with a stream in it, nothing beside the stream to put a block against:
// passed over without a word, the tunnel flooded, the bot was swept out of it, went round in circles and gave up). The first lane:
// floor 9, x 4 on, z -2..2, its ceiling at y 14
async function water () {
  // a spring right behind the lane's wall; a stream in a cave over the lane, out of reach: it runs over the cave's floor, which is the lane's top row
  const [SPRING, STREAM] = STUCK || SWEPT ? [] : [[5, 11, 3], [11, 18, 3]]
  // nothing can be put into these: one in the lane's top row (what holds it back stays), one right in the way
  const [HIGHUP, MIDWAY] = STUCK ? [[6, 13, 1], [9, 10, 0]] : []
  const springs = [SPRING, STREAM, HIGHUP, MIDWAY].filter(Boolean)
  // (much of the lane is open already: quicker)
  const open = (x, y, z) => Math.abs(z) <= 2 && y >= 9 && (SWEPT ? x >= 5 && x <= 10 && y <= 13 : STUCK ? (x === 4 && y <= 13) || (x === 5 && y <= 11) : (x === 7 && y <= 13) || (x >= 8 && x <= 11 && y <= 12))
  const cave = (x, y, z) => !STUCK && !SWEPT && x >= 8 && x <= 11 && z >= -2 && z <= 3 && y >= 14 && y <= 18
  await m.sendTerrain(-1, -1, 2, 1, (x, z) => {
    const col = []
    for (let y = 0; y <= (x >= 4 ? 22 : 11); y++) {
      if (springs.some(c => c[0] === x && c[1] === y && c[2] === z)) col.push({ y, name: 'water' })
      else if (!cave(x, y, z) && !open(x, y, z)) col.push({ y, name: y >= 9 ? 'stone' : 'deepslate' })
    }
    return col
  })
  const wet = c => /water/.test(nameAt(...c) || '')
  // the server's water: a block further every 250 ms, 7 far, down first; shut out it's gone as fast
  const level = new Map(springs.map(c => [c.join(), 0]))
  const solid = (x, y, z) => { const n = nameAt(x, y, z); return n != null && n !== 'air' && !/water/.test(n) }
  // (only towards the nearest drop within 4, when there is one: what's left dry runs once the others are shut)
  const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  const toDrop = (x, y, z, seen) => { for (let q = [[x, z]], d = 1; d <= 4 && q.length; d++) { const next = []; for (const [a, b] of q) { if (solid(a, y, b) || seen.has(`${a},${b}`)) continue; seen.add(`${a},${b}`); if (!solid(a, y - 1, b)) return d; for (const [dx, dz] of SIDES) next.push([a + dx, b + dz]) } q = next } return 9 }
  const runs = (x, y, z, dx, dz) => { const to = SIDES.map(([a, b]) => toDrop(x + a, y, z + b, new Set([`${x},${z}`]))); return to[SIDES.findIndex(([a, b]) => a === dx && b === dz)] === Math.min(...to) }
  const spread = setInterval(() => {
    const cells = new Set()
    for (const k of [...level.keys()]) {
      const [x, y, z] = k.split(',').map(Number)
      if (solid(x, y, z)) { level.delete(k); continue }
      cells.add(k); for (const [dx, dy, dz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) if (!solid(x + dx, y + dy, z + dz)) cells.add(`${x + dx},${y + dy},${z + dz}`)
    }
    const set = []
    for (const k of cells) {
      const was = level.get(k); if (was === 0) continue
      const [x, y, z] = k.split(',').map(Number)
      let want = level.has(`${x},${y + 1},${z}`) ? 8 : undefined // (8: falling)
      if (!want) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const l = level.get(`${x + dx},${y},${z + dz}`); if (l != null && (l === 0 || solid(x + dx, y - 1, z + dz)) && runs(x + dx, y, z + dz, -dx, -dz)) want = Math.min(want ?? 99, l % 8 + 1) }
      if (want > 8 || (want === 8 && !level.has(`${x},${y + 1},${z}`))) want = undefined
      if (want !== was) set.push([k, want])
    }
    for (const [k, l] of set) { const c = k.split(',').map(Number); if (l) { level.set(k, l); m.put(...c, 'flowing_water', { liquid_depth: l }) } else { level.delete(k); m.put(...c, 'air') } }
  }, 250)
  const inLane = () => [...level.keys()].map(k => k.split(',').map(Number)).filter(([x, y, z]) => x >= 4 && x <= (saved().mine?.done ?? 0) + 3 && y >= 9 && y <= 13 && Math.abs(z) <= 2 && level.get([x, y, z].join()) !== 0)
  const why = (l0 = 0) => JSON.stringify(inLane().slice(0, 9)) + '\n' + m.logs.slice(l0).filter(l => /모으기|move|캐기 시작|놓기|brain/.test(l)).slice(SWEPT ? 0 : -20).join('\n')
  const done = (n, ms) => m.waitFor(() => saved().mine && !saved().mine.slope && saved().mine.done >= n, ms)

  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 12 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  inv[0] = item('diamond_pickaxe', 1); inv[1] = item('cobblestone', 64); inv[2] = item('bread', 20); inv[3] = item('diamond_sword', 1)
  inv[9] = item('iron_helmet', 1); inv[10] = item('iron_chestplate', 1); inv[11] = item('iron_leggings', 1); inv[12] = item('iron_boots', 1)
  for (const c of [HIGHUP, MIDWAY]) if (c) refused.add(c.join())
  send(); await m.wait(300)
  await ask('!mine 다이아 9 30 동 높이 9', ['모을게요', '사용법'])
  if (STUCK) {
    let ok = await done(4, 60000)
    check('water that cannot be filled: what holds it back stays, no water in', !!ok && solid(5, 13, 1) && !inLane().length, `${!!ok} ${nameAt(5, 13, 1)} ${why()}`)
    ok = await m.waitFor(() => m.logs.find(l => l.includes('막지 못한 물이')), 60000)
    check('… right in the way: the lane ends there, and it says so', !!ok && ok.includes('이 줄은 여기까지만'), ok || why())
    await m.wait(1000); check('… the job goes on beside it', saved().mine.active && saved().mine.turn, why())
  } else if (SWEPT) {
    await done(4, 60000)
    { // swept out of the work, a hole in the ceiling pouring in
      const l0 = m.logs.length; const x = Math.floor(m.botState().me.pos.x); const done0 = saved().mine.done; const nb = at.length
      for (const dx of [-1, 0]) for (const z of [-1, 0, 1]) for (const y of [14, 15, 16]) m.put(x + dx, y, z, 'air')
      const src = [x, 17, 0]; m.put(...src, 'water'); level.set(src.join(), 0); refused.add(src.join())
      // (out of reach of the hole, up in the water)
      const hold = setInterval(() => { m.client.emit('move_player', { runtime_id: 1n, position: { x: x - 4.5, y: 11.5 + 1.62, z: 1.5 }, mode: 'teleport' }) }, 200)
      await m.wait(2500); clearInterval(hold)
      check('(the tunnel is flooded)', inLane().length > 5, inLane().length)
      const ok = await done(done0 + 1, 45000); await m.waitFor(() => !inLane().length, 8000)
      check('swept away from the work: the hole shut, dry, then on', !!ok && !inLane().length, `${!!ok} ${why(l0)}`)
      check('… the ceiling stays shut', at.slice(nb).every(c => c[1] <= 13), JSON.stringify(at.slice(nb).filter(c => c[1] > 13)))
    }
    { // outside the tunnel, past its front (live, 2027-01-01, in a hole dug there before: it shut the front from there, then dug its way in and shut that again, 80 times)
      const l0 = m.logs.length; const done0 = saved().mine.done; const f = 4 + done0; const np = placed.length
      const hold = setInterval(() => { m.client.emit('move_player', { runtime_id: 1n, position: { x: f + 4.5, y: 9 + 1.62, z: 0.5 }, mode: 'teleport' }) }, 200)
      for (let z = -2; z <= 2; z++) for (let y = 9; y <= 13; y++) m.put(f + 1, y, z, 'stone') // (one cell of it open, at the floor)
      for (let x = f - 1; x <= f + 4; x++) for (const z of [0, 1]) for (let y = 9; y <= (x === f + 1 ? 9 : 12); y++) m.put(x, y, z, 'air')
      await m.wait(1000)
      for (const y of [14, 15, 16]) m.put(f - 2, y, 0, 'air') // (where it pours in: out of reach from there)
      const src = [f - 2, 17, 0]; m.put(...src, 'water'); level.set(src.join(), 0); refused.add(src.join())
      await m.wait(2500); clearInterval(hold)
      const ok = await done(done0 + 1, 40000); await m.waitFor(() => !inLane().length, 8000)
      const times = {}; for (const c of placed.slice(np)) times[`${c.x},${c.y},${c.z}`] = (times[`${c.x},${c.y},${c.z}`] || 0) + 1
      const most = Math.max(0, ...Object.values(times))
      check('outside, in front of it: in through its own seals, once', !!ok && !inLane().length && most <= 2, `${!!ok} the same cell ${most} times ${why(l0).slice(0, 1500)}`)
    }
  } else {
    { // shut before what holds it back is dug
      let ran = 0; const watch = setInterval(() => { ran = Math.max(ran, inLane().length) }, 50)
      const ok = await done(3, 60000); clearInterval(watch)
      check('a spring behind the wall: its source filled, not a drop in the tunnel', !!ok && !wet(SPRING) && ran === 0, `${!!ok} ${nameAt(...SPRING)} ${ran} ${why()}`)
    }
    { // the hole closed from its edge
      const ok = await done(9, 60000); await m.waitFor(() => !inLane().length, 8000)
      check('a stream in a cave over the lane: walled off, the tunnel dry', !!ok && !inLane().length, `${!!ok} ${why()}`)
      check('… the stream itself is still there, out of reach', wet(STREAM), nameAt(...STREAM))
      // (live, 2027-01-01: the holes the water ran past were left open; with the others shut it came in by those, four slices back, for good)
      const holes = []; for (let x = 8; x <= 11; x++) for (let z = -2; z <= 2; z++) if (!solid(x, 14, z)) holes.push([x, 14, z])
      check('… no hole into that cave left open, dry or not', !holes.length, JSON.stringify(holes))
    }
  }
  clearInterval(spread)
  await ask('!mine cancel', ['지웠어요'])
}
