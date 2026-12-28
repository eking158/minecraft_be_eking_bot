// !chest: saved chests (per world) with put / take rules, and going there to do it, against a fake server that opens
// a chest window when the chest is used and moves stacks on 'place' requests. Run: node test/chest-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18103 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, dirt: 602, bread: 603, diamond: 604, torch: 605, golden_apple: 606, arrow: 607, bow: 608, diamond_sword: 609, milk_bucket: 610, bucket: 611, diamond_helmet: 612, diamond_chestplate: 613, diamond_leggings: 614, diamond_boots: 615, shield: 616 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
let inv = Array(36).fill(EMPTY)
let box = Array(27).fill(EMPTY)
const WIN = 2
let opens = 0; let closes = 0; let refuse = false
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const sendBox = () => m.client.emit('inventory_content', { window_id: WIN, input: box })
const CHEST = { x: 4, y: 64, z: 0 }
const BARREL = { x: 4, y: 64, z: 3 }
let barrel = Array(27).fill(EMPTY); const sideNames = new Set()
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) {
      opens++
      setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); sendBox() }, 30)
    }
    if (b.x === BARREL.x && b.y === BARREL.y && b.z === BARREL.z) {
      setTimeout(() => { m.client.emit('container_open', { window_id: 3, window_type: 'container', coordinates: { ...BARREL }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 3, input: barrel }) }, 30)
    }
  }
  if (name === 'container_close') closes++
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const a = r.actions[0]
      for (const sd of [a.source, a.destination]) if (sd.slot_type.container_id !== 'hotbar' && sd.slot_type.container_id !== 'inventory') sideNames.add(sd.slot_type.container_id)
      const arr = side => (side.slot_type.container_id === 'container' ? box : side.slot_type.container_id === 'barrel' ? barrel : inv)
      const src = arr(a.source); const dst = arr(a.destination)
      const s = src[a.source.slot]; const d = dst[a.destination.slot]
      const ok = !refuse && a.type_id === 'place' && s?.network_id && s.count >= a.count && (!d?.network_id || d.network_id === s.network_id)
      if (!refuse && a.type_id === 'swap' && s?.network_id && d?.network_id) {
        src[a.source.slot] = { ...d, stack_id: stackId++ }; dst[a.destination.slot] = { ...s, stack_id: stackId++ }
        setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [[a.source, src], [a.destination, dst]].map(([side, arrx]) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: arrx[side.slot].count, item_stack_id: arrx[side.slot].stack_id, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })) }] }), 20)
        continue
      }
      if (ok) {
        dst[a.destination.slot] = d?.network_id ? { ...d, count: d.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }
        src[a.source.slot] = s.count - a.count > 0 ? { ...s, count: s.count - a.count } : EMPTY
      }
      const slotInfo = (side, slot, arrx) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot, hotbar_slot: slot, count: arrx[slot].count || 0, item_stack_id: arrx[slot].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [slotInfo(a.source, a.source.slot, src), slotInfo(a.destination, a.destination.slot, dst)] : [] }] }), 20)
    }
  }
})
const ask = async (cmd, words, ms = 3000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => [{ y: 63, name: 'grass_block' }, ...(x === CHEST.x && z === CHEST.z ? [{ y: 64, name: 'chest' }] : x === BARREL.x && z === BARREL.z ? [{ y: 64, name: 'barrel' }] : [])])
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World A' } }]) // a world, so chests can be saved
  inv[0] = item('cobblestone', 64); inv[1] = item('cobblestone', 20); inv[2] = item('dirt', 30); inv[3] = item('diamond', 2)
  box[0] = item('bread', 40); box[5] = item('torch', 10); box[6] = item('cobblestone', 50)
  send(); await m.wait(300)

  { // saving a chest: by coordinates, or the nearest one the bot sees
    let r = await ask('!chest add 창고', ['정했어요', '없어요'])
    check('!chest add (no coordinates): the nearest chest it can see', r.includes('창고') && r.includes('(4, 64, 0)'), r)
    r = await ask('!chest add 먼창고 100 70 -5', ['정했어요', '없어요'])
    check('!chest add with coordinates', r.includes('(100, 70, -5)'), r)
    r = await ask('!chest put 창고 cobblestone 흙', ['넣기'])
    check('!chest put (id or Korean)', r.includes('넣기: cobblestone, 흙'), r)
    r = await ask('!chest take 창고 bread 16', ['빼기'])
    r = await ask('!chest take 창고 torch 5', ['빼기'])
    check('!chest take', r.includes('bread 16개') && r.includes('torch 5개'), r)
    r = await ask('!chest', ['창고'])
    check('!chest: lists them', r.includes('창고') && m.chats().slice(-4).join(' ').includes('먼창고'), m.chats().slice(-4).join(' | '))
    check('saved per world', m.botState && JSON.stringify(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8')).includes('host|world a'))
  }
  { // going there: puts in all cobblestone and dirt (merging with the cobble already inside), takes out 16 bread and 5 torches
    const r = await ask('!chest go 창고', ['정리 끝', '정리 실패'], 30000)
    check('!chest go: done', r.includes('정리 끝'), r)
    check('… cobblestone and dirt went in', count(inv, 'cobblestone') === 0 && count(inv, 'dirt') === 0 && count(box, 'cobblestone') === 134 && count(box, 'dirt') === 30, `inv cobble ${count(inv, 'cobblestone')} dirt ${count(inv, 'dirt')} / box cobble ${count(box, 'cobblestone')} dirt ${count(box, 'dirt')}`)
    check('… 16 bread and 5 torches came out, the diamonds stayed with the bot', count(inv, 'bread') === 16 && count(inv, 'torch') === 5 && count(box, 'bread') === 24 && count(inv, 'diamond') === 2)
    check('… says what it moved', r.includes('넣은 것') && r.includes('꺼낸 것'), r)
    check('… opened once and closed it', opens === 1 && closes === 1, `opens ${opens} closes ${closes}`)
  }
  { // again: already has 16 bread / 5 torches and nothing to put in → nothing moved
    const r = await ask('!chest go 창고', ['정리 끝', '정리 실패'], 30000)
    check('second time: nothing to move', r.includes('옮길 게 없었어요'), r)
  }
  { // the server refuses every move: gives up and closes
    refuse = true; inv[4] = item('dirt', 5); send(); await m.wait(200)
    const c0 = closes
    const r = await ask('!chest go 창고', ['정리 끝', '정리 실패'], 30000)
    check('server refuses: gives up and closes the chest', r.includes('정리 실패') && closes === c0 + 1, r)
    refuse = false
  }
  { // a barrel: its slots are named 'barrel' in the moves (live: 'container' was refused with 50 / 49)
    barrel[0] = item('torch', 20); inv[6] = item('dirt', 9); send(); await m.wait(200)
    sideNames.clear()
    await ask('!chest add 통 4 64 3', ['정했어요'])
    await ask('!chest put 통 dirt', ['넣기']); await ask('!chest take 통 torch 8', ['빼기'])
    const r = await ask('!chest go 통', ['정리 끝', '정리 실패'], 30000)
    check('barrel: done, moves name its slots \'barrel\'', r.includes('정리 끝') && sideNames.has('barrel') && !sideNames.has('container'), `${r} / ${[...sideNames]}`)
    check('… dirt went in, torches came out', count(barrel, 'dirt') >= 9 && count(inv, 'torch') === 8 && count(barrel, 'torch') === 17, `inv torch ${count(inv, 'torch')} barrel torch ${count(barrel, 'torch')}`)
  }
  { // a wither fight, two apples left: to the chest named for it (!combat wither chest), its take rules, then on with the fight
    box = Array(27).fill(EMPTY); box[3] = item('golden_apple', 40); box[4] = item('arrow', 64); box[9] = item('milk_bucket', 1)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword', 1); inv[1] = item('bow', 1); inv[2] = item('arrow', 30); inv[3] = item('golden_apple', 2); send()
    let r = await ask('!combat wither chest 없는상자', ['없어요']); check('!combat wither chest: no such chest', r.includes('없어요'), r)
    r = await ask('!combat wither chest 창고', ['챙겨 올게요']); check('!combat wither chest: set', r.includes("'창고'"), r)
    await ask('!chest untake 창고 bread', ['빼기']); await ask('!chest untake 창고 torch', ['빼기']); await ask('!chest unput 창고 cobblestone 흙', ['넣기'])
    for (const [k, n] of [['golden_apple', 20], ['arrow', 80], ['milk_bucket', 1]]) await ask(`!chest take 창고 ${k} ${n}`, ['빼기'])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: -10.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
    const hp = (id, v) => m.client.emit('update_attributes', { runtime_entity_id: id, attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: v, default: 600, modifiers: [] }], tick: 0n })
    m.client.emit('add_entity', { runtime_id: 990n, unique_id: -990n, entity_type: 'minecraft:wither', position: { x: -14.5, y: 72, z: 14.5 }, metadata: [] }); hp(990n, 600)
    const o0 = opens; await ask('!combat on', ['켰어요'])
    await m.waitFor(() => m.logs.some(l => l.includes('위더가 따라와요')), 15000); await m.wait(1000)
    check('wither fight, 2 apples left, it comes after us: not to the chest (it would blow it up)', m.logs.some(l => l.includes('위더가 따라와요')) && opens === o0, `opens ${opens - o0}`)
    m.client.emit('move_entity', { runtime_entity_id: 990n, flags: 0, position: { x: -14.5, y: 72, z: 70.5 }, rotation: { x: 0, y: 0, z: 0 } }); m.botState().supplyAfter = 0 // (left behind)
    await m.waitFor(() => m.logs.some(l => l.includes('보급 끝')), 25000)
    check('wither fight, 2 apples left: to the supply chest, apples, arrows and milk taken', opens > o0 && count(inv, 'golden_apple') === 20 && count(inv, 'arrow') === 80 && count(inv, 'milk_bucket') === 1, `opens ${opens - o0}, apples ${count(inv, 'golden_apple')}, arrows ${count(inv, 'arrow')}, milk ${count(inv, 'milk_bucket')}`)
    // the chest full to the last slot and the bag as well, with empty buckets: they change places with the milk (live 2026-12-28)
    box = Array(27).fill(null).map((_, i) => (i < 5 ? item('milk_bucket', 1) : item('dirt', 64)))
    inv = Array(36).fill(null).map((_, i) => (i === 0 ? item('diamond_sword', 1) : i === 1 ? item('bow', 1) : i === 2 ? item('arrow', 64) : i === 3 ? item('golden_apple', 2) : i < 9 ? item('bucket', 1) : item('cobblestone', 64)))
    await ask('!chest take 창고 milk_bucket 5', ['빼기']); m.botState().supplyAfter = 0; send(); const n2 = m.logs.length
    await m.waitFor(() => m.logs.slice(n2).some(l => l.includes('상자 정리 끝')), 25000)
    check('… chest and bag both full: the empty buckets change places with the milk', count(inv, 'milk_bucket') === 5 && count(inv, 'bucket') === 0 && count(box, 'bucket') === 5, `milk ${count(inv, 'milk_bucket')}, buckets left ${count(inv, 'bucket')}, in the chest ${count(box, 'bucket')}`)
    // dead in that fight, everything dropped: the gear out of the chest as well, though its rules name only apples, arrows and milk
    const gear = ['diamond_sword', 'bow', 'shield', 'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots']
    const rekit = async full => {
      box = Array(27).fill(EMPTY); (full ? gear : []).forEach((n, i) => { box[i] = item(n, 1) }); box[10] = item('golden_apple', 40); inv = Array(36).fill(EMPTY); send(); await m.wait(200); const n = m.logs.length
      const st = m.botState(); st.witherDied = { pos: { x: -14.5, y: 72, z: 14.5 }, dim: 'overworld', at: Date.now() }; const went = global.__botKit.resupplyAfterDeath()
      await m.waitFor(() => m.logs.slice(n).some(l => l.includes('상자 정리 끝')), 25000); await m.wait(200); return went
    }
    const went = await rekit(true); const all = gear.every(n => box.every(it => nameOf(it) !== n))
    check('… dead in it: a new kit out of the chest, then back to it', went && all && count(inv, 'golden_apple') === 20 && !!m.botState().witherHunt, `went ${went}, left in the chest: ${box.map(nameOf).filter(Boolean).join(' ')}`)
    { // dead on the way to it: that trip dropped, the whole kit
      box = Array(27).fill(EMPTY); gear.forEach((n, i) => { box[i] = item(n, 1) }); box[10] = item('golden_apple', 40); inv = Array(36).fill(EMPTY); send(); await m.wait(200)
      global.__botKit.startChestJob({ wither: true, died: false, name: '창고', pos: { ...CHEST }, c: { put: [], take: { golden_apple: 20 }, ...CHEST }, reply: () => {} }); const n = m.logs.length
      m.botState().witherDied = { pos: { x: -14.5, y: 72, z: 14.5 }, dim: 'overworld', at: Date.now() }; global.__botKit.resupplyAfterDeath()
      await m.waitFor(() => m.logs.slice(n).some(l => l.includes('상자 정리 끝')), 25000); await m.wait(200)
      check('… dead on the way to it: the kit all the same', gear.every(g => box.every(it => nameOf(it) !== g)), `left in the chest: ${box.map(nameOf).filter(Boolean).join(' ')}`)
    }
    await rekit(false); check('… and no weapon in there: not back to it', !m.botState().witherHunt && m.logs.some(l => l.includes('무기가 상자에 없어서')), `hunt ${!!m.botState().witherHunt}`)
    inv[0] = item('diamond_sword', 1); inv[1] = item('bow', 1); inv[2] = item('arrow', 64)
    // nothing left in it: one try, says so, and no second trip straight after
    box = Array(27).fill(EMPTY); inv[3] = item('golden_apple', 1); for (let i = 0; i < 36; i++) if (i !== 3 && nameOf(inv[i]) === 'golden_apple') inv[i] = EMPTY
    m.botState().supplyAfter = 0; send(); const n = m.logs.length; const o1 = opens
    await m.waitFor(() => m.logs.slice(n).some(l => l.includes('보급 못 함')), 25000); await m.wait(3000)
    check('… the chest empty: says so, one trip only', m.logs.slice(n).some(l => l.includes('보급 못 함')) && opens === o1 + 1, `opens ${opens - o1}`)
    m.client.emit('remove_entity', { entity_id_self: -990n }); await ask('!combat off', ['껐어요']); r = await ask('!combat wither chest none', ['지웠어요']); check('!combat wither chest none', r.includes('지웠어요'), r)
  }
  { // another world: its own (empty) chest list; back: the list is there again
    m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World B' } }])
    let r = await ask('!chest', ['정해진 상자가 없어요', '창고'])
    check('another world: no chests there', r.includes('정해진 상자가 없어요'), r)
    m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World A' } }])
    r = await ask('!chest', ['정해진 상자가 없어요', '창고'])
    check('back in the first world: its chests are back', r.includes('창고'), r)
    r = await ask('!chest del 먼창고', ['지웠어요', '없어요'])
    check('!chest del', r.includes('지웠어요'), r)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
