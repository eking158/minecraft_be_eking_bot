// !fish: cast at the water beside us, reel in when the hook says a fish is on it, cast again; the catch is counted.
// No rod, no water and a hook that lands on the ground are told. Run: node test/fish-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18311 })
const { check, done } = tester(m.print)

const ask = async (cmd, words, ms = 8000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const uses = () => m.sent.filter(p => p.name === 'inventory_transaction' && p.params.transaction.transaction_type === 'item_use' && p.params.transaction.transaction_data.action_type === 'click_air')
const item = (network_id, count = 1) => ({ network_id, count, metadata: 0, has_stack_id: true, stack_id: network_id, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const inventory = items => m.client.emit('inventory_content', { window_id: 'inventory', input: items.map(i => i || { network_id: 0 }), container: { container_id: 'inventory' }, storage_item: { network_id: 0 } })
let next = 700
const hook = async (pos, owner = -1n) => {
  const id = BigInt(next++)
  m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: 'minecraft:fishing_hook', position: pos, yaw: 0, metadata: [{ key: 'owner_eid', type: 'long', value: owner }] })
  await m.wait(100)
  return id
}
const event = (id, event_id) => m.client.emit('entity_event', { runtime_entity_id: id, event_id, data: 0 })

;(async () => {
  await m.spawn()
  // flat stone; a pond 3 to 7 blocks east of us, flush with the ground
  const pond = (x, z) => x >= 3 && x <= 7 && z >= -2 && z <= 2
  await m.sendTerrain(-1, -1, 0, 0, (x, z) => [{ y: 62, name: 'stone' }, { y: 63, name: pond(x, z) ? 'water' : 'stone' }])
  m.client.emit('item_registry', { itemstates: [['fishing_rod', 600], ['cod', 601]].map(([n, id]) => ({ runtime_id: id, name: `minecraft:${n}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.wait(200)

  check('no rod: told so', (await ask('!fish', ['낚싯대가 없어요'])).includes('낚싯대가 없어요'))
  inventory([item(600)])
  await m.wait(100)
  const hello = await ask('!fish', ['낚시를 시작해요'])
  check('!fish with a rod by the water: starts', hello.includes('낚시를 시작해요'), hello)
  const first = await m.waitFor(() => uses()[0], 8000)
  const look = global.__botState.me
  check('… casts with the rod, looking at the water to the east', first?.params.transaction.transaction_data.hotbar_slot === 0 && look.yaw < -60 && look.yaw > -120 && look.pitch > 0, `yaw ${look.yaw.toFixed(0)} pitch ${look.pitch.toFixed(0)}`)

  const h1 = await hook({ x: 5.5, y: 63.9, z: 0.5 })
  const other = await hook({ x: 5.5, y: 63.9, z: 1.5 }, -999n) // someone else's line
  event(other, 'fish_hook_hook')
  event(h1, 'fish_hook_bubble'); event(h1, 'fish_hook_tease')
  await m.wait(500)
  check('… bubbles and teasing, or another\'s bite: not reeled in', uses().length === 1, `${uses().length}`)
  event(h1, 'fish_hook_hook')
  check('… a bite on our hook: reeled in at once', !!(await m.waitFor(() => uses().length === 2, 1000)))
  inventory([item(600), item(601)]) // the catch arrives
  m.client.emit('remove_entity', { entity_id_self: -h1 })
  const third = await m.waitFor(() => uses().length === 3, 8000)
  check('… and cast again', !!third)
  const status = await ask('!fish status', ['낚시:'])
  check('… the catch is counted', status.includes('하는 중') && status.includes('낚은 것 1개'), status)

  // a hook that stays on the ground: reeled in, another spot, and in the end it gives up saying why
  await m.chatAll()
  for (let i = 0; i < 6; i++) {
    const n = uses().length
    await hook({ x: 1.5, y: 64.1, z: 0.5 })
    if (!(await m.waitFor(() => uses().length > n, 8000))) break // reeled in
    if (!(await m.waitFor(() => uses().length > n + 1, 8000))) break // cast again
  }
  const gave = await m.waitFor(() => m.chats().find(c => c.includes('찌가 물에 안 닿아요')), 8000)
  check('a hook that never reaches water: given up, with the reason and the catch', !!gave && gave.includes('낚은 것 1개'), gave || m.chats().slice(-3).join(' | '))
  const after = uses().length
  await m.wait(2500)
  check('… no more casting', uses().length === after)

  // !stop ends it
  await ask('!fish', ['낚시를 시작해요'])
  await m.waitFor(() => uses().length > after, 8000)
  await ask('!stop', ['멈', '그만', '중지'])
  const stopped = uses().length
  await m.wait(3000)
  check('!stop: no more casting', uses().length === stopped && (await ask('!fish stop', ['낚시 중이 아니에요'])).includes('아니에요'))

  // standing in the water: the current would carry us off
  m.put(0, 64, 0, 'water')
  await m.wait(200)
  const swim = await ask('!fish', ['물속에서는'])
  check('in the water: told so', swim.includes('물속에서는'), swim)
  m.put(0, 64, 0, 'air')

  // no water in sight
  m.put(3, 63, 0, 'stone')
  for (let x = 3; x <= 7; x++) for (let z = -2; z <= 2; z++) m.put(x, 63, z, 'stone')
  await m.wait(200)
  const dry = await ask('!fish', ['물이 안 보여요'])
  check('no water near: told so', dry.includes('물이 안 보여요'), dry)

  m.cleanup()
  process.exit(done() ? 1 : 0)
})()
