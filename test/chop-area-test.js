// !chop against a fake world: an oak, a trunk far higher than we reach with a branch out to the side, and a log under a hut's
// planks, all cut and put into the storage chest; nothing without an axe; the pillar we climbed on taken down again, once with the
// bag full halfway up.
// CHOP_SCENE=wide (test/chop-wide-test.js): a box far wider than what the server keeps loaded round us, its chunks coming and going.
// CHOP_SCENE=ledge (test/chop-ledge-test.js): shut in on a ledge, a drop on one side and a wall too high to jump on the other.
// Run: node test/chop-area-test.js
const { loadBot, tester } = require('./mock')
const WIDE = process.env.CHOP_SCENE === 'wide'
const LEDGE = process.env.CHOP_SCENE === 'ledge'
const m = loadBot({ port: WIDE ? 18344 : LEDGE ? 18345 : 18343 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { oak_log: 601, spruce_log: 602, bread: 603, iron_axe: 604, iron_pickaxe: 605, netherite_sword: 606, cobblestone: 607, stripped_oak_log: 608 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
const count = (arr, re) => arr.reduce((a, it) => a + (re.test(nameOf(it) || '') ? it.count : 0), 0)
const inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const CHESTS = LEDGE ? { 창고: { x: 20, y: 67, z: -6, box: Array(27).fill(EMPTY) }, 보관함: { x: 20, y: 67, z: -3, box: Array(54).fill(EMPTY) } } : { 창고: { x: -3, y: 65, z: -3, box: Array(27).fill(EMPTY) }, 보관함: { x: -3, y: 65, z: 1, box: Array(54).fill(EMPTY) } }
const [supply, store] = Object.values(CHESTS).map(c => c.box); let open = null
// the ground's top is y 64 (we walk on 65)
const BOX = WIDE ? { x1: 2, y1: 60, z1: -6, x2: 140, y2: 100, z2: 8 } : { x1: 2, y1: 65, z1: -6, x2: 12, y2: 85, z2: 8 }
const SPECIAL = {}; const set = (x, y, z, name) => { SPECIAL[`${x},${y},${z}`] = name }
const tree = (x, z, h, log, leaf, at = 65) => {
  for (let y = at + h - 3; y <= at + h; y++) for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (Math.abs(dx) + Math.abs(dz) < (y > at + h - 2 ? 2 : 4)) set(x + dx, y, z + dz, leaf)
  for (let y = at; y < at + h; y++) set(x, y, z, log)
}
if (LEDGE) { // one tree over 25 blocks off (walked to), one close by (a place to stand is looked for)
  tree(34, 0, 5, 'oak_log', 'oak_leaves', 67); tree(9, 20, 5, 'oak_log', 'oak_leaves', 67)
  for (const z of [19, 20, 21]) set(1, 65, z, 'oak_planks') // (someone's wall, straight ahead)
} else { tree(4, 5, 5, 'oak_log', 'oak_leaves'); tree(9, 3, 16, 'spruce_log', 'spruce_leaves') }
if (WIDE) { tree(70, 0, 5, 'oak_log', 'oak_leaves'); tree(132, 2, 5, 'oak_log', 'oak_leaves') }
if (!LEDGE) for (const x of [6, 7, 8]) set(x, 75, 3, 'spruce_log') // (a branch, from the ground out of reach too)
if (!LEDGE) { set(10, 65, -5, 'stripped_oak_log'); set(10, 66, -5, 'oak_planks'); set(11, 65, -5, 'oak_planks') }
if (!WIDE && !LEDGE) set(15, 65, 0, 'oak_log') // (outside)
for (const c of Object.values(CHESTS)) set(c.x, c.y, c.z, 'chest')
const LOG = /_log$/
const nameAt = (x, y, z) => m.botState().world.blockAt(x, y, z)?.name?.replace('minecraft:', '')
const cells = b => { const out = []; for (let y = b.y1; y <= b.y2; y++) for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) out.push([x, y, z]); return out }
const TOTAL = Object.entries(SPECIAL).filter(([k, n]) => LOG.test(n) && k !== '15,65,0').length
let broken = []; let placed = 0
function give (n) {
  let i = inv.findIndex(x => nameOf(x) === n && x.count < 64)
  if (i >= 0) inv[i] = { ...inv[i], count: inv[i].count + 1 }; else { i = inv.findIndex(x => !x.network_id); if (i < 0) return; inv[i] = item(n, 1) }
  send()
}
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position; const was = nameAt(x, y, z); broken.push(was)
      delete SPECIAL[`${x},${y},${z}`]
      setTimeout(() => { m.put(x, y, z, 'air'); if (IDS[was]) give(was) }, 30)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data; const b = d.block_position
    const chest = Object.values(CHESTS).find(c => b.x === c.x && b.y === c.y && b.z === c.z)
    if (chest) {
      open = chest.box
      return setTimeout(() => { m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { x: b.x, y: b.y, z: b.z }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: open }) }, 30)
    }
    const held = inv[d.hotbar_slot]; const block = nameOf(held); if (!LOG.test(block || '')) return
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.face ?? 1]; const at = [b.x + dx, b.y + dy, b.z + dz]
    if (nameAt(...at) !== 'air') return
    placed++; inv[d.hotbar_slot] = held.count > 1 ? { ...held, count: held.count - 1 } : EMPTY
    set(...at, block); setTimeout(() => { m.put(...at, block); send() }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const touched = []; let ok = true
      for (const a of r.actions) {
        const arr = side => (side.slot_type.container_id === 'container' ? open : inv)
        const src = arr(a.source); const s = src[a.source.slot]
        if (!s?.network_id) { ok = false; break }
        touched.push([a.source, src])
        if (a.type_id === 'drop') { src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY; continue }
        const dst = arr(a.destination); const dd = dst[a.destination.slot]; touched.push([a.destination, dst])
        if (a.type_id === 'swap') { dst[a.destination.slot] = s; src[a.source.slot] = dd } else if (!dd?.network_id || dd.network_id === s.network_id) {
          dst[a.destination.slot] = dd?.network_id ? { ...dd, count: dd.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }
          src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY
        } else ok = false
      }
      setTimeout(() => {
        m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? touched.map(([side, x]) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: x[side.slot]?.count || 0, item_stack_id: x[side.slot]?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })) : [] }] })
        if (ok && r.actions[0].type_id !== 'place') send()
      }, 20)
    }
  }
})
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const saidSince = (n, w, ms) => m.waitFor(() => m.chats().slice(n).find(c => c.includes(w)), ms)
const tail = () => m.logs.slice(-30).join('\n')
const ARGS = `${BOX.x2} ${BOX.y1} ${BOX.z1} ${BOX.x1} ${BOX.y2} ${BOX.z2}`

