// 몹 한도 세기 (spawncap.js + api/map): which mobs count toward the cap, which of those never despawn (persistent) and
// which can, the y of each, and every mob's unique id for the manager to add up. Run: node test/spawncap-test.js
const fs = require('fs'); const path = require('path')
const SpawnCap = require('../spawncap')
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18131, config: { spawnSettleMs: 400 } })
const { check, done } = tester(m.print)
const map = async r => (await fetch(`http://127.0.0.1:18131/api/map?r=${r}&t=0`)).json()
const mob = (id, type, pos, metadata = []) => m.client.emit('add_entity', { runtime_id: BigInt(id), unique_id: BigInt(-id), entity_type: 'minecraft:' + type, position: pos, metadata })
const hand = (id, nid) => m.client.emit('mob_equipment', { runtime_entity_id: BigInt(id), item: { network_id: nid }, slot: 0, selected_slot: 0, window_id: 'inventory' })
const byId = (d, id) => d.mobs.find(x => x.u === String(-id))

;(async () => {
  // ---- the rules on their own ----
  const c = o => SpawnCap.classify(o)
  check('classify: a name tag → never despawns, still fills the cap', c({ type: 'cow', named: true }).persistent === true && c({ type: 'cow', named: true }).why === '이름표' && c({ type: 'cow', named: true }).capped === true)
  check('classify: a villager → never despawns, outside the cap', c({ type: 'minecraft:villager_v2' }).persistent === true && c({ type: 'villager_v2' }).capped === false)
  check('classify: seen appearing by a player → never despawns', c({ type: 'zombie', appeared: 'near' }).persistent === true)
  check('classify: an item picked up → never despawns', c({ type: 'zombie', appeared: 'pickup:iron_sword', pickedLabel: '철 검' }).why === '아이템 주움: 철 검')
  check('classify: a spawner mob / nothing to say → can despawn', c({ type: 'zombie', appeared: 'spawner' }).persistent === false && c({ type: 'zombie_pigman' }).persistent === false)
  check('appeared: not while settling in', SpawnCap.appeared({ type: 'zombie', d: 5, settled: false }) === undefined)
  check('appeared: close and settled → near', SpawnCap.appeared({ type: 'zombie', d: 5, settled: true }) === 'near')
  check('appeared: 24 blocks or more → nothing', SpawnCap.appeared({ type: 'zombie', d: 30, settled: true }) === undefined)
  check('appeared: a phantom spawns over a player', SpawnCap.appeared({ type: 'phantom', d: 10, settled: true }) === undefined)
  check('appeared: by a spawner', SpawnCap.appeared({ type: 'zombie', d: 5, settled: true, spawnerNear: true }) === 'spawner')
  const t0 = 1e6; const g = {}
  check('pickedUp: gear that comes with the mob → no', !SpawnCap.pickedUp({ type: 'zombie', gear: g, slot: 'h', id: 5, seenAt: t0, now: t0 + 500 }))
  check('pickedUp: the same item again later → no', !SpawnCap.pickedUp({ type: 'zombie', gear: g, slot: 'h', id: 5, seenAt: t0, now: t0 + 9000 }))
  check('pickedUp: another item later → yes', SpawnCap.pickedUp({ type: 'zombie', gear: g, slot: 'h', id: 7, seenAt: t0, now: t0 + 9000 }))
  check('pickedUp: empty hands later → no', !SpawnCap.pickedUp({ type: 'zombie', gear: g, slot: 'h', id: 0, seenAt: t0, now: t0 + 9500 }))
  check('pickedUp: a witch\'s potions → no', !SpawnCap.pickedUp({ type: 'witch', gear: {}, slot: 'h', id: 7, seenAt: t0, now: t0 + 9000 }))
  const odd = (t, it, w) => SpawnCap.oddGear(t, it, w)
  check('oddGear: what a kind spawns with → no', !odd('zombie', 'iron_sword', 'hand') && !odd('skeleton', 'bow', 'hand') && !odd('zombie_pigman', 'golden_sword', 'hand') && !odd('drowned', 'nautilus_shell', 'hand') && !odd('zombie', 'iron_helmet', 'helmet') && !odd('pillager', 'white_banner', 'helmet') && !odd('zombie', 'carved_pumpkin', 'helmet'))
  check('oddGear: what it never spawns with → yes', odd('zombie', 'diamond_sword', 'hand') && odd('zombie', 'rotten_flesh', 'hand') && odd('skeleton', 'netherite_helmet', 'helmet') && odd('pillager', 'iron_helmet', 'helmet') && odd('cow', 'wheat', 'hand'))
  check('oddGear: new gear kinds — spears for sword holders, copper armour', !odd('zombie_pigman', 'golden_spear', 'hand') && !odd('zombie', 'iron_spear', 'hand') && !odd('zombie', 'copper_helmet', 'helmet') && odd('skeleton', 'iron_spear', 'hand'))
  check('spawnsWith: a remembered golden spear on a zombified piglin is forgotten, rotten flesh isn\'t', SpawnCap.spawnsWith('zombie_pigman', 'golden_spear') && !SpawnCap.spawnsWith('zombie', 'rotten_flesh'))
  check('oddGear: witches, villagers, items we can\'t name, a horse\'s armour → not counted', !odd('witch', 'potion', 'hand') && !odd('villager_v2', 'emerald', 'hand') && !odd('zombie', '#7', 'hand') && !odd('horse', 'iron_horse_armor', 'body'))
  const sum = SpawnCap.addUp([{ gone: ['1', '2', '3'], kept: ['4'], outside: ['9'] }, { gone: ['2', '4', '5'], kept: ['3'], outside: ['9'] }])
  check('addUp: each mob once, "never despawns" wins, total = both', sum.gone === 3 && sum.kept === 2 && sum.total === 5 && sum.outside === 1, JSON.stringify(sum))
  check('capped: kinds with spawn rules count, villagers / golems / zombie villagers don\'t', SpawnCap.capped('minecraft:cow') && SpawnCap.capped('zombie') && SpawnCap.capped('zombie_pigman') && !SpawnCap.capped('villager_v2') && !SpawnCap.capped('iron_golem') && !SpawnCap.capped('zombie_villager_v2'))
  check('ticking: a chunk whose centre is within 6 chunks (96 blocks) of a player', SpawnCap.ticking({ x: 85, z: 0 }, [{ x: 0, z: 0 }]) && !SpawnCap.ticking({ x: 100, z: 0 }, [{ x: 0, z: 0 }]))
  check('ticking: any player will do; another simulation distance', SpawnCap.ticking({ x: 100, z: 0 }, [{ x: 0, z: 0 }, { x: 90, z: 0 }]) && SpawnCap.ticking({ x: 100, z: 0 }, [{ x: 0, z: 0 }], 8))
  let kept = {}; for (let i = 0; i < 5010; i++) kept = SpawnCap.keep(kept, 'u' + i, 'near')
  check('keep: at most 5000, the newest kept', Object.keys(kept).length === 5000 && kept.u5009 === 'near' && !kept.u0)

  // ---- a bot ----
  await m.spawn() // feet at (0.5, 64, 0.5)
  await m.sendTerrain(-3, -3, 2, 2, (x, z) => [{ y: 63, name: 'grass_block' }, ...(x === 6 && z === 6 ? [{ y: 64, name: 'mob_spawner' }] : [])])
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  mob(801, 'zombie', { x: 3.5, y: 64, z: 0.5 }) // (sent with everything else as we arrive: not "appeared")
  await m.wait(600) // settled
  mob(802, 'zombie', { x: 40.5, y: 64, z: 0.5 }) // far
  mob(803, 'skeleton', { x: -5.5, y: 64, z: 2.5 }) // right by us: an egg, a command...
  mob(804, 'cow', { x: -30.5, y: 70, z: 0.5 }, [{ key: 'nametag', value: '음메' }])
  mob(805, 'villager_v2', { x: -35.5, y: 64, z: 0.5 })
  mob(806, 'phantom', { x: 0.5, y: 80, z: 0.5 })
  mob(807, 'zombie', { x: 6.5, y: 65, z: 5.5 }) // by the spawner
  mob(808, 'arrow', { x: 1.5, y: 64, z: 1.5 }) // not a mob: not counted
  mob(809, 'creeper', { x: 130.5, y: 64, z: 0.5 }) // sent to us, but past the simulation distance (6 chunks): not ticking
  mob(810, 'zombie', { x: 35.5, y: 64, z: 10.5 }); hand(810, 7) // spawned with a sword: can despawn
  mob(811, 'husk', { x: -35.5, y: 64, z: 10.5 }) // picks something up later
  mob(812, 'witch', { x: 35.5, y: 64, z: -10.5 }) // drinks potions later
  m.botState().items.set(50, 'diamond_sword'); m.botState().items.set(51, 'iron_helmet'); m.botState().items.set(52, 'netherite_helmet')
  const armor = (id, helmet) => m.client.emit('mob_armor_equipment', { runtime_entity_id: BigInt(id), helmet: { network_id: helmet }, chestplate: { network_id: 0 }, leggings: { network_id: 0 }, boots: { network_id: 0 }, body: { network_id: 0 } })
  mob(813, 'zombie', { x: 30.5, y: 64, z: 30.5 }); hand(813, 50) // a diamond sword as we first see it: picked up before we came
  mob(814, 'zombie', { x: -30.5, y: 64, z: 30.5 }); armor(814, 51) // an iron helmet: zombies spawn with those
  mob(815, 'skeleton', { x: -30.5, y: 64, z: -30.5 }); armor(815, 52) // netherite: never at spawn
  await m.wait(200)

  const d = await map(64)
  check('801 there before we settled: can despawn', byId(d, 801)?.keep === false, JSON.stringify(byId(d, 801)))
  check('802 far: can despawn', byId(d, 802)?.keep === false, JSON.stringify(byId(d, 802)))
  check('803 appeared by us: never despawns', byId(d, 803)?.keep === true && /24블록 안/.test(byId(d, 803)?.why || ''), JSON.stringify(byId(d, 803)))
  check('804 name tag: never despawns, its y', byId(d, 804)?.keep === true && byId(d, 804)?.why === '이름표' && byId(d, 804)?.y === 70, JSON.stringify(byId(d, 804)))
  check('805 villager: never despawns, outside the cap', byId(d, 805)?.keep === true && byId(d, 805)?.cap === false, JSON.stringify(byId(d, 805)))
  check('806 phantom over us: can despawn', byId(d, 806)?.keep === false, JSON.stringify(byId(d, 806)))
  check('807 by a spawner: a spawner mob, can despawn', byId(d, 807)?.keep === false && byId(d, 807)?.why === '스포너 몹', JSON.stringify(byId(d, 807)))
  check('810 a sword as it came: can despawn', byId(d, 810)?.keep === false, JSON.stringify(byId(d, 810)))
  check('813 a diamond sword when first seen: never despawns (picked up before we came)', byId(d, 813)?.keep === true && /아이템 주움/.test(byId(d, 813)?.why || ''), JSON.stringify(byId(d, 813)))
  check('814 an iron helmet: what zombies spawn with, can despawn', byId(d, 814)?.keep === false, JSON.stringify(byId(d, 814)))
  check('815 a netherite helmet on a skeleton: never despawns', byId(d, 815)?.keep === true, JSON.stringify(byId(d, 815)))
  check('api/map: spawn ids — can despawn / never / outside the cap (no arrow, not the far creeper)', d.spawn && d.spawn.gone.join() === '-801,-802,-806,-807,-810,-811,-812,-814' && d.spawn.kept.join() === '-803,-804,-813,-815' && d.spawn.outside.join() === '-805', JSON.stringify(d.spawn))
  const far = (await map(160)).mobs.find(x => x.u === '-809')
  check('809 past the simulation distance: on the map, not ticking', far?.tick === false && byId(d, 802)?.tick === true, JSON.stringify(far))
  const small = await map(16)
  check('api/map: the counts are of every mob we see, not just the radius', small.spawn.gone.length + small.spawn.kept.length + small.spawn.outside.length === 13 && !small.mobs.some(x => x.u === '-802'))

  // later: a name tag on 802, the husk picks an item up, the witch drinks
  m.client.emit('set_entity_data', { runtime_entity_id: 802n, metadata: [{ key: 'nametag', value: '좀비' }], tick: 0n })
  await m.wait(3200)
  hand(811, 9); hand(812, 9)
  m.client.emit('mob_armor_equipment', { runtime_entity_id: 802n, helmet: { network_id: 0 }, chestplate: { network_id: 0 }, leggings: { network_id: 0 }, boots: { network_id: 0 }, body: { network_id: 0 } })
  await m.wait(100)
  const d2 = await map(64)
  check('a name tag later: never despawns', byId(d2, 802)?.keep === true)
  check('the husk picked something up: never despawns', byId(d2, 811)?.keep === true && /^아이템 주움/.test(byId(d2, 811)?.why || ''), JSON.stringify(byId(d2, 811)))
  check('the witch\'s potion: can still despawn', byId(d2, 812)?.keep === false)

  // remembered: what we saw happen stays after the bot meets the mob again (a reconnect)
  await m.wait(5300)
  const saved = JSON.parse(fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8'))
  check('data.json: mobs seen appearing / picking up kept', saved.spawnSeen?.['-803'] === 'near' && saved.spawnSeen?.['-807'] === 'spawner' && /^pickup:/.test(saved.spawnSeen?.['-811'] || ''), JSON.stringify(saved.spawnSeen))
  for (const id of [803n, 811n]) m.client.emit('remove_entity', { entity_id_self: -id })
  await m.wait(50)
  m.botState().settledAt = Date.now() // (as on joining again: everything arrives at once)
  mob(803, 'skeleton', { x: -5.5, y: 64, z: 2.5 }); mob(811, 'husk', { x: -35.5, y: 64, z: 10.5 })
  await m.wait(100)
  const d3 = await map(64)
  check('met again: still never despawns', byId(d3, 803)?.keep === true && byId(d3, 811)?.keep === true)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
