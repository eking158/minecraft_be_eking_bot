// !dig against a fake world: a box with water, lava (inside and right outside), a barrel, bedrock and a diamond in it, all dug
// away from the top down; what was dug thrown out but not the diamond nor what we came with; nothing outside touched, no step
// left. Then 보관: a full storage chest (thrown out by the box, on with the work), stop, going on, everything into the chest. Run: node test/dig-area-test.js
const { loadBot, tester } = require('./mock')
const KEEP = process.env.DIG_SCENE === 'keep' // (test/dig-keep-test.js: 보관, at the same time)
const TOOLS = process.env.DIG_SCENE === 'tools' // (test/dig-tools-test.js: each block with the tool it takes)
const m = loadBot({ port: TOOLS ? 18349 : KEEP ? 18318 : 18317 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, iron_pickaxe: 602, bread: 603, stick: 604, diamond: 605, dirt: 606, netherite_sword: 607, iron_helmet: 608, iron_chestplate: 609, iron_leggings: 610, iron_boots: 611, iron_shovel: 612, diamond_shovel: 613, diamond_axe: 614, oak_planks: 615, oak_log: 616, brick_block: 617 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)
let inv = Array(36).fill(EMPTY); const box = Array(27).fill(EMPTY)
const WIN = 2
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const CHEST = { x: -2, y: 65, z: -3 }
// the ground's top is y 64 (we walk on 65)
const A = { x1: 2, y1: 61, z1: 2, x2: 6, y2: 65, z2: 6 }; const B = { x1: -7, y1: 63, z1: 2, x2: -5, y2: 64, z2: 4 }
const SPECIAL = { '3,63,3': 'water', '5,62,5': 'lava', '7,62,4': 'lava', '4,62,4': 'barrel', '2,61,6': 'bedrock', '4,63,5': 'diamond_ore', '4,65,4': 'oak_planks', '4,65,5': 'oak_planks', [`${CHEST.x},${CHEST.y},${CHEST.z}`]: 'chest' }
const nameAt = (x, y, z) => m.botState().world.blockAt(x, y, z)?.name?.replace('minecraft:', '')
const inBox = (b, [x, y, z]) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2 && z >= b.z1 && z <= b.z2
const left = b => { const out = []; for (let x = b.x1; x <= b.x2; x++) for (let y = b.y1; y <= b.y2; y++) for (let z = b.z1; z <= b.z2; z++) if (nameAt(x, y, z) !== 'air') out.push(`${nameAt(x, y, z)} ${x},${y},${z}`); return out }
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', diamond_ore: 'diamond', oak_planks: 'oak_planks', oak_log: 'oak_log', brick_block: 'brick_block' }
const at = []; const dropped = {}
function give (n) {
  let i = inv.findIndex(x => nameOf(x) === n && x.count < 64)
  if (i >= 0) inv[i] = { ...inv[i], count: inv[i].count + 1 }; else { i = inv.findIndex(x => !x.network_id); if (i < 0) return; inv[i] = item(n, 1) }
  send()
}
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position; const was = nameAt(x, y, z); at.push([x, y, z])
      setTimeout(() => { m.put(x, y, z, 'air'); if (DROPS[was]) give(DROPS[was]) }, 30)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data; const b = d.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) {
      return setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: WIN, input: box }) }, 30)
    }
    const held = inv[d.hotbar_slot]; const block = nameOf(held); if (!/^(cobble|dirt)/.test(block || '')) return
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.face ?? 1]
    inv[d.hotbar_slot] = held.count > 1 ? { ...held, count: held.count - 1 } : EMPTY
    setTimeout(() => { m.put(b.x + dx, b.y + dy, b.z + dz, block); send() }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const a = r.actions[0]; const arr = side => (side.slot_type.container_id === 'container' ? box : inv)
      const src = arr(a.source); const s = src[a.source.slot]; let ok = false; const touched = [[a.source, src]]
      if (a.type_id === 'drop' && s?.network_id) {
        dropped[nameOf(s)] = (dropped[nameOf(s)] || 0) + a.count; src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY; ok = true
      } else if (a.destination) {
        const dst = arr(a.destination); const dd = dst[a.destination.slot]; touched.push([a.destination, dst])
        if (a.type_id === 'swap') { dst[a.destination.slot] = s; src[a.source.slot] = dd; ok = true } else if (a.type_id === 'place' && s?.network_id && s.count >= a.count && (!dd?.network_id || dd.network_id === s.network_id)) {
          dst[a.destination.slot] = dd?.network_id ? { ...dd, count: dd.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }
          src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY; ok = true
        }
      }
      setTimeout(() => {
        m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? touched.map(([side, x]) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: x[side.slot]?.count || 0, item_stack_id: x[side.slot]?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })) : [] }] })
        if (ok && a.type_id !== 'place') send()
      }, 20)
    }
  }
})
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const saidSince = (n, w, ms) => m.waitFor(() => m.chats().slice(n).find(c => c.includes(w)), ms)