// (the ledges: x -1 and 0, five long, at z 0 and z 20)
const ledgeTop = (x, z) => (x > 0 ? 66 : x >= -1 && (Math.abs(z) <= 2 || Math.abs(z - 20) <= 2) ? 64 : 50)
const column = (x, z) => {
  const col = []
  if (LEDGE) { for (let y = 48; y <= 90; y++) { const s = SPECIAL[`${x},${y},${z}`]; if (s || y <= ledgeTop(x, z)) col.push({ y, name: s || (y >= 65 ? 'dirt' : 'gravel') }) } return col }
  for (let y = 58; y <= 90; y++) { const s = SPECIAL[`${x},${y},${z}`]; if (s) col.push({ y, name: s }); else if (y <= 64) col.push({ y, name: y >= 63 ? 'dirt' : 'stone' }) }
  return col
}
// the box is 9 chunks long, and only what's within 4 of us stays loaded; a chunk's blocks come well after the chunk itself
async function wide () {
  for (const [n, c] of Object.entries(CHESTS)) await ask(`!chest add ${n} ${c.x} ${c.y} ${c.z}`, ['정했어요', '없어요'])
  await ask('!chop to 보관함', ['보관 상자:']); await ask('!chop chest 창고', ['보급 상자:'])
  inv[2] = item('iron_axe', 1); send(); await m.wait(300)
  { const r = await ask('!chop 0 60 0 512 100 10', ['너무 커요', '모두 캘게요']); check('513 long: refused, and told how much goes', r.includes('512칸'), r) }
  { const r = await ask('!dig 0 60 0 138 62 3', ['너무 커요', '모두 팔게요']); check('!dig still takes 128 at most', r.includes('128칸'), r) }
  let last = Date.now(); let stall = 0; const beat = setInterval(() => { stall = Math.max(stall, Date.now() - last - 20); last = Date.now() }, 20)
  { const r = await ask('!chop -250 -64 -250 261 319 261', ['너무 커요', '모두 캘게요']); check('512 × 512 from bottom to top: taken', r.includes('모두 캘게요'), r) }
  await m.wait(1500); clearInterval(beat); check('… without holding up the bot', stall < 400, `${stall} ms`)
  await ask('!chop cancel', ['지웠어요'])
  const { wait } = m; m.wait = ms => wait(ms === 5 ? 1500 : ms) // (sendTerrain: between a chunk and its blocks)
  const asked = new Set(); const W = () => m.botState().world; let farthest = 0
  const stream = setInterval(() => {
    const p = m.botState().me.pos; const cx = Math.floor(p.x) >> 4; const cz = Math.floor(p.z) >> 4; farthest = Math.max(farthest, p.x)
    m.client.emit('network_chunk_publisher_update', { coordinates: { x: Math.floor(p.x), y: 65, z: Math.floor(p.z) }, radius: 16 })
    for (let x = cx - 3; x <= cx + 3; x++) for (let z = Math.max(-2, cz - 3); z <= Math.min(1, cz + 3); z++) {
      const k = `${x},${z}`; if (asked.has(k) || W().columns.has(k)) continue
      asked.add(k); m.sendTerrain(x, z, x, z, column).then(() => asked.delete(k))
    }
  }, 250)
  const n = m.chats().length
  { const r = await ask(`!chop ${ARGS}`, ['모두 캘게요', '너무 커요']); check('139 long: it starts', r.includes('모두 캘게요'), r) }
  let gone = false; const watch = setInterval(() => { gone = gone || (farthest > 120 && !W().columns.has('0,0')) }, 100)
  const end = await saidSince(n, '캤어요!', 240000); clearInterval(stream); clearInterval(watch)
  check('it went to the far end, the first chunks out of sight by then', farthest > 120 && gone, `x ${farthest.toFixed(0)}, ${gone}`)
  check('it is done and reported, without going back to look again', !!end && end.includes('다 캤어요') && !end.includes('남긴 것'), end || tail())
  { const l = Object.entries(SPECIAL).filter(([, b]) => LOG.test(b)); check('no log is left, nor our pillar', !l.length, l.join(' / ')) }
  check('every log is in the storage chest', count(store, LOG) === TOTAL && !count(inv, LOG), `${count(store, LOG)}/${TOTAL}, ${count(inv, LOG)}`)
}

