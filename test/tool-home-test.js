// A worn tool goes back into the chest it came out of (asked for 2027-01-01: a chest for each kind of tool, and every worn
// pickaxe went into the first supply chest, the helmets'). !dig with three supply chests. Run: node test/tool-home-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18350 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_pickaxe: 601, bread: 602, iron_helmet: 603, iron_chestplate: 604, iron_leggings: 605, iron_boots: 606, diamond_sword: 607, cobblestone: 608, dirt: 609, diamond_shovel: 610 }
const WORN = 1450 // damage: 7% left
let stackId = 900
const item = (name, count = 1, damage = 0) => ({
  network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0,
  extra: damage ? { has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value: { Damage: { type: 'int', value: damage } } } }, can_place_on: [], can_destroy: [] } : { has_nbt: false, can_place_on: [], can_destroy: [] }
})
const tools = (arr, name = 'diamond_pickaxe') => arr.filter(it => it.network_id === IDS[name]).map(it => (it.extra.nbt ? 'worn' : 'new')).join()
let inv = Array(36).fill(EMPTY)
const CHESTS = [1, 2, 3].map(n => ({ x: -3, y: 65, z: -4 + 2 * n, box: Array(27).fill(EMPTY) })); let opened = null
const [first, second, third] = CHESTS
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) if (a.action === 'predict_break') { const { x, y, z } = a.position; setTimeout(() => m.put(x, y, z, 'air'), 30) }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position; const c = CHESTS.find(c => c.x === b.x && c.y === b.y && c.z === b.z); if (!c) return
    opened = c; setTimeout(() => { m.client.emit('container_open', { window_id: 2, window_type: 'container', coordinates: { x: c.x, y: c.y, z: c.z }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 2, input: c.box }) }, 30)
  }
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const a = r.actions[0]; const arr = side => (side.slot_type.container_id === 'container' ? opened.box : inv)
      const src = arr(a.source); const s = src[a.source.slot]; const dst = a.destination && arr(a.destination)
      const ok = a.type_id === 'place' && !!s?.network_id && !dst[a.destination.slot]?.network_id
      if (ok) { dst[a.destination.slot] = { ...s, count: a.count, stack_id: stackId++ }; src[a.source.slot] = s.count > a.count ? { ...s, count: s.count - a.count } : EMPTY }
      const info = (side, list) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count: list[side.slot]?.count || 0, item_stack_id: list[side.slot]?.stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [info(a.source, src), info(a.destination, dst)] : [] }] }), 20)
    }
  }
})
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const where = () => `bag ${tools(inv)} / 1: ${tools(first.box)} / 2: ${tools(second.box)} / 3: ${tools(third.box)}\n${m.logs.filter(l => /파기|상자/.test(l)).slice(-14).join('\n')}`
const backAtWork = n => m.waitFor(() => m.logs.slice(n).find(l => l.includes('보급 끝')), 15000)
const wear = () => { inv = inv.map(it => (it.network_id === IDS.diamond_pickaxe ? item('diamond_pickaxe', 1, WORN) : it)); send() }
const noPick = () => { inv = inv.map(it => (it.network_id === IDS.diamond_pickaxe ? EMPTY : it)) }
const empty = () => { for (const c of CHESTS) c.box.fill(EMPTY); first.box[0] = item('iron_helmet'); third.box[0] = item('bread', 30) }
const rename = (from, to) => { const C = global.__botData.chests; C[to] = C[from]; delete C[from] } // (the web page does this)
async function dig () { await ask('!dig cancel', ['지웠', '없어요']); await ask('!dig 4 55 3 12 64 11', ['모두 팔게요']) }

;(async () => {
  await m.spawn(); await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.say('Eking The God', '!armor off'); await m.wait(200)
  await m.sendTerrain(-2, -2, 2, 2, (x, z) => { const col = []; for (let y = 50; y <= 64; y++) col.push({ y, name: 'stone' }); if (CHESTS.some(c => c.x === x && c.z === z)) col.push({ y: 65, name: 'chest' }); return col })
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 66.62, z: 0.5 }, mode: 'teleport' })
  inv[2] = item('bread', 20); inv[3] = item('diamond_sword'); inv[4] = item('cobblestone', 64); inv[5] = item('diamond_shovel')
  ;['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'].forEach((k, i) => { inv[9 + i] = item(k) }); send(); await m.wait(200)
  for (const [i, c] of CHESTS.entries()) await ask(`!chest add 상자${i + 1} ${c.x} ${c.y} ${c.z}`, ['정했어요'])
  await ask('!dig chest 상자1 상자2 상자3', ['보급 상자'])

  { // a pickaxe out of the second chest; worn, there's a new one in the first: that's taken, and the worn one goes back into the second, by then called something else
    empty(); second.box[5] = item('diamond_pickaxe'); let n = m.logs.length; await dig(); await backAtWork(n)
    check('the pickaxe taken out of the second chest', tools(inv) === 'new' && !tools(second.box), where())
    rename('상자2', '바꾼이름'); first.box[3] = item('diamond_pickaxe')
    n = m.logs.length; wear(); await backAtWork(n)
    check('worn: back into that chest, though the new one came out of the first', tools(inv) === 'new' && tools(second.box) === 'worn' && !tools(first.box) && !tools(third.box), where())
    n = m.logs.length; wear(); third.box[4] = item('diamond_pickaxe'); await backAtWork(n)
    check('… and the next worn one into the first, where that one came from', tools(inv) === 'new' && tools(first.box) === 'worn' && tools(second.box) === 'worn', where())
  }
  { // one we were given (no chest known): where there are others of its kind, not simply into the first
    empty(); second.box[5] = item('diamond_pickaxe'); global.__botData.toolHomes = {}
    const n = m.logs.length; wear(); await backAtWork(n)
    check('a worn one that came from no chest: in with the others of its kind', tools(inv) === 'new' && tools(second.box) === 'worn' && !tools(first.box), where())
  }
  { // … and a chest called after it comes before that
    empty(); first.box[3] = item('diamond_pickaxe'); global.__botData.toolHomes = {}
    rename('상자3', '보급_다이아몬드_곡괭이'); const n = m.logs.length; wear(); await backAtWork(n)
    check('… into the chest called 다이아몬드 곡괭이, if there is one', tools(inv) === 'new' && tools(third.box) === 'worn' && !tools(first.box), where())
  }
  { // its own chest full: kept, and the work goes on
    empty(); first.box[3] = item('diamond_pickaxe'); third.box.fill(item('dirt', 64)); global.__botData.toolHomes = {}
    const n = m.logs.length; wear(); await backAtWork(n); inv = inv.map(it => (it.extra?.nbt ? item('diamond_pickaxe', 1, 1530) : it)); send(); await m.wait(1500)
    check('its chest full: kept in the bag (2% left), nothing into another chest, and on with the work', /worn/.test(tools(inv)) && /new/.test(tools(inv)) && !tools(first.box) && !tools(second.box) && global.__botData.dig.active && !m.logs.slice(n).some(l => l.includes('멈추고')), where())
  }
  const failed = done()
  m.cleanup(); process.exit(failed ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