async function throwsOut () {
  { const r = await ask('!dig 1 2 3', ['사용법']); check('!dig with too few numbers: how to use it', r.includes('사용법'), r) }
  { const r = await ask('!dig 0 60 0 200 61 1', ['너무 커요']); check('a box too big is refused', r.includes('너무 커요'), r) }
  { const r = await ask('!dig 2 61 2 6 65 6 보관', ['보관 상자가 아직 없어요']); check('보관 without a storage chest is refused', r.includes('보관 상자가 아직 없어요'), r) }
  const n = m.chats().length
  { const r = await ask('!dig 6 65 2 2 61 6', ['모두 팔게요']); check('!dig starts, the points in any order', r.includes('(2, 61, 2) ~ (6, 65, 6)') && r.includes('버려요'), r) }
  const end = await saidSince(n, '다 팠어요!', 150000)
  check('the box is dug and reported', !!end, end || m.logs.slice(-25).join('\n'))
  { const l = left(A); check('only the barrel and the bedrock are left in it', l.length === 2 && l.every(x => /^(barrel|bedrock)/.test(x)), l.join(' / ')) }
  check('the report tells what was left', /\(4, 62, 4\)/.test(end || '') && /부술 수 없는/.test(end || ''), end)
  { const out = at.filter(c => !inBox(A, c)); check('nothing outside was broken', out.length === 0, JSON.stringify(out)) }
  check('the lava beside it is shut out', nameAt(7, 62, 4) === 'cobblestone', nameAt(7, 62, 4))
  check('what was dug is thrown away', (dropped.cobblestone || 0) > 20 && (dropped.dirt || 0) > 20, JSON.stringify(dropped))
  check('the diamond and our own things are kept', count(inv, 'diamond') === 1 && count(inv, 'stick') === 30 && !dropped.stick && !dropped.diamond && count(inv, 'cobblestone') === 20, `다이아 ${count(inv, 'diamond')}, 막대기 ${count(inv, 'stick')}, 조약돌 ${count(inv, 'cobblestone')}`)
  check('we are out of the hole', m.botState().me.pos.y - 1.62 >= 64.9, String(m.botState().me.pos.y - 1.62))
}

