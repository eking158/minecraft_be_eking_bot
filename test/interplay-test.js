// How the bot's jobs get along with each other — a safety net before splitting them into state machines
// (docs/statemachine-plan.md, step 0). These pin down today's behaviour; they don't test any one job in depth.
// Run: node test/interplay-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18111 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { golden_carrot: 501, cobblestone: 601, stone_sword: 702, beef: 705 }
let stackId = 1000
const item = (name, count = 1) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const setHunger = v => m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: v, default: 20, modifiers: [] }], tick: 0n })
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const tp = async (x, z) => { m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 65.62, z }, mode: 'teleport' }); await m.wait(200) }
const walking = p => (Array.isArray(p.input_data) ? p.input_data.includes('up') : !!p.input_data?.up)

// ---- fake server ----
// eating: any item use with food in hand finishes 0.3s later (one carrot gone, hunger +6)
let hunger = 20; let eating = false
// chest at CHEST: opens on click; 'place' moves stacks — unless holdResponses, then the answer never comes
const CHEST = { x: 10, y: 64, z: 0 }
const WIN = 2
let box = Array(27).fill(EMPTY); let holdResponses = false; let windowOpen = false; let closes = 0
// mobs: hit 3 times → gone
const mobs = new Map(); let nextMob = 900n; const attacks = []
function addMob (type, x, z) {
  const id = nextMob++
  mobs.set(String(id), { type, hp: 3 })
  m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: `minecraft:${type}`, position: { x, y: 64, z }, metadata: [] })
  return String(id)
}
const removeMobs = () => { for (const id of mobs.keys()) m.client.emit('remove_entity', { entity_id_self: -BigInt(id) }); mobs.clear() }
const inputs = [] // every player_auth_input, with what the bot was doing then
m.hooks.push((name, p) => {
  const s = m.botState()
  if (name === 'player_auth_input') inputs.push({ walking: walking(p), yaw: p.yaw, pos: { ...p.position }, eat: !!s.eat, chest: s.chestTask?.phase || null, at: Date.now() })
  const tx = p.transaction
  if (name === 'inventory_transaction' && tx.transaction_type === 'item_use') {
    const d = tx.transaction_data
    if (d.action_type === 'click_block' && d.block_position.x === CHEST.x && d.block_position.y === CHEST.y && d.block_position.z === CHEST.z) {
      setTimeout(() => { windowOpen = true; m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: WIN, input: box }) }, 30)
    } else if (!eating && count(inv, 'golden_carrot') > 0) {
      eating = true
      setTimeout(() => {
        eating = false
        const i = inv.findIndex(it => nameOf(it) === 'golden_carrot')
        inv[i] = inv[i].count > 1 ? { ...inv[i], count: inv[i].count - 1 } : EMPTY
        m.client.emit('inventory_slot', { window_id: 'inventory', slot: i, item: inv[i] })
        hunger = Math.min(20, hunger + 6); setHunger(hunger)
      }, 300)
    }
  }
  if (name === 'inventory_transaction' && tx.transaction_type === 'item_use_on_entity' && tx.transaction_data.action_type === 'attack') {
    const id = String(tx.transaction_data.entity_runtime_id)
    attacks.push({ id, chest: s.chestTask?.phase || null })
    const mob = mobs.get(id)
    if (mob && --mob.hp <= 0) { mobs.delete(id); setTimeout(() => m.client.emit('remove_entity', { entity_id_self: -BigInt(id) }), 30) }
  }
  if (name === 'container_close') { closes++; windowOpen = false }
  if (name === 'item_stack_request' && !holdResponses) {
    for (const r of p.requests) {
      const a = r.actions[0]
      const arr = side => (side.slot_type.container_id === 'container' ? box : inv)
      const src = arr(a.source); const dst = arr(a.destination)
      const it = src[a.source.slot]; const d = dst[a.destination.slot]
      const ok = a.type_id === 'place' && it?.network_id && it.count >= a.count && (!d?.network_id || d.network_id === it.network_id)
      if (ok) {
        dst[a.destination.slot] = d?.network_id ? { ...d, count: d.count + a.count } : { ...it, count: a.count, stack_id: stackId++ }
        src[a.source.slot] = it.count - a.count > 0 ? { ...it, count: it.count - a.count } : EMPTY
      }
      const info = (side, slot, arrx) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot, hotbar_slot: slot, count: arrx[slot].count || 0, item_stack_id: arrx[slot].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [info(a.source, a.source.slot, src), info(a.destination, a.destination.slot, dst)] : [] }] }), 20)
    }
  }
})
const yawTo = (from, to) => -Math.atan2(to.x - from.x, to.z - from.z) * 180 / Math.PI
const angleOff = (a, b) => { const d = Math.abs(((a - b) % 360 + 540) % 360 - 180); return d }

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-2, -2, 2, 2, (x, z) => [{ y: 63, name: 'grass_block' }, ...(x === CHEST.x && z === CHEST.z ? [{ y: 64, name: 'chest' }] : [])])
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World A' } }]) // a world, so chests can be saved
  inv[0] = item('golden_carrot', 5); send(); setHunger(hunger); await m.wait(300)

  { // getting hungry on the way: stands still while eating, then carries on and arrives
    const n = m.chats().length; const from = inputs.length
    m.say('Eking The God', '!goto 25 64 0')
    await m.waitFor(() => inputs.slice(from).some(i => i.walking), 3000)
    hunger = 10; setHunger(hunger)
    const ate = await m.waitFor(() => inputs.slice(from).some(i => i.eat), 5000)
    const arrived = await m.waitFor(() => m.chats().slice(n).find(c => c.startsWith('도착했어요')), 25000)
    const during = inputs.slice(from).filter(i => i.eat)
    check('eating on the way: starts eating when hunger drops', !!ate)
    check('… stands still while eating', during.length > 0 && during.every(i => !i.walking), `${during.filter(i => i.walking).length} of ${during.length} eating ticks walking`)
    check('… then carries on and arrives', !!arrived && hunger >= 14, `${arrived || '(답 없음)'} / hunger ${hunger}`)
  }

  { // a !stop while walking: no more walking
    await tp(0.5, 0.5)
    m.say('Eking The God', '!goto 40 64 0')
    await m.waitFor(() => inputs.at(-1)?.walking, 3000)
    await m.wait(1200)
    const st = await ask('!status', ['위치'])
    check('!status while walking: where to and for how long', /\(40, 0\) 로 이동 중 \(\d+초\)/.test(st), st)
    const r = await ask('!stop', ['멈췄어요'])
    await m.wait(300); const from = inputs.length; await m.wait(800)
    check('!stop while walking: stops walking', r.includes('멈췄어요') && inputs.slice(from).every(i => !i.walking), r)
  }

  { // a !stop during a route: the route is gone
    await tp(0.5, 0.5)
    m.say('Eking The God', '!route 20 64 0, 20 64 20, 0 64 20')
    await m.waitFor(() => m.botState().route, 3000)
    const had = !!m.botState().route
    await ask('!stop', ['멈췄어요'])
    check('!stop during a route: route cleared', had && !m.botState().route)
    const st = await ask('!status', ['위치'])
    check('… !status: nothing going on', st.includes('대기 중'), st)
  }

  { // chest job + hunting: no hunting while the chest job runs; afterwards the cow is hunted
    await tp(0.5, 0.5)
    inv[1] = item('stone_sword'); inv[2] = item('cobblestone', 30); send(); await m.wait(200)
    let r = await ask('!chest add 창고 10 64 0', ['정했어요'])
    r = await ask('!chest put 창고 cobblestone', ['넣기'])
    m.client.emit('add_player', { runtime_id: 992n, username: 'Eking The God', position: { x: -6, y: 65.62, z: 0.5 } }) // behind the bot: the idle look would turn to here
    const from = inputs.length; attacks.length = 0
    const n = m.chats().length
    m.say('Eking The God', '!chest go 창고')
    await m.waitFor(() => m.botState().chestTask, 3000)
    const st = await ask('!status', ['위치'], 2000)
    const web = await (await fetch('http://127.0.0.1:18111/api/status')).json()
    check('!status during the chest job: says so', st.includes("'창고' 상자 정리하는 중"), st)
    check('… and the web page gets the same', web.bot?.doing?.includes("'창고' 상자 정리하는 중"), web.bot?.doing)
    const cow = addMob('cow', 6.5, 5.5)
    r = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('정리 끝') || c.includes('정리 실패')), 30000) || '(답 없음)'
    check('chest job: done', r.includes('정리 끝') && count(box, 'cobblestone') === 30, r)
    const brainLog = m.logs.filter(l => l.includes('[brain]'))
    check('… run by the Brain: started, its steps, ended', brainLog.some(l => l.includes('작업 시작: 상자 정리')) && brainLog.some(l => l.includes('walk → opening')) && brainLog.some(l => l.includes('작업 끝: 상자 정리')), brainLog.slice(-6).join(' | '))
    check('… no hunting while the chest job runs', attacks.every(a => !a.chest), JSON.stringify(attacks.filter(a => a.chest)))
    const standing = inputs.slice(from).filter(i => i.chest && i.chest !== 'walk' && !i.walking)
    const facing = standing.filter(i => angleOff(i.yaw, yawTo(i.pos, { x: CHEST.x + 0.5, z: CHEST.z + 0.5 })) < 60)
    check('… standing at the chest it faces the chest, not the player behind (idle look waits)', standing.length > 0 && facing.length >= standing.length * 0.8, `${facing.length}/${standing.length}`)
    m.client.emit('remove_entity', { entity_id_self: 992n }) // (a player within 16 blocks makes the cow "maybe theirs": never hunted)
    await m.waitFor(() => !mobs.has(cow), 20000)
    check('… after the chest job, the cow gets hunted', !mobs.has(cow) && attacks.some(a => a.id === cow), `attacks ${attacks.length}`)
    removeMobs()
    inv[1] = EMPTY; send(); await m.wait(200) // no sword: no more hunting below
  }

  { // a !stop while the chest window is open (the server is slow to answer): closes the window, the job is gone
    await tp(0.5, 0.5)
    inv[2] = item('cobblestone', 20); send(); await m.wait(200)
    holdResponses = true; const c0 = closes
    m.say('Eking The God', '!chest go 창고')
    await m.waitFor(() => windowOpen && m.botState().chestTask?.phase && m.botState().chestTask.phase !== 'walk' && m.botState().chestTask.phase !== 'opening', 20000)
    const phase = m.botState().chestTask?.phase
    await ask('!stop', ['멈췄어요'])
    await m.wait(300)
    check('!stop with the chest open: job gone', !!phase && !m.botState().chestTask, `phase was ${phase}`)
    check('… and the chest window is closed', closes > c0 && !windowOpen, `closes ${closes - c0}`)
    holdResponses = false
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
