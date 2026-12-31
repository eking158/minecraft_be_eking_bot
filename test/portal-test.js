// !portal against a fake server: walk to a nether portal, step in, get sent to the nether (change_dimension), ack it,
// step out of the portal there — run by the Brain as a PortalJob. Also !stop on the way. Run: node test/portal-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18117 })
const { check, done } = tester(m.print)
const hear = async (words, ms = 30000) => { const n = m.chats().length; return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' } // (a later answer)
const ask = async (cmd, words, ms = 30000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
// a portal 2 wide × 3 high at x 6, z 0..1, y 64..66, in an obsidian frame; grass floor at y 63
const PORTAL = (x, z) => x === 6 && (z === 0 || z === 1)
const FRAME = (x, z) => x === 6 && (z === -1 || z === 2)
const world = (x, z) => [
  { y: 63, name: x === 6 && z >= -1 && z <= 2 ? 'obsidian' : 'grass_block' },
  ...(PORTAL(x, z) ? [64, 65, 66].map(y => ({ y, name: 'portal' })) : []),
  ...(FRAME(x, z) ? [64, 65, 66].map(y => ({ y, name: 'obsidian' })) : []),
  ...(x === 6 && z >= -1 && z <= 2 ? [{ y: 67, name: 'obsidian' }] : [])
]
let inPortalSince = 0; let acks = 0; let serverDim = 0; let waitOut = false; let portalOff = false; let pullBack = false; let portalMs = 1000
// items lying in the nether (they come back into view when we arrive there): { id, x, z, it }
const netherGround = []; let nextId = 2000n
const IDS = { diamond_sword: 801 }
const EMPTY = { network_id: 0 }
let inv = Array(36).fill(EMPTY)
const sendInv = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const sword = () => ({ network_id: IDS.diamond_sword, count: 1, metadata: 0, has_stack_id: true, stack_id: 77, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const showItems = () => { for (const g of netherGround) m.client.emit('add_item_entity', { entity_id_self: -g.id, runtime_entity_id: g.id, item: g.it, position: { x: g.x, y: 64, z: g.z }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false }) }
// the server: standing in the portal for 1s sends us to the other dimension (live: ~4s); the other side has a portal
// in the same place; walking onto an item in the nether picks it up
function sendOver (dim, at = { x: 6.5, y: 64, z: 0.5 }, extra = { loading_screen_id: 7 }) {
  serverDim = dim
  m.client.emit('change_dimension', { dimension: dim, position: at, respawn: false, ...extra })
  setTimeout(async () => { await m.sendTerrain(-1, -1, 0, 0, world); if (dim === 1) showItems() }, 50)
}
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    const inside = Math.floor(p.position.x) === 6 && [0, 1].includes(Math.floor(p.position.z))
    // (pullBack: like the live server once did, the first step out after arriving is undone — back into the portal)
    if (!inside && waitOut && pullBack) { pullBack = false; setTimeout(() => m.client.emit('move_player', { runtime_id: 1n, position: { x: 6.5, y: 64 + 1.62, z: 0.5 }, mode: 'teleport' }), 1500) } // (live: 5 s after the step)
    if (!inside || portalOff) { inPortalSince = 0; waitOut = false } else if (!waitOut) {
      if (!inPortalSince) inPortalSince = Date.now()
      if (Date.now() - inPortalSince > portalMs) { waitOut = true; sendOver(serverDim === 0 ? 1 : 0) } // (not again until we leave it)
    }
    if (serverDim === 1 && !m.botState().dead) { // (a dead player picks nothing up)
      for (const g of [...netherGround]) {
        if (Math.hypot(p.position.x - g.x, p.position.z - g.z) < 1.3) {
          netherGround.splice(netherGround.indexOf(g), 1)
          inv[inv.findIndex(x => !x.network_id)] = g.it
          m.client.emit('take_item_entity', { runtime_entity_id: g.id, target: 1n }); setTimeout(sendInv, 50)
        }
      }
    }
  }
  if (name === 'player_action' && p.action === 'dimension_change_ack') acks++
})

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-1, -1, 0, 0, world)
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])

  { // !stop on the way: the job is cancelled, nothing left behind
    const r = await ask('!portal', ['갈게요'], 3000)
    await m.waitFor(() => m.botState().portalTrip, 2000)
    const had = !!m.botState().portalTrip
    await ask('!stop', ['멈췄어요'], 3000)
    check('!portal then !stop: trip gone', had && r.includes('지옥') && !m.botState().portalTrip && !m.botState().stepIn)
    check('… the Brain cancelled it', m.logs.some(l => l.includes('[brain] 작업 취소: 지옥문 이동')) && m.logs.some(l => l.includes('지옥문 이동 중지')))
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  }

  { // the whole trip
    const r = await ask('!portal', ['에 왔어요', '못 갔어요'], 40000)
    check('!portal: in the nether', r.startsWith('지옥에 왔어요') && m.botState().world.dimension === 'nether', r)
    check('… the server was told we arrived (dimension_change_ack)', acks === 1, `acks ${acks}`)
    const f = m.botState().me.pos
    check('… stepped out of the portal on the other side', !(Math.floor(f.x) === 6 && [0, 1].includes(Math.floor(f.z))), JSON.stringify(f))
    const steps = m.logs.filter(l => l.includes('[brain]') && l.includes('지옥문'))
    check('… run by the Brain: walk → in → out, ended done', ['작업 시작: 다른 차원으로 가기 > 지옥문 이동', 'walk → in', 'in → out', '작업 끝: 지옥문 이동', '작업 이어서: 다른 차원으로 가기 (지옥문 이동 done)'].every(w => steps.some(l => l.includes(w))), steps.map(l => l.split('] ').pop()).join(' | '))
    check('… nothing left running', !m.botState().portalTrip && !m.botState().stepIn)
  }

  { // died in the nether with a diamond sword, respawned in the overworld: back through the portal first (a portal
    // trip on top of the recover job), then to the spot, pick it up
    inv[0] = sword(); sendInv(); await m.wait(300)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 2.5, y: 65.62, z: -3.5 }, mode: 'teleport' }); await m.wait(300)
    m.client.emit('set_health', { health: 0 })
    m.client.emit('death_info', { cause: 'death.attack.mob', messages: ['Yee 158', 'Zombie'] })
    await m.wait(100)
    netherGround.push({ id: nextId++, x: 3.5, z: -1.5, it: inv[0] }); showItems() // (dropped a little off where we died)
    inv = Array(36).fill(EMPTY); sendInv()
    await m.waitFor(() => m.botState().respawnRequestedAt, 8000)
    sendOver(0, { x: 0.5, y: 64, z: 0.5 }, {}) // respawn at the overworld spawn (no loading screen id, like live)
    await m.wait(2600)
    m.client.emit('set_health', { health: 20 })
    const n = m.chats().length
    // (!!: state.recover has a then() callback — returned as is, await would treat it as a promise and hang)
    const sawChain = await m.waitFor(() => !!(m.botState().portalTrip && m.botState().recover), 15000)
    const got = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('되찾았어요') || c.includes('못 찾은')), 60000)
    const log = m.logs.filter(l => l.includes('[brain]'))
    check('died in the nether: goes back through the portal while recovering', !!sawChain)
    check('… the trip there sat on top of the recover job and handed back', log.some(l => l.includes('작업 시작: 아이템 찾으러 가기 > 다른 차원으로 가기 > 지옥문 이동')) && log.some(l => l.includes('작업 끝: 지옥문 이동')) && log.some(l => l.includes('작업 이어서: 아이템 찾으러 가기 (다른 차원으로 가기 done)')), log.slice(-12).map(l => l.split('] ').pop()).join(' | '))
    check('… and got the sword back', (got || '').includes('되찾았어요') && inv.some(x => x.network_id === IDS.diamond_sword), got || '(답 없음)')
    check('… nothing left running', !m.botState().recover && !m.botState().portalTrip)
  }

  { // far from any portal: walks to the one it used (6, 64, 0); the portal comes into view on the way (live,
    // 2026-12-12: the picked one was out of reach, another was close) → switches to the portal trip, gets through
    const flat = () => [{ y: 63, name: 'grass_block' }]
    serverDim = 0
    m.client.emit('change_dimension', { dimension: 0, position: { x: 0.5, y: 64, z: -60.5 }, respawn: false })
    await m.sendTerrain(-1, -4, 0, 0, (x, z) => (x >> 4 === 0 && z >> 4 === 0 ? flat() : world(x, z))) // (portal chunk not yet)
    await m.waitFor(() => !m.botState().dimChange, 20000)
    const n = m.logs.length
    const pending = ask('!portal', ['에 왔어요', '못 갔어요'], 60000)
    await m.waitFor(() => m.logs.slice(n).some(l => l.includes('작업 시작: 다른 차원으로 가기')), 3000)
    await m.wait(1500)
    await m.sendTerrain(0, 0, 0, 0, world) // (now the chunk with the portal)
    const r = await pending
    const log = m.logs.slice(n)
    check('far from a portal: walked toward the one it used, switched to the portal it saw on the way', log.some(l => l.includes('가는 길에 들어갈 수 있는 지옥문이 보여서')) && log.some(l => l.includes('작업 시작: 다른 차원으로 가기 > 지옥문 이동')), log.filter(l => /brain|지옥문/.test(l)).slice(-8).map(l => l.split('] ').pop()).join(' | '))
    check('… and got through', r.startsWith('지옥에 왔어요') && m.botState().world.dimension === 'nether', r)
  }

  { // walked to the portal it used and it's gone: fails once (it used to walk to the same spot again, forever)
    portalOff = true; serverDim = 0
    m.client.emit('change_dimension', { dimension: 0, position: { x: 0.5, y: 64, z: -20.5 }, respawn: false })
    await m.sendTerrain(-1, -2, 0, 0, () => [{ y: 63, name: 'grass_block' }])
    await m.waitFor(() => !m.botState().dimChange, 20000)
    const r = await ask('!portal', ['에 왔어요', '못 갔어요'], 30000)
    check('portal gone where it was: says so, stops', r.includes('들어갈 지옥문이 없어요'), r)
    portalOff = false
  }

  { // places by dimension (like the chests) and saved portals: !portal save, !places grouped, !go / !portal <saved
    // portal> across dimensions (through a portal first)
    serverDim = 0
    m.client.emit('change_dimension', { dimension: 0, position: { x: 2.5, y: 64, z: -3.5 }, respawn: false })
    await m.sendTerrain(-1, -1, 0, 0, world)
    await m.waitFor(() => !m.botState().dimChange, 20000)
    await m.wait(300)
    const B = () => global.__botData.bookmarks
    let r = await ask('!portal save 집 문', ['저장했어요', '없어요'], 3000)
    const door = B()['집 문']
    check('!portal save: the portal next to the bot, its bottom cell, marked as a portal (overworld: no dim)', r.includes('저장했어요') && door?.portal === true && door.x === 6 && door.y === 64 && [0, 1].includes(door.z) && !door.dim, `${r} ${JSON.stringify(door)}`)
    const web = async body => { const res = await fetch('http://127.0.0.1:18117/api/places', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, ...(await res.json()) } }
    let w = await web({ action: 'saveportal', name: '웹 문' })
    check('web: "봇 옆 지옥문으로 추가" saves the portal next to the bot', w.status === 200 && B()['웹 문']?.portal === true && B()['웹 문'].x === 6 && B()['웹 문'].y === 64, `${w.status} ${w.message || w.error} ${JSON.stringify(B()['웹 문'])}`)
    w = await web({ action: 'save', name: '웹 지옥 문', pos: { x: 6, y: 70, z: 0, dim: 'nether', portal: true } })
    check('web: a portal by coordinates in another dimension', w.status === 200 && B()['웹 지옥 문']?.dim === 'nether' && B()['웹 지옥 문'].portal === true, JSON.stringify(B()['웹 지옥 문']))
    w = await web({ action: 'through', name: '집 앞' })
    check('web: "지나가기" only for a portal', w.status !== 200, `${w.status} ${w.error}`)
    for (const n of ['웹 문', '웹 지옥 문']) delete B()[n]
    r = await ask('!save 집 앞 2 64 -4', ['저장했어요'], 3000)
    check('!save with coordinates in the overworld: no dim, not a portal', !B()['집 앞'].dim && !B()['집 앞'].portal, JSON.stringify(B()['집 앞']))
    B()['지옥 요새'] = { x: 3.5, y: 64, z: -3.5, dim: 'nether' }
    r = await ask('!places', ['저장된 장소'], 3000)
    check('!places: by dimension', /오버월드 \d+곳: .*집 문\[지옥문\]/.test(r) && r.includes('지옥 1곳: 지옥 요새'), r)
    r = await ask('!places 지옥', ['저장된 장소', '없어요'], 3000)
    check('!places 지옥: only that dimension', r.includes('지옥 1곳') && !r.includes('오버월드'), r)
    r = await ask('!portal list', ['지옥문'], 3000)
    check('!portal list: the saved portals', r.includes('집 문(오버월드 6, 64'), r)
    r = await ask('!stay 지옥 요새', ['있어요', '지킬게요'], 3000)
    check('!stay at a place in another dimension: says so, does not stay', r.includes('지옥에 있어요') && !global.__botData.stays?.[Object.keys(global.__botData.stays || {})[0]]?.x, r)
    r = await ask('!go 지옥 요새', ['넘어갈게요', '걸어갈게요'], 3000)
    check('!go to a place in the nether from the overworld: through a portal first', r.includes('지옥에 있어서'), r)
    r = await hear(['지옥에 왔어요.', '못 가요'], 40000)
    const there = await m.waitFor(() => m.botState().world.dimension === 'nether' && Math.hypot(m.botState().me.pos.x - 3.5, m.botState().me.pos.z + 3.5) < 1.6, 20000)
    check('… arrived in the nether and walked to it', !!there, `${r} / ${JSON.stringify(m.botState().me.pos)} ${m.botState().world.dimension}`)
    r = await ask('!save 도착', ['저장했어요'], 3000)
    check('!save in the nether: saved with dim nether', B()['도착']?.dim === 'nether', JSON.stringify(B()['도착']))
    r = await ask('!place 도착', ['도착:'], 3000)
    check('!place: tells the dimension', r.includes('(지옥)'), r)
    // a saved portal in the other dimension: over there first, walk to it, through it
    r = await ask('!portal 집 문', ['갈게요', '없어요'], 3000)
    r = await hear(["'집 문' 지옥문으로", '못 갔어요', '못 가요'], 60000)
    check('!portal <saved portal in the overworld> from the nether: there, then through it back to the nether', r.startsWith("'집 문' 지옥문으로 지옥에 왔어요") && m.botState().world.dimension === 'nether', r)
    r = await ask('!portal 없는문', ['없어요'], 3000)
    check('!portal <unknown name>: says so', r.includes("'없는문' 지옥문이 없어요"), r)
    r = await ask('!portal del 집 문', ['지웠어요', '없어요'], 3000)
    check('!portal del: gone', r.includes('지웠어요') && !B()['집 문'], r)
    for (const n of ['집 앞', '지옥 요새', '도착']) delete B()[n]
  }

  { // a slow server (live, 2026-12-31: half speed): 14 s in the portal to be sent, and a late correction puts us out of it once
    serverDim = 0; portalMs = 14000
    m.client.emit('change_dimension', { dimension: 0, position: { x: 2.5, y: 64, z: 0.5 }, respawn: false })
    await m.sendTerrain(-1, -1, 0, 0, world)
    await m.waitFor(() => !m.botState().dimChange, 20000)
    const pending = ask('!portal', ['에 왔어요', '못 갔어요'], 60000)
    await m.waitFor(() => inPortalSince, 10000); await m.wait(1000)
    m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x: 8.3, y: 65.62, z: 0.5 }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 1n })
    await m.wait(500); const still = m.botState().me.pos.x
    const r = await pending; portalMs = 1000
    check('put out of the portal by a late correction: waits for it to settle, then back in', Math.abs(still - 8.3) < 0.05, still)
    check('a slow server: stands in the portal until it is sent', r.startsWith('지옥에 왔어요') && m.botState().world.dimension === 'nether', r)
  }

  { // the frame sits a block above the floor (live, 2026-12-22: Main Base's portal, bot_3 said none was there): the
    // floor in front is one lower than the portal's bottom → it walks up to it and jumps in
    const raised = (x, z) => [
      { y: 63, name: x === 6 && z >= -1 && z <= 2 ? 'obsidian' : 'grass_block' },
      ...(x === 6 && z >= -1 && z <= 2 ? [{ y: 64, name: 'obsidian' }, { y: 68, name: 'obsidian' }] : []),
      ...(PORTAL(x, z) ? [65, 66, 67].map(y => ({ y, name: 'portal' })) : []),
      ...(FRAME(x, z) ? [65, 66, 67].map(y => ({ y, name: 'obsidian' })) : [])
    ]
    serverDim = 0
    m.client.emit('change_dimension', { dimension: 0, position: { x: 12.5, y: 64, z: 0.5 }, respawn: false })
    await m.sendTerrain(-1, -1, 0, 0, raised)
    await m.waitFor(() => !m.botState().dimChange, 20000)
    const n = m.logs.length
    const r = await ask('!portal', ['에 왔어요', '못 갔어요'], 40000)
    check('portal a block above the floor: jumps in, gets to the nether', r.startsWith('지옥에 왔어요') && m.botState().world.dimension === 'nether', r)
    check('… stepped in from the floor below (portal bottom y 65)', m.logs.slice(n).some(l => l.includes('지옥문 안으로 들어가요 (6, 65,')), m.logs.slice(n).filter(l => l.includes('지옥문')).map(l => l.split('] ').pop()).join(' | '))
    await m.waitFor(() => !m.botState().portalTrip, 10000)
  }

  { // !portal <saved portal> close to it (in the nether now, next to the portal): straight to the portal trip — it used
    // to walk to the portal cell first (live, 2026-12-22: that walk ended in a room 7 blocks under the portal, "noway")
    await ask('!portal save 되돌 문 6 64 0', ['저장했어요', '없어요'], 3000)
    const n = m.logs.length
    const r = await ask('!portal 되돌 문', ['에 왔어요', '못 갔어요', '못 가요'], 40000)
    const log = m.logs.slice(n); const iTrip = log.findIndex(l => l.includes('작업 시작: 다른 차원으로 가기'))
    check('!portal <saved portal> within 40 blocks: through it, no walk to the portal cell first', r.includes('되돌 문') && r.includes('에 왔어요') && m.botState().world.dimension === 'overworld' && iTrip >= 0 && !log.slice(0, iTrip).some(l => l.includes('이동 시작 위치')), `${r} | ${log.filter(l => /brain|move/.test(l)).slice(0, 6).map(l => l.split('] ').pop()).join(' | ')}`)
    await m.waitFor(() => !m.botState().portalTrip, 10000)
    await ask('!portal del 되돌 문', ['지웠어요', '없어요'], 3000)
  }
  { // … far from it (54 blocks): walks toward it and, within 40, stops walking and takes the trip from there
    serverDim = 0
    m.client.emit('change_dimension', { dimension: 0, position: { x: 60.5, y: 64, z: 0.5 }, respawn: false })
    await m.sendTerrain(-1, -1, 4, 0, world)
    await m.waitFor(() => !m.botState().dimChange, 20000)
    await ask('!portal save 먼 집 문 6 64 0', ['저장했어요', '없어요'], 3000)
    const n = m.logs.length
    const r = await ask('!portal 먼 집 문', ['에 왔어요', '못 갔어요', '못 가요'], 60000)
    const log = m.logs.slice(n); const iTrip = log.findIndex(l => l.includes('작업 시작: 다른 차원으로 가기'))
    check('!portal <saved portal> 54 blocks away: walks, then the trip from within 40 blocks', r.includes('에 왔어요') && m.botState().world.dimension === 'nether' && iTrip > 0 && log.slice(0, iTrip).some(l => l.includes('이동 시작 위치')) && !log.slice(0, iTrip).some(l => l.includes('좌표 도착')), `${r} | ${log.filter(l => /brain|move|info/.test(l)).slice(0, 8).map(l => l.split('] ').pop()).join(' | ')}`)
    await m.waitFor(() => !m.botState().portalTrip, 10000)
    await ask('!portal del 먼 집 문', ['지웠어요', '없어요'], 3000)
  }

  { // arrived, stepped out, and the server put us back in the portal (live, 2026-12-22, Ancient City 2): step out again
    // — else the portal never sends us anywhere again
    await m.waitFor(() => !m.botState().portalTrip, 10000)
    pullBack = true
    const n = m.logs.length
    const r = await ask('!portal', ['에 왔어요', '못 갔어요'], 40000)
    await m.waitFor(() => !m.botState().portalTrip, 15000)
    const f = m.botState().me.pos; const log = m.logs.slice(n)
    check('pulled back into the portal after stepping out: steps out again', r.includes('에 왔어요') && log.some(l => l.includes('서버가 지옥문 안으로 되돌려 놨어요')) && !(Math.floor(f.x) === 6 && [0, 1].includes(Math.floor(f.z))), `${r} | ${log.filter(l => l.includes('지옥문')).map(l => l.split('] ').pop()).join(' | ')}`)
  }
  { // standing in a portal that won't send us until we leave it (just came through it): out onto the cell in front, then
    // back in — walking "to" the cell in front counted as there from inside, so it never left (12 s × 3, then gave up)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 6.5, y: 64 + 1.62, z: 0.5 }, mode: 'teleport' })
    await m.wait(400); waitOut = true; inPortalSince = 0
    const n = m.logs.length; const t0 = Date.now()
    const r = await ask('!portal', ['에 왔어요', '못 갔어요'], 50000)
    const log = m.logs.slice(n)
    check('standing in the portal (it won\'t send us yet): steps out in front, back in, through', r.includes('에 왔어요') && log.some(l => l.includes('지옥문 밖')) && Date.now() - t0 < 12000, `${((Date.now() - t0) / 1000).toFixed(1)}s ${r} | ${log.filter(l => l.includes('지옥문')).map(l => l.split('] ').pop()).join(' | ')}`)
    await m.waitFor(() => !m.botState().portalTrip, 15000)
  }

  { // no portal close by
    m.client.emit('change_dimension', { dimension: 0, position: { x: 40.5, y: 64, z: 40.5 }, respawn: false })
    await m.sendTerrain(2, 2, 3, 3, () => [{ y: 63, name: 'grass_block' }])
    await m.waitFor(() => !m.botState().dimChange, 20000)
    const r = await ask('!portal', ['못 갔어요', '에 왔어요'], 5000)
    check('no portal near: says so', r.includes('못 갔어요'), r)
  }
  { // !portal save with no portal next to the bot
    const r = await ask('!portal save 먼 문', ['저장했어요', '없어요'], 3000)
    check('!portal save far from any portal: says so, saves nothing', r.includes('지옥문이 없어요') && !global.__botData.bookmarks['먼 문'], r)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
