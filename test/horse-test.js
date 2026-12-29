// A tamed horse's speed and jump (add_entity / update_attributes) on api/map and api/entities3d. Run: node test/horse-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18312 })
const { check, done } = tester(m.print)
const api = async p => (await fetch(`http://127.0.0.1:18312/api/${p}`)).json()
const find = (d, u) => (d.mobs || []).find(x => x.u === u)

;(async () => {
  await m.spawn()
  await m.sendTerrain(-1, -1, 0, 0, () => [{ y: 63, name: 'grass_block' }])
  const attrs = (move, jump) => [{ name: 'minecraft:health', min: 0, value: 22, max: 22 }, { name: 'minecraft:movement', min: 0, value: move, max: 1 }, { name: 'minecraft:horse.jump_strength', min: 0, value: jump, max: 2 }]
  m.client.emit('add_entity', { runtime_id: 950n, unique_id: -950n, entity_type: 'minecraft:horse', position: { x: 3.5, y: 64, z: 0.5 }, attributes: attrs(0.3375, 1.0), metadata: [{ key: 'flags', type: 'long', value: { tamed: true } }] })
  m.client.emit('add_entity', { runtime_id: 951n, unique_id: -951n, entity_type: 'minecraft:cow', position: { x: -3.5, y: 64, z: 0.5 }, attributes: [{ name: 'minecraft:movement', min: 0, value: 0.25, max: 1 }], metadata: [] })
  m.client.emit('add_entity', { runtime_id: 952n, unique_id: -952n, entity_type: 'minecraft:donkey', position: { x: 5.5, y: 64, z: 0.5 }, metadata: [{ key: 'flags', type: 'long', value: { tamed: true } }] }) // (no attributes sent)
  m.client.emit('add_entity', { runtime_id: 953n, unique_id: -953n, entity_type: 'minecraft:horse', position: { x: 7.5, y: 64, z: 0.5 }, attributes: attrs(0.2, 0.7), metadata: [{ key: 'flags', type: 'long', value: { tamed: false } }] })
  await m.wait(200)

  let d = await api('map?r=16&t=0')
  const h = find(d, '-950')?.horse
  check('horse: speed in blocks a second', h && Math.abs(h.speed - 14.23) < 0.05, JSON.stringify(h))
  check('horse: jump height in blocks', h && Math.abs(h.jump - 5.29) < 0.05, JSON.stringify(h))
  check('horse: health', h && h.hp === 22 && h.maxHp === 22, JSON.stringify(h))
  check('no name tag: no name sent', !find(d, '-950').nametag && !find(d, '-950').named)
  m.client.emit('set_entity_data', { runtime_entity_id: 951n, metadata: [{ key: 'nametag', type: 'string', value: '§a얼룩이' }], properties: { ints: [], floats: [] }, tick: 0n })
  await m.wait(100)
  const cow = find(await api('entities3d?r=16'), '-951')
  check('name tag: its name (no colour codes) for the 3D view', cow?.nametag === '얼룩이' && cow.named, JSON.stringify(cow))
  check('cow: no horse numbers', find(d, '-951') && !find(d, '-951').horse)
  check('donkey without attributes: no numbers', find(d, '-952') && !find(d, '-952').horse)
  check('wild horse: no numbers', find(d, '-953') && !find(d, '-953').horse)
  m.client.emit('set_entity_data', { runtime_entity_id: 953n, metadata: [{ key: 'flags', type: 'long', value: { tamed: true } }], properties: { ints: [], floats: [] }, tick: 0n })
  await m.wait(100)
  const h2 = find(await api('map?r=16&t=0'), '-953')?.horse
  check('… once tamed: its numbers', h2 && Math.abs(h2.speed - 8.43) < 0.05 && h2.hp === 22, JSON.stringify(h2))

  m.client.emit('update_attributes', { runtime_entity_id: 950n, attributes: [{ name: 'minecraft:health', min: 0, max: 22, current: 15, default: 22, modifiers: [] }, { name: 'minecraft:movement', min: 0, max: 1, current: 0.1125, default: 0.1125, modifiers: [] }], tick: 0n })
  await m.wait(100)
  d = await api('entities3d?r=16')
  const h3 = find(d, '-950')?.horse
  check('3D: updated speed and health', h3 && Math.abs(h3.speed - 4.74) < 0.05 && h3.hp === 15 && Math.abs(h3.jump - 5.29) < 0.05, JSON.stringify(h3))

  m.cleanup()
  process.exit(done() ? 1 : 0)
})()
