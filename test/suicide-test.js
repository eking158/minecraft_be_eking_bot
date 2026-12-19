// !suicide: dying on purpose without cheats (deep water, a deadly drop, or a pillar of blocks to jump off).
// The fake server places blocks we click and "kills" us when we end up at the bottom.  Run: node test/suicide-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18106 })
const { check, done } = tester(m.print)
const dirtItem = n => ({ network_id: 502, count: n, metadata: 0, has_stack_id: true, stack_id: 5, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const EMPTY = { network_id: 0 }
const has = (f, k) => !!f && (Array.isArray(f) ? f.includes(k) : f[k])

let track = []
let places = 0
m.hooks.push((name, p) => {
  if (name === 'player_auth_input') track.push({ x: p.position.x, y: p.position.y, z: p.position.z, sneak: has(p.input_data, 'sneaking'), jump: has(p.input_data, 'jumping'), fwd: p.move_vector?.z === 1 && has(p.input_data, 'up') })
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position
    places++
    setTimeout(() => m.put(b.x, b.y + 1, b.z, 'dirt'), 50)
  }
})
const setHealth = h => m.client.emit('set_health', { health: h })
const ask = async (cmd, words, ms = 5000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
async function scene (build, at = [0.5, 0.5], y = 64) {
  await m.sendTerrain(-1, -1, 1, 1, build)
  m.client.emit('move_player', { runtime_id: 1n, position: { x: at[0], y: y + 1.62, z: at[1] }, mode: 'teleport' })
  await m.wait(150)
  track = []
}
async function revive () { // the server respawns us
  await m.waitFor(() => m.botState().respawnRequestedAt, 8000)
  setHealth(20); await m.wait(100); setHealth(5) // low health: a 9-block drop is deadly (keeps the test quick)
  await m.wait(200)
}

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 502, name: 'minecraft:dirt', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  setHealth(5)

  { // nothing deadly around, nothing to build with
    await scene(() => [{ y: 63, name: 'grass_block' }])
    let r = await ask('!suicide', ['방법이 없어요', '죽을 수 있어요'])
    check('no way: says so (and what it would need)', r.includes('방법이 없어요') && r.includes('9칸'), r)
    r = await ask('!suicide yes', ['방법이 없어요', '죽을게요'])
    check('no way: yes doesn\'t start anything', r.includes('방법이 없어요') && !m.botState().suicide, r)
  }

  { // a 23-block drop at x >= 5: asks first, then walks over the edge and falls to the bottom
    await scene((x) => x >= 5 ? [{ y: 40, name: 'stone' }] : [{ y: 63, name: 'grass_block' }])
    let r = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('cliff: !suicide alone only explains (needs yes)', r.includes('낭떠러지') && r.includes('!suicide yes') && !m.botState().suicide, r)
    r = await ask('!자살 yes', ['죽을게요', '방법이 없어요'])
    check('cliff: yes → goes for the drop', r.includes('낭떠러지에서 떨어지기'), r)
    await m.waitFor(() => m.botState().suicide?.phase === 'wait', 20000)
    const low = Math.min(...track.map(p => p.y))
    check('cliff: walked off the edge and fell to the bottom', m.botState().suicide?.phase === 'wait' && Math.abs(low - (41 + 1.62)) < 0.05 && track.some(p => p.x >= 5), `lowest eye y ${low}`)
    const overEdge = track.filter(p => p.x > 4.5 && p.x < 5.35 && p.y > 64)
    check('cliff: walks over the edge with the forward input held', overEdge.length > 0 && overEdge.every(p => p.fwd), `${overEdge.filter(p => p.fwd).length}/${overEdge.length}`)
    setHealth(0); await m.wait(100)
    check('cliff: died → done', m.botState().dead && !m.botState().suicide)
    check('… the Brain job ended done', !!(await m.waitFor(() => m.logs.some(l => l.includes('[brain] 작업 끝: 스스로 죽기')), 2000)))
    await revive()
  }

  { // water only 2 deep: our eyes would stay at the surface, so it doesn't count
    await scene((x, z) => (x >= 3 && x <= 6 && z >= -2 && z <= 2) ? [{ y: 60, name: 'stone' }, ...[61, 62].map(y => ({ y, name: 'water' }))] : [{ y: 63, name: 'grass_block' }])
    const r = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('water 2 deep: not used for drowning', !r.includes('물에 빠지기'), r)
  }

  { // a deep lake in a cave far under our feet: not used (we can't walk down there)
    await scene((x, z) => (x >= 3 && x <= 6 && z >= -2 && z <= 2)
      ? [{ y: 39, name: 'stone' }, ...[40, 41, 42].map(y => ({ y, name: 'water' })), ...Array.from({ length: 13 }, (_, i) => ({ y: 51 + i, name: 'stone' }))]
      : [{ y: 63, name: 'grass_block' }])
    const r = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('cave lake far below: not used for drowning', !r.includes('물에 빠지기'), r)
  }
  { // a deep pool walled in all round (we'd have to know it's there through the wall): not used
    const pool = (x, z) => x >= 3 && x <= 6 && z >= -2 && z <= 2
    const wall = (x, z) => x >= 2 && x <= 7 && z >= -3 && z <= 3 && !pool(x, z)
    await scene((x, z) => pool(x, z) ? [{ y: 59, name: 'stone' }, ...[60, 61, 62].map(y => ({ y, name: 'water' }))]
      : wall(x, z) ? [63, 64, 65, 66, 67].map(y => ({ y, name: 'stone' })) : [{ y: 63, name: 'grass_block' }])
    const r = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('walled-in pool: not used for drowning', !r.includes('물에 빠지기'), r)
  }
  { // deep water (3 blocks) next to us: swims there and sinks to the bottom
    await scene((x, z) => (x >= 3 && x <= 6 && z >= -2 && z <= 2) ? [{ y: 59, name: 'stone' }, ...[60, 61, 62].map(y => ({ y, name: 'water' }))] : [{ y: 63, name: 'grass_block' }])
    let r = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('water: plan is drowning', r.includes('물에 빠지기'), r)
    r = await ask('!suicide yes', ['죽을게요', '못했어요'])
    await m.waitFor(() => m.botState().suicide?.phase === 'drown', 20000)
    await m.wait(3000)
    const last = track.slice(-5)
    check('water: sinks to the bottom, holding sneak (not paddling up)', last.every(p => p.sneak && !p.jump) && Math.abs(last.at(-1).y - (60 + 1.62)) < 0.05, JSON.stringify(last.at(-1)))
    setHealth(0); await m.wait(100)
    check('water: died → done', m.botState().dead && !m.botState().suicide)
    await revive()
  }

  { // already under water at the edge of the pool (path search can't start there): drowns anyway, not "can't reach"
    // the bot's own column is only 2 deep (head under the surface); the 3-deep part starts next to it
    await scene((x, z) => (x === 3 && z === 2) ? [{ y: 60, name: 'stone' }, ...[61, 62].map(y => ({ y, name: 'water' }))]
      : (x >= 3 && x <= 6 && z >= -2 && z <= 2) ? [{ y: 59, name: 'stone' }, ...[60, 61, 62].map(y => ({ y, name: 'water' }))] : [{ y: 63, name: 'grass_block' }], [3.5, 2.5], 61)
    const r = await ask('!suicide yes', ['죽을게요', '못했어요', '방법이 없어요'])
    await m.waitFor(() => m.botState().suicide?.phase === 'drown' || !m.botState().suicide, 20000)
    check('under water at the edge: goes on to drown', m.botState().suicide?.phase === 'drown', r + ' / ' + m.chats().slice(-2).join(' | '))
    setHealth(0); await m.wait(100)
    await revive()
  }
  { // "water" the server won't let us sink in (it keeps us standing on top): gives up on that spot, says why, doesn't use it again
    await scene((x, z) => (x >= 3 && x <= 6 && z >= -2 && z <= 2) ? [{ y: 59, name: 'stone' }, ...[60, 61, 62].map(y => ({ y, name: 'water' }))] : [{ y: 63, name: 'grass_block' }])
    const hold = setInterval(() => {
      const st = m.botState().suicide
      if (st?.phase === 'drown') m.client.emit('correct_player_move_prediction', { prediction_type: 'player', position: { x: 3.5, y: 63 + 1.62, z: 0.5 }, delta: { x: 0, y: 0, z: 0 }, on_ground: true, tick: 0n })
    }, 200)
    const k = m.chats().length
    m.say('Eking The God', '!suicide yes')
    const r = await m.waitFor(() => m.chats().slice(k).find(c => c.includes('가라앉지 않아요')), 15000) || '(답 없음)'
    clearInterval(hold)
    check('server keeps us on top: gives up on that water, says why', r.includes('가라앉지 않아요'), r)
    await m.wait(1500)
    const r2 = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('… and doesn\'t pick that water again', !r2.includes('물에 빠지기 (3,'), r2)
    m.botState().badWater = null
    m.say('Eking The God', '!stop'); await m.wait(300)
  }
  { // flat ground, 12 dirt in the hotbar: pillar 9 up, step off
    await scene(() => [{ y: 63, name: 'grass_block' }])
    m.client.emit('inventory_content', { window_id: 'inventory', input: [dirtItem(12), ...Array(35).fill(EMPTY)] })
    await m.wait(100)
    let r = await ask('!suicide', ['죽을 수 있어요', '방법이 없어요'])
    check('pillar: plan is stacking 9 blocks', r.includes('블록 9개 쌓고'), r)
    places = 0
    r = await ask('!suicide yes', ['죽을게요', '못했어요'])
    await m.waitFor(() => m.botState().suicide?.phase === 'wait', 40000)
    const top = Math.max(...track.map(p => p.y))
    check('pillar: stacked 9, stepped off and fell back to the ground', places === 9 && top >= 64 + 9 + 1.62 && Math.abs(track.at(-1).y - (64 + 1.62)) < 0.05, `placed ${places}, top ${top.toFixed(2)}, now ${track.at(-1)?.y.toFixed(2)}`)
    setHealth(0); await m.wait(100)
    await revive()
  }

  { // !stop calls it off
    await scene((x) => x >= 5 ? [{ y: 40, name: 'stone' }] : [{ y: 63, name: 'grass_block' }], [-10.5, 0.5])
    await ask('!suicide yes', ['죽을게요'])
    await m.wait(300)
    m.say('Eking The God', '!stop'); await m.wait(300)
    check('!stop cancels it', !m.botState().suicide)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
