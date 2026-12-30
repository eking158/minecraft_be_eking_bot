// Getting out of pits, against a fake server that breaks / places blocks and hands us the dropped dirt like the
// real one. Also: cliff edges cost more in the pathfinder, and a big server correction makes us stop and re-plan.
// Run: node test/escape-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18097 })
const { check, done } = tester(m.print)
const dirtItem = { network_id: 502, count: 1, metadata: 0, has_stack_id: true, stack_id: 0, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }
const DROPS_ITSELF = /^(dirt|grass_block|sand|gravel)$/

let digs = 0; let places = 0; let itemId = 900n
let pickupRange = null // null: we pick up every drop at once; a number: only items within that far (each axis) of us
let lying = [] // drops not picked up yet
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    if (pickupRange != null) {
      const f = { x: p.position.x, y: p.position.y - 1.62, z: p.position.z }
      for (const it of lying.filter(it => Math.abs(it.x - f.x) <= pickupRange && Math.abs(it.z - f.z) <= pickupRange && it.y >= f.y - 1 && it.y <= f.y + 2)) {
        lying = lying.filter(x => x !== it)
        m.client.emit('take_item_entity', { runtime_entity_id: it.id, target: 1n })
      }
    }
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
          if (pickupRange == null) setTimeout(() => m.client.emit('take_item_entity', { runtime_entity_id: id, target: 1n }), 100)
          else lying.push({ id, x: x + 0.5, y, z: z + 0.5 })
        }
      }, 50)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][p.transaction.transaction_data.face ?? 1]
    places++
    setTimeout(() => m.put(b.x + dx, b.y + dy, b.z + dz, 'dirt'), 50)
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
  await m.chatAll()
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
    await m.waitFor(() => m.logs.some(l => l.includes('[brain] 작업 끝: 구덩이 탈출')), 1000)
    check('dirt pit: run by the Brain as a job, ended done', m.logs.some(l => l.includes('[brain] 작업 시작: 구덩이 탈출')) && m.logs.some(l => l.includes('[brain] 작업 끝: 구덩이 탈출')))
    check('dirt pit: never dug under its own feet', m.botState().world.blockAt(0, 58, 0)?.name === 'stone')
    const rim = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]].filter(([x, z]) => m.botState().world.blockAt(x, 62, z)?.name !== 'grass_block')
    check('dirt pit: left the ground at the rim alone (that\'s the way out)', rim.length === 0, JSON.stringify(rim))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 1p. the same pit, but drops are only picked up from right on top of them: steps over to fetch them
    await scene({ wall: 'dirt', top: 62 })
    pickupRange = 0.5; lying = []
    const L = m.logs.length
    const n = say('!goto 10 63 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 60000)
    const said = saidSince(n)
    check('drops left beside us: goes and picks them up, then gets out', m.logs.slice(L).some(l => l.includes('떨어진 블록을 주우러 가요')) && said.some(c => c.includes('나왔어요')), said.join(' | ') + ' / ' + m.logs.slice(L).filter(l => /탈출/.test(l)).slice(-4).join(' ; '))
    pickupRange = null; lying = []
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 1c. on top of a dirt column with the ground dug away all round (a 1-wide moat, 3 deep), nothing in the
    // hotbar: nothing to stand on beside us, so it climbs down into the moat and gets out from there
    await m.sendTerrain(-1, -1, 1, 1, (x, z) => {
      const col = [{ y: 58, name: 'stone' }]
      const ring = Math.max(Math.abs(x), Math.abs(z)) === 1
      if (x === 0 && z === 0) for (let y = 59; y <= 61; y++) col.push({ y, name: 'dirt' })
      else if (!ring) { for (let y = 59; y <= 63; y++) col.push({ y, name: 'dirt' }); col.push({ y: 64, name: 'grass_block' }) }
      return col
    })
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 62 + 1.62, z: 0.5 }, mode: 'teleport' })
    m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill({ network_id: 0 }) })
    await m.wait(200)
    const L = m.logs.length
    const n = say('!goto 10 65 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 90000)
    const said = saidSince(n)
    check('alone on a pillar: climbs down beside it and gets out from there', m.logs.slice(L).some(l => l.includes('옆으로 내려가서')) && said.some(c => c.includes('나왔어요')), said.join(' | ') + ' / ' + m.logs.slice(L).filter(l => /탈출/.test(l)).slice(-5).join(' ; '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }

  { // 1t. on top of a tall dirt column (7 high) with a deep moat all round: too far to drop, so it digs down
    // through its own column until it can climb down, then gets out
    await m.sendTerrain(-1, -1, 1, 1, (x, z) => {
      const col = [{ y: 58, name: 'stone' }]
      const ring = Math.max(Math.abs(x), Math.abs(z)) === 1
      if (x === 0 && z === 0) for (let y = 59; y <= 65; y++) col.push({ y, name: 'dirt' })
      else if (!ring) { for (let y = 59; y <= 66; y++) col.push({ y, name: 'dirt' }); col.push({ y: 67, name: 'grass_block' }) }
      return col
    })
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 66 + 1.62, z: 0.5 }, mode: 'teleport' })
    m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill({ network_id: 0 }) })
    await m.wait(200)
    const L = m.logs.length
    const n = say('!goto 10 68 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 120000)
    const said = saidSince(n)
    check('alone on a tall pillar: digs down through it, then gets out', m.logs.slice(L).some(l => l.includes('발밑을 파고')) && said.some(c => c.includes('나왔어요')), said.join(' | ') + ' / ' + m.logs.slice(L).filter(l => /탈출|캐기|dig/.test(l)).slice(0, 12).join(' ; '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 1w. a wide dirt pit (3 × 3, 3 deep), dirt in the hotbar, standing in the middle: never builds a tower in the
    // open (it would strand us in the air): pillars up only beside a wall
    const pit = []; for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) pit.push([x, z])
    await scene({ wall: 'dirt', top: 61, pit })
    m.client.emit('inventory_content', { window_id: 'inventory', input: [{ ...dirtItem, count: 10 }, ...Array(35).fill({ network_id: 0 })] })
    await m.wait(100)
    const L = m.logs.length
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 60000)
    const said = saidSince(n)
    const towerInOpen = m.logs.slice(L).some(l => /블록 놓기 성공: dirt \(0, \d+, 0\)/.test(l))
    check('wide pit: no tower in the middle, steps beside a wall and gets out', !towerInOpen && said.some(c => c.includes('나왔어요')), said.join(' | ') + ' / ' + m.logs.slice(L).filter(l => /탈출|놓기 성공/.test(l)).slice(0, 6).join(' ; '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 1l. a wall of leaves across the way (3 high, wide): breaks through it instead of giving up
    await m.sendTerrain(-1, -1, 1, 1, (x, z) => [{ y: 63, name: 'grass_block' }, ...(x === 4 ? [64, 65, 66].map(y => ({ y, name: 'oak_leaves' })) : [])])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 64 + 1.62, z: 0.5 }, mode: 'teleport' })
    await m.wait(200)
    const L = m.logs.length
    const n = say('!goto 9 64 0')
    const r = await waitSaid(n, ['도착', '못 찾았어요', '포기'], 30000)
    check('leaf wall: breaks the leaves and gets there', r?.startsWith('도착') && m.logs.slice(L).some(l => l.includes('나뭇잎을 부수고')), (r || '') + ' / ' + m.logs.slice(L).filter(l => /move|dig/.test(l)).slice(0, 8).join(' ; '))
    say('!stop'); await m.wait(300)
  }
  { // 2g. a stone pit with gravel lying on top of the walls: digs the step under the gravel anyway (it'd just fall in beside us)
    await scene({ wall: 'netherrack', top: 60, extra: (x, z) => (x || z) ? [{ y: 61, name: 'gravel' }] : [] })
    const n = say('!goto 10 62 0')
    const r = await waitSaid(n, ['도착', '못 나가요', '포기', '못 찾았어요'], 60000)
    const said = saidSince(n)
    check('gravel on the walls: still digs a staircase out', said.some(c => c.includes('구덩이에서 나왔어요')), said.join(' | '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 2s. a netherrack pit with one sand block in its wall: digs that out to build with, then climbs
    await scene({ wall: 'netherrack', top: 61, extra: (x, z) => (x === 1 && z === 0) ? [{ y: 60, name: 'sand' }] : [] })
    const L = m.logs.length
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 40000)
    const said = saidSince(n)
    check('no blocks: digs a block around it that drops itself, to build with', m.logs.slice(L).some(l => l.includes('쌓을 블록을 모아요 (sand 1, 60, 0)')) && said.some(c => c.includes('나왔어요')), said.join(' | '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 2h. a pit in coal ore (15s a block by hand, over the normal limit): as a last resort digs it anyway
    await scene({ wall: 'coal_ore', top: 60 })
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 60000)
    const said = saidSince(n)
    check('only slow blocks around: digs them anyway and gets out', said.some(c => c.includes('나왔어요')), said.join(' | '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 2t. a covered netherrack hole with gravel lying on its lid: can't dig up from here (it'd drop on us), so it
    // tunnels a block sideways and climbs out from there
    await scene({ wall: 'netherrack', top: 61, extra: (x, z) => (x === 0 && z === 0) ? [{ y: 61, name: 'netherrack' }, { y: 62, name: 'gravel' }] : [] })
    const L = m.logs.length
    const n = say('!goto 10 63 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 60000)
    const said = saidSince(n)
    check('gravel over our own head: tunnels sideways, then gets out', said.some(c => c.includes('나왔어요')) && m.logs.slice(L).some(l => /탈출: \(-?1, 59, 0\)|탈출: \(0, 59, -?1\)/.test(l)), said.join(' | ') + ' / ' + m.logs.slice(L).filter(l => /탈출/.test(l)).slice(-4).join(' ; '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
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

  { // 4. water hidden behind every wall: for getting out the map is known, so it never digs into it
    await scene({ wall: 'dirt', top: 61, extra: (x, z) => (Math.abs(x) + Math.abs(z) === 2 || (Math.abs(x) === 1 && Math.abs(z) === 1)) ? [59, 60, 61].map(y => ({ y, name: 'water' })) : [] })
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['못 나가요', '도착'], 20000)
    check('water behind the walls: nothing dug', digs === 0, `dug ${digs}`)
    m.botState().escapeFailed = null
  }

  { // 4b. water showing right next to us in the pit, dirt in the hotbar: blocks it off first, then gets out
    await scene({ wall: 'dirt', top: 61, extra: (x, z) => (x === 1 && z === 0) ? [{ y: 59, name: 'water' }] : [] })
    m.client.emit('inventory_content', { window_id: 'inventory', input: [{ ...dirtItem, count: 10 }, ...Array(35).fill({ network_id: 0 })] })
    await m.wait(100)
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 20000)
    const said = saidSince(n)
    check('water in the pit wall: blocks it with dirt', m.botState().world.blockAt(1, 59, 0)?.name === 'dirt' && said.some(c => c.includes('물이 나와서 블록으로 막을게요')), said.join(' | '))
    check('water in the pit wall: then gets out', said.some(c => c.includes('나왔어요')), said.join(' | '))
    say('!stop'); await m.wait(300)
    m.botState().escapeFailed = null
  }
  { // 4c. lava showing in the pit wall, no blocks to plug it: stops rather than digging on next to it
    await scene({ wall: 'dirt', top: 61, extra: (x, z) => (x === 1 && z === 0) ? [{ y: 59, name: 'lava' }] : [] })
    const n = say('!goto 10 62 0')
    await waitSaid(n, ['나왔어요', '못 나가요'], 20000)
    const said = saidSince(n)
    check('lava in the pit wall, nothing to plug it: stops', said.some(c => c.includes('용암') && c.includes('못 나가요')), said.join(' | '))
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

  { // 5b. walled into a 1x1x2 cobblestone box with a roof (chests on one side) by a player, standing about with
    // nothing in hand (live 2026-12-17): notices on its own, digs through the cobblestone wall, steps out
    const L0 = m.logs.length
    // (the box comes with the terrain: built block by block, we'd step away from it before it's closed — 5d)
    const roof = [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0]]
    await m.sendTerrain(-1, -1, 1, 1, (x, z) => {
      const col = [{ y: 62, name: 'grass_block' }]
      const wall = (x === -1 && z === 0) || (x === 1 && z === 0) || (x === 0 && z === -1) ? 'cobblestone' : (x === 0 && z === 1) ? 'chest' : null
      if (wall) col.push({ y: 63, name: wall }, { y: 64, name: wall })
      if (roof.some(([a, b]) => a === x && b === z)) col.push({ y: 65, name: 'cobblestone' })
      return col
    })
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 63 + 1.62, z: 0.5 }, mode: 'teleport' })
    m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill({ network_id: 0 }) })
    await m.wait(300)
    digs = 0
    const newLogs = () => m.logs.slice(L0)
    check('cage: counts as caged (a tiny box, no door)', !!global.__botBlocks.caged())
    const n = m.chats().length
    await m.waitFor(() => newLogs().some(l => l.includes('갇힌 곳에서 나왔어요') || l.includes('탈출 실패')), 40000)
    const w = m.botState().world
    const f = m.botState().me.pos
    check('cage: idle, it got out by itself', newLogs().some(l => l.includes('갇힌 곳에서 나왔어요')), newLogs().filter(l => /갇|탈출|비켜/.test(l)).slice(-8).join(' | '))
    check('cage: dug cobblestone only (2 blocks), never the chests', digs === 2 && [63, 64].every(y => w.blockAt(0, y, 1)?.name === 'chest'), `dug ${digs}`)
    check('cage: stands outside the box now', Math.abs(f.x - 0.5) >= 1.9 || Math.abs(f.z - 0.5) >= 1.9, JSON.stringify(f))
    check('cage: told about it (not in game chat by default)', saidSince(n).length === 0 || saidSince(n).every(c => !c.includes('tp')), saidSince(n).join(' | '))
    m.botState().escapeFailed = null
  }
  { // 5c. a small room with a door is not a cage
    await m.sendTerrain(-1, -1, 1, 1, () => [{ y: 62, name: 'grass_block' }])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 63 + 1.62, z: 0.5 }, mode: 'teleport' })
    for (const y of [63, 64]) { m.put(-1, y, 0, 'oak_planks'); m.put(1, y, 0, 'oak_planks'); m.put(0, y, -1, 'oak_planks') }
    m.put(0, 63, 1, 'wooden_door'); m.put(0, 64, 1, 'wooden_door')
    for (const [x, z] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]) m.put(x, 65, z, 'oak_planks')
    await m.wait(300)
    check('a 1x1 room with a door: not a cage', !global.__botBlocks.caged())
  }
  { // 5d. someone starts walling us in while we stand about: step away after the second block
    say('!stop'); await m.wait(300)
    await m.sendTerrain(-1, -1, 1, 1, () => [{ y: 62, name: 'grass_block' }])
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 5.5, y: 63 + 1.62, z: 5.5 }, mode: 'teleport' })
    await m.wait(300)
    const L0 = m.logs.length
    m.put(6, 63, 5, 'cobblestone') // (the update_block itself tells the bot)
    await m.wait(200)
    check('one block put next to us: stays', !m.logs.slice(L0).some(l => l.includes('갇히지 않게 비켜요')))
    m.put(4, 63, 5, 'cobblestone')
    await m.wait(200)
    check('a second one within 10s: walks away to open ground', m.logs.slice(L0).some(l => l.includes('갇히지 않게 비켜요')) && !!m.botState().me.pos, m.logs.slice(L0 - 3).join(' ; ').slice(0, 1500))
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

  { // 7. a big server correction while walking, to the edge of a trench: stand still a moment, then go on from there
    // (on open ground it walks straight on: pullback-test.js)
    await m.sendTerrain(-1, -1, 1, 1, (x, z) => z === 4 ? [{ y: 40, name: 'stone' }] : [{ y: 63, name: 'grass_block' }])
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
