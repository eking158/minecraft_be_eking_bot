// The web page's 3D view (api/voxels): only blocks with a face you could see, round the bot. Run: node test/view3d-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18310 })
const { check, done } = tester(m.print)
const get = async q => { const res = await fetch(`http://127.0.0.1:18310/api/voxels${q || ''}`); return { status: res.status, d: await res.json() } }
// the answer as a set of "x,y,z name" (b.state: the whole Java state)
const blocks = d => {
  const out = new Map(); let i = 0; const plane = d.sx * d.sz
  out.state = new Map()
  d.idx.forEach((step, k) => { i += step; const at = `${d.x0 + i % d.sx},${d.y0 + Math.floor(i / plane)},${d.z0 + Math.floor((i % plane) / d.sx)}`; const st = d.palette[d.pal[k]]; out.state.set(at, st); out.set(at, st.replace(/\[.*/, '')) })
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
    ...(x === -10 && z === 10 ? [{ y: 64, name: 'skeleton_skull', states: { facing_direction: 1 } }] : [])
  ])
  m.client.emit('add_entity', { runtime_id: 902n, unique_id: -902n, entity_type: 'minecraft:cow', position: { x: -2.5, y: 64, z: 4.5 }, yaw: 90, metadata: [] })
  // a banner and a head, with their own data (what colour, which way); a desert librarian and a zombie villager
  const nbt = require('prismarine-nbt')
  const data = (x, y, z, value) => m.client.emit('block_entity_data', { position: { x, y, z }, nbt: nbt.comp({ x: nbt.int(x), y: nbt.int(y), z: nbt.int(z), ...value }) })
  data(-10, 64, 8, { id: nbt.string('Banner'), Base: nbt.int(1), Patterns: nbt.list(nbt.comp([{ Pattern: nbt.string('cr'), Color: nbt.int(15) }, { Pattern: nbt.string('../x'), Color: nbt.int(0) }])) })
  data(-10, 64, 10, { id: nbt.string('Skull'), Rotation: nbt.float(90) })
  m.client.emit('add_entity', { runtime_id: 904n, unique_id: -904n, entity_type: 'minecraft:villager_v2', position: { x: -2.5, y: 64, z: 6.5 }, metadata: [{ key: 'variant', value: 5 }, { key: 'mark_variant', value: 1 }] })
  m.client.emit('add_entity', { runtime_id: 905n, unique_id: -905n, entity_type: 'minecraft:zombie_villager_v2', position: { x: 12.5, y: 64, z: -12.5 }, metadata: [{ key: 'variant', value: 7 }, { key: 'mark_variant', value: 4 }] })
  m.client.emit('add_entity', { runtime_id: 903n, unique_id: -903n, entity_type: 'minecraft:arrow', position: { x: 1.5, y: 65, z: 1.5 }, metadata: [] })
  m.client.emit('add_player', { runtime_id: 990n, username: 'Steve', position: { x: 2.5, y: 65.62, z: 2.5 } })
  m.client.emit('item_registry', { itemstates: [{ runtime_id: 500, name: 'minecraft:oak_boat', component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } }] })
  m.client.emit('add_item_entity', { entity_id_self: -400n, runtime_entity_id: 400n, item: { network_id: 500, count: 1, metadata: 0, has_stack_id: true, stack_id: 7, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }, position: { x: 3.5, y: 64.25, z: -2.5 }, velocity: { x: 0, y: 0, z: 0 }, metadata: [], is_from_fishing: false })
  await m.wait(300)

  const { status, d } = await get('?r=12')
  const b = blocks(d)
  check('200, a 25×33×25 box round the feet', status === 200 && d.sx === 25 && d.sy === 33 && d.sz === 25 && d.y0 === 64 - 16, `${status} ${d.sx}×${d.sy}×${d.sz} y0 ${d.y0}`)
  check('… the grass under us', b.get('0,63,0') === 'grass_block', b.get('0,63,0'))
  check('… the stone right under the grass is buried: not sent', !b.has('0,62,0') && !b.has('0,60,0'), `${b.get('0,62,0')} ${b.get('0,60,0')}`)
  check('… the pillar\'s top and sides', b.get('-4,66,0') === 'stone' && b.get('-4,64,0') === 'stone', `${b.get('-4,66,0')} ${b.get('-4,64,0')}`)
  check('… the pond\'s water, and the stone under it shows through', b.get('6,63,3') === 'water' && b.get('6,62,3') === 'stone', `${b.get('6,63,3')} ${b.get('6,62,3')}`)
  check('… short grass is drawn, and the grass under it too', b.get('2,64,2') === 'short_grass' && b.get('2,63,2') === 'grass_block', `${b.get('2,64,2')} ${b.get('2,63,2')}`)
  check('… Java states: a fence joins the one beside it, the stairs face a way', /east=false/.test(b.state.get('-8,64,-8')) && /west=true/.test(b.state.get('-8,64,-8')) && /east=true/.test(b.state.get('-9,64,-8')) && /^oak_stairs\[.*facing=.*shape=straight/.test(b.state.get('-8,64,8')), [b.state.get('-8,64,-8'), b.state.get('-9,64,-8'), b.state.get('-8,64,8')].join(' · '))
  check('… the cow faces its way, the arrow is among the things', d.mobs.find(x => x.type === 'cow')?.yaw === 90 && d.things.some(t => t.type === 'arrow' && t.y === 65) && !d.mobs.some(x => x.type === 'arrow'), JSON.stringify({ mobs: d.mobs.map(x => [x.type, x.yaw]), things: d.things }))
  check('… the stone over air at the bottom shows (like a cave roof)', b.get('0,58,0') === 'stone', b.get('0,58,0'))
  check('… small: only the surface (well under the box)', d.idx.length < 25 * 25 * 3, `${d.idx.length} blocks`)
  check('… us, the cow and Steve with their feet heights', d.me.y === 64 && d.mobs.some(x => x.type === 'cow' && x.y === 64) && d.players.some(p => p.name === 'Steve' && p.y === 64), JSON.stringify({ me: d.me.y, mobs: d.mobs.map(x => [x.type, x.y]), players: d.players }))
  check('… a dropped item with its height', d.items.some(i => i.id === 'oak_boat' && i.y === 64.25), JSON.stringify(d.items))
  check('… a banner carries its colours, a head its angle (from the block data)', /^black_banner\[base=1,patterns=cr\.15,rotation=0\]$/.test(b.state.get('-10,64,8')) && /^skeleton_skull\[.*rot=90/.test(b.state.get('-10,64,10')), `${b.state.get('-10,64,8')} · ${b.state.get('-10,64,10')}`)
  const cl = t => { const x = d.mobs.find(y => y.type === t); return `${x?.variant}.${x?.biome}` }
  check('… villagers carry job and biome, zombie villagers too', cl('villager_v2') === 'librarian.desert' && cl('zombie_villager_v2') === 'cleric.snow', `${cl('villager_v2')} ${cl('zombie_villager_v2')}`)
  check('radius capped at 32', (await get('?r=500')).d.sx === 65)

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
  }
  {
    const mobs = ['zombie', 'cow', 'sheep', 'pig', 'player', 'creeper', 'skeleton', 'spider', 'villager_v2', 'horse', 'wolf', 'cat', 'chicken', 'enderman', 'iron_golem', 'wither', 'minecart', 'boat', 'armor_stand', 'arrow']
    const none = mobs.filter(t => { const e = M.entityModel(t); return !e || !e.quads.every(x => fs.existsSync(fileOf(x.t))) })
    check('entity models: common mobs and things have the game\'s model and texture', none.length === 0, none.join(' ') || `${mobs.length} kinds`)
    const size = t => { const q = M.entityModel(t).quads; const ys = q.flatMap(x => [x.p[1], x.p[4], x.p[7], x.p[10]]); return [Math.min(...ys), Math.max(...ys)] }
    check('… standing on the ground at their size: a zombie 2 high, a sheep\'s legs down, a cart not floating', size('zombie')[0] === 0 && size('zombie')[1] === 2 && size('sheep')[0] === 0 && size('minecart')[0] === 0, JSON.stringify([size('zombie'), size('sheep'), size('minecart')]))
    check('… a kind picks its texture, a baby is smaller', /siamese/.test(M.entityModel('cat', 'siamese').quads[0].t) && Math.max(...M.entityModel('zombie', '', true).quads.flatMap(x => [x.p[1], x.p[4]])) < 1.6, M.entityModel('cat', 'siamese').quads[0].t)
    const res = await get1(`mc/model/entity/${encodeURIComponent('cow~~0')}.json`); const q = res.body && JSON.parse(res.body)
    const png = q && await get1(q[0].t)
    check('… served: the cow\'s model and its texture; an unknown mob and a path out of the folder: 404', res.status === 200 && png?.status === 200 && png.type === 'image/png' &&
      (await get1('mc/model/entity/no_such_mob~~0.json')).status === 404 && (await get1('mc/bedrock/textures/..%2f..%2fx.png')).status === 404 && (await get1('mc/model/block/%E0%A4%A.json')).status === 404, `${res.status} ${png?.status}`)
    check('… no skin for a player we have none of: 404', (await get1('api/skin?name=Nobody')).status === 404)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})()
