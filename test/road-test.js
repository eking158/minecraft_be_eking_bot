// !road against a fake nether: a short road (3 slices) dug out and then walled with cobblestone, a lava source next
// to it sealed, running out of cobblestone half way → the supply chest (a chest job on top of the road), !stop
// pausing it and !road carrying on, the status line. The fake server breaks what we dig (no drops), puts the block
// we place (one cobblestone less), opens the chest and moves stacks. Run: node test/road-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18121 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, diamond_pickaxe: 602, bread: 603, iron_helmet: 604, iron_chestplate: 605, iron_leggings: 606, iron_boots: 607 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)
let inv = Array(36).fill(EMPTY)
let box = Array(27).fill(EMPTY)
const WIN = 2
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const sendBox = () => m.client.emit('inventory_content', { window_id: WIN, input: box })
// the road: x 0..2 at floor y 64, lateral z -3..3. The room we start in: x -6..-1, z -3..3, y 64..67 open, floor y 63.
// The supply chest stands in the room's corner; a lava source sits just outside slice 1's wall (z -4)
const CHEST = { x: -5, y: 64, z: 3 }
const LAVA = { x: 1, y: 65, z: -4 }
let digs = 0; let places = 0; let opens = 0
let mining = null; let aborts = 0; let takenBack = 0 // the cell the server thinks we're still mining
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action === 'start_break') mining = { ...a.position }
      if (a.action === 'abort_break' && mining && a.position.x === mining.x && a.position.y === mining.y && a.position.z === mining.z) { mining = null; aborts++ }
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position
      digs++
      setTimeout(() => m.put(x, y, z, 'air'), 30) // (netherrack: no drop, keeps the test simple)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data; const b = d.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) {
      opens++
      setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); sendBox() }, 30)
      return
    }
    const held = inv[d.hotbar_slot]
    if (nameOf(held) !== 'cobblestone') return
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.face ?? 1]
    places++
    inv[d.hotbar_slot] = held.count > 1 ? { ...held, count: held.count - 1 } : EMPTY
    const at = { x: b.x + dx, y: b.y + dy, z: b.z + dz }
    setTimeout(() => { m.put(at.x, at.y, at.z, 'cobblestone'); send() }, 30)
    // live (2026-12-11): the server goes on "mining" the last cell we broke until we abort it, so a block put there
    // breaks again a while later (the bare-hand time) — the road was reported finished with a hole in that corner
    if (mining && at.x === mining.x && at.y === mining.y && at.z === mining.z) {
      takenBack++
      setTimeout(() => { if (mining && at.x === mining.x && at.y === mining.y && at.z === mining.z) m.put(at.x, at.y, at.z, 'air') }, 6000)
    }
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
const roadLogs = since => m.logs.slice(since).filter(l => l.includes('[brain]') || l.includes('[지옥 도로]'))
// the finished slices: every ring cell cobblestone, the 5×4 inside open
function sliceOk (s) {
  const w = m.botState().world; const at = (x, y, z) => w.blockAt(x, y, z)?.name?.replace('minecraft:', '')
  for (let l = -3; l <= 3; l++) {
    for (let h = 63; h <= 68; h++) {
      const ring = Math.abs(l) === 3 || h === 63 || h === 68
      const n = at(s, h, l)
      if (ring ? n !== 'cobblestone' : n !== 'air') return `(${s}, ${h}, ${l}) ${n}`
    }
  }
  return 'ok'
}

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200) // (the armor stays in the backpack: it counts for the road)
  // into the nether
  m.client.emit('change_dimension', { dimension: 1, position: { x: -2.5, y: 64, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.sendTerrain(-1, -1, 0, 0, (x, z) => {
    const col = []
    const room = x >= -6 && x <= -1 && z >= -3 && z <= 3
    for (let y = 58; y <= 74; y++) {
      if (room && y >= 64 && y <= 67) continue
      if (x === LAVA.x && z === LAVA.z && y === LAVA.y) { col.push({ y, name: 'lava' }); continue }
      col.push({ y, name: 'netherrack' })
    }
    if (x === CHEST.x && z === CHEST.z) col.push({ y: CHEST.y, name: 'chest' })
    return col
  })
  await m.waitFor(() => !m.botState().dimChange, 10000)
  m.client.emit('move_player', { runtime_id: 1n, position: { x: -2.5, y: 64 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  inv[0] = item('diamond_pickaxe', 1); inv[1] = item('cobblestone', 64); inv[2] = item('bread', 20)
  inv[9] = item('iron_helmet', 1); inv[10] = item('iron_chestplate', 1); inv[11] = item('iron_leggings', 1); inv[12] = item('iron_boots', 1)
  box[0] = item('cobblestone', 64); box[1] = item('cobblestone', 64); box[2] = item('cobblestone', 64)
  send(); await m.wait(300)

  { // set up: the supply chest, the road
    let r = await ask('!chest add 보급 -5 64 3', ['정했어요', '없어요'])
    r = await ask('!road chest 보급', ['보급 상자:', '없는 상자'])
    check('!road chest: the supply chest (in the nether)', r.includes('보급(지옥)'), r)
    r = await ask('!road 0 64 0 2 0', ['팔게요', '사용법'])
    check('!road: a 3-block road along x', r.includes('3블록') && r.includes('x축'), r)
  }

  let since = m.logs.length
  { // digs the 7×6 out to the end, then back to the start to wall it: !stop half way through the walls → paused
    const dug = await m.waitFor(() => m.botState() && JSON.parse(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8')).road?.dug >= 3, 120000)
    check('first pass: the tunnel dug to the end', !!dug, `digs ${digs}`)
    check('… the lava next to slice 1 was sealed', m.botState().world.blockAt(LAVA.x, LAVA.y, LAVA.z)?.name?.includes('cobblestone') || m.logs.some(l => l.includes('용암이 나와서 블록으로 막아요')), m.botState().world.blockAt(LAVA.x, LAVA.y, LAVA.z)?.name)
    const doing = await ask('!status', ['지옥 도로'])
    check('!status: the road is what it does', doing.includes('지옥 도로') && doing.includes('/3블록'), doing)
    await m.waitFor(() => places >= 10, 60000)
    const r = await ask('!stop', ['멈췄어요'])
    await m.wait(500)
    const D = JSON.parse(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8')).road
    check('!stop: the road is paused (kept, not active), nothing running', r.includes('멈췄어요') && D && !D.active && !m.botState().road && !m.botState().dig && !m.botState().place, `${r} / active ${D?.active}`)
    check('… paused by the Brain (the road job running alongside)', m.logs.some(l => l.includes('지옥 도로 작업 멈춤')))
    const p0 = places; await m.wait(1500)
    check('… and stays paused', places === p0)
  }

  { // carry on: cobblestone runs out (64 isn't enough for 3 rings and the walkway) → the supply chest, then on to the end
    since = m.logs.length
    const r = await ask('!road', ['이어서', '사용법'])
    check('!road: carries on', r.includes('이어서'), r)
    const end = await m.waitFor(() => m.chats().find(c => c.includes('지옥 도로 완성')), 240000)
    check('the road is finished and reported', !!end, end || roadLogs(since).slice(-12).map(l => l.split('] ').pop()).join(' | '))
    check('… every slice walled with cobblestone, open inside', [0, 1, 2].every(s => sliceOk(s) === 'ok'), [0, 1, 2].map(sliceOk).join(' / '))
    check('… stopped mining each dug cell (abort_break), so nothing it put there broke again', aborts > 0 && takenBack === 0, `aborts ${aborts}, blocks put where the server was still mining ${takenBack}`)
    const logs = roadLogs(since)
    check('… fetched cobblestone from the supply chest on the way (a chest job)', opens >= 1 && logs.some(l => l.includes("'보급' 상자에서 보급")) && logs.some(l => /작업 시작: .*상자 정리/.test(l)) && logs.some(l => l.includes('작업 끝: 상자 정리')), `opens ${opens} / ${logs.filter(l => /상자/.test(l)).map(l => l.split('] ').pop()).join(' | ')}`)
    check('… took cobblestone out of it', count(box, 'cobblestone') < 192, `box ${count(box, 'cobblestone')}`)
    // (step 6: the supply trip is a job, the chest job sits on top of it and hands back)
    check('… as a supply job started by the road, the chest job on top of it, the road told at the end', ['작업 시작: 지옥 도로 > 보급', '작업 시작: 지옥 도로 > 보급 > 상자 정리', '작업 이어서: 보급 (상자 정리 done)', '작업 끝: 보급', '작업 이어서: 지옥 도로 (보급 done)'].every(w => logs.some(l => l.includes(w))), logs.filter(l => l.includes('[brain]') && /보급|상자 정리/.test(l) && !l.includes('단계')).map(l => l.split('] ').pop()).join(' | '))
    check('… nothing left running', !m.botState().road && !m.botState().chestTask)
    const st = await ask('!road status', ['지옥 도로'])
    check('!road status: finished', st.includes('완성'), st)
    const doing = await ask('!status', ['하는 일', '대기', '쉬는'])
    check('… and !status no longer says the road', !doing.includes('지옥 도로'), doing)
  }

  { // inside the finished road, shut off at both ends (like a tube between two portals): a walk that can't go on
    // doesn't start a pit escape in there (live: it pillared 4 cobblestones up inside the finished road). (The real
    // trigger is 4 × 30s of not moving; the test asks the same question straight away.)
    for (let z = -2; z <= 2; z++) for (let y = 64; y <= 67; y++) m.put(-1, y, z, 'cobblestone')
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 1.5, y: 64 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(500)
    const shut = global.__botBlocks.trappedHere()
    const p0 = places; const d0 = digs; const since2 = m.logs.length
    m.say('Eking The God', '!goto 12 64 0'); await m.waitFor(() => m.botState().nav, 3000)
    const started = global.__botBlocks.escapeThenResume()
    await m.wait(1500)
    check('inside the finished road, shut at both ends: looks like a pit', shut === true)
    check('… but no pit escape in there: nothing put or dug', started === false && !m.botState().escape && !m.logs.slice(since2).some(l => l.includes('구덩이에 갇혔어요')) && places === p0 && digs === d0, `started ${started}, placed ${places - p0}, dug ${digs - d0}`)
    m.say('Eking The God', '!stop'); await m.wait(300)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
