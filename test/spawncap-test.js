// 자연 스폰 몹 세기 (spawncap.js + api/map): which mobs a bot counts as naturally spawned and which not, the y of each,
// and every mob's unique id for the manager to add up. Run: node test/spawncap-test.js
const fs = require('fs'); const path = require('path')
const SpawnCap = require('../spawncap')
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18131, config: { spawnSettleMs: 400 } })
const { check, done } = tester(m.print)
const map = async r => (await fetch(`http://127.0.0.1:18131/api/map?r=${r}&t=0`)).json()
const mob = (id, type, pos, metadata = []) => m.client.emit('add_entity', { runtime_id: BigInt(id), unique_id: BigInt(-id), entity_type: 'minecraft:' + type, position: pos, metadata })
const byId = (d, id) => d.mobs.find(x => x.u === String(-id))

;(async () => {
  // ---- the rules on their own ----
  check('classify: a name tag → not natural', SpawnCap.classify({ type: 'cow', named: true }).natural === false && SpawnCap.classify({ type: 'cow', named: true }).why === '이름표')
  check('classify: a villager → not natural', SpawnCap.classify({ type: 'minecraft:villager_v2' }).natural === false)
  check('classify: seen appearing by a player → not natural', SpawnCap.classify({ type: 'zombie', appeared: 'near' }).natural === false)
  check('classify: nothing to say otherwise → natural', SpawnCap.classify({ type: 'zombie', firstD: 40 }).natural === true)
  check('appeared: not while settling in', SpawnCap.appeared({ type: 'zombie', d: 5, settled: false }) === undefined)
  check('appeared: close and settled → near', SpawnCap.appeared({ type: 'zombie', d: 5, settled: true }) === 'near')
  check('appeared: 24 blocks or more → nothing', SpawnCap.appeared({ type: 'zombie', d: 30, settled: true }) === undefined)
  check('appeared: a phantom spawns over a player (natural)', SpawnCap.appeared({ type: 'phantom', d: 10, settled: true }) === undefined)
  check('appeared: by a spawner', SpawnCap.appeared({ type: 'zombie', d: 5, settled: true, spawnerNear: true }) === 'spawner')
  const sum = SpawnCap.addUp([{ natural: ['1', '2', '3'], other: ['4'], outside: ['9'] }, { natural: ['2', '4', '5'], other: ['3'], outside: ['9'] }])
  check('addUp: each mob once, "not natural" wins, total = natural + not natural', sum.natural === 3 && sum.other === 2 && sum.total === 5 && sum.outside === 1, JSON.stringify(sum))
  check('capped: kinds with spawn rules count, villagers / golems / zombie villagers don\'t', SpawnCap.capped('minecraft:cow') && SpawnCap.capped('zombie') && SpawnCap.capped('zombie_pigman') && !SpawnCap.capped('villager_v2') && !SpawnCap.capped('iron_golem') && !SpawnCap.capped('zombie_villager_v2'))
  check('classify: a named cow still fills the cap', SpawnCap.classify({ type: 'cow', named: true }).capped === true)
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
  await m.wait(200)

  const d = await map(64)
  check('801 there before we settled: natural', byId(d, 801)?.nat === true && /오기 전부터|처음 볼 때/.test(byId(d, 801)?.why || ''), JSON.stringify(byId(d, 801)))
  check('802 far: natural, how far when first seen (the unarmed bot steps away from 801)', byId(d, 802)?.nat === true && Number(/(\d+)블록/.exec(byId(d, 802)?.why || '')?.[1]) >= 24, JSON.stringify(byId(d, 802)))
  check('803 appeared by us: not natural', byId(d, 803)?.nat === false && /24블록 안/.test(byId(d, 803)?.why || ''), JSON.stringify(byId(d, 803)))
  check('804 name tag: not natural, its y', byId(d, 804)?.nat === false && byId(d, 804)?.why === '이름표' && byId(d, 804)?.y === 70, JSON.stringify(byId(d, 804)))
  check('805 villager: not natural', byId(d, 805)?.nat === false, JSON.stringify(byId(d, 805)))
  check('806 phantom over us: natural', byId(d, 806)?.nat === true, JSON.stringify(byId(d, 806)))
  check('807 by a spawner: not natural (spawner)', byId(d, 807)?.nat === false && /스포너/.test(byId(d, 807)?.why || ''), JSON.stringify(byId(d, 807)))
  check('api/map: spawn ids — natural / not natural (counted) / the villager outside the cap (no arrow)', d.spawn && d.spawn.natural.join() === '-801,-802,-806' && d.spawn.other.join() === '-803,-804,-807' && d.spawn.outside.join() === '-805', JSON.stringify(d.spawn))
  check('805 villager on the map: outside the cap; 804 the named cow: in it', byId(d, 805)?.cap === false && byId(d, 804)?.cap === true)
  const far = (await map(160)).mobs.find(x => x.u === '-809')
  check('809 past the simulation distance: on the map, not ticking, not counted', far?.tick === false && !d.spawn.natural.includes('-809') && !d.spawn.other.includes('-809'), JSON.stringify(far))
  check('… the others: ticking', byId(d, 802)?.tick === true && byId(d, 805)?.tick === true)
  const small = await map(16)
  check('api/map: the counts are of every mob we see, not just the radius', small.spawn.natural.length + small.spawn.other.length + small.spawn.outside.length === 7 && !small.mobs.some(x => x.u === '-802'))

  // a name tag put on later: not natural from then on
  m.client.emit('set_entity_data', { runtime_entity_id: 802n, metadata: [{ key: 'nametag', value: '좀비' }], tick: 0n })
  await m.wait(100)
  check('a name tag later: not natural', (await map(64)).mobs.find(x => x.u === '-802')?.nat === false)

  // remembered: the one that appeared stays not natural after the bot meets it again (a reconnect)
  await m.wait(5300)
  const saved = JSON.parse(fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8'))
  check('data.json: mobs seen appearing kept', saved.spawnSeen?.['-803'] === 'near' && saved.spawnSeen?.['-807'] === 'spawner', JSON.stringify(saved.spawnSeen))
  m.client.emit('remove_entity', { entity_id_self: -803n }); await m.wait(50)
  m.botState().settledAt = Date.now() // (as on joining again: everything arrives at once)
  mob(803, 'skeleton', { x: -5.5, y: 64, z: 2.5 })
  await m.wait(100)
  check('met again: still not natural', (await map(64)).mobs.find(x => x.u === '-803')?.nat === false)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
