// Getting out of pits, against a fake server that breaks / places blocks and hands us the dropped dirt like the
// real one. Also: cliff edges cost more in the pathfinder, and a big server correction makes us stop and re-plan.
// Run: node test/escape-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18097 })
const { check, done } = tester(m.print)
const dirtItem = { network_id: 502, count: 1, metadata: 0, has_stack_id: true, stack_id: 0, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }
const DROPS_ITSELF = /^(dirt|grass_block)$/

let digs = 0; let places = 0; let itemId = 900n
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    for (const a of p.block_action || []) {
      if (a.action !== 'predict_break') continue
      const { x, y, z } = a.position
      const was = m.botState().world.blockAt(x, y, z)?.name
      digs++
      setTimeout(() => {
        m.put(x, y, z, 'air')
        if (DROPS_ITSELF.test(was)) { // it drops and we pick it up right away
          const id = itemId++
          m.client.emit('add_item_entity', { entity_id_self: -id, runtime_entity_id: id, item: dirtItem, position: { x: x + 0.5, y: y + 0.2, z: z + 0.5 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
          setTimeout(() => m.client.emit('take_item_entity', { runtime_entity_id: id, target: 1n }), 100)
        }
      }, 50)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position
    places++
    setTimeout(() => m.put(b.x, b.y + 1, b.z, 'dirt'), 50)
  }
})
let track = []
m.hooks.push((name, p) => { if (name === 'player_auth_input') track.push({ ...p.position, t: Date.now(), fwd: p.move_vector?.z === 1 && (Array.isArray(p.input_data) ? p.input_data.includes('up') : !!p.input_data?.up) }) })

// ground: stone below 59, `wall` from 59 up to `top`, grass on top; the pit column(s) are air down to 59
async function scene ({ wall = 'dirt', top = 62, pit = [[0, 0]], extra = () => [] } = {}) {
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => {
    const inPit = pit.some(([px, pz]) => px === x && pz === z)
    const col = [{ y: 58, name: 'stone' }]
    if (!inPit) { for (let y = 59; y < top; y++) col.push({ y, name: wall }); col.push({ y: top, name: wall === 'dirt' ? 'grass_block' : wall }) }
    return [...col, ...extra(x, z)]
  })
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 59 + 1.62, z: 0.5 }, mode: 'teleport' })
  m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill({ network_id: 0 }) })
  await m.wait(200)
  digs = 0; places = 0
}
const say = (cmd) => { const n = m.chats().length; m.say('Eking The God', cmd); return n }
const saidSince = n => m.chats().slice(n)
const waitSaid = (n, words, ms) => m.waitFor(() => saidSince(n).find(c => words.some(w => c.includes(w))), ms)

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 502, name: 'minecraft:dirt', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })

  { // 1. a 4-deep dirt pit, nothing in the hotbar: dig dirt out of the wall, pillar up with it, walk on
    await scene({ wall: 'dirt', top: 62 })
    check('dirt pit: we count as trapped', global.__botBlocks.trappedHere())
    const n = say('!goto 10 63 0')
    const r = await waitSaid(n, ['도착', '못 나가요', '포기', '못 찾았어요'], 60000)
    const said = saidSince(n)
    check('dirt pit: says it is trapped and getting out', said.some(c => c.includes('구덩이에 갇혔어요')), said.join(' | '))
    check('dirt pit: got out and arrived', r?.startsWith('도착') && said.some(c => c.includes('구덩이에서 나왔어요')), said.join(' | '))
    check('dirt pit: collected dirt from the wall and built with it', digs >= 2 && places >= 2, `dug ${digs}, placed ${places}`)
    check('dirt pit: never dug under its own feet', m.botState().world.blockAt(0, 58, 0)?.name === 'stone')
  }

  { // 2. a pit in netherrack (drops nothing by hand): dig a staircase and climb it
    await scene({ wall: 'netherrack', top: 60 })
    const n = say('!goto 10 61 0')
    const r = await waitSaid(n, ['도착', '못 나가요', '포기', '못 찾았어요'], 60000)
    const said = saidSince(n)
    check('netherrack pit: staircase out, arrived', r?.startsWith('도착') && said.some(c => c.includes('구덩이에서 나왔어요')), said.join(' | '))
    check('netherrack pit: dug a step (no blocks placed)', digs >= 1 && places === 0, `dug ${digs}, placed ${places}`)
  }

  { // 2b. a 3-deep netherrack pit: two steps up; each time we must really stand on the step, not just near it
    await scene({ wall: 'netherrack', top: 61 })
    track = []
    const n = say('!goto 10 62 0')
    const r = await waitSaid(n, ['도착', '못 나가요', '포기', '못 찾았어요'], 90000)
    const said = saidSince(n)
    const onStep = y => track.some(p => Math.abs(p.y - 1.62 - y) < 0.01 && Math.abs((p.x % 1 + 1) % 1 - 0.5) < 0.1 && Math.abs((p.z % 1 + 1) % 1 - 0.5) < 0.1)
    check('deeper netherrack pit: really stood on the dug step (centred), then walked out and arrived', r?.startsWith('도착') && onStep(60), said.join(' | '))
    // the server moves us by our inputs: climbing the step must send "forward", not just a new position
    const climbing = track.filter(p => p.y - 1.62 > 59.05 && p.y - 1.62 < 60 && p.x < 1.4)
    check('deeper netherrack pit: climbs with the forward input held', climbing.length > 0 && climbing.every(p => p.fwd), `${climbing.filter(p => p.fwd).length}/${climbing.length}`)
  }

  { // 2c. standing on the edge of a ledge (centre over the pit): first gets properly onto the ledge
    await scene({ wall: 'netherrack', top: 61 })
    m.put(1, 60, 0, 'air'); m.put(1, 61, 0, 'air') // a notch in the east wall: ledge (1, 59, 0) with room above
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.85, y: 60 + 1.62, z: 0.5 }, mode: 'teleport' }) // feet at 60, centre over the pit
    await m.wait(200)
    track = []
    const n = say('!goto 10 62 0')
    const r = await waitSaid(n, ['도착', '못 나가요', '포기', '못 찾았어요'], 90000)
    check('on a ledge\'s edge: moves onto it first, then gets out', r?.startsWith('도착') && track.some(p => Math.abs(p.x - 1.5) < 0.1 && Math.abs(p.y - 1.62 - 60) < 0.01), saidSince(n).join(' | '))
  }

  { // 2d. a big closed hollow (11 × 11 = 121 cells, 3 deep): still shut in, gets out the same way
    const pit = []; for (let x = -5; x <= 5; x++) for (let z = -5; z <= 5; z++) pit.push([x, z])
    await scene({ wall: 'netherrack', top: 61, pit })
    check('big closed hollow: counts as trapped', global.__botBlocks.trappedHere())
    const n = say('!goto 12 62 0')
    const r = await waitSaid(n, ['도착', '못 나가요', '포기', '못 찾았어요'], 90000)
    const said = saidSince(n)
    check('big closed hollow: gets out and arrives', r?.startsWith('도착') && said.some(c => c.includes('구덩이에서 나왔어요')), said.join(' | '))
  }

  { // 2e. standing on the bottom of water with our head under: not "trapped", and we paddle up to breathe
    await scene({ wall: 'netherrack', top: 62, extra: (x, z) => x === 0 && z === 0 ? [59, 60, 61].map(y => ({ y, name: 'water' })) : [] })
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 59 + 1.62, z: 0.5 }, mode: 'teleport' })
    await m.wait(100)
    check('under water: not counted as trapped', !global.__botBlocks.trappedHere())
    const k = m.sent.length; await m.wait(400)
    const ins = m.sent.slice(k).filter(p => p.name === 'player_auth_input')
    check('under water, standing still: paddles up', ins.length > 3 && ins.every(p => (Array.isArray(p.params.input_data) ? p.params.input_data.includes('jumping') : p.params.input_data?.jumping)))
  }

  { // 3. planks (not natural): nothing we may dig, nothing to build with → asks for /tp; no retry at the same spot
    await scene({ wall: 'oak_planks', top: 61 })
    let n = say('!goto 10 62 0')
    await waitSaid(n, ['못 나가요', '도착'], 20000)
    let said = saidSince(n)
    check('planks pit: gives up, asks for a /tp', said.some(c => c.includes('못 나가요') && c.includes('!tp')) && digs === 0, said.join(' | '))
    n = say('!goto 10 62 0')
    await waitSaid(n, ['못 찾았어요', '포기'], 20000)
    said = saidSince(n)
    check('planks pit: right after, the same spot isn\'t tried again', !said.some(c => c.includes('구덩이에 갇혔어요')), said.join(' | '))
    m.botState().escapeFailed = null
  }

  { // 4. never dig next to water: a dirt pit with water behind every wall
    await scene({ wall: 'dirt', top: 61, extra: (x, z) => (Math.abs(x) + Math.abs(z) === 2 || (Math.abs(x) === 1 && Math.abs(z) === 1)) ? [59, 60, 61].map(y => ({ y, name: 'water' })) : [] })
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['못 나가요', '도착'], 20000)
    check('water behind the walls: nothing dug', digs === 0, `dug ${digs}`)
    m.botState().escapeFailed = null
  }

  { // 5. exploring in a pit we can't get out of: wait (keeping the trail), carry on once someone moves us
    await scene({ wall: 'oak_planks', top: 61 })
    let n = say('!explore')
    await m.waitFor(() => m.botState().explore?.waiting, 30000)
    check('explore: trapped → waits instead of giving up', !!m.botState().explore?.waiting, JSON.stringify(m.botState().explore && { w: m.botState().explore.waiting, t: m.botState().explore.trail.length }))
    n = say('!explore status')
    await m.wait(300)
    check('explore status: says it is waiting for a /tp', saidSince(n).some(c => c.includes('갇혀서 기다리는 중')), saidSince(n).join(' | '))
    n = m.chats().length
    m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x: 8.5, y: 62 + 1.62, z: 8.5 }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 0n }) // someone /tp'd us
    const r = await waitSaid(n, ['이어가요'], 5000)
    check('explore: moved out → carries on', !!r && !m.botState().explore?.waiting, r)
    say('!stop'); await m.wait(300)
  }

  { // 6. pathfinder: a deep trench at x=3; walking from (2,0) to (2,10) keeps off its edge
    await m.sendTerrain(-1, -1, 1, 1, (x, z) => x === 3 ? [{ y: 40, name: 'stone' }] : [{ y: 63, name: 'grass_block' }])
    const pf = m.botState().pf
    const r = pf.find({ x: 2.5, y: 64, z: 0.5 }, { x: 2.5, z: 10.5 })
    const onEdge = r.path.filter(p => p.x === 2).length
    check('pathfinder: avoids walking along a cliff edge', r.complete && onEdge <= 2, `${onEdge} of ${r.path.length} steps on the edge: ${r.path.map(p => p.x).join('')}`)
    check('pathfinder: nearCliff', pf.nearCliff(2, 64, 5) && !pf.nearCliff(0, 64, 5))
  }

  { // 7. a big server correction while walking: stand still a moment, then go on from there
    await m.sendTerrain(-1, -1, 1, 1, () => [{ y: 63, name: 'grass_block' }])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
    await m.wait(100)
    const n = say('!goto 20 64 0')
    await m.wait(800)
    m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x: 1.5, y: 65.62, z: 3.5 }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 0n })
    const t0 = Date.now(); track = []
    await m.wait(400)
    const still = track.filter(p => p.t - t0 < 380)
    check('correction: stands still right after', still.length >= 3 && still.every(p => Math.abs(p.x - 1.5) < 0.01 && Math.abs(p.z - 3.5) < 0.01), still.map(p => `${p.x.toFixed(2)},${p.z.toFixed(2)}`).join(' '))
    const r = await waitSaid(n, ['도착'], 20000)
    check('correction: then walks on and arrives', r?.startsWith('도착'), r)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
