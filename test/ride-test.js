// !ride <이름>: getting on things other than boats (minecart, horse, pig with a saddle...), against a fake server that
// links us to whatever we "interact" with and unlinks us on leave_vehicle. Run: node test/ride-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18100 })
const { check, done } = tester(m.print)
let riding = null; let leaves = 0
const interacted = []
const ents = new Map() // runtime id → unique id
let next = 950n
function addEnt (type, x, z, metadata = []) {
  const id = next++
  ents.set(String(id), -id)
  m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: `minecraft:${type}`, position: { x, y: 64, z }, metadata })
  return String(id)
}
m.hooks.push((name, p) => {
  const t = p.transaction
  if (name === 'inventory_transaction' && t.transaction_type === 'item_use_on_entity' && t.transaction_data.action_type === 'interact') {
    const id = String(t.transaction_data.entity_runtime_id)
    interacted.push(id)
    if (ents.has(id) && !riding) {
      riding = id
      m.client.emit('set_entity_link', { link: { ridden_entity_id: ents.get(id), rider_entity_id: -1n, type: 1, immediate: false, rider_initiated: true, angular_velocity: 0 } })
    }
  }
  if (name === 'interact' && p.action_id === 'leave_vehicle' && riding) {
    leaves++
    m.client.emit('set_entity_link', { link: { ridden_entity_id: ents.get(riding), rider_entity_id: -1n, type: 0, immediate: false, rider_initiated: true, angular_velocity: 0 } })
    riding = null
  }
})
const ask = async (cmd, words, ms = 15000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }

;(async () => {
  await m.spawn()
  await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }])
  await m.wait(300)

  { // a horse 8 blocks off: walks there and gets on
    const horse = addEnt('horse', 8.5, 0.5, [{ key: 'flags', type: 'long', value: { tamed: true, saddled: true } }])
    const r = await ask('!ride 말', ['말에 탔어요', '타지 못했어요', '없어요'])
    check('!ride 말: walks to the horse and gets on', r.includes('말에 탔어요') && riding === horse, r)
    // a few ticks riding: still sending inputs (the server would drop a silent client), no steering
    const n0 = m.sent.length; await m.wait(500)
    check('… keeps sending inputs while riding', m.sent.slice(n0).some(x => x.name === 'player_auth_input'))
    const r2 = await ask('!ride leave', ['내렸어요'])
    check('!ride leave: gets off', r2.includes('말에서 내렸어요') && leaves === 1 && !riding, r2)
  }
  { // a pig without a saddle: says so, doesn't try
    addEnt('pig', -4.5, 2.5)
    const k = interacted.length
    const r = await ask('!ride 돼지', ['안장', '탔어요', '없어요'])
    check('!ride 돼지 (no saddle): asks for a saddle', r.includes('안장') && interacted.length === k, r)
  }
  { // a minecart: by its Korean name
    const cart = addEnt('minecart', 2.5, -5.5)
    const r = await ask('!ride 마인카트', ['마인카트에 탔어요', '타지 못했어요', '없어요'])
    check('!ride 마인카트: gets in', r.includes('마인카트에 탔어요') && riding === cart, r)
    // asked to walk somewhere while sitting in it: gets out first
    m.say('Eking The God', '!goto 5 64 5')
    await m.waitFor(() => !riding, 5000)
    check('… a !goto gets it out first', !riding)
    m.say('Eking The God', '!stop'); await m.wait(300)
  }
  { // nothing like that around / not rideable
    const r = await ask('!ride 낙타', ['없어요', '탔어요'])
    check('!ride 낙타 with none around: says so', r.includes('낙타') && r.includes('없어요'), r)
    const r2 = await ask('!ride 좀비', ['탈 수 없어요', '탔어요'])
    check('!ride 좀비: not rideable, lists what is', r2.includes('탈 수 없어요') && r2.includes('마인카트'), r2)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
