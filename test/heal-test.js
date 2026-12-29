// Healing against a fake server: withered → drinks milk (the bucket comes back empty, the effect goes); health 10 or
// less → eats a golden apple whatever its hunger (not while regeneration is still going). Run: node test/heal-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18131 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { milk_bucket: 601, golden_apple: 602, bucket: 603, cooked_beef: 604 }
let stackId = 700
const item = (name, count = 1) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
let health = 20; let using = false
const used = []
const setHealth = v => { health = v; m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:health', min: 0, max: 20, current: v, default: 20, modifiers: [] }], tick: 0n }) }
const effect = (id, ev = 'add', secs = 30) => m.client.emit('mob_effect', { runtime_entity_id: 1n, event_id: ev, effect_id: id, amplifier: 1, particles: true, duration: secs * 20, tick: 0n })
m.hooks.push((name, p) => {
  // using what's in the hotbar slot: milk → empty bucket and every effect gone; golden apple → one less, +4 health, regeneration
  if (name !== 'inventory_transaction' || p.transaction.transaction_type !== 'item_use' || using) return
  const slot = p.transaction.transaction_data.hotbar_slot; const what = nameOf(inv[slot])
  if (!['milk_bucket', 'golden_apple'].includes(what)) return
  using = true; used.push(what)
  setTimeout(() => {
    using = false
    if (what === 'milk_bucket') { inv[slot] = item('bucket'); for (const id of [19, 20, 10]) effect(id, 'remove') } else { inv[slot] = inv[slot].count > 1 ? { ...inv[slot], count: inv[slot].count - 1 } : EMPTY; setHealth(Math.min(20, health + 4)); effect(10, 'add', 5) }
    m.client.emit('inventory_slot', { window_id: 'inventory', slot, item: inv[slot] })
  }, 300)
})

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:player.hunger', min: 0, max: 20, current: 20, default: 20, modifiers: [] }], tick: 0n })
  inv[0] = item('milk_bucket'); inv[1] = item('golden_apple', 6); inv[2] = item('cooked_beef', 10); send(); setHealth(20); await m.wait(300)

  { // withered: drinks the milk (full hunger, doesn't matter), the effect goes
    effect(20)
    await m.waitFor(() => used.includes('milk_bucket'), 3000); await m.wait(600)
    check('withered: drinks milk', used.includes('milk_bucket') && nameOf(inv[0]) === 'bucket' && m.logs.some(l => l.includes('시듦에 걸렸어요')), used.join(','))
    check('… the wither effect is gone', !m.botState().me.effects?.has(20))
  }
  { // health 8, full hunger: a golden apple; back to 12 with regeneration going: no second one yet
    setHealth(8)
    await m.waitFor(() => used.includes('golden_apple'), 3000); await m.wait(800)
    check('health 8 (full hunger): eats a golden apple', used.filter(u => u === 'golden_apple').length === 1 && health === 12 && inv[1].count === 5, `${used.join(',')}, health ${health}`)
    setHealth(9); await m.wait(1500)
    check('… regeneration still going: no second apple', used.filter(u => u === 'golden_apple').length === 1, used.join(','))
    effect(10, 'remove'); await m.waitFor(() => used.filter(u => u === 'golden_apple').length === 2, 3000)
    check('… regeneration over, still low: another one', used.filter(u => u === 'golden_apple').length === 2, used.join(','))
  }
  { // withered AND health 5 (live: the wither kept putting the effect back, milk over and over, never an apple, dead):
    // the apple first
    await m.wait(800); inv[0] = item('milk_bucket'); send(); effect(10, 'remove'); await m.wait(300) // (after the last apple's regeneration came in)
    const n = used.length
    setHealth(5); await m.wait(50); effect(20)
    await m.waitFor(() => used.length > n, 3000); await m.wait(200)
    check('withered at health 5: golden apple first, not milk', used[n] === 'golden_apple', used.slice(n).join(','))
    effect(20, 'remove'); effect(10, 'remove'); setHealth(20); await m.wait(1500)
  }
  { // live: regeneration said to be on, but still losing 1 a second at 6 or under → another apple anyway
    await m.wait(1500); const n = used.length
    effect(10, 'add', 30); setHealth(7); await m.wait(400); setHealth(6); await m.wait(400); setHealth(5)
    await m.waitFor(() => used.length > n, 3000); await m.wait(400)
    check('regeneration on but still falling at 5: an apple anyway', used[n] === 'golden_apple', used.slice(n).join(','))
    effect(10, 'remove'); setHealth(20); await m.wait(1500)
  }
  { // withered with an apple's regeneration going at 16: the milk is kept (it outheals the effect); at 11 it's drunk
    inv[0] = item('milk_bucket'); send(); await m.wait(300); const n = used.length
    effect(10, 'add', 30); setHealth(16); await m.wait(50); effect(20); await m.wait(1500)
    check('withered, regenerating at 16: milk kept for later', used.length === n, used.slice(n).join(','))
    setHealth(11); await m.waitFor(() => used.length > n, 3000); await m.wait(400)
    check('… down to 11: milk', used[n] === 'milk_bucket', used.slice(n).join(','))
    effect(20, 'remove'); effect(10, 'remove'); setHealth(20); await m.wait(1500)
  }
  { // live: after a rejoin no wither-effect packet; a wither about and 1 a second going → milk
    inv[0] = item('milk_bucket'); send(); await m.wait(300)
    const n = used.length; m.botState().boss = { id: 'w' }
    for (const h of [19, 18, 17, 16]) { setHealth(h); await m.wait(300) }
    await m.waitFor(() => used.length > n, 3000); await m.wait(400)
    check('a wither about, 1 a second with no effect packet: milk', used[n] === 'milk_bucket', used.slice(n).join(','))
    m.botState().boss = null; setHealth(20); await m.wait(1500)
  }
  { // live: withered, the milk in the backpack while another item move is going (the pickaxe, digging): the apple rule
    // still gets its turn at 10 or less (it answered "moving the milk" over and over: 20 → 2, nothing eaten)
    inv[0] = EMPTY; inv[20] = item('milk_bucket'); send(); await m.wait(300)
    const n = used.length; const st = m.botState(); st.weaponMove = { at: Date.now() }
    effect(20); setHealth(9)
    await m.waitFor(() => used.length > n, 3000); await m.wait(300)
    check('withered, milk in the backpack, another move going: a golden apple anyway', used[n] === 'golden_apple', used.slice(n).join(','))
    st.weaponMove = null; effect(20, 'remove'); effect(10, 'remove'); inv[20] = EMPTY; send(); setHealth(20); await m.wait(1500)
  }
  { // withered at the sword with a wither below half: the milk right there (live 2026-12-27: half of all health lost in its
    // second half was the effect, most of it with milk in the bag, waiting to get 22 blocks off first); at 10 health,
    // one charge from dead: away first
    inv[0] = item('milk_bucket'); inv[1] = EMPTY; send(); await m.wait(300)
    let n = used.length; m.botState().boss = { id: 'w', ready: true, half: true, d: 4 }
    setHealth(18); effect(20)
    await m.waitFor(() => used.length > n, 1500); await m.wait(400)
    check('withered next to a wither below half, health 18: milk at once', used[n] === 'milk_bucket', used.slice(n).join(','))
    inv[0] = item('milk_bucket'); send(); await m.wait(300); n = used.length
    setHealth(10); effect(20); await m.wait(1500)
    check('… at 10 health: not there (away first)', used.length === n, used.slice(n).join(','))
    m.botState().boss = null; effect(20, 'remove'); inv[1] = item('golden_apple', 6); send(); setHealth(20); await m.wait(1500)
  }
  { // alone against one below half, 24 off: an apple's extra health on → none; the effect still there but the extra gone → another (live 2026-12-29)
    const abs = v => m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:absorption', min: 0, max: 16, current: v, default: 0, modifiers: [] }], tick: 0n })
    inv[1] = item('golden_apple', 6); send(); setHealth(20); effect(22, 'add', 120); abs(4); await m.wait(300); let n = used.length
    m.botState().boss = { id: 'w', ready: true, half: true, alone: true, d: 24, due: 99 }; await m.wait(1500)
    check('an apple\'s extra health on: no other apple', used.length === n, used.slice(n).join(','))
    abs(0); await m.waitFor(() => used.length > n, 3000); await m.wait(400)
    check('… the extra gone, its effect not: another', used[n] === 'golden_apple', used.slice(n).join(','))
    // withered at 11, 10 blocks off: the milk there when no charge is due for a while, else away first
    abs(4); effect(10, 'remove'); m.botState().boss = null; await m.wait(2000); inv[0] = item('milk_bucket'); send(); await m.wait(300); n = used.length
    m.botState().boss = { id: 'w', ready: true, half: true, alone: true, d: 10, due: 3 }; setHealth(11); effect(20); await m.wait(1200)
    check('withered at 11 by it, a charge due in 3 s: away first', used.length === n, used.slice(n).join(','))
    m.botState().boss.due = 99; await m.waitFor(() => used.length > n, 2000); await m.wait(400)
    check('… none due: the milk right there', used[n] === 'milk_bucket', used.slice(n).join(','))
    m.botState().boss = null; effect(20, 'remove'); effect(22, 'remove'); effect(10, 'remove'); setHealth(20); await m.wait(1500)
  }
  { // running from a creeper: no stopping to drink (live 2026-12-27: milk with it 2 blocks off, blown off a cliff) — at
    // health 5 or less it can't wait; away from it: drinks
    await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }]); await m.wait(300)
    inv[0] = item('milk_bucket'); send(); await m.wait(300)
    const n = used.length; const st = m.botState()
    m.client.emit('add_entity', { runtime_id: 950n, unique_id: -950n, entity_type: 'minecraft:creeper', position: { x: 4.5, y: 64, z: 0.5 }, metadata: [] })
    const ran = await m.waitFor(() => st.flee, 3000); effect(20); let early = false
    await m.waitFor(() => { if (st.flee && used.length > n) early = true; return !st.flee }, 8000)
    await m.waitFor(() => used.length > n, 4000); await m.wait(400)
    check('withered while running from a creeper: away first, then the milk', !!ran && !early && used[n] === 'milk_bucket', `ran ${!!ran}, early ${early}, ${used.slice(n).join(',')}`)
    m.client.emit('remove_entity', { entity_id_self: -950n }); effect(20, 'remove'); setHealth(20); await m.wait(800)
  }
  { // health fine, not withered: nothing used; poisoned at 16: no milk (only when low)
    const n = used.length
    setHealth(18); effect(19); await m.wait(1500)
    check('poisoned with health 18: no milk wasted (and the milk is gone anyway)', used.length === n, used.join(','))
  }
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
