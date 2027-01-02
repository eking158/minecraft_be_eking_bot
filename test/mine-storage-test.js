// !mine to: on a supply trip what's gathered (debris in the nether, diamonds in the overworld) goes into the storage chests first,
// the next one when one is full, and still counts; without any, or with all of them full, into the supply chest.
// Run: node test/mine-storage-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18346 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_pickaxe: 601, cobblestone: 602, bread: 603, diamond_sword: 604, iron_helmet: 605, iron_chestplate: 606, iron_leggings: 607, iron_boots: 608, ancient_debris: 609, diamond: 610, coal: 611, cobbled_deepslate: 612 }
let stackId = 900
const item = (name, count = 1) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const count = (arr, n) => arr.reduce((a, it) => a + (it.network_id === IDS[n] ? it.count : 0), 0)
let inv = Array(36).fill(EMPTY)
// three chests in a row; opened: their names, in turn
const CHESTS = { 보급: { x: -3, y: 16, z: 2 }, 창고1: { x: -1, y: 16, z: 2 }, 창고2: { x: 1, y: 16, z: 2 }, 조약돌통: { x: 3, y: 16, z: 2 } }
const boxes = {}; let box = null; let opened = []
const stock = (full1 = false, full2 = false) => {
  for (const n in CHESTS) boxes[n] = Array(27).fill(EMPTY)
  boxes.보급[0] = item('bread', 32)
  if (full1) boxes.창고1 = boxes.창고1.map(() => item('cobblestone', 64))
  if (full2) boxes.창고2 = boxes.창고2.map(() => item('cobblestone', 64))
  opened = []
}
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position; const n = Object.keys(CHESTS).find(k => CHESTS[k].x === b.x && CHESTS[k].y === b.y && CHESTS[k].z === b.z)
    if (n) setTimeout(() => { opened.push(n); box = boxes[n]; m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { ...CHESTS[n] }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: box }) }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const a = r.actions[0]; const arr = side => (side.slot_type.container_id === 'container' ? box : inv)
      const src = arr(a.source); const dst = arr(a.destination); const s = src[a.source.slot]; const d = dst[a.destination.slot]
      const ok = a.type_id === 'place' && !!s?.network_id && (!d?.network_id || d.network_id === s.network_id)
      if (ok) { dst[a.destination.slot] = d?.network_id ? { ...d, count: d.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }; src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY }
      const info = (side, list) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: list[side.slot]?.count || 0, item_stack_id: list[side.slot]?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [info(a.source, src), info(a.destination, dst)] : [] }] }), 20)
    }
  }
})
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const ground = () => m.sendTerrain(-1, -1, 1, 1, (x, z) => {
  const nether = m.botState().world.dimension === 'nether'; const col = []
  for (let y = 4; y <= 15; y++) col.push({ y, name: nether ? 'netherrack' : y === 15 ? 'grass_block' : 'stone' })
  if (Object.values(CHESTS).some(c => c.x === x && c.z === z)) col.push({ y: 16, name: 'chest' })
  return col
})
// at work out of food, with that in the bag: the supply trip, until it's back at work
async function trip (kind, ore, bag) {
  await ask('!mine cancel', ['지웠', '없어요'])
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 16 + 1.62, z: 0.5 }, mode: 'teleport' })
  inv = Array(36).fill(EMPTY); inv[0] = item('diamond_pickaxe'); inv[1] = item('cobblestone', 64); inv[3] = item('diamond_sword')
  ;['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'].forEach((k, i) => { inv[9 + i] = item(k) })
  ;(Array.isArray(bag) ? bag : Object.entries(bag)).forEach(([k, n], i) => { inv[20 + i] = item(k, n) })
  send(); await m.wait(300)
  const n = m.logs.length; await ask(`!mine ${kind} 9 8 동 0 16 0${kind === '다이아' ? ' 높이 9' : ''}`, ['모을게요'])
  const end = await m.waitFor(() => m.logs.slice(n).find(l => l.includes('보급 끝')), 25000)
  const s = await ask('!mine status', ['/9개'])
  return { end: !!end, s, stored: global.__botData.mine.stored, left: count(inv, ore), tail: `${opened} ${s}\n${m.logs.slice(n).filter(l => /모으기|brain/.test(l)).slice(-14).join('\n')}` }
}

