// The web page's map (api/map): what's around the bot seen from above — blocks and heights, who and what is
// around, the way it walks, chests and places. Run: node test/map-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18115 })
const { check, done } = tester(m.print)
const map = async r => { const res = await fetch(`http://127.0.0.1:18115/api/map${r ? `?r=${r}` : ''}`); return { status: res.status, d: await res.json() } }
const cellAt = (d, x, z) => { const size = 2 * d.r + 1; const i = (z - d.center.z + d.r) * size + (x - d.center.x + d.r); return { name: d.cells[i] < 0 ? null : d.palette[d.cells[i]], h: d.heights[i] } }

;(async () => {
  let { status } = await map()
  check('before joining: 503', status === 503)
  await m.spawn() // feet at (0.5, 64, 0.5)
  // grass at y 63; a pond at x 5..7; a stone pillar 3 high at (-4, 0); chunks only around the middle (-1..0)
  await m.sendTerrain(-1, -1, 0, 0, (x, z) => [
    { y: 63, name: x >= 5 && x <= 7 ? 'water' : 'grass_block' },
    ...(x === -4 && z === 0 ? [{ y: 64, name: 'stone' }, { y: 65, name: 'stone' }, { y: 66, name: 'stone' }] : [])
  ])
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  m.client.emit('add_entity', { runtime_id: 901n, unique_id: -901n, entity_type: 'minecraft:zombie', position: { x: 14.5, y: 64, z: -13.5 }, metadata: [] }) // far: an unarmed bot walks away from one close by
  m.client.emit('add_entity', { runtime_id: 902n, unique_id: -902n, entity_type: 'minecraft:cow', position: { x: -2.5, y: 64, z: 4.5 }, metadata: [] })
  m.client.emit('add_entity', { runtime_id: 903n, unique_id: -903n, entity_type: 'minecraft:arrow', position: { x: 1.5, y: 64, z: 1.5 }, metadata: [] })
  m.client.emit('add_player', { runtime_id: 990n, username: 'Steve', position: { x: 2.5, y: 65.62, z: 2.5 } })
  // kinds of one mob: a cold pig (property, by the list the server sent first), a siamese cat, a horse with white dots,
  // a coral zombie nautilus, a red sheep
  const nbt = require('prismarine-nbt')
  const propList = (type, props) => ({ nbt: nbt.comp({ type: nbt.string(type), properties: nbt.list(nbt.comp(props.map(([name, en]) => ({ name: nbt.string(name), type: nbt.int(3), enum: nbt.list(nbt.string(en)) })))) }) })
  m.client.emit('sync_entity_property', propList('minecraft:pig', [['minecraft:climate_variant', ['temperate', 'warm', 'cold']], ['minecraft:sound_variant', ['default', 'big']]]))
  m.client.emit('sync_entity_property', propList('minecraft:zombie_nautilus', [['minecraft:variant', ['default', 'coral']]]))
  const mob = (id, type, extra) => m.client.emit('add_entity', { runtime_id: BigInt(id), unique_id: BigInt(-id), entity_type: 'minecraft:' + type, position: { x: -12.5, y: 64, z: 12.5 }, metadata: [], ...extra })
  mob(911, 'pig', { properties: { ints: [{ index: 0, value: 2 }, { index: 1, value: 1 }], floats: [] } })
  mob(912, 'cat', { metadata: [{ key: 'variant', value: 3 }] })
  mob(913, 'horse', { metadata: [{ key: 'variant', value: 3 }, { key: 'mark_variant', value: 3 }] })
  mob(914, 'zombie_nautilus', { properties: { ints: [{ index: 0, value: 1 }], floats: [] } })
  mob(915, 'sheep', { metadata: [{ key: 'color', value: 14 }] })
  mob(916, 'wolf', { metadata: [{ key: 'variant', value: 99 }] }) // (a number we don't know: just 늑대)
  mob(917, 'villager_v2', { metadata: [{ key: 'variant', value: 5 }, { key: 'mark_variant', value: 1 }] }) // (a desert librarian)
  mob(918, 'goat', { metadata: [{ key: 'variant', value: 1 }] }); mob(919, 'goat', { metadata: [{ key: 'variant', value: 0 }] })
  m.say('Eking The God', '!chest add 창고 -6 64 -6'); await m.wait(300)

  let { d } = await map(16)
  check('api/map: radius and centre', d.r === 16 && d.center.x === 0 && d.center.z === 0 && d.cells.length === 33 * 33, `r ${d.r} centre ${JSON.stringify(d.center)}`)
  check('… ground under us: grass one below our feet', cellAt(d, 0, 0).name === 'grass_block' && cellAt(d, 0, 0).h === -1, JSON.stringify(cellAt(d, 0, 0)))
  check('… the pond is water', cellAt(d, 6, 3).name === 'water', JSON.stringify(cellAt(d, 6, 3)))
  check('… the pillar\'s top is 2 above our feet', cellAt(d, -4, 0).name === 'stone' && cellAt(d, -4, 0).h === 2, JSON.stringify(cellAt(d, -4, 0)))
  check('… terrain we don\'t have is unknown', cellAt(d, 16, 0).name === null, JSON.stringify(cellAt(d, 16, 0)))
  { // t=0 (the page zoomed out: the ground comes from the world map): who and what is round, no blocks
    const res = await fetch('http://127.0.0.1:18115/api/map?r=16&t=0'); const e = await res.json()
    const big = await (await fetch('http://127.0.0.1:18115/api/map?r=160&t=0')).json(); const bigT = await (await fetch('http://127.0.0.1:18115/api/map?r=160')).json()
    check('api/map: up to 160 round without the blocks, 64 with them', big.r === 160 && bigT.r === 64, `${big.r} / ${bigT.r}`)
    check('api/map?t=0: no blocks (cells empty) but the mobs, players and us', res.status === 200 && e.cells.every(c => c === -1) && e.palette.length === 0 && e.mobs.length >= 1 && e.players.length === 1 && !!e.me, `cells ${e.cells.filter(c => c !== -1).length}, mobs ${e.mobs.length}`)
  }
  check('… zombie hostile, cow an animal', d.mobs.some(x => x.type === 'zombie' && x.kind === 'hostile') && d.mobs.some(x => x.type === 'cow' && x.kind === 'animal' && x.ko === '소'), JSON.stringify(d.mobs))
  const kindOf = id => d.mobs.find(x => x.u === String(-id))
  check('… kinds: cold pig (property), siamese cat, brown horse with white dots, coral zombie nautilus, red sheep',
    kindOf(911)?.ko === '한대 돼지' && kindOf(911).variant === 'cold' && kindOf(912)?.ko === '샴 고양이' && kindOf(912).variant === 'siamese' &&
    kindOf(913)?.ko === '갈색 말 (흰 점)' && kindOf(914)?.ko === '산호 좀비 앵무조개' && kindOf(915)?.ko === '빨간 양', JSON.stringify([911, 912, 913, 914, 915].map(kindOf)))
  check('… a villager: biome and job in the name, the biome for the face badge', kindOf(917)?.ko === '사막 사서 주민' && kindOf(917).biome === 'desert' && kindOf(917).variant === 'librarian', JSON.stringify(kindOf(917)))
  check('… a screaming goat by name, a normal one just 염소', kindOf(918)?.ko === '울부짖는 염소' && kindOf(919)?.ko === '염소', JSON.stringify([kindOf(918), kindOf(919)]))
  check('… an unknown kind number: the plain name, no kind', kindOf(916)?.ko === '늑대' && !('variant' in kindOf(916)) && kindOf(902)?.ko === '소' && !('variant' in kindOf(902)), JSON.stringify([kindOf(916), kindOf(902)]))
  check('… an arrow is no mob', !d.mobs.some(x => x.type === 'arrow'), JSON.stringify(d.mobs.map(x => x.type)))
  check('… the player', d.players.some(p => p.name === 'Steve' && p.x === 2.5), JSON.stringify(d.players))
  check('… the chest', d.chests.some(c => c.name === '창고' && c.x === -5.5), JSON.stringify(d.chests))
  check('… us', d.me.x === 0.5 && d.me.y === 64 && d.dimension === 'overworld', JSON.stringify(d.me))

  m.say('Eking The God', '!goto 12 64 0')
  await m.waitFor(() => m.botState().nav?.path?.length, 3000)
  ;({ d } = await map(16))
  check('walking: the goal and the way there', d.goto?.x === 12 && d.path.length > 3 && d.doing.includes('(12, 0) 로 이동 중'), `goto ${JSON.stringify(d.goto)} path ${d.path.length} doing ${d.doing}`)
  m.say('Eking The God', '!stop'); await m.wait(300)

  ;({ d } = await map(999))
  check('radius is capped at 64', d.r === 64 && d.cells.length === 129 * 129)
  const t0 = Date.now(); await map(64); const ms = Date.now() - t0
  check('… and quick enough to ask every 2s', ms < 500, `${ms}ms`)

  // a wither: its health goes with it (the page's bar, top left); other mobs carry none
  m.client.emit('add_entity', { runtime_id: 990n, unique_id: -990n, entity_type: 'minecraft:wither', position: { x: 10.5, y: 70, z: 10.5 }, metadata: [] })
  m.client.emit('update_attributes', { runtime_entity_id: 990n, attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 412.6, default: 600, modifiers: [] }], tick: 0n })
  await m.wait(200); ;({ d } = await map(32))
  const w = d.mobs.find(x => x.type === 'wither')
  check('a wither: its health in the map data', w?.hp === 413 && w.maxHp === 600 && !('hp' in (d.mobs.find(x => x.type === 'cow') || {})), JSON.stringify(w))

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
