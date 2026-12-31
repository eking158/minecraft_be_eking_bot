// The web page's 3D view (api/voxels): only blocks with a face you could see, round the bot. Run: node test/view3d-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18310 })
const { check, done } = tester(m.print)
const get = async q => { const res = await fetch(`http://127.0.0.1:18310/api/voxels${q || ''}`); return { status: res.status, d: await res.json(), packed: res.headers.get('content-encoding') } }
// the sections of an answer as "x,y,z name" (b.state: the whole Java state)
const blocks = d => {
  const out = new Map(); out.state = new Map()
  for (const [key, s] of Object.entries(d.data)) {
    const [cx, sy, cz] = key.split(',').map(Number); let cell = 0
    for (let i = 0; i < s.c.length; i += 2) { cell += s.c[i]; const at = `${cx * 16 + (cell & 15)},${sy * 16 + (cell >> 8)},${cz * 16 + ((cell >> 4) & 15)}`; const st = s.p[s.c[i + 1]]; out.state.set(at, st); out.set(at, st.replace(/\[.*/, '')) }
  }
  return out
}

;(async () => {
  check('before joining: 503', (await get()).status === 503)
  await m.spawn() // feet at (0.5, 64, 0.5)
  // stone 58..62 under grass at 63; a stone pillar at (-4, 0) 64..66; a pond at x 5..7 (water at 63, stone under it);
  // short grass on (2, 63, 2) (a plant: drawn, and the grass under it still shows); two fences in a row and a stair
  await m.sendTerrain(-1, -1, 0, 0, (x, z) => [
    ...[58, 59, 60, 61, 62].map(y => ({ y, name: 'stone' })),
    { y: 63, name: x >= 5 && x <= 7 ? 'water' : 'grass_block' },
    ...(x === -4 && z === 0 ? [{ y: 64, name: 'stone' }, { y: 65, name: 'stone' }, { y: 66, name: 'stone' }] : []),
    ...(x === 2 && z === 2 ? [{ y: 64, name: 'short_grass' }] : []),
    ...((x === -8 || x === -9) && z === -8 ? [{ y: 64, name: 'oak_fence' }] : []),
    ...(x === -8 && z === 8 ? [{ y: 64, name: 'oak_stairs' }] : []),
    ...(x === -10 && z === 8 ? [{ y: 64, name: 'standing_banner' }] : []),
    ...(x === -10 && z === 10 ? [{ y: 64, name: 'skeleton_skull', states: { facing_direction: 1 } }] : []),
    ...((x === -6 || x === -5) && z === -12 ? [{ y: 64, name: 'cobblestone_wall' }] : []),
    ...((x === 10 || x === 11) && z === 4 ? [{ y: 64, name: 'chest', states: { 'minecraft:cardinal_direction': 'north' } }] : []),
    ...(x === 10 && z === 6 ? [{ y: 64, name: 'flower_pot' }] : []),
    // water running over the grass: a source, then one and two steps down, and a fall two high
    ...(z === -4 && x >= 8 && x <= 10 ? [{ y: 64, name: x === 8 ? 'water' : 'flowing_water', states: { liquid_depth: x - 8 } }] : []),
    ...(x === 13 && z === -4 ? [{ y: 64, name: 'flowing_water', states: { liquid_depth: 8 } }, { y: 65, name: 'water' }] : []),
    ...(x === 10 && z === 8 ? [{ y: 64, name: 'bed' }] : []),
    ...((x === 9 || x === 10) && z === 11 ? [{ y: 64, name: 'trip_wire' }] : []),
    // three beacons on 3×3 iron: under red glass, under stone, and on a base with a block missing
    ...(Math.abs(z + 12) <= 1 && [3, 9, 13].some(c => Math.abs(x - c) <= 1) && !(x === 14 && z === -11) ? [{ y: 64, name: 'iron_block' }] : []),
    ...(z === -12 && [3, 9, 13].includes(x) ? [{ y: 65, name: 'beacon' }] : []),
    ...(z === -12 && x === 3 ? [{ y: 70, name: 'red_stained_glass' }] : []),
    ...(z === -12 && x === 9 ? [{ y: 80, name: 'stone' }] : []),
    // a chorus plant on end stone, branching east and west two up, a flower on each branch and on the trunk
    ...(x === -10 && z === 2 ? [{ y: 64, name: 'end_stone' }, { y: 65, name: 'chorus_plant' }, { y: 66, name: 'chorus_plant' }, { y: 67, name: 'chorus_flower' }] : []),
    ...((x === -11 || x === -9) && z === 2 ? [{ y: 66, name: 'chorus_plant' }, { y: 67, name: 'chorus_flower' }] : []),
    // a weeping vine hanging three long, a vine under a ceiling, redstone climbing a step
    ...(x === -12 && z === 5 ? [{ y: 66, name: 'weeping_vines' }, { y: 67, name: 'weeping_vines' }, { y: 68, name: 'weeping_vines' }, { y: 69, name: 'netherrack' }] : []),
    ...(x === -12 && z === 8 ? [{ y: 66, name: 'vine' }, { y: 67, name: 'stone' }] : []),
    ...(x === -12 && z === 10 ? [{ y: 64, name: 'redstone_wire', states: { redstone_signal: 11 } }] : []),
    // pistons: one out to the side, one out upwards, one in, one with another's arm before it
    ...(x === -14 && z === 12 ? [{ y: 64, name: 'piston', states: { facing_direction: 4 } }] : []),
    ...(x === -13 && z === 12 ? [{ y: 64, name: 'piston_arm_collision', states: { facing_direction: 4 } }] : []),
    ...(x === -14 && z === 14 ? [{ y: 64, name: 'sticky_piston', states: { facing_direction: 1 } }, { y: 65, name: 'sticky_piston_arm_collision', states: { facing_direction: 1 } }] : []),
    ...(x === -12 && z === 14 ? [{ y: 64, name: 'piston', states: { facing_direction: 1 } }] : []),
    ...(x === -12 && z === 12 ? [{ y: 64, name: 'piston', states: { facing_direction: 5 } }] : []),
    ...(x === -11 && z === 10 ? [{ y: 64, name: 'stone' }, { y: 65, name: 'redstone_wire' }] : [])
  ])
  m.client.emit('add_entity', { runtime_id: 902n, unique_id: -902n, entity_type: 'minecraft:cow', position: { x: -2.5, y: 64, z: 4.5 }, yaw: 90, metadata: [] })
  // a banner and a head, with their own data (what colour, which way); a desert librarian and a zombie villager
  const nbt = require('prismarine-nbt')
  const data = (x, y, z, value) => m.client.emit('block_entity_data', { position: { x, y, z }, nbt: nbt.comp({ x: nbt.int(x), y: nbt.int(y), z: nbt.int(z), ...value }) })
  data(-10, 64, 8, { id: nbt.string('Banner'), Base: nbt.int(1), Patterns: nbt.list(nbt.comp([{ Pattern: nbt.string('cr'), Color: nbt.int(15) }, { Pattern: nbt.string('../x'), Color: nbt.int(0) }])) })
  data(-10, 64, 10, { id: nbt.string('Skull'), Rotation: nbt.float(90) })
  m.client.emit('add_entity', { runtime_id: 904n, unique_id: -904n, entity_type: 'minecraft:villager_v2', position: { x: -2.5, y: 64, z: 6.5 }, metadata: [{ key: 'variant', value: 5 }, { key: 'mark_variant', value: 1 }] })
  m.client.emit('add_entity', { runtime_id: 905n, unique_id: -905n, entity_type: 'minecraft:zombie_villager_v2', position: { x: 12.5, y: 64, z: -12.5 }, metadata: [{ key: 'variant', value: 7 }, { key: 'mark_variant', value: 4 }] })
  data(10, 64, 4, { id: nbt.string('Chest'), pairx: nbt.int(11), pairz: nbt.int(4) })
  data(11, 64, 4, { id: nbt.string('Chest'), pairx: nbt.int(10), pairz: nbt.int(4) })
  data(10, 64, 6, { id: nbt.string('FlowerPot'), PlantBlock: nbt.comp({ name: nbt.string('minecraft:poppy') }) })
  data(10, 64, 8, { id: nbt.string('Bed'), color: nbt.byte(11) })
  for (const x of [3, 9, 13]) data(x, 65, -12, { id: nbt.string('Beacon') })
  // a cow on a lead tied to a fence knot, and one let off again
  m.client.emit('add_entity', { runtime_id: 910n, unique_id: -910n, entity_type: 'minecraft:leash_knot', position: { x: -7.5, y: 64.375, z: -7.5 }, metadata: [] })
  m.client.emit('add_entity', { runtime_id: 911n, unique_id: -911n, entity_type: 'minecraft:cow', position: { x: -5.5, y: 64, z: -5.5 }, metadata: [{ key: 'lead_holder_eid', type: 'long', value: -910n }] })
  m.client.emit('add_entity', { runtime_id: 912n, unique_id: -912n, entity_type: 'minecraft:cow', position: { x: -3.5, y: 64, z: -5.5 }, metadata: [{ key: 'lead_holder_eid', type: 'long', value: -1n }] })
  m.client.emit('add_entity', { runtime_id: 903n, unique_id: -903n, entity_type: 'minecraft:arrow', position: { x: 1.5, y: 65, z: 1.5 }, metadata: [] })
  const w3 = m.botState().world; const gravel = w3.stateToRuntime[w3.registry.blocksByName.gravel.defaultState]
  m.client.emit('add_entity', { runtime_id: 906n, unique_id: -906n, entity_type: 'minecraft:falling_block', position: { x: 1.5, y: 66, z: 3.5 }, metadata: [{ key: 'variant', value: gravel }] })
  m.client.emit('add_player', { runtime_id: 990n, username: 'Steve', position: { x: 2.5, y: 65.62, z: 2.5 } })
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 500, name: 'minecraft:oak_boat', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  m.client.emit('add_item_entity', { entity_id_self: -400n, runtime_entity_id: 400n, item: { network_id: 500, count: 1, metadata: 0, has_stack_id: true, stack_id: 7, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }, position: { x: 3.5, y: 64.25, z: -2.5 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
  await m.wait(300)

  const live = async () => (await fetch('http://127.0.0.1:18310/api/entities3d?r=12')).json()
  // a fence standing in the pond, with water in its block (layer 1)
  m.put(6, 63, -8, 'oak_fence')
  m.client.emit('update_block', { position: { x: 6, y: 63, z: -8 }, block_runtime_id: m.sid('water'), flags: {}, layer: 1 })
  const { status, d } = await get('?r=12')
  check('api/voxels: blocks and beacons only (who is around is api/entities3d)', !d.mobs && !d.players && !d.items && !d.leads, Object.keys(d).join())
  Object.assign(d, await live())
  const b = blocks(d)
  check('200, the sections round the feet (every listed one sent the first time)', status === 200 && d.keys.length > 0 && d.keys.every(k => d.data[k]) && d.keys.includes('0,3,0') && d.keys.every(k => Math.abs(Number(k.split(',')[0])) <= 1), `${status} ${d.keys.join(' ')}`)
  check('… the grass under us', b.get('0,63,0') === 'grass_block', b.get('0,63,0'))
  check('… the stone right under the grass is buried: not sent', !b.has('0,62,0') && !b.has('0,60,0'), `${b.get('0,62,0')} ${b.get('0,60,0')}`)
  check('… the pillar\'s top and sides', b.get('-4,66,0') === 'stone' && b.get('-4,64,0') === 'stone', `${b.get('-4,66,0')} ${b.get('-4,64,0')}`)
  check('… the pond\'s water, and the stone under it shows through', b.get('6,63,3') === 'water' && b.get('6,62,3') === 'stone', `${b.get('6,63,3')} ${b.get('6,62,3')}`)
  const water = (x, y, z) => { // (every state sent for that one block: a fence in water is two)
    const s = d.data[`${x >> 4},${y >> 4},${z >> 4}`]; const out = []; let cell = 0
    for (let i = 0; i < s.c.length; i += 2) { cell += s.c[i]; if (cell === (y & 15) * 256 + (z & 15) * 16 + (x & 15)) out.push(s.p[s.c[i + 1]]) }
    return out.join(' ')
  }
  check('… water inside water shows its top only (no walls between two waters, none against stone)', water(6, 63, 3) === 'water[f=up,h=14.14.14.14]' && water(5, 63, 3) === 'water[f=up,h=14.14.14.14]', `${water(6, 63, 3)} · ${water(5, 63, 3)}`)
  check('… a fence in the pond: the water in its block too, and no wall round it', /^water\[f=up,h=14\.14\.14\.14\] oak_fence/.test(water(6, 63, -8)) && water(6, 63, -7) === 'water[f=up,h=14.14.14.14]', `${water(6, 63, -8)} · ${water(6, 63, -7)}`)
  const h = (x, y, z) => /h=([\d.]+)/.exec(water(x, y, z))?.[1].split('.').map(Number) || [] // (north-west, north-east, south-east, south-west)
  check('… running water slopes down, each block meeting the next at one height', h(8, 64, -4)[1] === h(9, 64, -4)[0] && h(9, 64, -4)[1] === h(10, 64, -4)[0] && h(8, 64, -4)[1] > h(9, 64, -4)[1] && h(9, 64, -4)[1] > h(10, 64, -4)[1], [8, 9, 10].map(x => h(x, 64, -4)).join(' | '))
  check('… a fall is whole to its top: full height below, no floor between', water(13, 64, -4) === 'water[f=north-south-west-east,h=16.16.16.16]' && /^water\[f=up-north-south-west-east,/.test(water(13, 65, -4)), `${water(13, 64, -4)} · ${water(13, 65, -4)}`)
  check('… short grass is drawn, and the grass under it too', b.get('2,64,2') === 'short_grass' && b.get('2,63,2') === 'grass_block', `${b.get('2,64,2')} ${b.get('2,63,2')}`)
  check('… Java states: a fence joins the one beside it, the stairs face a way', /east=false/.test(b.state.get('-8,64,-8')) && /west=true/.test(b.state.get('-8,64,-8')) && /east=true/.test(b.state.get('-9,64,-8')) && /^oak_stairs\[.*facing=.*shape=straight/.test(b.state.get('-8,64,8')), [b.state.get('-8,64,-8'), b.state.get('-9,64,-8'), b.state.get('-8,64,8')].join(' · '))
  check('… the cow faces its way, the arrow is among the things', d.mobs.find(x => x.type === 'cow')?.yaw === 90 && d.things.some(t => t.type === 'arrow' && t.y === 65) && !d.mobs.some(x => x.type === 'arrow'), JSON.stringify({ mobs: d.mobs.map(x => [x.type, x.yaw]), things: d.things }))
  check('… a falling block says which block it is', d.things.find(t => t.type === 'falling_block')?.block === 'gravel', JSON.stringify(d.things))
  check('… the stone over air at the bottom shows (like a cave roof)', b.get('0,58,0') === 'stone', b.get('0,58,0'))
  check('… small: only the surface (well under the box)', b.size < 32 * 32 * 6, `${b.size} blocks`)
  check('… us, the cow and Steve with their feet heights', d.me.y === 64 && d.mobs.some(x => x.type === 'cow' && x.y === 64) && d.players.some(p => p.name === 'Steve' && p.y === 64), JSON.stringify({ me: d.me.y, mobs: d.mobs.map(x => [x.type, x.y]), players: d.players }))
  check('… a dropped item with its height', d.items.some(i => i.id === 'oak_boat' && i.y === 64.25), JSON.stringify(d.items))
  check('… a banner carries its colours, a head its angle (from the block data)', /^black_banner\[base=1,patterns=cr\.15,rotation=0\]$/.test(b.state.get('-10,64,8')) && /^skeleton_skull\[.*rot=90/.test(b.state.get('-10,64,10')), `${b.state.get('-10,64,8')} · ${b.state.get('-10,64,10')}`)
  const cl = t => { const x = d.mobs.find(y => y.type === t); return `${x?.variant}.${x?.biome}` }
  check('… villagers carry job and biome, zombie villagers too', cl('villager_v2') === 'librarian.desert' && cl('zombie_villager_v2') === 'cleric.snow', `${cl('villager_v2')} ${cl('zombie_villager_v2')}`)
  // what joins and what is in the block data
  const st = at => b.state.get(at) || ''
  check('… walls join', /east=low/.test(st('-6,64,-12')) && /west=low/.test(st('-5,64,-12')), `${st('-6,64,-12')} · ${st('-5,64,-12')}`)
  check('… a double chest\'s halves, a potted poppy, the bed\'s colour', /pair=(left|right)/.test(st('10,64,4')) && /pair=(left|right)/.test(st('11,64,4')) && st('10,64,4') !== st('11,64,4') && st('10,64,6') === 'potted_poppy' && /^blue_bed\[/.test(st('10,64,8')), [st('10,64,4'), st('11,64,4'), st('10,64,6'), st('10,64,8')].join(' · '))
  check('… tripwire joins the one beside it', /east=true/.test(st('9,64,11')) && /west=true/.test(st('10,64,11')), `${st('9,64,11')} · ${st('10,64,11')}`)
  const on = at => ['down', 'east', 'north', 'south', 'up', 'west'].filter(d => new RegExp(`[\\[,]${d}=true`).test(st(at))).join(' ')
  check('… a chorus plant: down to the end stone, up the trunk, out to both branches and up to their flowers',
    on('-10,65,2') === 'down up' && on('-10,66,2') === 'down east up west' && on('-11,66,2') === 'east up' && on('-9,66,2') === 'up west', ['-10,65,2', '-10,66,2', '-11,66,2', '-9,66,2'].map(on).join(' | '))
  check('… weeping vines: the tip at the bottom, stalk above; a vine under a block lies on it', /^weeping_vines(\[|$)/.test(st('-12,66,5')) && st('-12,67,5') === 'weeping_vines_plant' && on('-12,66,8') === 'up', [st('-12,66,5'), st('-12,67,5'), st('-12,66,8')].join(' · '))
  check('… redstone says how strong its signal is', /power=11/.test(st('-12,64,10')) && /power=0/.test(st('-11,65,10')), `${st('-12,64,10')} · ${st('-11,65,10')}`)
  check('… a piston is out when its own arm is before it', ['-14,64,12', '-14,64,14', '-12,64,14', '-12,64,12'].map(k => /extended=(\w+)/.exec(st(k))?.[1]).join() === 'true,true,false,false', ['-14,64,12', '-14,64,14', '-12,64,14', '-12,64,12'].map(st).join(' · '))
  check('… redstone climbs to the wire on the block beside it', /east=up/.test(st('-12,64,10')) && /west=side/.test(st('-11,65,10')), `${st('-12,64,10')} · ${st('-11,65,10')}`)
  check('lead: the tied cow to its knot (the let-off one not)', d.leads.length === 1 && d.leads[0].u === '-911' && d.leads[0].p[0] === -5.5 && d.leads[0].p[3] === -7.5 && Math.abs(d.leads[0].p[4] - 64.775) < 0.01, JSON.stringify(d.leads))
  const beam = d.beacons.find(x => x.x === 3)
  check('beacon: only the one on a whole base with open sky; red from the glass up', d.beacons.length === 1 && !!beam && beam.parts.length === 2 && beam.parts[0][0] === 66 && beam.parts[0][1] === 0 && beam.parts[1][0] === 70 && beam.parts[1][1] === 0xb02e26 && beam.top === 320, JSON.stringify(d.beacons))
  // health: ours, and a wither's (the bar over it and the panel)
  m.client.emit('add_entity', { runtime_id: 920n, unique_id: -920n, entity_type: 'minecraft:wither', position: { x: 6.5, y: 66, z: -3.5 }, yaw: 0, metadata: [] })
  m.client.emit('update_attributes', { runtime_entity_id: 920n, attributes: [{ name: 'minecraft:health', min: 0, max: 600, current: 411, default: 600, modifiers: [] }], tick: 0n })
  m.client.emit('update_attributes', { runtime_entity_id: 1n, attributes: [{ name: 'minecraft:health', min: 0, max: 20, current: 13, default: 20, modifiers: [] }], tick: 0n })
  await m.wait(100)
  const hp = await live(); const w = hp.mobs.find(x => x.type === 'wither')
  check('health: the wither\'s and our own, with where each is exactly', w?.hp === 411 && w.maxHp === 600 && w.u === '-920' && w.x === 6.5 && hp.me.health === 13 && hp.me.maxHealth === 20 && hp.things.every(t => t.u), JSON.stringify({ w, me: hp.me }))
  // what we wear and hold: the names with the fast answer, their models over the player's (limb by limb)
  const item = (network_id) => ({ network_id, count: 1, metadata: 0, has_stack_id: true, stack_id: network_id, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
  const names = ['diamond_helmet', 'leather_chestplate', 'golden_leggings', 'netherite_boots', 'diamond_sword', 'shield']
  m.client.emit('item_registry', { itemstates: names.map((n, i) => ({ runtime_id: 600 + i, name: `minecraft:${n}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  m.client.emit('inventory_content', { window_id: 'armor', input: [600, 601, 602, 603].map(item), container: { container_id: 'armor' }, storage_item: { network_id: 0 } })
  m.client.emit('inventory_content', { window_id: 'inventory', input: [item(604)], container: { container_id: 'inventory' }, storage_item: { network_id: 0 } })
  m.client.emit('inventory_content', { window_id: 'offhand', input: [item(605)], container: { container_id: 'offhand' }, storage_item: { network_id: 0 } })
  await m.wait(100)
  const g = (await live()).me.gear
  check('gear: what we wear and hold, by name', g?.head === 'diamond_helmet' && g.chest === 'leather_chestplate' && g.legs === 'golden_leggings' && g.feet === 'netherite_boots' && g.hand === 'diamond_sword' && g.off === 'shield', JSON.stringify(g))
  const model = async n => { const r = await fetch(`http://127.0.0.1:18310/mc/model/entity/${encodeURIComponent(n)}.json`); return r.ok ? r.json() : null }
  const worn = await Promise.all(Object.entries(g).map(([slot, it]) => model(`gear~${slot}.${it}~0`)))
  const pictures = [...new Set(worn.flatMap(q => (q || []).map(x => x.t)))]
  const found = await Promise.all(pictures.map(async t => (await fetch(`http://127.0.0.1:18310/${t}`)).ok))
  check('… each has a model on a limb, and every picture it uses is there', worn.every(q => q?.length && q.every(x => x.b)) && found.every(Boolean), `${worn.map(q => q?.length)} ${pictures.filter((_, i) => !found[i])}`)
  check('… the player model says which limb each face is on', [...new Set((await model('player~~0')).map(x => x.b))].sort().join() === 'body,head,leftArm,leftLeg,rightArm,rightLeg')
  // what the bot is doing with its arms, and where it looks (the 3D view's animation)
  const st0 = global.__botState
  Object.assign(st0, { swungAt: Date.now(), shieldUp: true, bow: { slot: 0, startedAt: Date.now() }, eat: { slot: 0 } }); st0.me.pitch = 32.4
  const doing = (await live()).me
  Object.assign(st0, { swungAt: 0, shieldUp: false, bow: null, eat: null }); st0.me.pitch = 0
  const idle = (await live()).me
  check('animation: swinging, drawing, shield, eating and the look up or down; nothing when idle', doing.act.join() === 'swing,bow,shield,eat' && doing.pitch === 32 && idle.act.length === 0, `${doing.act} ${doing.pitch} / ${idle.act}`)
  // the arrow's shaft has its picture (faces whose size isn't given take the face's)
  const flat = (await model('arrow~~0')).filter(q => new Set(q.u.filter((_, i) => i % 2 === 0)).size < 2 || new Set(q.u.filter((_, i) => i % 2 === 1)).size < 2)
  check('the arrow model: every face shows a part of its picture', flat.length === 0, `${flat.length} flat`)
  // the maps' clock: the world's time and the sky (no rain in the dry, snow in the cold)
  const st1 = global.__botState; const biomes = st1.world.registry.biomesByName
  const skyAt = async (biome, rain, thunder = false) => {
    const was = st1.world.biomeAt.bind(st1.world); st1.world.biomeAt = () => ({ name: biome })
    Object.assign(st1, { time: 37500, weather: { rain, thunder } })
    const me = (await live()).me; st1.world.biomeAt = was
    return me
  }
  const skies = [(await skyAt('plains', false)).sky, (await skyAt('plains', true)).sky, (await skyAt('plains', true, true)).sky, (await skyAt('desert', true)).sky, (await skyAt('ice_plains', true)).sky]
  const timed = await skyAt('desert', false)
  check('clock: the time, and clear / rain / thunder / cloudy in a desert / snow in the cold', skies.join() === 'clear,rain,thunder,cloudy,snow' && Math.abs(timed.time - 37500) < 40 && !!biomes.desert, `${skies} ${timed.time}`)
  // what the page has isn't sent again; a changed block or block data sends its section
  const same = (await get(`?r=12&have=${d.have}`)).d
  check('… asked again with what we have: the same keys, no blocks', same.keys.length === d.keys.length && Object.keys(same.data).length === 0, `${Object.keys(same.data).length} sent`)
  m.put(-8, 64, -12, 'glass')
  data(10, 64, 8, { id: nbt.string('Bed'), color: nbt.byte(14) })
  await m.wait(100)
  const changed = (await get(`?r=12&have=${d.have}`)).d
  const sent = Object.keys(changed.data)
  check('… after a change, only the changed sections', sent.length >= 1 && sent.length < d.keys.length && /red_bed/.test(JSON.stringify(changed.data)) && /"glass"/.test(JSON.stringify(changed.data)), `${sent.join(' ')} of ${d.keys.length}`)
  const other = (await get('?r=12&have=zz.99.0.0.0.0.0.0')).d
  check('… a "have" from before a restart: everything again', Object.keys(other.data).length === other.keys.length, `${Object.keys(other.data).length}/${other.keys.length}`)
  const far = await get('?r=500')
  check('radius capped at 128, up and down 48; a big answer is packed', far.d.have.split('.').slice(2).join() === [-8, 8, 1, 7, -8, 8].join() && far.packed === 'gzip', `${far.d.have} ${far.packed}`)

  // the game's own shapes: blocks (mc/model/block/<Java state>.json) and mobs (mc/model/entity/<type>~<kind>~<baby>.json)
  const fs = require('fs'); const path = require('path')
  const M = require('../models'); const { assetRoot } = require('../webassets')
  const R = require('prismarine-registry')('bedrock_1.26.0')
  const fileOf = t => t.startsWith('mc/tex/') ? path.join(assetRoot(), t.slice(7)) : path.join(__dirname, '..', 'assets', 'bedrock', t.slice('mc/bedrock/'.length))
  const common = ['grass_block', 'stone', 'dirt', 'oak_log', 'oak_leaves', 'water', 'flowing_water', 'lava', 'sand', 'deepslate', 'cobblestone', 'oak_planks', 'glass', 'snow_layer', 'netherrack',
    'sandstone', 'coal_ore', 'grass_path', 'hardened_clay', 'lit_furnace', 'oak_stairs', 'oak_slab', 'oak_fence', 'fence_gate', 'wooden_door', 'trapdoor', 'torch', 'lantern', 'ladder', 'rail',
    'short_grass', 'poppy', 'wheat', 'farmland', 'chest', 'bed', 'standing_sign', 'wall_sign', 'anvil', 'cauldron', 'hopper', 'cobblestone_wall', 'glass_pane', 'iron_bars', 'vine', 'white_carpet', 'hard_glass']
  const bad = []
  for (const n of common) {
    const st = R.blockStates.find(x => x.name.replace('minecraft:', '') === n)
    const q = st && M.blockModel(M.stateString(M.javaState(st))).quads
    if (!q?.length || !q.every(x => fs.existsSync(fileOf(x.t)))) bad.push(n)
  }
  check('models: common Bedrock blocks have a shape, every face with a texture file', bad.length === 0, bad.join(' ') || `${common.length} blocks`)
  const tops = q => Math.max(...q.flatMap(x => [x.p[1], x.p[4], x.p[7], x.p[10]]))
  const shape = st => M.blockModel(st).quads
  check('… a stair is two steps, a slab half a block, a torch thin, grass two crossed planes',
    shape('oak_stairs[facing=east,half=bottom,shape=straight]').length === 11 && tops(shape('oak_slab[type=bottom]')) === 0.5 && shape('torch').some(x => x.p[0] > 0.4 && x.p[0] < 0.6) && shape('short_grass').length === 4 && M.blockModel('stone').full && !M.blockModel('oak_slab[type=bottom]').full,
    [shape('oak_stairs[facing=east,half=bottom,shape=straight]').length, tops(shape('oak_slab[type=bottom]')), shape('short_grass').length].join(' '))
  const get1 = async p => { const res = await fetch(`http://127.0.0.1:18310/${p}`); return { status: res.status, type: res.headers.get('content-type'), body: res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null } }
  {
    const low = t => Math.min(...M.entityModel(t).quads.flatMap(q => [q.p[1], q.p[4], q.p[7], q.p[10]]))
    check('… a squid stands on the ground, lightning draws nothing', low('squid') === 0 && M.entityModel('lightning_bolt').quads.length === 0, `${low('squid')}`)
    const slope = M.blockModel('water[f=up-east,h=14.8.8.14]').quads // (its top, and the lower east side)
    check('model: water with the faces and the corner heights asked for', slope.length === 2 && slope[0].p.filter((v, i) => i % 3 === 1).sort().join() === '0.5,0.5,0.875,0.875' && Math.max(...slope[1].p.filter((v, i) => i % 3 === 1)) === 0.5 && Math.min(...slope[1].u.filter((v, i) => i % 2)) === 0.5, JSON.stringify(slope.map(q => q.p)))
    const chest = M.blockModel('chest[facing=north,pair=left,type=right,waterlogged=false]').quads
    const frame = M.blockModel(M.stateString(M.javaState({ name: 'minecraft:frame', states: { facing_direction: { value: 3 } } }))).quads
    check('models: half a double chest reaches to the side, an item frame is a thin panel on its wall', Math.max(...chest.flatMap(q => [q.p[0], q.p[3]])) === 1 && chest.every(x => /normal_left/.test(x.t) && fs.existsSync(fileOf(x.t))) && frame.every(x => [2, 5, 8, 11].every(i => x.p[i] <= 0.1) && fs.existsSync(fileOf(x.t))), `${chest.length} ${frame.length}`)
  }
  {
    const faces = (n, bits) => { const j = M.javaState({ name: `minecraft:${n}`, states: { huge_mushroom_bits: { value: bits } } }); return `${j.name}:${Object.keys(j.props).filter(k => j.props[k] === 'true').join(' ')}` }
    check('models: mushroom blocks show their cap and stem where the game does', faces('red_mushroom_block', 1) === 'red_mushroom_block:north up west' && faces('mushroom_stem', 10) === 'mushroom_stem:east north south west' && faces('brown_mushroom_block', 15) === 'mushroom_stem:down east north south up west' && faces('brown_mushroom_block', 0) === 'brown_mushroom_block:', [faces('red_mushroom_block', 1), faces('mushroom_stem', 10)].join(' · '))
    check('… a joined chorus plant has its arms', M.blockModel('chorus_plant[down=true,east=true,north=false,south=false,up=true,west=true]').quads.length > M.blockModel('chorus_plant[down=false,east=false,north=false,south=false,up=false,west=false]').quads.length, 'chorus')
  }
  {
    const head = st => M.blockModel(st).quads
    const bad = ['skeleton_skull[rot=0]', 'wither_skeleton_wall_skull[facing=east]', 'zombie_head[rot=45]', 'creeper_wall_head[facing=north]', 'player_head[rot=0]', 'dragon_head[rot=0]', 'piglin_head[rot=0]', 'black_banner[base=1,patterns=cr.15,rotation=4]', 'black_wall_banner[base=15,facing=west,ominous=1]']
      .filter(st => !head(st)?.every(x => /\/tex\/entity\//.test(x.t) && fs.existsSync(fileOf(x.t))))
    check('models: heads and banners use their own textures', bad.length === 0, bad.join(' ') || 'ok')
    const flag = head('black_banner[base=1,patterns=cr.15,rotation=0]')
    check('… a banner: red flag, a white cross over it (see-through part); an ominous one has 8 patterns', flag.some(x => /banner\/base\.png/.test(x.t) && x.c === 0xb02e26) && flag.some(x => /banner\/cross\.png/.test(x.t) && x.c === 0xf9fffe && x.a) && new Set(head('black_wall_banner[base=15,facing=west,ominous=1]').filter(x => x.a).map(x => `${x.t} ${x.c}`)).size === 8, `${flag.length}`)
    check('… a piston head is not a mob\'s head', !head('piston_head[facing=up,short=false,type=normal]').some(x => /entity/.test(x.t)), 'piston')
    const layers = (t, v, baby) => [...new Set(M.entityModel(t, v, baby).quads.map(x => x.t.replace(/.*villager2\//, '')))].join(' ')
    check('… villager clothes: biome and job over the body, no job on a baby', layers('villager_v2', 'mason.desert') === 'villager.png biomes/biome_desert.png professions/stonemason.png' && layers('villager_v2', 'librarian.snow', true) === 'villager_baby.png biomes/biome_snow_baby.png' && /professions\/cleric/.test(layers('zombie_villager_v2', 'cleric.swamp')), `${layers('villager_v2', 'mason.desert')} | ${layers('villager_v2', 'librarian.snow', true)}`)
    const wool = v => M.entityModel('sheep', v).quads.filter(x => /_wool\.png$/.test(x.t))
    check('… a sheep\'s wool is dyed its colour (white when none), a baby\'s too', wool('14').length > 0 && wool('14').every(x => x.c === 0xb02e26 && fs.existsSync(fileOf(x.t))) && wool('')[0].c === 0xf9fffe && M.entityModel('sheep', '15', true).quads.some(x => /sheep_baby_wool/.test(x.t) && x.c === 0x1d1d21), `${wool('14').length}`)
    const tex = (t, v) => M.entityModel(t, v, true).quads[0].t.replace(/.*\//, '')
    check('… babies wear their own pictures', tex('sheep', '') === 'sheep_baby.png' && /baby/.test(tex('pig', 'warm')) && /baby/.test(tex('cat', 'siamese')) && !/baby/.test(M.entityModel('cat', 'siamese').quads[0].t), [tex('sheep', ''), tex('pig', 'warm'), tex('cat', 'siamese')].join(' '))
    const { decodePng } = require('../webassets')
    const alpha = (n, x, y) => { const p = decodePng(fs.readFileSync(path.join(__dirname, '..', 'assets', 'bedrock', 'textures', 'entity', 'sheep', n))); return p.data[(y * p.width + x) * 4 + 3] }
    check('… a sheep\'s face: skin drawn, not dyed, and the wool\'s face hole stays open', alpha('sheep.png', 10, 10) === 255 && alpha('sheep_wool.png', 10, 10) === 0 && alpha('sheep.png', 0, 0) === 0, [alpha('sheep.png', 10, 10), alpha('sheep_wool.png', 10, 10), alpha('sheep.png', 0, 0)].join(' '))
  }
  {
    const res = await get1(`mc/model/block/${encodeURIComponent('grass_block[snowy=false]')}.json`); const q = res.body && JSON.parse(res.body)
    check('… served: a grass block\'s quads, the top tinted green, the sides not', res.status === 200 && q.some(x => /grass_block_top/.test(x.t) && x.c === 0x91bd59) && q.some(x => /grass_block_side\.png/.test(x.t) && !x.c), `${res.status} ${q?.length}`)
    const leaf = JSON.parse((await get1(`mc/model/block/${encodeURIComponent('leaf_litter[facing=north,segment_amount=4]')}.json`)).body)
    check('… fallen leaves are brown, not the picture\'s own grey', leaf.length > 0 && leaf.every(x => x.c === 0xa37546), leaf[0] && leaf[0].c.toString(16))
  }
  {
    const mobs = ['leash_knot', 'tnt', 'squid', 'zombie', 'cow', 'sheep', 'pig', 'player', 'creeper', 'skeleton', 'spider', 'villager_v2', 'horse', 'wolf', 'cat', 'chicken', 'enderman', 'iron_golem', 'wither', 'minecart', 'boat', 'armor_stand', 'arrow']
    const none = mobs.filter(t => { const e = M.entityModel(t); return !e || !e.quads.every(x => fs.existsSync(fileOf(x.t))) })
    check('entity models: common mobs and things have the game\'s model and texture', none.length === 0, none.join(' ') || `${mobs.length} kinds`)
    // (what has no model is in the page's V3D_SPRITES, and its picture is served; otherwise it is a yellow box)
    const sprites = [...fs.readFileSync(path.join(__dirname, '..', 'status.html'), 'utf8').match(/const V3D_SPRITES = \{([\s\S]*?)\n\}/)[1].matchAll(/(\w+): \['([^']+)'/g)]
    const bare = ['xp_orb', 'fireball', 'small_fireball', 'dragon_fireball', 'snowball', 'egg', 'ender_pearl', 'splash_potion', 'thrown_trident', 'fireworks_rocket', 'fishing_hook', 'wind_charge_projectile'].filter(t => !M.entityModel(t) && !sprites.some(([, n]) => n === t))
    const lost = []; for (const [, n, file] of sprites) if ((await get1(`mc/bedrock/textures/${file}.png`)).status !== 200) lost.push(n)
    check('… what has no model has a picture, and it is served', sprites.length === 4 && !bare.length && !lost.length, `${sprites.map(x => x[1])} / ${bare} / ${lost}`)
    const size = t => { const q = M.entityModel(t).quads; const ys = q.flatMap(x => [x.p[1], x.p[4], x.p[7], x.p[10]]); return [Math.min(...ys), Math.max(...ys)] }
    check('… standing on the ground at their size: a zombie 2 high, a sheep\'s legs down, a cart not floating', size('zombie')[0] === 0 && size('zombie')[1] === 2 && size('sheep')[0] === 0 && size('minecart')[0] === 0, JSON.stringify([size('zombie'), size('sheep'), size('minecart')]))
    check('… a kind picks its texture, a baby is smaller', /siamese/.test(M.entityModel('cat', 'siamese').quads[0].t) && Math.max(...M.entityModel('zombie', '', true).quads.flatMap(x => [x.p[1], x.p[4]])) < 1.6, M.entityModel('cat', 'siamese').quads[0].t)
    // (their files hold the bodies standing up: laid down, a long box along z; a wolf's tail out behind its rump)
    const zs = q => [q.p[2], q.p[5], q.p[8], q.p[11]]; const span = q => Math.max(...zs(q)) - Math.min(...zs(q))
    const long = { cat: 16, ocelot: 16, wolf: 9, fox: 11, polar_bear: 14, llama: 18 } // (the body's length, in 16ths)
    const lies = Object.keys(long).filter(t => M.entityModel(t).quads.some(q => span(q) >= long[t] / 16))
    check('… cats, wolves, foxes, bears and llamas lie along the ground, a wolf\'s tail behind it', lies.length === Object.keys(long).length && Math.max(...M.entityModel('wolf').quads.flatMap(zs)) > 0.7, `${lies.join(' ')} ${Math.max(...M.entityModel('wolf').quads.flatMap(zs))}`)
    const res = await get1(`mc/model/entity/${encodeURIComponent('cow~~0')}.json`); const q = res.body && JSON.parse(res.body)
    const png = q && await get1(q[0].t)
    check('… served: the cow\'s model and its texture; an unknown mob and a path out of the folder: 404', res.status === 200 && png?.status === 200 && png.type === 'image/png' &&
      (await get1('mc/model/entity/no_such_mob~~0.json')).status === 404 && (await get1('mc/bedrock/textures/..%2f..%2fx.png')).status === 404 && (await get1('mc/model/block/%E0%A4%A.json')).status === 404, `${res.status} ${png?.status}`)
    check('… no skin for a player we have none of: 404', (await get1('api/skin?name=Nobody')).status === 404)
  }
  { // the page's block half, run on stand-ins: one answer without a bot (the manager busy, a bot slow to reply) is not the
    // bot gone — taking its blocks away at once showed the flat far-off terrain round it until they were fetched again
    const html = fs.readFileSync(path.join(__dirname, '..', 'status.html'), 'utf8')
    const from = html.indexOf('async function v3dLoad ()'); const src = html.slice(from, html.indexOf('\n}\n', from) + 3)
    let now = 1000
    const v3d = { on: true, three: { beams: {} }, busy: false, origin: {}, view: 'w|overworld', r: 24, bots: new Map(), sections: new Map(), blocks: null, beamSig: '[]', live: null }
    const stand = {
      v3d, document: { hidden: false }, $: () => ({ value: '24' }), MV: { dim: 'overworld' }, performance: { now: () => now }, v3dDim: d => d, v3dRy: () => 16,
      v3dNote: () => {}, v3dCut: () => {}, v3dDrop: () => {}, v3dBeam: async () => null, v3dBuild: async (boxes, r) => { v3d.blocks = { boxes, r } },
      fetch: async url => { const n = url.startsWith('/b/b/') ? 'b' : 'a'; return { ok: true, json: async () => ({ dimension: 'overworld', have: n, data: { [n]: {} }, keys: [n], me: { x: n === 'a' ? 0 : 500, y: 64, z: 0 }, beacons: [] }) } }
    }
    const load = new Function(...Object.keys(stand), `${src}; return v3dLoad`)(...Object.values(stand))
    const after = async (ms, ...names) => { now += ms; v3d.live = { bots: names.map(name => ({ name })) }; await load(); return `${v3d.blocks?.boxes.length} ${[...v3d.sections.keys()].sort().join('')}` }
    const both = await after(0, 'a', 'b')
    const once = await after(3000, 'a')
    check('3D page: a bot missing from one answer keeps its blocks', both === '2 ab' && once === '2 ab', `${both} → ${once}`)
    await after(3000, 'a', 'b')
    const again = [await after(9000, 'a'), await after(9000, 'a')]
    check('… back and missing again: counted anew', again[0] === '2 ab' && again[1] === '2 ab', again.join(' / '))
    const gone = await after(2000, 'a')
    check('… missing for 10 s: its blocks are taken away', gone === '1 a', gone)
  }
  { // what stands over a mob's head
    const html = fs.readFileSync(path.join(__dirname, '..', 'status.html'), 'utf8')
    const from = html.indexOf("const nm = m.nametag || ''"); const src = html.slice(from, html.indexOf('\n', html.indexOf('const tag = ', from)))
    const tag = new Function('m', `${html.match(/const horseLines = .*/)[0]}\n${src}; return JSON.stringify(tag)`)
    check('3D page: a goat\'s kind on the line under its name', tag({ type: 'goat', ko: '울부짖는 염소', nametag: '메리' }) === '["메리",null,"#dc2626","울부짖는 염소"]', tag({ type: 'goat', ko: '울부짖는 염소', nametag: '메리' }))
    check('… and without a name tag', tag({ type: 'goat', ko: '염소' }) === '["",null,"#dc2626","염소"]', tag({ type: 'goat', ko: '염소' }))
    check('… a horse and the others as before', tag({ type: 'horse', ko: '말', horse: { speed: 9, hp: 20, maxHp: 30 } }) === `["",${20 / 30},"#dc2626","속도 9블록/초 · 체력 20/30"]` && tag({ type: 'cow', ko: '소', nametag: '메리' }) === '["메리"]' && tag({ type: 'cow', ko: '소' }) === 'null')
  }
  { // the health panels over the 3D picture: every bot of the world shown, also those in another dimension
    const html = fs.readFileSync(path.join(__dirname, '..', 'status.html'), 'utf8')
    const from = html.indexOf('function v3dHud (d)'); const src = html.match(/const worldBots = .*/)[0] + '\n' + html.slice(from, html.indexOf('\n}\n', from) + 3)
    const bot = (name, health, dim, o) => ({ name, health, dim, world: 'w', online: true, ...o })
    const shown = (managed, botStats, bots) => {
      let got; const ctx = { clearRect () {} }; const cv = { getContext: () => ctx }
      const stand = { MV: { world: 'w', botStats }, $: () => cv, devicePixelRatio: 1, bossSeen () {}, bossBars () {}, drawClock () {}, v3dManaged: () => managed, botBars: list => { got = list } }
      new Function(...Object.keys(stand), `${src}; return v3dHud`)(...Object.values(stand))({ bots, mobs: [] })
      return got.map(b => `${b.name} ${b.health}`).join()
    }
    const all = [bot('a', 20, 'overworld'), bot('b', 9, 'nether'), bot('c', 20, 'overworld', { world: 'other' }), bot('d', 20, 'end', { online: false })]
    const near = [{ name: 'a', me: { name: 'GT-a', health: 15 } }]
    check('3D page: health bars of every dimension\'s bots, the ones in view with their newest health', shown(true, all, near) === 'a 15,b 9', shown(true, all, near))
    check('… no bot in the dimension shown: the others still there', shown(true, all, []) === 'a 20,b 9', shown(true, all, []))
    check('… a bot on its own: itself', shown(false, undefined, [{ name: '', me: { name: 'GT-a', health: 15 } }]) === 'GT-a 15')
  }
  { // a click on a block, the ray's hits made up (nearest first): which block, where one stands there, a double chest's other half
    const html = fs.readFileSync(path.join(__dirname, '..', 'status.html'), 'utf8')
    const from = html.indexOf('function v3dBlockAt (e)'); const src = html.slice(from, html.indexOf('function v3dPickClose', from))
    let hits = []; let ground = []
    const full = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }; const flat = { ...full, max: { x: 1, y: 0.06, z: 1 } }
    const hit = (state, at, instanceId = 0, boundingBox = full, distance = 5) => ({ instanceId, distance, object: { userData: { state, at }, geometry: { boundingBox } } })
    const land = (x, y, z, distance) => ({ distance, point: { x, y, z }, face: { normal: { x: 0, y: 1, z: 0 } } })
    const v3d = { origin: { x: 100, y: 60, z: -100 }, blocks: { group: { children: [] } }, three: { ground: {}, cut: { min: { value: [{ x: -8, y: -8, z: -8 }] }, max: { value: [{ x: 8, y: 8, z: 8 }] } }, renderer: { domElement: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } }, THREE: { Raycaster: class { setFromCamera () {} intersectObject (o) { return o === v3d.three.ground ? ground : hits } }, Vector2: class {} } } }
    const { clicked, portalOf } = new Function('v3d', `${src}; return { clicked: v3dBlockAt, portalOf: v3dPortalOf }`)(v3d); const on = (...h) => { hits = h; return clicked({ clientX: 5, clientY: 5 }) }
    const at = c => c && `${c.name} ${c.x},${c.y},${c.z} ^${c.stand}`
    const barrel = on(hit('water', [0, 0, 0]), hit('red_stained_glass', [0, 0, 1]), hit('barrel[facing=up]', [1, 2, 3, 4, 5, 6], 1))
    check('3D page: a click on a barrel, through water and glass: where it is', at(barrel) === 'barrel 4,5,6 ^6', at(barrel))
    check('… a block in front of a chest: the block; nothing there: nothing', at(on(hit('stone', [0, 7, 0]), hit('chest', [1, 1, 1]))) === 'stone 0,7,0 ^8' && at(on(hit('water', [0, 1, 0]), hit('sand', [0, 0, 0]))) === 'water 0,1,0 ^2' && on() === null)
    check('… on a carpet one stands in its own cell', on(hit('red_carpet', [0, 7, 0], 0, flat)).stand === 7)
    ground = [land(0, 3, 0, 2), land(20.4, 5, 30.7, 9)]
    const far = on()
    check('… the terrain further off, not where the real blocks are drawn instead of it', far.land && at(far) === ' 120,64,-70 ^65', at(far))
    check('… whichever is nearer', at(on(hit('stone', [0, 7, 0]))) === 'stone 0,7,0 ^8'); ground = []
    v3d.blocks.group.children = [{ userData: { state: 'nether_portal[axis=x]', at: [5, 66, 5, 5, 65, 5, 6, 65, 5, 5, 64, 5, 50, 64, 5] } }]
    const lowest = c => { const l = portalOf(c); return `${l.length} ${l[0] && [l[0].x, l[0].y, l[0].z]}` }
    check('… a portal, or its frame: its lowest block, not another portal\'s', lowest({ name: 'nether_portal', x: 5, y: 66, z: 5 }) === '4 5,64,5' && lowest({ name: 'obsidian', x: 5, y: 63, z: 5 }) === '4 5,64,5' && portalOf({ name: 'stone', x: 5, y: 63, z: 5 }).length === 0, lowest({ name: 'obsidian', x: 5, y: 63, z: 5 }))
    // (the two halves as the bot really sends them: x 10 and 11, z 4)
    const { state } = blocks((await get('?r=24')).d); const half = x => on(hit(state.get(`${x},64,4`), [x, 64, 4])).other
    check('… a double chest: each half knows the other', half(10)?.x === 11 && half(10).z === 4 && half(11)?.x === 10 && half(11).z === 4, JSON.stringify([half(10), half(11)]))
  }

  { // work areas: the box of a job set with a command, until it is cancelled or finished
    const areas = async () => JSON.stringify((await live()).areas)
    check('areas: none without a job', await areas() === '[]', await areas())
    await m.say('Steve', '!dig 40 63 -20 30 58 -10'); await m.wait(200)
    const box = '[{"dim":"overworld","x1":30,"y1":58,"z1":-20,"x2":40,"y2":63,"z2":-10}]'
    check('… !dig: its box, lowest and highest cells', await areas() === box, await areas())
    await m.say('Steve', '!dig stop'); await m.wait(200)
    check('… stopped: still there', await areas() === box, await areas())
    await m.say('Steve', '!dig cancel'); await m.wait(200)
    check('… cancelled: gone', await areas() === '[]', await areas())
    // the page: the jobs' boxes and the one being chosen on the 2D map, each box once, only this dimension's
    const html = fs.readFileSync(path.join(__dirname, '..', 'status.html'), 'utf8')
    const v3d = {}; const MV = { world: 'w', dim: 'overworld', dig: null }
    const boxes = new Function('v3d', 'MV', `${html.match(/const digHere = .*/)[0]}\n${html.match(/const v3dDim = .*/)[0]}\n${html.match(/function v3dAreas \([\s\S]*?\n\}/)[0]}; return v3dAreas`)(v3d, MV)
    const job = { dim: 'overworld', x1: 1, y1: 60, z1: 1, x2: 4, y2: 63, z2: 9 }
    v3d.live = {}; check('page: a bot not restarted yet sends none', boxes().length === 0)
    v3d.live = { areas: [job, job, { ...job, dim: 'nether' }] }
    check('page: one box for two bots on the same, none of another dimension', JSON.stringify(boxes()) === '[[1,60,1,4,63,9]]', JSON.stringify(boxes()))
    MV.dig = { world: 'w', dim: 'overworld', n: 2, B: { x1: 20, y1: '70', z1: 5, x2: 10, y2: '', z2: 0 } }
    check('… being chosen, a height still missing: not yet', boxes().length === 1)
    MV.dig.B.y2 = '65'
    check('… being chosen: whichever way round it was clicked', JSON.stringify(boxes()[1]) === '[10,65,0,20,70,5]', JSON.stringify(boxes()))
    { // the 2D map: the same boxes, asked for as the 3D does (nothing to choose there: MV.dig aside)
      const load = html.match(/async function loadAreas \(\) \{[\s\S]*?\n\}/)?.[0]; const asked2 = []; let answer = { areas: [job, job, { ...job, dim: 'nether' }] }; let ok = true
      const make = managed => new Function('v3d', 'MV', 'v3dManaged', 'fetch', 'requestDraw', `${html.match(/const digHere = .*/)[0]}\n${html.match(/const v3dDim = .*/)[0]}\n${html.match(/function v3dAreas \([\s\S]*?\n\}/)[0]}\n${load}\n${html.match(/const areasHere = .*/)?.[0]}; return { loadAreas, areasHere }`)(v3d, MV, () => managed, async url => { asked2.push(url); return { ok, json: async () => answer } }, () => {})
      const tab = make(true); v3d.on = false; await tab.loadAreas()
      check('2D map: the jobs\' boxes, each once, only this dimension\'s', JSON.stringify(tab.areasHere()) === '[[1,60,1,4,63,9]]' && /world=w&dim=overworld/.test(asked2[0]), `${asked2} ${JSON.stringify(tab.areasHere())}`)
      ok = false; await tab.loadAreas(); check('… no answer once: still shown', tab.areasHere().length === 1); ok = true
      MV.dim = 'nether'; check('… another dimension chosen: not the old one\'s', tab.areasHere().length === 0); MV.dim = 'overworld'
      answer = { areas: [] }; await tab.loadAreas(); check('… cancelled or finished: gone', tab.areasHere().length === 0)
      answer = { areas: [job] }; const own = make(false); MV.meta = { current: 'w' }; await own.loadAreas(); const here = own.areasHere().length; MV.meta = { current: 'other' }; await own.loadAreas()
      check('… a bot\'s own page: its jobs, not on another world\'s map', here === 1 && own.areasHere().length === 0, `${here}`)
      delete MV.meta
    }
    // the two spots clicked → lowest and highest x, z, and the heights of the ground in between from the world map
    const asked = []; const ground = (x, z) => (x === -3 && z === 4 ? 90 : x === 2 && z === 0 ? 61 : x === 9 && z === 0 ? 50 : x === 1 && z === 1 ? null : 70)
    const fetchMap = async url => {
      const q = new URL(url, 'http://x').searchParams; const [tx, tz] = [Number(q.get('x')), Number(q.get('z'))]; asked.push(`${tx},${tz}`)
      if (tz < 0) return { status: 204 } // (nobody has been there)
      const h = new Uint8Array(65536); for (let i = 0; i < 65536; i++) { const y = ground(tx * 256 + i % 256, tz * 256 + (i >> 8)); h[i] = y == null ? 0 : y + 64 }
      return { status: 200, arrayBuffer: async () => h.buffer }
    }
    const src = `${html.match(/const TREE_SIDE = .*/)?.[0]}\n${html.match(/async function areaHeights \([\s\S]*?\n\}/)?.[0]}`
    const range = new Function('MV', 'tileDim', 'fetch', `${src}; return areaHeights`)({ world: 'w' }, () => 'overworld', fetchMap)
    const got = await range({ x1: -5, z1: 0, x2: 5, z2: 6 })
    check('page: the area\'s lowest and highest ground, over two map tiles', got?.y1 === 61 && got.y2 === 90 && got.unseen === 1 && asked.includes('-1,0') && asked.includes('0,0'), JSON.stringify(got))
    check('… for trees also the ground just outside (under a crown it can\'t be seen)', got.treeY1 === 50, JSON.stringify(got))
    check('… nothing seen there yet: left blank', await range({ x1: 0, z1: -90, x2: 5, z2: -80 }) === null)
    asked.length = 0; check('… wider than any job may be: not even looked up', await range({ x1: 0, z1: 0, x2: 900, z2: 5 }) === null && !asked.length)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})()