async function ledge () {
  const to = async z => { m.client.emit('move_player', { runtime_id: 1n, position: { x: -0.5, y: 65 + 1.62, z }, mode: 'teleport' }); await m.wait(300) }
  await m.sendTerrain(2, -2, 2, 1, column); await to(0.5)
  for (const [n, c] of Object.entries(CHESTS)) await ask(`!chest add ${n} ${c.x} ${c.y} ${c.z}`, ['정했어요', '없어요'])
  await ask('!chop to 보관함', ['보관 상자:']); await ask('!chop chest 창고', ['보급 상자:'])
  inv[2] = item('iron_axe', 1); send(); await m.wait(300)
  for (const [what, z, box] of [['a tree far off', 0.5, '30 67 -4 38 75 4'], ['a tree close by, planks in between', 20.5, '5 67 16 13 75 24']]) {
    await to(z); broken = []; const n = m.chats().length; const from = m.logs.length
    { const r = await ask(`!chop ${box}`, ['모두 캘게요']); check(`on a ledge, ${what}: it starts`, r.includes('원목 5개'), r) }
    const end = await saidSince(n, '캤어요!', 80000)
    check('… it digs its way up and cuts the tree', !!end && end.includes('다 캤어요') && !end.includes('남긴 것'), end || m.logs.slice(from).filter(l => !/\[inv\]/.test(l)).slice(-25).join('\n'))
    const ground = broken.filter(b => !/_(log|leaves)$/.test(b)); check('… through natural ground only, and not much of it', ground.length > 0 && ground.length <= 8 && ground.every(b => /^(dirt|gravel)$/.test(b)), ground.join(' '))
  }
  check('every log is in the storage chest', count(store, LOG) === TOTAL && !count(inv, LOG), `${count(store, LOG)}/${TOTAL}`)
}

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200)
  await m.sendTerrain(-2, -2, 1, 1, column)
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  inv[0] = item('iron_pickaxe', 1); inv[1] = item('bread', 20); send(); await m.wait(300)

  if (WIDE || LEDGE) { await (WIDE ? wide() : ledge()); if (process.env.CHOP_LOG) require('fs').writeFileSync(process.env.CHOP_LOG, m.logs.join('\n')); m.cleanup(); process.exit(done() ? 1 : 0) }
  { const r = await ask('!chop 1 2 3', ['사용법']); check('!chop with too few numbers: how to use it', r.includes('원목') && !r.includes('버리기'), r) }
  { const r = await ask(`!chop ${ARGS}`, ['보관 상자가 아직']); check('without a storage chest: refused', r.includes('!chop to'), r) }
  for (const [n, c] of Object.entries(CHESTS)) await ask(`!chest add ${n} ${c.x} ${c.y} ${c.z}`, ['정했어요', '없어요'])
  await ask('!chop to 보관함', ['보관 상자:'])
  { const r = await ask(`!chop ${ARGS}`, ['보급 상자가 아직']); check('without a supply chest: refused', r.includes('!chop chest'), r) }
  { const r = await ask('!chop chest 창고', ['보급 상자:']); check('!chop chest: the supply chest', r.includes('창고') && r.includes('도끼'), r) }
  { const r = await ask('!chop -8 65 -8 -5 70 -5', ['없어요']); check('no log in the box: said so', r.includes('원목이 없어요'), r) }

  let n = m.chats().length
  { // the bag full of our own things from the start: it says that, not that the chest has no axe
    const own = inv.slice(); supply[0] = item('iron_axe', 1); inv.forEach((it, i) => { if (!it.network_id) inv[i] = item('cobblestone', 64) }); send(); await m.wait(300)
    await ask(`!chop ${ARGS}`, ['모두 캘게요'])
    const c = await saidSince(n, '필요한데', 60000); check('a full bag, an axe in the chest: it says the bag is full', /가방이 꽉 차서/.test(c || '') && !c.includes('보급 상자에도 없어요'), c || tail())
    await ask('!chop cancel', ['지웠어요']); own.forEach((it, i) => { inv[i] = it }); supply[0] = EMPTY; send(); await m.wait(300)
  }
  n = m.chats().length
  { const r = await ask(`!벌목 ${ARGS}`, ['모두 캘게요']); check('it starts, and counts the logs', r.includes(`원목 ${TOTAL}개`) && r.includes('도끼가 없어서'), r) }
  { const c = await saidSince(n, '필요한데', 60000); check('no axe anywhere (only a pickaxe): it asks for one', /도끼/.test(c || ''), c || tail()) }
  check('… and has broken nothing', !broken.length, broken.join(' '))
  supply[0] = item('iron_pickaxe', 1); supply[1] = item('iron_axe', 1); supply[2] = item('cobblestone', 64)
  await ask('!chop stop', ['멈췄어요']); await ask('!chop', ['이어서']) // (else it looks into the chest again only a minute later)
  await m.waitFor(() => broken.length >= 4, 60000)
  { // hurt with a log half cut: the cut is dropped and never says it's done, but it eats all the same (live 2027-01-01: at 1.7 health beside 10 golden carrots)
    const hunger = v => m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: v, default: 20, modifiers: [] }], tick: 0n })
    const st = m.botState(); const from = m.logs.length; const d0 = st.dig; const cut = await m.waitFor(() => st.dig && st.dig !== d0 && st.road?.why === 'dig', 20000) // (one just begun)
    hunger(16); m.client.emit('set_health', { health: 7 }) // (16: more than it eats at by itself)
    const ate = await m.waitFor(() => m.logs.slice(from).some(l => l.includes('먹기 시작 (자동')), 6000)
    check('hurt with a log half cut: it eats while it rests', !!cut && m.logs.slice(from).some(l => l.includes('회복할게요')) && !!ate, `${!!cut} ${st.road?.why} ${m.logs.slice(from).filter(l => !/\[inv\]/.test(l)).map(l => l.slice(24)).join(' / ')}`)
    const k = broken.length; hunger(20); m.client.emit('set_health', { health: 20 }); check('… and goes on cutting', !!await m.waitFor(() => broken.length > k, 30000), tail())
  }
  { // some other tool nearly broken: no reason to stop cutting
    const i = inv.findIndex(it => nameOf(it) === 'iron_pickaxe'); const k = broken.length
    inv[i] = { ...inv[i], extra: { has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value: { Damage: { type: 'int', value: 245 } } } }, can_place_on: [], can_destroy: [] } }; send()
    check('a worn pickaxe in the bag: it cuts on', !!await m.waitFor(() => broken.length >= k + 3, 15000) && !m.logs.some(l => l.includes('멈추고 돌아갈게요')), tail())
  }
  { const r = await ask('!chop stop', ['멈췄어요']); check('!chop stop', r.includes('이어서 해요'), r) }
  await m.wait(500); { const k = broken.length; await m.wait(2000); check('stopped: nothing done', broken.length === k) }
  { const r = await ask('!chop status', ['멈춤']); check('!chop status', r.includes('보관 상자: 보관함') && r.includes('보급 상자: 창고'), r) }
  n = m.chats().length
  { const r = await ask('!chop', ['이어서']); check('!chop carries on', r.includes('이어서 할게요'), r) }
  await m.waitFor(() => placed >= 4, 60000); const n2 = m.chats().length
  inv.forEach((it, i) => { if (!it.network_id && i !== 35) inv[i] = item('cobblestone', 64) }); const stones = count(inv, /cobblestone/); send()
  { // hurt on the way to the chest: a rest, which drops the walk under way. It must set off again (live: stood there for minutes)
    const from = m.logs.length; await m.waitFor(() => m.logs.slice(from).some(l => l.includes('보급 단계: next → walk')), 60000); await m.wait(300)
    m.client.emit('set_health', { health: 7 }); const rest = await m.waitFor(() => m.logs.slice(from).some(l => l.includes('회복할게요')), 5000); m.client.emit('set_health', { health: 20 })
    const again = await m.waitFor(() => m.logs.slice(from).some(l => l.includes('상자로 가다가 멈춰 있어서')), 40000)
    check('a rest on the way to the chest: it sets off again', !!rest && !!again, `${!!rest} ${!!again}`)
  }
  { const c = await m.waitFor(() => count(store, /cobblestone/) === stones, 60000); check('the bag full up on the pillar: down, and into the storage chest', !!c && !m.chats().slice(n2).some(x => x.includes('다 캤어요')) && LOG.test(nameAt(9, 80, 3)) && !LOG.test(nameAt(9, 65, 3)), tail()) }
  { // no log left on us, the trunk cut and the rest too high (as after a death): some come back out of the storage chest
    const from = m.logs.length
    inv.forEach((it, i) => { if (LOG.test(nameOf(it) || '')) { store[store.findLastIndex(x => !x.network_id)] = it; inv[i] = EMPTY } }); send()
    const l = await m.waitFor(() => m.logs.slice(from).find(x => /상자 빼기: .*(log|원목)/.test(x)), 60000); check('no log to climb on: fetched from the storage chest', !!l, l || tail())
  }
  const end = await saidSince(n, '캤어요!', 240000)
  check('it is done and reported', !!end && end.includes('다 캤어요') && !end.includes('남긴 것'), end || tail())
  { const l = cells({ ...BOX, x1: 0, x2: 14, z1: -8, z2: 10 }).filter(c => LOG.test(nameAt(...c))); check('no log is left, nor our pillar', !l.length, l.map(c => `${nameAt(...c)} ${c}`).join(' / ')) }
  check('we did climb', placed >= 5, String(placed))
  { const odd = broken.filter(b => !/_(log|leaves)$/.test(b)); check('only logs and leaves were broken', !odd.length, odd.join(' ')) }
  check('the log outside is still there', nameAt(15, 65, 0) === 'oak_log')
  check('every log is in the storage chest', count(store, LOG) === TOTAL && !count(inv, LOG), `${count(store, LOG)}/${TOTAL}, ${count(inv, LOG)}`)
  check('only the axe came out of the supply chest', count(supply, /cobblestone/) === 64 && count(supply, /pickaxe/) === 1 && !count(supply, /_axe$/))
  if (process.env.CHOP_LOG) require('fs').writeFileSync(process.env.CHOP_LOG, m.logs.join('\n'))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print('ERROR', e.stack); m.cleanup(); process.exit(1) })
