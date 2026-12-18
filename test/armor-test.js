// Putting on armor by itself, against a fake server that moves items between the inventory and the armor slots
// the way the real one does (item_stack_request place / swap → item_stack_response ok).
// Run: node test/armor-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18098 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { iron_helmet: 601, diamond_helmet: 602, iron_chestplate: 603, diamond_chestplate: 604, leather_boots: 605, golden_boots: 606 }
let stackId = 100
const nbt = value => ({ has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value } }, can_place_on: [], can_destroy: [] })
const ench = list => ({ type: 'list', value: { type: 'compound', value: list.map(([id, lvl]) => ({ id: { type: 'short', value: id }, lvl: { type: 'short', value: lvl } })) } })
// an armor piece: { damage, ench: [[id, lvl]] }
const item = (name, { damage, enchants } = {}) => ({
  network_id: IDS[name], count: 1, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0,
  extra: damage || enchants ? nbt({ ...(damage ? { Damage: { type: 'int', value: damage } } : {}), ...(enchants ? { ench: ench(enchants) } : {}) }) : { has_nbt: false, can_place_on: [], can_destroy: [] }
})
let inv = Array(36).fill(EMPTY); let armor = Array(4).fill(EMPTY)
const send = () => {
  m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
  m.client.emit('inventory_content', { window_id: 'armor', input: armor })
}
let requests = []
let uses = 0
// like the real server: holding armor and "using" it puts it on (swapping with what's worn there)
const slotOf = n => [/_helmet$/, /_chestplate$/, /_leggings$/, /_boots$/].findIndex(re => re.test(n))
m.hooks.push((name, p) => {
  if (name !== 'inventory_transaction' || p.transaction.transaction_type !== 'item_use' || p.transaction.transaction_data.action_type !== 'click_air') return
  const i = p.transaction.transaction_data.hotbar_slot; const n = nameOf(inv[i]); const k = n ? slotOf(n) : -1
  if (k < 0) return
  uses++; requests.push({ actions: [{ type_id: armor[k].network_id ? 'swap' : 'place' }] })
  const old = armor[k]; armor[k] = inv[i]; inv[i] = old.network_id ? old : EMPTY
  setTimeout(send, 50)
})
m.hooks.push((name, p) => {
  if (name !== 'item_stack_request') return
  for (const r of p.requests) {
    requests.push(r)
    const a = r.actions[0]
    const from = a.source.slot; const to = a.destination.slot
    if (a.source.slot_type.container_id === 'armor' || a.destination.slot_type.container_id !== 'armor') continue
    const old = armor[to]; armor[to] = inv[from]; inv[from] = a.type_id === 'swap' ? old : EMPTY
    setTimeout(() => { m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [] }] }); send() }, 50)
  }
})
const said = n => m.chats().slice(n).join(' | ')
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it.network_id)?.[0] || null

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  send(); await m.wait(300)

  { // an iron helmet in the backpack, nothing worn: puts it on
    let n = m.chats().length
    inv[12] = item('iron_helmet'); send()
    await m.waitFor(() => armor[0].network_id, 5000); await m.wait(300)
    check('iron helmet given, head empty: puts it on (place)', nameOf(armor[0]) === 'iron_helmet' && requests.at(-1)?.actions[0].type_id === 'place' && said(n).includes('철 투구') && /입었어요/.test(said(n)), said(n))
    // a diamond one: swaps, the iron one goes back to the inventory
    n = m.chats().length
    inv[3] = item('diamond_helmet'); send()
    await m.waitFor(() => nameOf(armor[0]) === 'diamond_helmet', 5000)
    check('diamond helmet given: swaps it in, the iron one goes back', nameOf(armor[0]) === 'diamond_helmet' && nameOf(inv[3]) === 'iron_helmet' && requests.at(-1)?.actions[0].type_id === 'swap', said(n))
  }
  { // two iron chestplates, one with Protection III: picks the enchanted one
    inv[5] = item('iron_chestplate'); inv[6] = item('iron_chestplate', { enchants: [[0, 3]] }); send()
    await m.waitFor(() => armor[1].network_id, 5000); await m.wait(4000)
    const worn = armor[1]
    check('same material: the enchanted one goes on', nameOf(worn) === 'iron_chestplate' && worn.extra?.has_nbt === true, JSON.stringify(worn.extra?.has_nbt))
  }
  { // a nearly broken diamond chestplate (528 max, 520 damage): not worth swapping for the full iron one
    const k = requests.length
    inv[7] = item('diamond_chestplate', { damage: 520 }); send()
    await m.wait(4000)
    check('nearly broken diamond: keeps the iron one', nameOf(armor[1]) === 'iron_chestplate' && requests.length === k, `requests ${requests.length - k}`)
  }
  { // golden boots with the curse of binding: never put on, even with nothing on the feet
    const k = requests.length
    inv[8] = item('golden_boots', { enchants: [[27, 1]] }); send()
    await m.wait(4000)
    check('curse of binding: never put on', !armor[3].network_id && requests.length === k)
    // plain leather boots: those go on
    inv[9] = item('leather_boots'); send()
    await m.waitFor(() => armor[3].network_id, 5000)
    check('… plain leather boots do', nameOf(armor[3]) === 'leather_boots')
  }
  { // !armor off: a better piece isn't put on; !armor shows what we wear
    const ask = async cmd => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats()[n], 2000)) || '' }
    check('!armor off', (await ask('!armor off')).includes('입지 않을게요'))
    const k = requests.length
    inv[10] = item('diamond_chestplate'); send()
    await m.wait(4000)
    check('!armor off: a better piece stays in the inventory', requests.length === k && nameOf(armor[1]) === 'iron_chestplate')
    const r = await ask('!armor')
    check('!armor: lists what we wear', r.includes('꺼짐') && /머리: 다이아몬드 투구/.test(r) && r.includes('보호 3'), r)
    await ask('!armor on')
    await m.waitFor(() => nameOf(armor[1]) === 'diamond_chestplate', 6000)
    check('!armor on: then puts the better one on', nameOf(armor[1]) === 'diamond_chestplate')
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
