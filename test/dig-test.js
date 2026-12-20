// Breaking one block / placing one under our feet (the pieces pit escape is built from), against a fake server
// that does what the real 1.26.65 one did in live tests.  Run: node test/dig-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18105 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const dirtItem = n => ({ network_id: 502, count: n, metadata: 0, has_stack_id: true, stack_id: 11, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const has = (f, k) => !!f && (Array.isArray(f) ? f.includes(k) : f[k])

let actions = [] // block_action entries the bot sent
let jumps = 0; let held = 0
let serverBreaks = true; let serverPlaces = true
let placed = []
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') {
    if (has(p.input_data, 'start_jumping')) jumps++
    if (has(p.input_data, 'jumping')) held++
    for (const a of p.block_action || []) {
      actions.push({ action: a.action, position: a.position })
      if (a.action === 'predict_break' && serverBreaks) setTimeout(() => m.put(a.position.x, a.position.y, a.position.z, 'air'), 50)
    }
  }
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const d = p.transaction.transaction_data
    placed.push({ at: d.block_position, face: d.face, eyeY: d.player_pos.y })
    if (serverPlaces) setTimeout(() => m.put(d.block_position.x, d.block_position.y + 1, d.block_position.z, 'dirt'), 50)
  }
})
const B = () => global.__botBlocks
const run = fn => new Promise(resolve => fn(resolve))
const nameAt = (x, y, z) => m.botState().world.blockAt(x, y, z)?.name

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 502, name: 'minecraft:dirt', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  // flat ground at y=63 over stone, a dirt block south of the bot at feet height, stone east
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => [{ y: 62, name: 'stone' }, { y: 63, name: 'grass_block' },
    ...(x === 0 && z === 1 ? [{ y: 64, name: 'dirt' }] : []),
    ...(x === 1 && z === 0 ? [{ y: 64, name: 'stone' }] : [])])
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
  await m.wait(200)

  // dirt (bare hand: 0.5 × 1.5 = 0.75s → ~17 ticks)
  let r = await run(cb => B().digBlock({ x: 0, y: 64, z: 1 }, cb))
  check('dig: dirt broken', r === 'ok' && nameAt(0, 64, 1) === 'air', r)
  await m.wait(150) // (the abort goes out with the next input)
  check('dig: start_break, continue_break…, then predict_break + stop_break', actions[0]?.action === 'start_break' && actions.at(-3)?.action === 'predict_break' && actions.at(-2)?.action === 'stop_break', actions.map(a => a.action).join(','))
  // live (2026-12-11): without it the server kept "mining" the cell, and a block put there broke again ~10s later
  check('… and then abort_break for the same block, once it is broken', actions.at(-1)?.action === 'abort_break' && actions.filter(a => a.action === 'abort_break').length === 1, actions.slice(-3).map(a => a.action).join(','))
  const n = actions.filter(a => a.action === 'continue_break').length
  check('dig: break time follows the block (~0.75s for dirt)', n >= 14 && n <= 20, String(n))
  check('dig: aimed at the right block, every entry', actions.every(a => a.position.x === 0 && a.position.y === 64 && a.position.z === 1))

  serverBreaks = false
  r = await run(cb => B().digBlock({ x: 1, y: 64, z: 0 }, cb))
  check('dig: server keeps the block → refused', r === 'refused' && nameAt(1, 64, 0) === 'stone', r)
  serverBreaks = true
  r = await run(cb => B().digBlock({ x: 0, y: 64, z: -1 }, cb))
  check('dig: nothing there → says so', r.includes('비어'), r)
  r = await run(cb => B().digBlock({ x: 0, y: 64, z: 40 }, cb))
  check('dig: unknown / far block → refused before trying', r !== 'ok' && r !== 'refused', r)

  // dig what we stand on: we drop onto the block below
  const y0 = m.botState().me.pos.y
  r = await run(cb => B().digBlock({ x: 0, y: 63, z: 0 }, cb))
  check('dig below feet: we fall a block', r === 'ok' && Math.abs(m.botState().me.pos.y - (y0 - 1)) < 0.01, `${y0} → ${m.botState().me.pos.y}`)

  // !stop cancels a dig
  m.put(0, 64, 1, 'stone'); await m.wait(50)
  B().digBlock({ x: 0, y: 64, z: 1 })
  await m.wait(100)
  m.say('Eking The God', '!stop'); await m.wait(300)
  check('dig: !stop cancels it', !m.botState().dig && nameAt(0, 64, 1) === 'stone')

  // under our feet: needs a block item in the hotbar
  r = await run(cb => B().placeUnderFeet(cb))
  check('place: nothing to place → says so', r.includes('놓을 블록'), r)
  m.client.emit('inventory_content', { window_id: 'inventory', input: [dirtItem(5), ...Array(35).fill(EMPTY)] })
  await m.wait(100)

  placed = []; jumps = 0; held = 0
  const y1 = m.botState().me.pos.y
  r = await run(cb => B().placeUnderFeet(cb))
  check('place: jumped and put it on the block we stood on', r === 'ok' && jumps === 1 && placed[0]?.at.y === 62 && placed[0].at.x === 0 && placed[0].at.z === 0 && placed[0].face === 1 && nameAt(0, 63, 0) === 'dirt', r + ' ' + JSON.stringify(placed))
  check('place: jump held while rising, placed near the top (~1.25 up)', held >= 4 && placed[0].eyeY - y1 >= 1.2, `held ${held}, up ${(placed[0]?.eyeY - y1).toFixed(2)}`)
  await m.wait(300)
  check('place: now standing a block higher', Math.abs(m.botState().me.pos.y - (y1 + 1)) < 0.01, `${y1} → ${m.botState().me.pos.y}`)
  check('place: count goes down by itself', m.botState().inventory[0]?.count === 4)

  serverPlaces = false
  r = await run(cb => B().placeUnderFeet(cb))
  await m.wait(300)
  check('place: server refuses → refused, lands back where it was', r === 'refused' && Math.abs(m.botState().me.pos.y - (y1 + 1)) < 0.01, r + ` y ${m.botState().me.pos.y}`)

  // the right tool: a stone pickaxe in the backpack is brought to the hotbar and held for stone (1.5 × 1.5 ÷ 4 ≈ 0.56s
  // instead of 2.25s by hand); a shovel for dirt; a pickaxe isn't used on dirt
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 502, name: 'minecraft:dirt', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } },
    { runtime_id: 503, name: 'minecraft:stone_pickaxe', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } },
    { runtime_id: 504, name: 'minecraft:iron_shovel', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  const tool = (id, sid) => ({ network_id: id, count: 1, metadata: 0, has_stack_id: true, stack_id: sid, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
  let inv = Array(36).fill(EMPTY); inv[0] = dirtItem(4); inv[20] = tool(503, 31); inv[2] = tool(504, 32)
  m.hooks.push((name, p) => { // the hotbar move for the pickaxe
    if (name !== 'item_stack_request') return
    for (const r of p.requests) {
      const a = r.actions[0]
      if (a.destination.slot_type.container_id !== 'hotbar') continue
      const t = inv[a.destination.slot]; inv[a.destination.slot] = inv[a.source.slot]; inv[a.source.slot] = a.type_id === 'swap' ? t : EMPTY
      setTimeout(() => { m.client.emit('item_stack_response', { responses: [{ status: 'ok', request_id: r.request_id, containers: [] }] }); m.client.emit('inventory_content', { window_id: 'inventory', input: inv }) }, 30)
    }
  })
  m.client.emit('inventory_content', { window_id: 'inventory', input: inv }); await m.wait(100)
  m.put(1, 64, 0, 'stone'); m.put(0, 64, 1, 'dirt'); await m.wait(100)
  actions = []
  const L = m.logs.length
  r = await run(cb => B().digBlock({ x: 1, y: 64, z: 0 }, cb))
  const held1 = m.botState().inventory[m.botState().selectedSlot]?.name
  const ticks = actions.filter(a => a.action === 'continue_break').length
  check('tool: stone is dug holding the stone pickaxe (brought into the hotbar)', r === 'ok' && held1 === 'stone_pickaxe' && m.logs.slice(L).some(l => l.includes('돌 곡괭이')), `${r} held ${held1}`)
  check('tool: … and faster (~0.56s, not 2.25s by hand)', ticks >= 8 && ticks <= 16, String(ticks))
  r = await run(cb => B().digBlock({ x: 0, y: 64, z: 1 }, cb))
  check('tool: dirt with the iron shovel', r === 'ok' && m.botState().inventory[m.botState().selectedSlot]?.name === 'iron_shovel', m.botState().inventory[m.botState().selectedSlot]?.name)

  // no test commands left in the chat interface
  const k = m.chats().length
  m.say('Eking The God', '!dig'); m.say('Eking The God', '!placeblock'); await m.wait(300)
  check('!dig / !placeblock are gone', !m.chats().slice(k).some(c => /캐볼게요|놓았어요/.test(c)), m.chats().slice(k).join(' | '))

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
