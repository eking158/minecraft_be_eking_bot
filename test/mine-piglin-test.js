// !mine and piglins (live, 2027-01-02: nine deaths to their crossbows, never a hit back; it "rested" in the open at 8 health and was shot
// to 0): one shooting from down the tunnel is gone after; at low health the open sides are shut, and opened again once healed.
// Run: node test/mine-piglin-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18358 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_sword: 701, cobblestone: 702, diamond_pickaxe: 703, bread: 704 }
const item = (name, count, i) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: 300 + i, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword', 1, 0); inv[1] = item('cobblestone', 64, 1); inv[2] = item('diamond_pickaxe', 1, 2); inv[3] = item('bread', 16, 3)
const hits = new Map(); const placed = []; const dug = []
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') for (const a of p.block_action || []) if (a.action === 'predict_break') { const { x, y, z } = a.position; dug.push(`${x},${y},${z}`); setTimeout(() => m.put(x, y, z, 'air'), 30) }
  if (name !== 'inventory_transaction') return
  const d = p.transaction.transaction_data
  if (p.transaction.transaction_type === 'item_use_on_entity' && d.action_type === 'attack') { const id = String(d.entity_runtime_id); hits.set(id, (hits.get(id) || 0) + 1) }
  if (p.transaction.transaction_type === 'item_use' && d.action_type === 'click_block') {
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.face]; const b = d.block_position; const c = [b.x + dx, b.y + dy, b.z + dz]
    placed.push(c.join()); setTimeout(() => m.put(...c, 'cobblestone'), 30)
  }
})
const piglin = (id, x) => m.client.emit('add_entity', { runtime_id: id, unique_id: -id, entity_type: 'minecraft:piglin', position: { x, y: 14, z: 0.5 }, metadata: [] })
const at = x => m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 15.62, z: 0.5 }, mode: 'teleport' })
;(async () => {
  await m.spawn(); await m.chatAll()
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World' } }])
  const hp = h => m.client.emit('set_health', { health: h })
  // a tunnel one wide: feet y 14, x -10..30
  const nether = (x, z) => [12, 13, 14, 15, 16, 17].filter(y => !(x >= -10 && x <= 30 && z === 0 && y >= 14 && y <= 15)).map(y => ({ y, name: 'netherrack' }))
  m.client.emit('change_dimension', { dimension: 1, position: { x: 20.5, y: 14, z: 0.5 }, respawn: false, loading_screen_id: 3 })
  await m.wait(50); await m.sendTerrain(-1, -1, 1, 1, nether)
  await m.waitFor(() => !m.botState().dimChange && m.botState().world.dimension === 'nether', 20000)
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([n, id]) => ({ name: `minecraft:${n}`, runtime_id: id, component_based: false, version: 'none', nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.emit('inventory_content', { window_id: 'inventory', input: inv }); at(20.5); await m.wait(300)
  m.say('Eking The God', '!combat on'); await m.wait(300)
  const S = m.botState(); const D = global.__botData
  D.mine = { kind: 'debris', worldKey: global.__botKit.shared.worldKey, want: 64, laneLen: 41, ls: 1, d0: 1, la: 'x', a0: 17, start: { x: 17, y: 14, z: 0 }, lane: 1, laneLat: 0, laneDir: 1, y: 14, axis: 'x', dir: 1, sx: 17, sz: 0, lat: 0, len: 41, done: 3, back: 0, active: false, stats: {} }
  // at the start of a lane (3 slices dug): no dug lane to back into
  const R = { busy: true, why: 'travel', busySince: Date.now() }
  Object.defineProperty(S, 'road', { configurable: true, get: () => R, set () {} }); D.mine.active = true
  piglin(901n, 11.5); hp(6)
  const open = () => ['21,14,0', '21,15,0', '19,14,0', '19,15,0'].filter(k => !/cobblestone/.test(S.world.blockAt(...k.split(',').map(Number))?.name || ''))
  const shut = await m.waitFor(() => !open().length, 12000)
  check('low health at the start of a lane, a piglin shooting: every open side shut', !!shut, `open ${open().join(' ')} placed ${placed.join(' ')}`)
  check('… the one towards it first', /^19,/.test(placed[0] || ''), placed[0])
  const x0 = S.me.pos.x; global.__botKit.startGoto({ x: 28.5, y: 14, z: 0.5 }, { silent: true, task: true }); await m.wait(1500)
  check('… a walk under way waits meanwhile', Math.abs(S.me.pos.x - x0) < 0.3 && R.resting === true, S.me.pos.x)
  m.client.emit('remove_entity', { entity_id_self: -901n }); hp(20)
  check('healed: our blocks out again', !!await m.waitFor(() => open().length === 4 && !R.resting, 15000), `still shut ${4 - open().length}`)
  check('… and the walk goes on', !!await m.waitFor(() => S.me.pos.x > 27, 10000), S.me.pos.x)
  await m.waitFor(() => S.me.pos.x > 28 && !S.nav, 5000); await m.wait(500)
  { // whatever it is, out of our reach: away from it at 12 health already, but not while our hits get through
    const hurt = async () => { for (const h of [18, 16, 14, 11]) { hp(h); await m.wait(150) } }
    at(20.5); hp(20); await m.wait(500); S.hurtLog = []
    m.client.emit('add_entity', { runtime_id: 903n, unique_id: -903n, entity_type: 'minecraft:blaze', position: { x: 11.5, y: 14, z: 0.5 }, metadata: [] })
    S.landedAt = Date.now(); await hurt(); await m.wait(1500)
    check('11 health, our hits landing: fights on', !R.retreat && !R.resting)
    S.landedAt = 0; S.hurtLog = []; hp(20); await m.wait(100); await hurt()
    check('11 health and not one hit landed on a blaze: backs out and shuts itself in', !!await m.waitFor(() => R.retreat && !open().length, 12000), `open ${open().join(' ')}`)
    m.client.emit('remove_entity', { entity_id_self: -903n }); hp(20)
    check('… and out again once healed', !!await m.waitFor(() => open().length === 4 && !R.resting, 15000)); await m.wait(500)
  }
  R.busy = false; D.mine.active = false; Object.defineProperty(S, 'road', { configurable: true, writable: true, value: null })
  at(20.5); await m.wait(500)
  piglin(902n, 10.5)
  check('a piglin 10 blocks off: walked up to and hit', !!await m.waitFor(() => hits.get('902') >= 2, 12000), `hits ${hits.get('902')}, at ${S.me.pos.x}`)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