async function keeps () {
  // the chest full, and the bag nearly (our own sticks): what's dug is thrown out by the box, and not picked up again
  const gone = new Set(); const watch = setInterval(() => { for (const id of m.botState().road?.gaveUp?.keys() || []) gone.add(id) }, 50) // (what it set off to pick up)
  const F = { x1: -7, y1: 61, z1: 6, x2: -4, y2: 64, z2: 9 }; const thrownAt = []; const before = inv.slice(); let eid = 7000n
  m.put(-6, 64, 8, 'diamond_ore'); ['oak_planks', 'oak_log', 'brick_block'].forEach((n, i) => m.put(-7 + i, 64, 6, n)) // (four kinds in the top layer: the bag's full at once)
  m.hooks.push((name, p) => {
    if (name !== 'item_stack_request') return
    for (const r of p.requests) {
      const a = r.actions[0]; if (a.type_id !== 'drop') continue
      const s = m.botState().inventory[a.source.slot]; const f = m.botState().me.pos; if (!s) continue
      thrownAt.push({ name: s.name, x: f.x, z: f.z, left: left(F).length }); eid++
      m.client.emit('add_item_entity', { entity_id_self: -eid, runtime_entity_id: eid, item: { ...item(s.name, a.count) }, position: { x: f.x + 1, y: f.y - 1.6, z: f.z }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
    }
  })
  for (let i = 0; i < 27; i++) box[i] = item('stick', 64) // (full)
  for (let i = 6; i < 34; i++) inv[i] = item('stick', 1)
  send(); await m.wait(300)
  await ask('!chest add 창고 -2 65 -3', ['정했어요', '없어요'])
  { const r = await ask('!dig to 창고', ['보관 상자:']); check('!dig to: the storage chest', r.includes('창고'), r) }
  { const n = m.chats().length
    await ask(`!dig ${F.x1} ${F.y1} ${F.z1} ${F.x2} ${F.y2} ${F.z2} 보관 지상`, ['모두 팔게요'])
    const c = await saidSince(n, '버리고 계속할게요', 90000); check('a full storage chest: told that what was dug is thrown out', !!c, c || m.logs.slice(-25).join('\n'))
    const end = await saidSince(n, '다 팠어요!', 120000); check('… and all of it is dug without waiting', !!end && left(F).length === 0, end ? left(F).join(' / ') : m.logs.slice(-25).join('\n'))
    { const mid = thrownAt.filter(t => t.left > 0); check('… thrown out while at it, by the box and not at the chest', mid.length >= 3 && mid.every(t => Math.hypot(t.x - CHEST.x, t.z - CHEST.z) > 6), JSON.stringify(thrownAt)) }
    check('… the diamond and our own things kept', count(inv, 'diamond') === 1 && !dropped.diamond && !dropped.stick && count(inv, 'stick') === 28, JSON.stringify(dropped))
    check('… and not gone back for', !gone.size, [...gone].join(' / ')) }
  clearInterval(watch)
  inv = before; m.botState().droppedItems.clear(); box.fill(EMPTY); send(); await m.wait(300)
  const kept = count(inv, 'dirt'); at.length = 0; const n = m.chats().length; dropped.dirt = 0
  { const r = await ask('!dig -7 63 2 -5 64 4 보관 지상', ['모두 팔게요']); check('!dig … 보관 starts', r.includes('보관 상자(창고)'), r) }
  await m.waitFor(() => at.length >= 4, 30000)
  { const r = await ask('!dig stop', ['멈췄어요']); check('!dig stop', r.includes('이어서 해요'), r) }
  await m.wait(500); { const k = at.length; await m.wait(2500); check('stopped: nothing dug', at.length === k, `${k} → ${at.length}`) }
  { const r = await ask('!dig status', ['멈춤']); check('!dig status', r.includes('멈춤') && r.includes('보관 상자: 창고'), r) }
  { const r = await ask('!dig', ['이어서']); check('!dig carries on', r.includes('이어서 할게요'), r) }
  const end2 = await saidSince(n, '다 팠어요!', 100000)
  check('room in the chest: put away, nothing thrown out, and reported', !!end2 && !dropped.dirt, end2 || m.logs.slice(-25).join('\n'))
  check('all of it dug', left(B).length === 0, left(B).join(' / '))
  check('what was dug is in the chest', count(box, 'dirt') === 18 && count(inv, 'dirt') === kept, `상자 흙 ${count(box, 'dirt')}, 가방 흙 ${count(inv, 'dirt')} (전에 ${kept})`)
}

// A box of dirt, planks and stone with only a pickaxe on us; the shovel and the axe are in the supply chest
async function tools () {
  const C = { x1: 4, y1: 62, z1: 3, x2: 5, y2: 65, z2: 4 }; const D = '-7 64 2 -6 64 3'
  const used = name => m.logs.filter(l => l.includes(`캐기 시작: ${name} (`)).map(l => l.split('), ')[1].replace(/ [0-9.]+초.*/, ''))
  const all = (name, re) => { const u = used(name); return u.length > 0 && u.every(x => re.test(x)) }
  box[3] = item('diamond_shovel', 1); box[7] = item('diamond_axe', 1)
  await ask('!chest add 도구 -2 65 -3', ['정했어요', '없어요']); await ask('!dig chest 도구', ['보급 상자'])
  let n = m.chats().length
  await ask(`!dig ${C.x1} ${C.y1} ${C.z1} ${C.x2} ${C.y2} ${C.z2}`, ['모두 팔게요'])
  check('the box is dug', !!await saidSince(n, '다 팠어요!', 60000), m.logs.slice(-15).join('\n'))
  check('dirt with the shovel out of the chest', all('dirt', /삽/), used('dirt').join())
  check('planks with the axe', all('oak_planks', /도끼/), used('oak_planks').join())
  check('stone with the pickaxe', all('stone', /곡괭이/), used('stone').join())
  // none anywhere: said once, and on by hand
  for (let i = 0; i < 36; i++) if (/shovel/.test(nameOf(inv[i]) || '')) inv[i] = EMPTY
  send(); await m.wait(300); m.logs.length = 0; n = m.chats().length
  await ask(`!dig ${D}`, ['모두 팔게요'])
  check('no shovel anywhere: dug all the same', !!await saidSince(n, '다 팠어요!', 60000), m.logs.slice(-15).join('\n'))
  check('… by hand', all('dirt', /맨손/), used('dirt').join())
  { const c = m.chats().slice(n).filter(x => x.includes('없이 계속할게요')); check('… and told once', c.length === 1, c.join(' / ')) }
}

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200)
  await m.sendTerrain(-2, -2, 1, 1, (x, z) => {
    const col = []
    for (let y = 54; y <= 66; y++) { const s = SPECIAL[`${x},${y},${z}`]; if (s) col.push({ y, name: s }); else if (y <= 64) col.push({ y, name: y >= 63 ? 'dirt' : 'stone' }) }
    return col
  })
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  // 30 slots of our own sticks: the bag fills up soon
  inv[0] = item('iron_pickaxe', 1); inv[1] = item('cobblestone', 20); inv[2] = item('bread', 20); if (!TOOLS) inv[3] = item('iron_shovel', 1)
  if (!KEEP && !TOOLS) for (let i = 6; i < 36; i++) inv[i] = item('stick', 1)
  send(); await m.wait(300)

  if (TOOLS) await tools(); else if (KEEP) await keeps(); else await throwsOut()
  if (process.env.DIG_LOG) require('fs').writeFileSync(process.env.DIG_LOG, m.logs.join('\n'))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print('ERROR', e.stack); m.cleanup(); process.exit(1) })
