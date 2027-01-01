// Eating against a fake server that finishes eating like the real one (the item count drops, hunger goes up).
// Run: node test/eat-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18095 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const carrots = n => ({ network_id: 501, count: n, metadata: 0, has_stack_id: true, stack_id: 9, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const flesh = n => ({ ...carrots(n), network_id: 502, stack_id: 10 })
let hunger = 8; let count = 3; let eating = false; let maker = carrots
const setHunger = v => { hunger = v; m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: v, default: 20, modifiers: [] }], tick: 0n }) }
m.hooks.push((name, p) => {
  // any "use item" with the carrots in hand starts eating; the server finishes it 0.3s later
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && count > 0 && !eating) {
    eating = true
    setTimeout(() => {
      count--; eating = false
      m.client.emit('inventory_slot', { window_id: 'inventory', slot: 0, item: count ? maker(count) : EMPTY })
      setHunger(Math.min(20, hunger + 6))
    }, 300)
  }
})
const ask = async (cmd, words, ms = 15000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 501, name: 'minecraft:golden_carrot', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }, { runtime_id: 502, name: 'minecraft:rotten_flesh', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  m.client.emit('inventory_content', { window_id: 'inventory', input: [carrots(3), ...Array(35).fill(EMPTY)] })
  m.say('Eking The God', '!autoeat off'); await m.wait(200)
  setHunger(8)
  const r = await ask('!eat', ['번 먹었어요', '먹었어요', '먹기에 실패', '못 먹어요'])
  check('!eat once: keeps eating until hunger is full', hunger === 20 && count === 1 && r.startsWith('2번 먹었어요') && r.includes('20/20'), `${r} (hunger ${hunger}, carrots left ${count})`)
  // not enough food: eats it all, says so
  setHunger(2)
  const r2 = await ask('!eat', ['번 먹었어요', '먹었어요', '먹기에 실패', '못 먹어요'])
  check('runs out of food: eats what there is and says so', count === 0 && hunger === 8 && r2.includes('음식이 떨어졌어요'), `${r2} (hunger ${hunger})`)
  // only rotten flesh: left alone while hunger is fine-ish, eaten when nearly starving (hard: starving kills)
  maker = flesh; count = 2
  m.client.emit('inventory_content', { window_id: 'inventory', input: [flesh(2), ...Array(35).fill(EMPTY)] }); await m.wait(200)
  setHunger(6)
  const r3 = await ask('!eat', ['번 먹었어요', '먹었어요', '먹기에 실패', '못 먹어요', '없어요'], 5000)
  check('only rotten flesh, hunger 6: not eaten', count === 2, `${r3} (flesh ${count})`)
  setHunger(3)
  await ask('!eat', ['번 먹었어요', '먹었어요', '먹기에 실패', '못 먹어요', '없어요'], 8000)
  check('… hunger 3: eats it rather than starve', count < 2 && hunger > 3, `flesh ${count}, hunger ${hunger}`)
  // the same in the backpack (live 2027-01-01: starved with 10 pieces there): into the hotbar first
  const backpack = () => m.client.emit('inventory_content', { window_id: 'inventory', input: [...Array(20).fill(EMPTY), flesh(2), ...Array(15).fill(EMPTY)] })
  count = 2; let moved = 0
  m.hooks.push((name, p) => {
    if (name !== 'item_stack_request') return
    for (const r of p.requests) {
      const { source: a, destination: b } = r.actions[0]; moved++
      const info = (side, count, item_stack_id) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot: side.slot, hotbar_slot: side.slot, count, item_stack_id, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [info(a, 0, 0), info(b, 2, 11)] }] }), 20)
    }
  })
  backpack(); await m.wait(200); setHunger(6); await ask('!eat', ['없어요'], 5000); await m.wait(1800)
  check('rotten flesh in the backpack, hunger 6: left there', moved === 0 && count === 2, `moved ${moved}, flesh ${count}`)
  setHunger(3); await ask('!eat', ['단축바로 옮겼어요', '없어요'], 5000); await m.waitFor(() => count < 2, 6000); await m.wait(600)
  check('… hunger 3: into the hotbar and eaten', moved === 1 && count < 2 && hunger > 3, `moved ${moved}, flesh ${count}, hunger ${hunger}`)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
