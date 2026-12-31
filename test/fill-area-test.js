// !fill against a fake world: a box half in the ground (water, a barrel, bedrock, a hole, blocks that are right already) made into
// cobblestone, a room with a roof filled from its far end to its door, a tower we rise with. Then !replace: only one block
// changed, with nothing to do it with at first, a stop and going on. Run: node test/fill-area-test.js
const { loadBot, tester } = require('./mock')
const REPLACE = process.env.FILL_SCENE === 'replace' // (test/replace-area-test.js, at the same time)
const m = loadBot({ port: REPLACE ? 18342 : 18341 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, iron_pickaxe: 602, bread: 603, stone: 604, diamond: 605, dirt: 606, netherite_sword: 607, iron_helmet: 608, iron_chestplate: 609, iron_leggings: 610, iron_boots: 611, iron_shovel: 612, oak_planks: 613, iron_axe: 614, smooth_stone: 615 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)
const inv = Array(36).fill(EMPTY); const box = Array(27).fill(EMPTY)
const WIN = 2
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const CHEST = { x: -2, y: 65, z: -3 }
// the ground's top is y 64 (we walk on 65)
const A = { x1: 2, y1: 62, z1: 2, x2: 5, y2: 65, z2: 5 }
const ROOM = { x1: -7, y1: 65, z1: 3, x2: -5, y2: 66, z2: 6 } // (walls and a roof of planks round it, its door at z 2)
const TOWER = { x1: 9, y1: 65, z1: 2, x2: 9, y2: 71, z2: 3 }
const POCKET = { x1: -3, y1: 61, z1: -7, x2: -2, y2: 62, z2: -7 } // (a hollow two blocks under the ground)
const RIGHT = ['3,63,3', '4,64,4', '4,63,4', '2,65,5'] // cobblestone from the start
const SPECIAL = { '3,63,3': 'cobblestone', '4,64,4': 'cobblestone', '4,63,4': 'cobblestone', '2,65,5': 'cobblestone', '5,64,2': 'water', '5,63,2': 'water', '2,63,4': 'barrel', '2,62,5': 'bedrock', '2,64,2': 'air', '2,63,2': 'air', '3,65,3': 'oak_planks', [`${CHEST.x},${CHEST.y},${CHEST.z}`]: 'chest' }
for (let x = -8; x <= -4; x++) for (let z = 2; z <= 7; z++) for (let y = 65; y <= 67; y++) if (y === 67 || ((x === -8 || x === -4 || z === 2 || z === 7) && !(x === -6 && z === 2))) SPECIAL[`${x},${y},${z}`] = 'oak_planks'
for (const [x, y, z] of [[-3, 61, -7], [-2, 61, -7], [-3, 62, -7], [-2, 62, -7]]) SPECIAL[`${x},${y},${z}`] = 'air'
// for !replace: a floor of planks in the ground with stone, a hole and a barrel in it, and a wall of them on it
const B = { x1: 1, y1: 63, z1: -8, x2: 9, y2: 67, z2: -4 }
if (REPLACE) {
  for (let x = B.x1; x <= 5; x++) for (let z = B.z1; z <= B.z2; z++) SPECIAL[`${x},64,${z}`] = 'oak_planks'
  for (let x = B.x1; x <= 5; x++) for (const y of [65, 66]) SPECIAL[`${x},${y},${B.z1}`] = 'oak_planks'
  for (const x of [4, 5]) for (const z of [-8, -7]) SPECIAL[`${x},63,${z}`] = 'oak_planks'
  SPECIAL['5,62,-8'] = SPECIAL['5,62,-7'] = SPECIAL['4,62,-8'] = SPECIAL['4,62,-7'] = 'air' // (a sealed hollow under planks two deep)
  for (const y of [65, 66, 67]) for (let x = 6; x <= 9; x++) for (let z = -8; z <= -5; z++) SPECIAL[`${x},${y},${z}`] = 'oak_planks' // (4 × 4, three high: no way up but stairs in it)
  Object.assign(SPECIAL, { '3,64,-6': 'cobblestone', '4,64,-5': 'air', '2,64,-5': 'barrel', '3,65,-8': 'cobblestone' })
}
const nameAt = (x, y, z) => m.botState().world.blockAt(x, y, z)?.name?.replace('minecraft:', '')
const inBox = (b, [x, y, z]) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2 && z >= b.z1 && z <= b.z2
const cells = b => { const out = []; for (let y = b.y1; y <= b.y2; y++) for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) out.push([x, y, z]); return out }
const others = (b, name) => cells(b).filter(c => nameAt(...c) !== name).map(c => `${nameAt(...c)} ${c}`)
const DROPS = { stone: 'cobblestone', cobblestone: 'cobblestone', dirt: 'dirt', oak_planks: 'oak_planks' }
let broken = []; let placed = []; let clickedBarrel = 0
function give (n) {
  let i = inv.findIndex(x => nameOf(x) === n && x.count < 64)
  if (i >= 0) inv[i] = { ...inv[i], count: inv[i].count + 1 }; else { i = inv.findIndex(x => !x.network_id); if (i < 0) return; inv[i] = item(n, 1) }
  send()
}
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position; const was = nameAt(x, y, z); broken.push(`${x},${y},${z}`)
      setTimeout(() => { m.put(x, y, z, 'air'); if (DROPS[was]) give(DROPS[was]) }, 30)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data; const b = d.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) {
      return setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: WIN, input: box }) }, 30)
    }
    if (nameAt(b.x, b.y, b.z) === 'barrel') { clickedBarrel++; return } // (it opens: nothing is placed)
    const held = inv[d.hotbar_slot]; const block = nameOf(held); if (!/^(cobble|dirt|stone|oak)/.test(block || '')) return
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.face ?? 1]; const at = [b.x + dx, b.y + dy, b.z + dz]
    if (!/^(air|(flowing_)?water)$/.test(nameAt(...at))) return
    placed.push(at.join()); inv[d.hotbar_slot] = held.count > 1 ? { ...held, count: held.count - 1 } : EMPTY
    setTimeout(() => { m.put(...at, block); send() }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const touched = []; let ok = true
      for (const a of r.actions) {
        const arr = side => (side.slot_type.container_id === 'container' ? box : inv)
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
const feet = () => { const p = m.botState().me.pos; return [Math.floor(p.x), Math.floor(p.y - 1.62 + 0.05), Math.floor(p.z)] }
const boxArgs = b => `${b.x2} ${b.y1} ${b.z1} ${b.x1} ${b.y2} ${b.z2}`

async function fills () {
  { const r = await ask('!fill 1 2 3', ['사용법']); check('!fill with too few numbers: how to use it', r.includes('<블록>'), r) }
  { const r = await ask('!fill 2 62 2 5 65 5 없는블록', ['모르겠어요']); check('a block nobody knows is refused', r.includes('모르겠어요'), r) }
  { const r = await ask('!fill 2 62 2 5 65 5 chest', ['채울 수 없어요']); check('a chest is nothing to fill with', r.includes('채울 수 없어요'), r) }
  let n = m.chats().length
  { const r = await ask(`!fill ${boxArgs(A)} 조약돌`, ['채울게요']); check('!fill starts, the block by its Korean name', r.includes('조약돌로 채울게요') && r.includes('58개가 들어요'), r) }
  let end = await saidSince(n, '채웠어요!', 180000)
  check('the box is filled and reported', !!end, end || tail())
  { const l = others(A, 'cobblestone'); check('only the barrel and the bedrock are not cobblestone', l.length === 2 && l.every(x => /^(barrel|bedrock)/.test(x)), l.join(' / ')) }
  check('… and told of', /\(2, 63, 4\)/.test(end || '') && /부술 수 없는/.test(end || '') && !/못 채운/.test(end || ''), end)
  { const b = broken.filter(k => RIGHT.includes(k)); check('what was cobblestone already was not broken', !b.length, b.join(' ')) }
  { const b = broken.filter(k => !inBox(A, k.split(',').map(Number))); check('nothing outside was broken', !b.length, b.join(' ')) }
  check('the barrel was not clicked to put a block against it', !clickedBarrel, String(clickedBarrel))
  check('we are not in it', !inBox(A, feet()), feet().join())

  broken = []; n = m.chats().length
  await ask(`!fill ${boxArgs(ROOM)} cobblestone`, ['채울게요'])
  end = await saidSince(n, '채웠어요!', 120000)
  check('the room with a roof is filled', !!end && !others(ROOM, 'cobblestone').length, (end || tail()) + others(ROOM, 'cobblestone').join(' / '))
  check('… its walls whole, and we are out of it', !broken.length && !inBox({ ...ROOM, x1: -8, x2: -4, z2: 7 }, feet()), `${broken.join(' ')} ${feet()}`)

  placed = []; n = m.chats().length
  await ask(`!메우기 ${boxArgs(TOWER)} cobblestone`, ['채울게요'])
  end = await saidSince(n, '채웠어요!', 120000)
  check('a tower higher than we reach is built', !!end && !others(TOWER, 'cobblestone').length, (end || tail()) + others(TOWER, 'cobblestone').join(' / '))
  { const out = placed.filter(k => !inBox(TOWER, k.split(',').map(Number))); check('… with nothing left beside it, we on its top', !out.length && feet()[1] === TOWER.y2 + 1, `${out.join(' ')} ${feet()}`) }

  // the hollow under the ground: down to it by stairs, and those filled up again
  const round = cells({ x1: -14, y1: 58, z1: -14, x2: 6, y2: 64, z2: -1 }).filter(c => !inBox(POCKET, c)); const before = round.map(c => nameAt(...c)); broken = []; n = m.chats().length
  await ask(`!fill ${boxArgs(POCKET)} cobblestone`, ['채울게요'])
  end = await saidSince(n, '채웠어요!', 150000)
  check('a hollow under the ground is filled', !!end && !others(POCKET, 'cobblestone').length, (end || tail()) + others(POCKET, 'cobblestone').join(' / '))
  const holes = round.filter((c, i) => before[i] !== nameAt(...c) && !(before[i] === 'stone' && nameAt(...c) === 'cobblestone')).map(c => `${nameAt(...c)} ${c}`)
  check('… and the way down to it filled up again', broken.length > 3 && !holes.length, `${broken.length} / ${holes.join(' ')}`)
  { const r = await ask(`!fill ${boxArgs(TOWER)} cobblestone`, ['이미']); check('filled already: said so', r.includes('이미'), r) }
}

async function replaces () {
  const was = Object.fromEntries(cells(B).map(c => [c.join(), nameAt(...c)])); const planks = Object.keys(was).filter(k => was[k] === 'oak_planks')
  { const r = await ask(`!replace ${boxArgs(B)} oak_planks oak_planks`, ['같은 블록']); check('the same block twice is refused', r.includes('같은 블록'), r) }
  { const r = await ask(`!replace ${boxArgs(B)} barrel stone`, ['바꿀 수 없어요']); check('a barrel is not replaced', r.includes('바꿀 수 없어요'), r) }
  { const r = await ask(`!replace ${boxArgs(B)} diamond_ore stone`, ['없어요']); check('nothing there to replace: said so', r.includes('바꿀 diamond_ore') || r.includes('이 범위에'), r) }
  await ask('!chest add 창고 -2 65 -3', ['정했어요', '없어요'])
  { const r = await ask('!fill chest 창고', ['보급 상자:']); check('!fill chest: the supply chest', r.includes('창고'), r) }
  let n = m.chats().length
  { const r = await ask(`!교체 ${boxArgs(B)} 참나무 판자 돌`, ['바꿀게요']); check('!replace starts, names with a space in them', r.includes('참나무 판자를 돌로 바꿀게요') && r.includes(`${planks.length}개가 들어요`), r) }
  { const c = await saidSince(n, '필요한데', 60000); check('no stone anywhere: it asks for it', /돌/.test(c || ''), c || tail()) }
  check('… and has broken nothing', !broken.length, broken.join(' '))
  box[0] = item('cobblestone', 64); box[1] = item('stone', 64); box[2] = item('smooth_stone', 64); box[3] = item('stone', 64); box[4] = item('stone', 64)
  await m.waitFor(() => placed.length >= 5, 120000)
  { const r = await ask('!replace stop', ['멈췄어요']); check('!replace stop', r.includes('이어서 해요'), r) }
  await m.wait(500); { const k = broken.length + placed.length; await m.wait(2500); check('stopped: nothing done', broken.length + placed.length === k) }
  { const r = await ask('!fill status', ['멈춤']); check('!fill status', r.includes('참나무 판자 → 돌') && r.includes('멈춤'), r) }
  check('only the stone was taken, not what has stone in its name', count(box, 'smooth_stone') === 64 && count(box, 'stone') < 192, `${count(box, 'smooth_stone')}, ${count(box, 'stone')}`)
  n = m.chats().length
  { const r = await ask('!replace', ['이어서']); check('!replace carries on', r.includes('이어서 할게요'), r) }
  const end = await saidSince(n, '바꿨어요!', 150000)
  check('it is done and reported', !!end && !end.includes('남긴 것'), end || tail())
  { const bad = Object.keys(was).filter(k => nameAt(...k.split(',').map(Number)) !== (was[k] === 'oak_planks' ? 'stone' : was[k])); check('every plank is stone, all else as it was', !bad.length, bad.map(k => `${k} ${was[k]} → ${nameAt(...k.split(',').map(Number))}`).join(' / ')) }
  { const b = [...broken, ...placed].filter(k => !planks.includes(k)); check('nothing but the planks was touched', !b.length, b.join(' ')) }
}

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200)
  await m.sendTerrain(-2, -2, 1, 1, (x, z) => {
    const col = []
    for (let y = 54; y <= 68; y++) { const s = SPECIAL[`${x},${y},${z}`]; if (s) { if (s !== 'air') col.push({ y, name: s }) } else if (y <= 64) col.push({ y, name: y >= 63 ? 'dirt' : 'stone' }) }
    return col
  })
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65 + 1.62, z: 0.5 }, mode: 'teleport' }); await m.wait(300)
  inv[0] = item('iron_pickaxe', 1); inv[1] = item('bread', 20); inv[2] = item('iron_shovel', 1); inv[3] = item('iron_axe', 1)
  if (!REPLACE) { inv[12] = item('cobblestone', 64); inv[13] = item('cobblestone', 64) }
  send(); await m.wait(300)

  if (REPLACE) await replaces(); else await fills()
  if (process.env.FILL_LOG) require('fs').writeFileSync(process.env.FILL_LOG, m.logs.join('\n'))
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print('ERROR', e.stack); m.cleanup(); process.exit(1) })
