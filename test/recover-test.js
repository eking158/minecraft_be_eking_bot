// Going back for valuable items after dying, against a fake server: dying drops everything where we stood, the
// respawn puts us at the spawn point, and walking onto an item picks it up. Run: node test/recover-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18101 })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { diamond_sword: 801, dirt: 802, iron_pickaxe: 803, golden_apple: 804, ancient_debris: 805 }
let stackId = 500
const nbt = value => ({ has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value } }, can_place_on: [], can_destroy: [] })
const item = (name, count = 1, enchanted = false) => ({
  network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0,
  extra: enchanted ? nbt({ ench: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'short', value: 17 }, lvl: { type: 'short', value: 3 } }] } } }) : { has_nbt: false, can_place_on: [], can_destroy: [] }
})
let inv = Array(36).fill(EMPTY)
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const ground = [] // { id, x, y, z, it }
let nextId = 1000n
m.hooks.push((name, p) => {
  if (name !== 'player_auth_input') return
  for (const g of [...ground]) {
    if (Math.hypot(p.position.x - g.x, p.position.z - g.z) < 1.3) {
      ground.splice(ground.indexOf(g), 1)
      const slot = inv.findIndex(x => !x.network_id); inv[slot] = g.it
      m.client.emit('take_item_entity', { runtime_entity_id: g.id, target: 1n })
      setTimeout(send, 50)
    }
  }
})
// die at (x, z): everything drops there; the server respawns us at (0, 0)
async function dieAt (x, z, cause = 'death.attack.mob', clearFirst = false) {
  m.client.emit('move_player', { runtime_id: 1n, position: { x, y: 65.62, z }, mode: 'teleport' }); await m.wait(300)
  const had = inv.filter(x => x.network_id)
  if (clearFirst) { m.client.emit('inventory_content', { window_id: 'inventory', input: Array(36).fill(EMPTY) }); await m.wait(50) } // live order: emptied, then "you died"
  m.client.emit('set_health', { health: 0 })
  m.client.emit('death_info', { cause, messages: ['Yee 158', 'Zombie'] })
  await m.wait(100)
  for (const it of had) {
    const id = nextId++
    const g = { id, x: x + (ground.length % 3) - 1, y: 64, z: z + 1, it }
    ground.push(g)
    m.client.emit('add_item_entity', { entity_id_self: -id, runtime_entity_id: id, item: it, position: { x: g.x, y: 64, z: g.z }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
  }
  inv = Array(36).fill(EMPTY); send()
  await m.waitFor(() => m.botState().respawnRequestedAt, 8000)
  m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' })
  m.client.emit('set_health', { health: 20 })
}
const ask = async (cmd, words, ms = 3000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it.network_id)?.[0]

;(async () => {
  await m.spawn()
  await m.chatAll()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-2, -2, 2, 2, () => [{ y: 63, name: 'grass_block' }])
  await m.wait(200)

  { // died 20 blocks away with a diamond sword: goes back first and gets it (and the rest lying there)
    inv[0] = item('diamond_sword'); inv[1] = item('dirt', 10); send(); await m.wait(200)
    const n = m.chats().length
    await dieAt(20.5, 6.5)
    const r = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('되찾았어요') || c.includes('못 갔어요') || c.includes('없어요')), 30000)
    check('died with a diamond sword: says it goes back for it', m.chats().slice(n).some(c => c.includes('죽은 자리') && c.includes('다이아몬드 검')), m.chats().slice(n).join(' | '))
    check('… and gets it back', (r || '').includes('되찾았어요') && inv.some(x => nameOf(x) === 'diamond_sword'), r)
    check('… picking up the rest lying there too', inv.some(x => nameOf(x) === 'dirt') && !ground.length, JSON.stringify(ground.map(g => nameOf(g.it))))
  }
  { // like the live server: our inventory is emptied just before we're told we died; still goes back for it
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await m.wait(200)
    const n = m.chats().length
    await dieAt(-18.5, 4.5, 'death.attack.arrow', true)
    const r = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('되찾았어요') || c.includes('못 갔어요')), 30000)
    check('inventory emptied before the death notice: still goes back for the sword', (r || '').includes('되찾았어요') && inv.some(x => nameOf(x) === 'diamond_sword'), m.chats().slice(n).join(' | '))
  }
  { // only dirt (not valuable): stays at the spawn
    inv = Array(36).fill(EMPTY); inv[0] = item('dirt', 5); send(); await m.wait(200)
    await dieAt(15.5, -8.5)
    await m.wait(5000)
    const p = m.botState().me.pos
    check('died with nothing valuable: doesn\'t go back', Math.hypot(p.x - 0.5, p.z - 0.5) < 2 && !m.botState().recover, `at ${p.x.toFixed(1)}, ${p.z.toFixed(1)}`)
    ground.length = 0
  }
  { // an enchanted iron pickaxe counts ('인챈트'); burnt in lava: says so, doesn't go
    inv = Array(36).fill(EMPTY); inv[0] = item('iron_pickaxe', 1, true); send(); await m.wait(200)
    const n = m.chats().length
    await dieAt(-12.5, 3.5, 'death.attack.lava')
    await m.waitFor(() => m.chats().slice(n).some(c => c.includes('불에 타서')), 6000)
    check('died in lava: the enchanted pickaxe burnt, doesn\'t go back', m.chats().slice(n).some(c => c.includes('불에 타서') && c.includes('철 곡괭이')) && !m.botState().recover, m.chats().slice(n).join(' | '))
    ground.length = 0
  }
  { // ancient debris doesn't burn (live, 2026-12-31: 17 of them given up): back for that, the burnt sword isn't waited for
    inv = Array(36).fill(EMPTY); inv[0] = item('ancient_debris', 17); inv[1] = item('diamond_sword'); send(); await m.wait(200)
    const n = m.chats().length
    await dieAt(-12.5, 3.5, 'death.attack.lava')
    for (const g of ground.filter(g => nameOf(g.it) === 'diamond_sword')) { ground.splice(ground.indexOf(g), 1); m.client.emit('remove_entity', { entity_id_self: -g.id }) }
    const r = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('되찾았어요') || c.includes('못 찾아요')), 30000)
    check('died in lava with ancient debris: goes back for it', (r || '').includes('되찾았어요') && r.includes('고대의 잔해') && !r.includes('검') && inv.some(x => nameOf(x) === 'ancient_debris' && x.count === 17), m.chats().slice(n).join(' | '))
    ground.length = 0
  }
  { // died again on the way back (live, bot_test 2026-12-12: it then sat "going back" for 25 minutes): that trip
    // ends, and what we had the second time isn't fetched (it would walk back into whatever killed us)
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await m.wait(200)
    const n = m.chats().length
    await dieAt(30.5, 6.5)
    await m.waitFor(() => m.botState().recover?.phase === 'walk', 8000)
    const went = !!m.botState().recover
    inv[0] = item('diamond_sword'); send(); await m.wait(200)
    await dieAt(8.5, 2.5)
    await m.wait(5000)
    const said = m.chats().slice(n)
    check('died again going back: that trip ends', went && said.some(c => c.includes('아이템 찾으러 가다가 죽었어요')), said.join(' | '))
    check('… and doesn\'t go back a second time', said.some(c => c.includes('또 죽어서 다시 가지 않아요')) && !m.botState().recover, said.join(' | '))
    ground.length = 0
  }
  { // died with a sword, then again with nothing right after the respawn (before going back): still goes for the sword
    inv = Array(36).fill(EMPTY); inv[0] = item('diamond_sword'); send(); await m.wait(200)
    const n = m.chats().length
    await dieAt(-14.5, -10.5)
    await m.wait(500)
    await dieAt(2.5, 3.5) // (nothing on us now)
    const r = await m.waitFor(() => m.chats().slice(n).find(c => c.includes('되찾았어요') || c.includes('못 갔어요') || c.includes('못 찾은')), 30000)
    check('died again empty-handed right after the respawn: still goes back for the sword', (r || '').includes('되찾았어요') && inv.some(x => nameOf(x) === 'diamond_sword'), m.chats().slice(n).join(' | '))
    ground.length = 0
  }
  { // the list and on/off
    check('!recover: shows on and the list', (await ask('!recover', ['켜짐', '꺼짐'])).includes('diamond'))
    check('!recover add 황금사과', (await ask('!recover add 황금사과', ['추가', '이미'])).includes('golden_apple'))
    check('!recover remove diamond', (await ask('!recover remove diamond', ['뺐어요', '없어요'])).includes('뺐어요'))
    // now a golden apple counts and a diamond sword doesn't
    inv = Array(36).fill(EMPTY); inv[0] = item('golden_apple'); send(); await m.wait(200)
    let n = m.chats().length
    await dieAt(10.5, 10.5)
    await m.waitFor(() => m.chats().slice(n).some(c => c.includes('되찾았어요')), 30000)
    check('added to the list: a golden apple is fetched', m.chats().slice(n).some(c => c.includes('되찾았어요')) && inv.some(x => nameOf(x) === 'golden_apple'), m.chats().slice(n).join(' | '))
    check('!recover off', (await ask('!recover off', ['않을게요'])).includes('않을게요'))
    inv = Array(36).fill(EMPTY); inv[0] = item('golden_apple'); send(); await m.wait(200)
    m.client.emit('move_player', { runtime_id: 1n, position: { x: 0.5, y: 65.62, z: 0.5 }, mode: 'teleport' }); await m.wait(200)
    n = m.chats().length
    await dieAt(-10.5, -10.5)
    await m.wait(5000)
    check('off: doesn\'t go back', !m.chats().slice(n).some(c => c.includes('죽은 자리')) && !m.botState().recover)
    await ask('!recover reset', ['되돌렸어요'])
  }

  { // exploring, died with a diamond sword: going back for it sits on top of the explore job, which then carries on
    // by itself (step 6 — it used to be a then() callback starting a new explore job)
    ground.length = 0
    await ask('!recover on', ['찾으러', '켰어요', '갈게요'])
    inv = Array(36).fill(EMPTY); send(); await m.wait(200)
    m.say('Eking The God', '!explore'); await m.waitFor(() => m.botState().explore, 3000)
    const job0 = m.botState().explore?.job
    inv[0] = item('diamond_sword'); send(); await m.wait(200)
    const n = m.chats().length; const l0 = m.logs.length
    await dieAt(18.5, -6.5)
    const again = await m.waitFor(() => m.chats().slice(n).find(c => c.startsWith('다시 탐험할게요')), 40000)
    const brainLog = m.logs.slice(l0).filter(l => l.includes('[brain] 작업'))
    check('exploring: died, got the sword back, then explored on', m.chats().slice(n).some(c => c.includes('되찾았어요')) && !!again && inv.some(x => nameOf(x) === 'diamond_sword'), m.chats().slice(n).join(' | '))
    check('… going back sat on top of the explore job and handed back to it', brainLog.some(l => l.includes('작업 시작: 탐험 > 아이템 찾으러 가기')) && brainLog.some(l => l.includes('작업 이어서: 탐험 (아이템 찾으러 가기 done)')) && !brainLog.some(l => l.includes('작업 취소: 탐험')), brainLog.map(l => l.split('] ').pop()).join(' | '))
    check('… the same explore job all along', m.botState().explore?.job === job0 && m.botState().explore?.deaths === 1)
    m.say('Eking The God', '!stop'); await m.wait(300)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