;(async () => {
  await m.spawn(); await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200); await ground()
  for (const [n, c] of Object.entries(CHESTS)) await ask(`!chest add ${n} ${c.x} ${c.y} ${c.z}`, ['정했어요'])
  await ask('!mine chest 보급', ['보급 상자:'])

  { // diamonds, no storage chest: into the supply chest, as before
    stock(); const r = await trip('다이아', 'diamond', { diamond: 5 })
    check('no storage chest: the diamonds into the supply chest', r.end && count(boxes.보급, 'diamond') === 5 && !r.left && r.stored === 5 && [...new Set(opened)].join() === '보급', r.tail)
  }
  { const r = await ask('!mine to 없는상자', ['없는 상자', '보관 상자:']); check('!mine to a chest there is not: says so', r.includes('없는 상자예요: 없는상자'), r) }
  { const r = await ask('!mine to 창고1 창고2', ['보관 상자:', '없는 상자']); check('!mine to: both set, in that order; the supply chest stays', /창고1.*창고2/.test(r) && global.__botKit.jobChests('mine').join() === '보급', r) }
  { // the first one full: into the second, then the supply chest for the food
    stock(true); const r = await trip('다이아', 'diamond', { diamond: 5, coal: 7 })
    check('diamonds: the first storage chest full, into the second', r.end && count(boxes.창고2, 'diamond') === 5 && count(boxes.창고2, 'coal') === 7 && !count(boxes.보급, 'diamond') && !r.left, r.tail)
    check('… storage first, then the supplies', opened.join() === '창고1,창고2,보급' && count(inv, 'bread') >= 16, r.tail)
    check('… they still count', r.stored === 5 && r.s.includes('다이아몬드 5/9개 (5개는 상자에)') && r.s.includes('보관 상자: 창고1, 창고2'), r.s)
    check('… the pickaxe and the stone stay in the bag', count(inv, 'diamond_pickaxe') === 1 && count(inv, 'cobblestone') === 64)
  }
  { // both full: not lost, not carried on either
    stock(true, true); const r = await trip('다이아', 'diamond', { diamond: 5 })
    check('every storage chest full: into the supply chest', r.end && count(boxes.보급, 'diamond') === 5 && r.stored === 5, r.tail)
  }
  { // nothing gathered yet: no way round by the storage
    stock(); const r = await trip('다이아', 'diamond', {})
    check('nothing gathered: straight to the supplies', r.end && opened.join() === '보급', r.tail)
  }
  // at work with a full kit and that in the bag, then told to stop: until it has
  const away = () => m.client.emit('move_player', { runtime_id: 1n, position: { x: 10.5, y: 16 + 1.62, z: -8.5 }, mode: 'teleport' }) // (at the start it would lay its stairs, find no room for them here and stop by itself)
  const stop = async bag => {
    away()
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_pickaxe'); inv[1] = item('cobblestone', 64); inv[2] = item('bread', 32); inv[3] = item('diamond_sword')
    ;['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'].forEach((k, i) => { inv[9 + i] = item(k) })
    Object.entries(bag).forEach(([k, n], i) => { inv[20 + i] = item(k, n) })
    send(); await m.wait(300)
    await ask('!mine', ['이어서']); await m.wait(300)
    const n = m.logs.length; const r = await ask('!mine stop', ['멈']); const home = global.__botData.mine.home
    const end = await m.waitFor(() => m.logs.slice(n).find(l => l.includes('모으기] 멈췄어요')), 25000)
    return { r, home, end: end || '', on: global.__botData.mine.active || !!m.botState().road, tail: `${opened} ${r}\n${m.logs.slice(n).filter(l => /모으기|brain/.test(l)).slice(-14).join('\n')}` }
  }
  { // !mine stop (asked for 2027-01-01): back to the chests, everything gathered into them, then it stops
    stock(); const had = global.__botData.mine.stored || 0; const q = await stop({ diamond: 6, coal: 3 })
    check('!mine stop: what it gathered into the storage chest, then stopped', q.end && !q.on && count(boxes.창고1, 'diamond') === 6 && count(boxes.창고1, 'coal') === 3 && !count(inv, 'diamond') && global.__botData.mine.stored === had + 6, q.tail)
    check('… the tools, food and stone stay in the bag, nothing taken out', count(inv, 'diamond_pickaxe') === 1 && count(inv, 'bread') === 32 && count(inv, 'cobblestone') === 64 && count(boxes.보급, 'bread') === 32, q.tail)
    check('… !mine goes on with the digging', (await ask('!mine', ['이어서'])).includes('이어서') && global.__botData.mine.active && !global.__botData.mine.home)
  }
  { // no room in any chest: says what's still in the bag
    stock(true, true); boxes.보급 = boxes.보급.map(() => item('cobblestone', 64)); const q = await stop({ diamond: 6 })
    check('… all the chests full: stops, says it is still in the bag', !q.on && count(inv, 'diamond') === 6 && q.end.includes('6개는 상자에 못 넣어서'), `${q.end}\n${q.tail}`)
  }
  { // told twice: right where it is
    stock(); away(); await ask('!mine', ['이어서']); await ask('!mine stop', ['멈']); const r = await ask('!mine stop', ['멈췄어요'])
    await m.wait(500); check('!mine stop twice: stops right there', r.includes('멈췄어요') && !global.__botData.mine.active && !m.botState().road && !global.__botData.mine.home, r)
  }
  { // stone to spare on a supply trip: into the chest called cobblestone, what the mine needs stays (asked for 2027-01-02)
    await ask('!mine to none', ['지웠어요']); await ask('!mine chest 보급 조약돌통', ['보급 상자:'])
    stock(); const bag = Array(13).fill(['cobbled_deepslate', 64]); const many = () => trip('다이아', 'diamond', bag)
    let q = await many(); const stones = a => count(a, 'cobblestone') + count(a, 'cobbled_deepslate')
    check('stone to spare: into the cobblestone chest first, 4 stacks stay', q.end && opened[0] === '조약돌통' && stones(boxes.조약돌통) === 14 * 64 - 256 && stones(inv) === 256 && count(inv, 'bread') >= 16, `${stones(boxes.조약돌통)} ${stones(inv)} ${q.tail}`)
    stock(); boxes.조약돌통 = boxes.조약돌통.map(() => item('cobblestone', 64)); q = await many()
    check('… that chest full: the trip goes on without', q.end && count(inv, 'bread') >= 16 && stones(inv) === 14 * 64, `${stones(inv)} ${q.tail}`)
    await ask('!mine chest 보급', ['보급 상자:']); await ask('!mine to 창고1 창고2', ['보관 상자:'])
  }
  { // ancient debris in the nether, its chests there
    await ask('!mine cancel', ['지웠']); m.client.emit('change_dimension', { dimension: 1, position: { x: 0.5, y: 17.62, z: 0.5 }, respawn: false, loading_screen_id: 3 }); await ground()
    for (const c of Object.values(global.__botData.chests)) c.dim = 'nether'
    stock(); const r = await trip('잔해', 'ancient_debris', { ancient_debris: 4 })
    check('ancient debris: into the storage chest, still counted', r.end && count(boxes.창고1, 'ancient_debris') === 4 && !r.left && r.s.includes('고대의 잔해 4/9개 (4개는 상자에)'), r.tail)
    await ask('!mine to none', ['지웠어요']); stock(); const q = await trip('잔해', 'ancient_debris', { ancient_debris: 4 })
    check('… no storage chest: into the supply chest', q.end && count(boxes.보급, 'ancient_debris') === 4 && q.stored === 4, q.tail)
  }
  { // the debris mine without stone: any kind out of the chests
    await ask('!mine chest 보급', ['보급 상자:']); stock(); boxes.보급[1] = item('cobbled_deepslate', 64)
    await ask('!mine cancel', ['지웠', '없어요']); inv = Array(36).fill(EMPTY); inv[0] = item('diamond_pickaxe'); inv[2] = item('bread', 32); inv[3] = item('diamond_sword')
    ;['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'].forEach((k, i) => { inv[9 + i] = item(k) }); send(); await m.wait(200)
    await ask('!mine 잔해 9 8 동 0 16 0', ['모을게요']); await m.waitFor(() => count(inv, 'cobbled_deepslate') === 64, 20000)
    check('no cobblestone: cobbled deepslate taken instead', count(inv, 'cobbled_deepslate') === 64, `${opened} ${count(inv, 'cobbled_deepslate')}`)
  }
  const failed = done()
  m.cleanup(); process.exit(failed ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
