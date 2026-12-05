// !chest: saved chests (per world) with put / take rules, and going there to do it, against a fake server that opens
// a chest window when the chest is used and moves stacks on 'place' requests. Run: node test/chest-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18103 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, dirt: 602, bread: 603, diamond: 604, torch: 605 }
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
