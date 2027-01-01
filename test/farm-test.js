// !field and !farm: farm fields saved per world, and farming one of them against a fake server: ripe cells cut at once and
// planted again, seeds out of the chest, what's left over into it, short of seeds / chest full told once and carried on.
// Run: node test/farm-test.js
const { loadBot, tester } = require('./mock')
const HAY_SCENE = process.env.FARM_SCENE === 'hay' // (test/farm-hay-test.js: only the hay blocks, in a file of its own so both run at once)
const PORT = HAY_SCENE ? 18321 : 18320
const m = loadBot({ port: PORT })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { wheat: 701, wheat_seeds: 702, carrot: 703, potato: 704, dirt: 705, bread: 706, diamond_sword: 707, hay_block: 708 }
const NAMES = Object.fromEntries(Object.entries(IDS).map(([n, id]) => [id, n]))
const MAX = { diamond_sword: 1 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
let inv = Array(36).fill(EMPTY); let box = Array(27).fill(EMPTY); let seedBox = Array(27).fill(EMPTY); let atSeeds = false // (atSeeds: the seed chest is the open one)
const has = (arr, n) => arr.reduce((a, it) => a + (NAMES[it?.network_id] === n ? it.count : 0), 0)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const give = (name, n) => {
  let i = inv.findIndex(it => NAMES[it.network_id] === name && it.count + n <= (MAX[name] || 64)); if (i >= 0) inv[i] = { ...inv[i], count: inv[i].count + n }
  else { i = inv.findIndex(it => !it.network_id); if (i < 0) return false; inv[i] = item(name, n) }
  send(); return true
}
// the field: farmland x 3..8, z 3..6 at y 63 (one cell of it bare dirt), the chest beside it
const CHEST = { x: 0, y: 64, z: 4 }; const SEEDS = { x: 0, y: 64, z: 7 }; const HIGH = { x: 29, y: 68, z: -14 } // (HIGH: on a composter tower, 25+ blocks away)
const TABLE = { x: 0, y: 64, z: 1 } // (a crafting table, put there in the scene for it)
const HAY = { recipe_id: 'minecraft:hay_block', width: 3, height: 3, input: Array(9).fill({ type: 'valid', descriptor_type: 'name', name: 'minecraft:wheat', metadata: 32767, count: 1 }), output: [{ network_id: IDS.hay_block, count: 1, metadata: 0, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }], uuid: '00000000-0000-0000-0000-000000000000', block: 'crafting_table', priority: 0, network_id: 5001 }
let grid = {}; let tables = 0; let refuse = false; let slow = 10; const wrong = [] // (grid: the table's cells, slots 32-40; refuse: no crafting)
const F = { x1: 3, x2: 8, z1: 3, z2: 6 }
const DIRT = '8,6'
const START = { '3,3': ['wheat', 7], '4,3': ['wheat', 7], '5,3': ['wheat', 7], '3,4': ['carrots', 7], '4,4': ['wheat', 3], '5,4': ['wheat', 3], '6,3': ['wheat', 0] }
const crops = new Map(Object.entries(START)) // "x,z" → [block, growth]
const cell = (x, z, name, growth) => { if (name) crops.set(`${x},${z}`, [name, growth]); else crops.delete(`${x},${z}`); m.put(x, 64, z, name || 'air', name ? { growth } : undefined) }
const cells = () => { const out = []; for (let x = F.x1; x <= F.x2; x++) for (let z = F.z1; z <= F.z2; z++) if (`${x},${z}` !== DIRT) out.push([x, z]); return out }
const planted = kind => cells().every(([x, z]) => crops.get(`${x},${z}`)?.[0] === kind)
const DROPS = { wheat: [['wheat', 1], ['wheat_seeds', 1]], carrots: [['carrot', 3]] }
const drops = new Map(); let dropId = 5000n
let unripe = 0; let onSide = 0; let opens = 0; let noDrop = false; const cutAt = []
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, z } = a.position; const c = crops.get(`${x},${z}`); if (!c) continue
      if (c[1] < 7) unripe++
      cutAt.push(`${x},${z}`)
      setTimeout(() => {
        cell(x, z, null)
        for (const [n, k] of noDrop ? [] : DROPS[c[0]]) { const id = dropId++; drops.set(id, { n, k, x: x + 0.5, z: z + 0.5 }); m.client.emit('add_item_entity', { entity_id_self: -id, runtime_entity_id: id, item: item(n, k), position: { x: x + 0.5, y: 64, z: z + 0.5 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false }) }
      }, 30)
    }
    for (const [id, d] of drops) if (Math.hypot(p.position.x - d.x, p.position.z - d.z) < 1.4 && give(d.n, d.k)) { drops.delete(id); m.client.emit('remove_entity', { entity_id_self: -id }) }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const t = p.transaction.transaction_data; const b = t.block_position
    const c = [CHEST, SEEDS, HIGH].find(c => b.x === c.x && b.y === c.y && b.z === c.z)
    if (c) { opens++; atSeeds = c !== CHEST; setTimeout(() => { m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { ...c }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: atSeeds ? seedBox : box }) }, 30); return }
    if (b.x === TABLE.x && b.y === TABLE.y && b.z === TABLE.z) { tables++; setTimeout(() => m.client.emit('container_open', { window_id: 9, window_type: 'workbench', coordinates: { ...b }, runtime_entity_id: -1n }), 30); return }
    const seed = NAMES[inv[t.hotbar_slot]?.network_id]; const crop = { wheat_seeds: 'wheat', carrot: 'carrots' }[seed]
    if (!crop) return
    if (t.face !== 1 || b.y !== 63) { onSide++; return }
    if (crops.has(`${b.x},${b.z}`) || `${b.x},${b.z}` === DIRT) return
    inv[t.hotbar_slot] = inv[t.hotbar_slot].count > 1 ? { ...inv[t.hotbar_slot], count: inv[t.hotbar_slot].count - 1 } : EMPTY
    setTimeout(() => { cell(b.x, b.z, crop, 0); send() }, 30)
  }
  if (name === 'container_close' && p.window_type === 'workbench' && Object.values(grid).some(it => it?.network_id)) wrong.push('the table closed with things in its grid')
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      if (r.actions[0].type_id === 'craft_recipe') {
        const eat = r.actions.filter(a => a.type_id === 'consume'); const to = r.actions.find(a => a.type_id === 'place').destination.slot
        const ok = !refuse && r.actions[0].recipe_network_id === HAY.network_id && eat.length === 9 && new Set(eat.map(a => a.source.slot)).size === 9 && eat.every(({ source: s }) => s.slot >= 32 && s.slot <= 40 && NAMES[grid[s.slot]?.network_id] === 'wheat' && grid[s.slot].stack_id === s.stack_id)
        if (!ok && !refuse) wrong.push(`craft: ${JSON.stringify(r.actions)}`)
        if (ok) { for (const { source: s } of eat) grid[s.slot] = grid[s.slot].count > 1 ? { ...grid[s.slot], count: grid[s.slot].count - 1 } : EMPTY; inv[to] = inv[to].network_id ? { ...inv[to], count: inv[to].count + 1 } : item('hay_block', 1) }
        const out = (id, k, it) => ({ slot_type: { container_id: id }, slots: [{ slot: k, hotbar_slot: k, count: it?.count || 0, item_stack_id: it?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
        setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [...eat.map(a => out('crafting_input', a.source.slot, grid[a.source.slot])), out('inventory', to, inv[to])] : [] }] }), slow)
        continue
      }
      const a = r.actions[0]; const arr = s => (s.slot_type.container_id === 'crafting_input' ? grid : s.slot_type.container_id === 'container' ? (atSeeds ? seedBox : box) : inv)
      const [src, dst] = [arr(a.source), arr(a.destination)]; const [i, j] = [a.source.slot, a.destination.slot]; const s = src[i]; const d = dst[j]
      const ok = ['place', 'swap'].includes(a.type_id) && !!s?.network_id
      if (ok && a.type_id === 'swap') { src[i] = d; dst[j] = s } else if (ok) {
        dst[j] = d?.network_id ? { ...d, count: d.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }
        src[i] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY
      }
      const info = (side, x, k) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: k, hotbar_slot: k, count: x[k].count || 0, item_stack_id: x[k].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [info(a.source, src, i), info(a.destination, dst, j)] : [] }] }), 20)
    }
  }
})
const ask = async (cmd, ms = 3000) => { const n = m.sent.filter(p => p.name === 'text').length; m.say('Eking The God', cmd); await m.waitFor(() => m.chats().length > n, ms); return m.chats().slice(n).join(' | ') || '(답 없음)' }
const api = async (path, body) => { const r = await fetch(`http://127.0.0.1:${PORT}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: r.status, ...(await r.json()) } }
const again = () => { const R = global.__botFarm.R; R.chestAt = R.seedAt = R.foodAt = R.at = 0; R.full.clear(); R.lost.clear() } // (not wait for the 5 minutes)
const said = (from, w) => m.chats().slice(from).filter(c => c.includes(w)).length
const field = async name => (await api('/api/status')).fields[name]

;(async () => {
  await m.spawn(1.5, 1.5)
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => {
    const inside = x >= F.x1 && x <= F.x2 && z >= F.z1 && z <= F.z2; const c = crops.get(`${x},${z}`)
    return [{ y: 63, name: !inside ? 'grass_block' : `${x},${z}` === DIRT ? 'dirt' : 'farmland' }, ...(c ? [{ y: 64, name: c[0], states: { growth: c[1] } }] : x === CHEST.x && (z === CHEST.z || z === SEEDS.z) ? [{ y: 64, name: 'chest' }] : [])]
  })
  let r = await ask('!field add 밭 1 64 1 2 64 2')
  check('!field add before a world is known: refused', r.includes('월드에 들어간 뒤'), r)
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World A' } }])
  inv[0] = item('diamond_sword', 1); inv[1] = item('bread', 5); send(); await m.wait(300); await m.chatAll()

  { // saving fields
    r = await ask('!field add 앞 밭 8 64 6 3 64 3')
    check('!field add: two corners in any order, a name with a space', JSON.stringify(await field('앞 밭')) === JSON.stringify({ x1: 3, y1: 64, z1: 3, x2: 8, y2: 64, z2: 6 }) && r.includes('가로 6 × 세로 4'), r)
    await ask('!field start'); m.client.emit('move_player', { runtime_id: 1n, position: { x: -3.5, y: 65.62, z: -2.5 }, mode: 'teleport' }); await m.wait(300)
    r = await ask('!field end 옆밭')
    check('!field start / end: from where the bot stands', JSON.stringify(await field('옆밭')) === JSON.stringify({ x1: -4, y1: 64, z1: -3, x2: 1, y2: 64, z2: 1 }), `${r} ${JSON.stringify(await field('옆밭'))}`)
    r = await ask('!field end 또'); check('… end without a start: says so', r.includes('field start'), r)
    r = await ask('!field'); check('!field: lists them', r.includes('앞 밭') && r.includes('옆밭') && r.includes('2곳'), r)
    r = await ask('!field rename 옆밭 앞 밭'); check('!field rename to a name in use: refused', r.includes('벌써 있어요') && !!(await field('옆밭')), r)
    r = await ask('!field del 옆밭'); check('!field del', r.includes('지웠어요') && !(await field('옆밭')), r)
    let a = await api('/api/fields', { action: 'save', name: '웹 밭', a: { x: 10, y: 64, z: 10 }, b: { x: 12, y: 64, z: 14 }, dim: 'nether' })
    check('web: saved, with its dimension', a.status === 200 && (await field('웹 밭'))?.dim === 'nether', JSON.stringify(a))
    a = await api('/api/fields', { action: 'save', name: '큰 밭', a: { x: 0, y: 64, z: 0 }, b: { x: 200, y: 64, z: 3 } })
    const b = await api('/api/fields', { action: 'save', name: '빈 밭', a: { x: 0, y: 64, z: 0 }, b: { x: '', y: 64, z: 3 } })
    check('web: too big, or a coordinate missing: refused', a.status === 400 && b.status === 400 && !(await field('큰 밭')) && !(await field('빈 밭')), `${a.error} / ${b.error}`)
    check('saved per world', JSON.parse(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8')).fieldWorlds['host|world a']['앞 밭'].x2 === 8)
  }
  if (HAY_SCENE) { // wheat into hay blocks (asked for 2027-01-01): at a crafting table seen beside the field or a chest; fewer than 9 stay with us
    const no = (...ns) => it => (ns.includes(NAMES[it.network_id]) ? EMPTY : it); const quiet = () => m.waitFor(() => !global.__botFarm.R.trip && !m.botState().chestTask, 20000)
    const bring = (...list) => { inv = inv.map(no('wheat', 'hay_block', 'wheat_seeds')); for (const k of list) inv[inv.findIndex(it => !it.network_id)] = item('wheat', k); give('wheat_seeds', 20) }
    const room = () => { box = Array(27).fill(EMPTY); box[9] = item('bread', 30) }
    for (const [x, z] of cells()) cell(x, z, 'wheat', 3)
    await ask(`!chest add 창고 ${CHEST.x} ${CHEST.y} ${CHEST.z}`); await ask('!farm to 창고'); room(); bring(); await ask('!farm 앞 밭 밀'); await m.waitFor(() => global.__botFarm.R, 5000)
    let n = m.chats().length; bring(64); again()
    await m.waitFor(() => has(box, 'wheat') === 64, 20000); await m.waitFor(() => said(n, '작업대'), 5000)
    check('no crafting table in sight: the wheat put away as it is, told once how to get hay blocks', has(box, 'wheat') === 64 && said(n, '작업대') === 1, `${has(box, 'wheat')} ${m.chats().slice(n).join(' | ')}`)
    m.client.emit('crafting_data', { shaped_recipes: [HAY], shapeless_recipes: [], clear_recipes: true }); m.put(TABLE.x, TABLE.y, TABLE.z, 'crafting_table')
    await quiet(); room(); n = m.chats().length; bring(64, 64, 20); again() // 148 = 16 × 9 + 4
    await m.waitFor(() => has(box, 'hay_block') >= 16, 40000); await quiet()
    check('148 wheat: 16 hay blocks into the chest, no wheat, 4 stay in the bag', has(box, 'hay_block') === 16 && has(box, 'wheat') === 0 && has(inv, 'wheat') === 4 && has(inv, 'hay_block') === 0 && !wrong.length, `chest ${has(box, 'hay_block')}/${has(box, 'wheat')}, bag ${has(inv, 'hay_block')}/${has(inv, 'wheat')}, ${wrong.join(' | ')} ${m.chats().slice(n).join(' | ')}`)
    check('… and the status says so', (await ask('!farm status')).includes('밀 블럭 16개'))
    const t = tables; global.__botFarm.R.putAt = 0; again(); await m.wait(4000)
    check('4 wheat alone: no trip for them', tables === t && !global.__botFarm.R.trip && has(inv, 'wheat') === 4)
    give('wheat', 5); global.__botFarm.R.putAt = 0; again(); await m.waitFor(() => has(box, 'hay_block') === 17, 30000)
    check('5 more cut: they and the 4 make one more', has(box, 'hay_block') === 17 && has(inv, 'wheat') === 0, `chest ${has(box, 'hay_block')}, bag ${has(inv, 'wheat')}`)
    await quiet(); refuse = true; n = m.chats().length; bring(64); again(); await m.waitFor(() => has(box, 'wheat') === 64, 40000)
    check('the server takes no crafting: told, the wheat put away as it is, nothing lost', has(box, 'wheat') === 64 && said(n, '밀 블럭을 만들지 못해서') === 1 && !wrong.length, `chest ${has(box, 'wheat')}, bag ${has(inv, 'wheat')}, ${wrong.join(' | ')} ${m.chats().slice(n).join(' | ')}`)
    refuse = false; slow = 300; await quiet(); room(); global.__botFarm.R.hayAt = 0; bring(64, 64); again(); await m.waitFor(() => Object.values(grid).some(it => it?.network_id), 20000); await ask('!farm stop'); await m.wait(2000)
    check('!farm stop while crafting: the grid back into the bag, nothing lost', !wrong.length && !Object.values(grid).some(it => it?.network_id) && has(inv, 'wheat') >= 9 && has(inv, 'wheat') + 9 * has(inv, 'hay_block') === 128, `bag ${has(inv, 'hay_block')}/${has(inv, 'wheat')} ${wrong.join(' | ')}`)
    slow = 10; await ask('!farm'); await m.waitFor(() => global.__botFarm.R, 3000); global.__botFarm.R.putAt = 0; await m.waitFor(() => has(box, 'hay_block') === 14, 40000)
    check('… and on with it afterwards', has(box, 'hay_block') === 14 && has(inv, 'wheat') === 2, `chest ${has(box, 'hay_block')}, bag ${has(inv, 'wheat')}`)
    await quiet(); room(); m.put(TABLE.x, TABLE.y, TABLE.z, 'air'); global.__botFarm.R.hayAt = 0; bring(64); again(); await m.waitFor(() => has(box, 'wheat') === 64, 30000)
    check('the table taken away: as it is again', has(box, 'wheat') === 64 && !wrong.length, `chest ${has(box, 'wheat')}, ${m.chats().slice(n).join(' | ')}`)
  } else {
    { // orders that can't be done
      r = await ask('!farm 없는밭 밀'); check('!farm: no such field', r.includes("'없는밭'"), r)
      r = await ask('!farm 앞 밭 밀'); check('!farm: no chest chosen yet: says how', r.includes('보관 상자가 아직 없어요') && r.includes('farm to'), r)
      r = await ask('!farm to 창고'); check('!farm to: no such chest', r.includes('없는 상자예요: 창고'), r)
      await ask(`!chest add 창고 ${CHEST.x} ${CHEST.y} ${CHEST.z}`); r = await ask('!farm to 창고'); check('!farm to: chosen, kept on the chest for the whole world', r.includes('보관 상자: 창고') && (await api('/api/status')).chests.창고.jobs?.farmTo === 1, r)
      r = await ask('!farm 웹 밭 밀'); check('!farm: the chest in another dimension: refused', r.includes('같은 차원'), r)
      r = await ask('!farm 앞 밭 호박'); check('!farm: a crop it can\'t grow: usage', r.includes('사용법'), r)
    }
    { // farming: 4 ripe, 3 growing, 16 empty, one dirt; 30 seeds in the chest
      box[0] = item('wheat_seeds', 30); const n = m.chats().length
      r = await ask('!farm 앞 밭 밀'); check('!farm: started', r.includes('농사를 시작해요'), r)
      await m.waitFor(() => planted('wheat'), 60000)
      check('the ripe cells cut (a carrot too), every empty cell planted with wheat', planted('wheat'), JSON.stringify(cells().filter(([x, z]) => crops.get(`${x},${z}`)?.[0] !== 'wheat')))
      check('… nothing unripe cut, seeds only onto the top of farmland', unripe === 0 && onSide === 0 && cutAt.length === 4, `unripe ${unripe}, side ${onSide}, cut ${cutAt}`)
      check('… seeds came out of the chest; the harvest went in, its own bread and sword stayed', has(box, 'wheat') === 3 && has(box, 'carrot') === 3 && has(inv, 'bread') === 5 && has(inv, 'diamond_sword') === 1 && opens === 1, `box wheat ${has(box, 'wheat')} carrot ${has(box, 'carrot')} seeds ${has(box, 'wheat_seeds')}, opens ${opens}`)
      check('… told about the dirt cell, not about seeds', said(n, '흙으로 된 칸이 1개') === 1 && said(n, '모자라요') === 0, m.chats().slice(n).join(' | '))
      const w = (await api('/api/status')).bot.works.farm
      check('status for the web page', w?.on && w.field === '앞 밭' && w.crop === 'wheat' && w.text.includes('보관 상자: 창고'), JSON.stringify(w))
    }
    { // one cell ripens: cut at once and planted again, without waiting for the rest
      const k = cutAt.length; cell(8, 3, 'wheat', 7)
      const ok = await m.waitFor(() => cutAt.length > k && crops.get('8,3')?.[1] === 0, 15000)
      check('one cell ripe: cut and planted again at once', !!ok && cutAt.at(-1) === '8,3' && unripe === 0, cutAt.slice(k).join(' '))
      await m.waitFor(() => !drops.size, 8000); check('… its drops picked up', drops.size === 0, `${drops.size} left`)
    }
    { // no seeds anywhere: told once, the rest of the work goes on
      await m.wait(1000); inv = inv.map(it => (NAMES[it.network_id] === 'wheat_seeds' ? EMPTY : it)); box = box.map(it => (NAMES[it.network_id] === 'wheat_seeds' ? EMPTY : it)); send()
      again(); const n = m.chats().length; for (const x of [3, 4, 5]) cell(x, 5, null)
      await m.waitFor(() => said(n, '모자라요'), 20000); noDrop = true; const k = cutAt.length; cell(7, 5, 'wheat', 7)
      await m.waitFor(() => cutAt.length > k, 15000); await m.wait(2500); noDrop = false
      check('no seeds, none in the chest: told once', said(n, '모자라요') === 1, m.chats().slice(n).join(' | '))
      check('… and still harvesting', cutAt.at(-1) === '7,5', cutAt.slice(k).join(' '))
      box[20] = item('wheat_seeds', 40); global.__botFarm.R.seedAt = 0
      check('… seeds in the chest later: planted', !!(await m.waitFor(() => planted('wheat'), 25000)))
    }
    { // the chest full: told once, on until the bag is full, then it waits; room again → on
      box = Array(27).fill(null).map(() => item('dirt', 64)); await m.wait(500)
      inv = inv.map((it, i) => (i > 8 && !it.network_id && i < 35 ? item('dirt', 64) : it)); send(); let n = m.chats().length
      give('wheat', 64); again()
      await m.waitFor(() => said(n, '꽉 찼어요'), 25000); await m.wait(500)
      check('the chest full: told', said(n, '꽉 찼어요') === 1, m.chats().slice(n).join(' | '))
      inv = inv.map(it => (it.network_id ? it : item('dirt', 64))); send(); await m.wait(300); const k = cutAt.length; cell(6, 6, 'wheat', 7); await m.wait(4000)
      check('… the bag full too: nothing more cut', cutAt.length === k, cutAt.slice(k).join(' '))
      inv = inv.map(it => (NAMES[it.network_id] === 'dirt' ? EMPTY : it)); send()
      check('… room again: on', !!(await m.waitFor(() => cutAt.length > k, 10000)))
      box = Array(27).fill(EMPTY); again()
      check('… and what was left over goes in', !!(await m.waitFor(() => has(box, 'wheat') >= 64, 20000)), `box wheat ${has(box, 'wheat')}`)
    }
    { // a chest for the seeds alone
      const no = n => it => (NAMES[it.network_id] === n ? EMPTY : it); const jobsOf = async n => (await api('/api/status')).chests[n]?.jobs
      const stacks = (...list) => { for (const [n, k] of list) inv[inv.findIndex(it => !it.network_id)] = item(n, k); send() }
      await m.waitFor(() => !global.__botFarm.R.trip && !m.botState().chestTask, 15000) // (the visit before this over)
      await api('/api/chests', { action: 'save', name: '씨앗 통', pos: SEEDS }); r = await ask('!farm seed'); check('!farm seed: says there is none', r.includes('씨앗 상자: 없음'), r)
      box = Array(27).fill(EMPTY); inv = inv.map(no('wheat_seeds')).map(no('wheat')); send()
      let a = await api('/api/chests', { action: 'job', job: 'farmSeed', name: '씨앗 통', on: true })
      check('web: a seed chest chosen, the farm goes on with it', a.status === 200 && (await jobsOf('씨앗 통'))?.farmSeed === 1 && (await ask('!farm status')).includes('씨앗 상자: 씨앗 통'), JSON.stringify(a))
      stacks(['wheat', 64], ['wheat_seeds', 64], ['wheat_seeds', 64]); again()
      await m.waitFor(() => has(box, 'wheat') === 64 && has(seedBox, 'wheat_seeds') >= 64, 25000); await m.wait(500)
      check('the wheat into one chest, the seeds into the other', has(box, 'wheat') === 64 && has(box, 'wheat_seeds') === 0 && has(seedBox, 'wheat_seeds') >= 64 && has(seedBox, 'wheat') === 0, `box ${has(box, 'wheat')}/${has(box, 'wheat_seeds')}, seed box ${has(seedBox, 'wheat')}/${has(seedBox, 'wheat_seeds')}`)
      // short: what the seed chest has, the rest out of the other one
      inv = inv.map(no('wheat_seeds')); send(); seedBox = Array(27).fill(EMPTY); seedBox[0] = item('wheat_seeds', 2); box[20] = item('wheat_seeds', 40)
      let n = m.chats().length; for (const x of [3, 4, 5, 6]) cell(x, 5, null)
      again(); const ok = await m.waitFor(() => planted('wheat'), 30000)
      check('short of seeds: out of the seed chest first, then the other', !!ok && has(seedBox, 'wheat_seeds') === 0 && has(box, 'wheat_seeds') < 40 && said(n, '모자라요') === 0, `seed box ${has(seedBox, 'wheat_seeds')}, box ${has(box, 'wheat_seeds')}, ${m.chats().slice(n).join(' | ')}`)
      // the seed chest full: told, and the seeds still don't go into the other one
      seedBox = Array(27).fill(null).map(() => item('dirt', 64)); const had = has(box, 'wheat_seeds'); inv = inv.map(no('wheat_seeds')); stacks(['wheat_seeds', 64], ['wheat_seeds', 64], ['wheat', 64]); again()
      await m.waitFor(() => said(n, '꽉 찼어요') && has(box, 'wheat') >= 128, 30000)
      check('the seed chest full: told, the harvest still put away, no seeds into the other chest', said(n, '씨앗 상자(씨앗 통)가 꽉 찼어요') === 1 && has(box, 'wheat') >= 128 && has(box, 'wheat_seeds') === had, `${m.chats().slice(n).join(' | ')} box ${has(box, 'wheat')}/${has(box, 'wheat_seeds')} was ${had}`)
      // two for the harvest: the first one full, on to the next
      await api('/api/chests', { action: 'job', job: 'farmSeed', name: '씨앗 통', on: false }); await api('/api/chests', { action: 'job', job: 'farmTo', name: '씨앗 통', on: true })
      box = Array(27).fill(null).map(() => item('dirt', 64)); seedBox = Array(27).fill(EMPTY); n = m.chats().length; stacks(['wheat', 64]); again()
      await m.waitFor(() => has(seedBox, 'wheat') >= 64, 30000); await m.wait(500)
      check('two chests for the harvest: the first full, the next one taken, nothing said', has(seedBox, 'wheat') >= 64 && said(n, '꽉 찼어요') === 0, `${has(seedBox, 'wheat')} ${m.chats().slice(n).join(' | ')}`)
      await ask('!farm to 창고'); box = Array(27).fill(EMPTY); again()
      check('!farm to 창고: only that one again', !(await jobsOf('씨앗 통')) && (await jobsOf('창고'))?.farmTo === 1)
      n = m.chats().length; await ask('!farm to none'); await m.waitFor(() => said(n, '보관 상자가 없어요'), 8000)
      check('none left: told, still farming', said(n, '보관 상자가 없어요') === 1 && (await api('/api/status')).bot.works.farm.on, m.chats().slice(n).join(' | ')); await ask('!farm to 창고')
      // the seed chest on top of a tower, nowhere to stand but the ground 4 below it (live 2027-01-01: never reached, the seeds filled the bag)
      for (const [x, ...names] of [[HIGH.x, 'chest', 'hopper', 'composter', 'hopper', 'chest'], [HIGH.x - 1, 'chest', 'air', 'air', 'air', 'chest']]) names.forEach((b, i) => m.put(x, 64 + i, HIGH.z, b))
      await api('/api/chests', { action: 'save', name: '높은 통', pos: HIGH }); await api('/api/chests', { action: 'job', job: 'farmSeed', name: '높은 통', on: true })
      seedBox = Array(27).fill(EMPTY); n = m.chats().length; stacks(['wheat_seeds', 64], ['wheat_seeds', 64]); again()
      await m.waitFor(() => has(seedBox, 'wheat_seeds') >= 64 || said(n, '정리에 실패'), 40000)
      check('the seed chest high up on a tower: opened from the ground, the seeds in', has(seedBox, 'wheat_seeds') >= 64 && said(n, '정리에 실패') === 0, `${has(seedBox, 'wheat_seeds')} ${m.chats().slice(n).join(' | ')}`)
      await m.waitFor(() => !global.__botFarm.R.trip && !m.botState().chestTask, 15000) // (that visit over)
      // a slot in it with room for 1 (live: the hopper below keeps taking one out): the rest of that stack goes in as well, in the same visit
      inv = inv.map(no('wheat_seeds')); stacks(['wheat_seeds', 64], ['wheat_seeds', 64], ['wheat_seeds', 64]); seedBox = Array(27).fill(EMPTY); seedBox[0] = item('wheat_seeds', 63)
      const l = m.logs.length; again(); await m.waitFor(() => m.logs.slice(l).some(x => x.includes("'높은 통' 상자 정리 끝")), 30000)
      check('… a stack that goes in by parts: all of it', has(inv, 'wheat_seeds') === 64 && has(seedBox, 'wheat_seeds') === 191, `bag ${has(inv, 'wheat_seeds')}, chest ${has(seedBox, 'wheat_seeds')}`)
      await api('/api/chests', { action: 'job', job: 'farmSeed', name: '높은 통', on: false })
    }
    { // out of food (live 2027-01-01: starved twice beside a full food chest): out of its supply chests, else the road's
      const no = n => it => (NAMES[it.network_id] === n ? EMPTY : it); const eatAll = async () => { await m.waitFor(() => !global.__botFarm.R.trip, 10000); await m.wait(1000); inv = inv.map(no('bread')); send(); again() }
      box = Array(27).fill(EMPTY); seedBox = Array(27).fill(EMPTY); let n = m.chats().length; await eatAll()
      await m.waitFor(() => said(n, '음식이 떨어졌어요'), 8000); const k = cutAt.length; cell(6, 4, 'wheat', 7); await m.waitFor(() => cutAt.length > k, 15000); await m.wait(1000)
      check('no food and no supply chest: told once, still farming', said(n, '음식이 떨어졌어요') === 1 && cutAt.length > k, m.chats().slice(n).join(' | '))
      r = await ask('!farm chest 없는상자'); check('!farm chest: no such chest', r.includes('없는 상자예요'), r)
      seedBox[3] = item('bread', 40); await api('/api/chests', { action: 'rename', name: '씨앗 통', newName: '씨앗통' }); r = await ask('!farm chest 씨앗통'); again()
      await m.waitFor(() => has(inv, 'bread') >= 16, 20000); await m.wait(1500)
      check('!farm chest: 16 pieces of food out of it, nothing of the harvest into it', r.includes('보급 상자: 씨앗통') && has(inv, 'bread') === 16 && has(seedBox, 'bread') === 24 && has(seedBox, 'wheat') === 0 && has(seedBox, 'wheat_seeds') === 0, `${r} / bread ${has(inv, 'bread')}, left ${has(seedBox, 'bread')}, wheat ${has(seedBox, 'wheat')}`)
      check('… not counted as harvest', !(await ask('!farm status')).includes('빵'))
      seedBox = Array(27).fill(EMPTY); n = m.chats().length; await eatAll(); await m.waitFor(() => said(n, '음식이 떨어졌어요'), 20000); await m.wait(1500)
      check('none in the chest either: told once', said(n, '음식이 떨어졌어요') === 1, m.chats().slice(n).join(' | '))
      await ask('!farm chest none'); await ask('!road chest 창고'); box[9] = item('bread', 30); await eatAll()
      check('no supply chest of its own: out of the nether road\'s', !!(await m.waitFor(() => has(inv, 'bread') === 16, 20000)), `bread ${has(inv, 'bread')}`)
    }
    { // renamed, stopped, gone on with, deleted
      await ask('!field rename 앞 밭 새 밭'); r = await ask('!farm status'); check('field renamed: the farm follows', r.includes("'새 밭'") && r.includes('농사 중'), r)
      await ask('!stop'); await m.wait(300); let k = cutAt.length; cell(3, 3, 'wheat', 7); await m.wait(2500)
      check('!stop: no more farming', cutAt.length === k && !(await api('/api/status')).bot.works.farm.on)
      r = await ask('!farm'); check('!farm: goes on with it', r.includes('이어서') && !!(await m.waitFor(() => cutAt.length > k, 15000)), r)
      const st = m.botState(); st.dead = true; k = cutAt.length; cell(4, 3, 'wheat', 7); await m.wait(1500); const none = cutAt.length === k; st.dead = false
      check('dead: nothing; alive again: on by itself', none && !!(await m.waitFor(() => cutAt.length > k, 15000)))
      const n = m.chats().length; await ask('!field del 새 밭'); await m.waitFor(() => said(n, '저장 정보가 없어져서'), 10000)
      check('the field deleted: it stops and says why', said(n, '저장 정보가 없어져서') === 1 && !(await api('/api/status')).bot.works.farm.on, m.chats().slice(n).join(' | '))
    }
    { // no farmland to be seen: not over at once (right after joining, the ground is still coming in)
      await ask('!field add 풀밭 -6 64 -6 -3 64 -3'); await ask('!farm 풀밭 밀'); await m.wait(2500)
      const on = async () => (await api('/api/status')).bot.works.farm.on; const waits = await on(); global.__botFarm.R.noneAt = 1; const n = m.chats().length
      check('no farmland in the field: waits a while, then stops and says so', waits && !!(await m.waitFor(() => said(n, '하나도 없어서'), 5000)) && !(await on()), m.chats().slice(n).join(' | '))
    }
  }
  if (process.env.SHOW_LOG) m.print(m.logs.slice(-Number(process.env.SHOW_LOG)).join('\n'))
  const failed = done(); m.cleanup(); process.exit(failed ? 1 : 0)
})().catch(err => { m.print(err.stack); m.cleanup(); process.exit(1) })
