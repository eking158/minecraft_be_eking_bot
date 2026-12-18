// !sleep with no bed around: put down our own bed and sleep; monsters near (the server says "not safe"): break the
// bed, pick it up, move away and try again. Fake server: places a bed where we click with one in hand (head the way
// we face), answers using it with "not safe" while `monsters` is on, else puts us to sleep. Run: node test/sleep-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18102 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
let stackId = 700
const BED = () => ({ network_id: 901, count: 1, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
let monsters = false; const placedAt = []; let notSafe = 0; let broken = 0
let bed = null // { cells: [foot, head] }
let nextId = 2000n; let drop = null
m.hooks.push((name, p) => {
  if (name === 'item_stack_request') { // into the hotbar
    for (const r of p.requests) {
      const a = r.actions[0]
      if (a.destination.slot_type.container_id !== 'hotbar') continue
      const t = inv[a.destination.slot]; inv[a.destination.slot] = inv[a.source.slot]; inv[a.source.slot] = a.type_id === 'swap' ? t : EMPTY
      setTimeout(() => { m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [] }] }); send() }, 30)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data; const b = d.block_position
    const onBed = bed && bed.cells.some(c => c.x === b.x && c.y === b.y && c.z === b.z)
    if (onBed) { // using the bed
      if (monsters) { notSafe++; setTimeout(() => m.client.emit('text', { type: 'translation', needs_translation: true, source_name: '', message: '%tile.bed.notSafe', parameters: [] }), 30) } else {
        setTimeout(() => m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'player_flags', type: 'byte', value: 2 }], tick: 0n }), 30)
      }
      return
    }
    const held = inv[d.hotbar_slot]
    if (held?.network_id !== 901 || bed) return
    const yaw = m.botState().me.yaw; const rad = -yaw * Math.PI / 180
    const dx = Math.round(Math.sin(rad)); const dz = Math.round(Math.cos(rad))
    const foot = { x: b.x, y: b.y + 1, z: b.z }; const head = { x: foot.x + dx, y: foot.y, z: foot.z + dz }
    bed = { cells: [foot, head] }; placedAt.push(foot)
    inv[d.hotbar_slot] = EMPTY
    setTimeout(() => { m.put(foot.x, foot.y, foot.z, 'bed'); m.put(head.x, head.y, head.z, 'bed'); send() }, 30)
  }
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) { // breaking the bed: both halves go, the item drops
      if (a.action !== 'predict_break' || !bed || !bed.cells.some(c => c.x === a.position.x && c.y === a.position.y && c.z === a.position.z)) continue
      const cells = bed.cells; bed = null; broken++
      setTimeout(() => {
        for (const c of cells) m.put(c.x, c.y, c.z, 'air')
        const id = nextId++; drop = { id, x: cells[0].x + 0.5, z: cells[0].z + 0.5 }
        m.client.emit('add_item_entity', { entity_id_self: -id, runtime_entity_id: id, item: BED(), position: { x: drop.x, y: cells[0].y, z: drop.z }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
      }, 30)
    }
    if (drop && Math.hypot(p.position.x - drop.x, p.position.z - drop.z) < 1.5) {
      const d = drop; drop = null
      inv[inv.findIndex(x => !x.network_id)] = BED()
      m.client.emit('take_item_entity', { runtime_entity_id: d.id, target: 1n }); setTimeout(send, 30)
    }
  }
})
const ask = async (cmd, words, ms = 15000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 901, name: 'minecraft:white_bed', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  await m.sendTerrain(-3, -3, 3, 3, () => [{ y: 63, name: 'grass_block' }])
  m.client.emit('set_time', { time: 14000 }) // night
  await m.wait(200)

  { // no bed anywhere, none in the inventory: says so
    const r = await ask('!sleep', ['없어요', '잘 자요'], 3000)
    check('no bed around, none to put down: says so', r.includes('침대가 없어요'), r)
  }
  { // a bed in the backpack: moves it to the hotbar, puts it down next to us, sleeps
    inv[15] = BED(); send(); await m.wait(200)
    const r = await ask('!sleep', ['잘 자요', '못 자요', '못했어요', '없어요'])
    check('own bed: puts it down and sleeps', r.includes('잘 자요') && placedAt.length === 1 && m.botState().sleeping, `${r} / placed ${placedAt.length}`)
    const f = m.botState().me.pos; const p0 = placedAt[0]
    check('… right next to us', Math.hypot(p0.x + 0.5 - f.x, p0.z + 0.5 - f.z) < 3.5)
    m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'player_flags', type: 'byte', value: 0 }], tick: 0n })
    await m.wait(300)
  }
  { // monsters near: breaks the bed, picks it up, moves ~20 blocks off, puts it down again and sleeps there
    monsters = true
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    const start = { ...m.botState().me.pos }
    const n = m.chats().length; const logsAt = m.logs.length
    m.say('Eking The God', '!sleep')
    await m.waitFor(() => notSafe >= 1, 10000)
    monsters = false // far enough after the move
    await m.waitFor(() => m.botState().sleeping, 45000)
    const said = m.chats().slice(n).join(' | ')
    const last = placedAt.at(-1); const first = placedAt.at(-2)
    check('monsters near: says it moves the bed', said.includes('다른 곳으로 옮겨서'), said)
    check('… broke the bed and picked it up', broken >= 1)
    const steps = m.logs.slice(logsAt).filter(l => l.includes('[brain]') && l.includes('잠자기'))
    check('… one Brain job all the way (bed moved inside it), ended done', steps.filter(l => l.includes('작업 시작: 잠자기')).length === 1 && steps.at(-1)?.includes('작업 끝: 잠자기'), steps.map(l => l.split('] ').pop()).join(' | '))
    check('… put it down again away from the first spot, and sleeps', m.botState().sleeping && last && first && Math.hypot(last.x - first.x, last.z - first.z) > 8, `${JSON.stringify(first)} → ${JSON.stringify(last)} / moved ${Math.hypot(m.botState().me.pos.x - start.x, m.botState().me.pos.z - start.z).toFixed(1)}`)
    m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'player_flags', type: 'byte', value: 0 }], tick: 0n })
  }
  { // awake: the server's sneaking flags (live: they flip while sneaking with a shield) never count as falling asleep
    const n = m.chats().length
    m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'flags_extended', type: 'long', value: { sleeping: true } }], tick: 0n })
    m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'player_flags', type: 'byte', value: 2 }], tick: 0n })
    await m.wait(300)
    check('awake, no bed used: flag changes don\'t make it "fall asleep"', !m.botState().sleeping && !m.chats().slice(n).some(c => c.includes('잘 자요')))
    m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'player_flags', type: 'byte', value: 0 }], tick: 0n })
  }
  { // !stop on the way to a bed: the job is cancelled, nothing left
    if (bed) { m.client.emit('set_entity_data', { runtime_entity_id: 1n, metadata: [{ key: 'player_flags', type: 'byte', value: 0 }], tick: 0n }); await m.wait(200) }
    m.client.emit('move_player', { runtime_id: 1n, position: { x: bed.cells[0].x - 8.5, y: 65.62, z: bed.cells[0].z + 0.5 }, mode: 'teleport' }); await m.wait(300)
    const r = await ask('!sleep', ['가서 잘게요', '잘 자요', '없어요'], 4000)
    const going = !!m.botState().sleepTask
    await ask('!stop', ['멈췄어요'], 3000)
    check('!sleep then !stop: on the way, then nothing left', r.includes('가서 잘게요') && going && !m.botState().sleepTask && !m.botState().sleeping, `${r} / going ${going} task ${!!m.botState().sleepTask} asleep ${m.botState().sleeping}`)
    check('… the Brain cancelled it', m.logs.some(l => l.includes('[brain] 작업 취소: 잠자기')) && m.logs.some(l => l.includes('침대로 가기 중지')))
  }
  { // daytime: doesn't put the bed down
    // pick the bed back up first: break it
    m.client.emit('set_time', { time: 2000 }); await m.wait(200)
    const k = placedAt.length
    if (bed) { for (const c of bed.cells) m.put(c.x, c.y, c.z, 'air'); bed = null; inv[0] = BED(); send() }
    const r = await ask('!sleep', ['밤이나', '잘 자요', '없어요'], 4000)
    check('daytime: says it can only sleep at night, no bed put down', r.includes('밤이나') && placedAt.length === k, r)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
