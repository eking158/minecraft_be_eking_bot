// The web page's 3D view (api/voxels): only blocks with a face you could see, round the bot. Run: node test/view3d-test.js
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18310 })
const { check, done } = tester(m.print)
const get = async q => { const res = await fetch(`http://127.0.0.1:18310/api/voxels${q || ''}`); return { status: res.status, d: await res.json() } }
// the answer as a set of "x,y,z name"
const blocks = d => {
  const out = new Map(); let i = 0; const plane = d.sx * d.sz
  d.idx.forEach((step, k) => { i += step; out.set(`${d.x0 + i % d.sx},${d.y0 + Math.floor(i / plane)},${d.z0 + Math.floor((i % plane) / d.sx)}`, d.palette[d.pal[k]]) })
  return out
}

;(async () => {
  check('before joining: 503', (await get()).status === 503)
  await m.spawn() // feet at (0.5, 64, 0.5)
  // stone 58..62 under grass at 63; a stone pillar at (-4, 0) 64..66; a pond at x 5..7 (water at 63, stone under it);
  // short grass on (2, 63, 2) (not drawn, the grass under it still shows)
  await m.sendTerrain(-1, -1, 0, 0, (x, z) => [
    ...[58, 59, 60, 61, 62].map(y => ({ y, name: 'stone' })),
    { y: 63, name: x >= 5 && x <= 7 ? 'water' : 'grass_block' },
    ...(x === -4 && z === 0 ? [{ y: 64, name: 'stone' }, { y: 65, name: 'stone' }, { y: 66, name: 'stone' }] : []),
    ...(x === 2 && z === 2 ? [{ y: 64, name: 'short_grass' }] : [])
  ])
  m.client.emit('add_entity', { runtime_id: 902n, unique_id: -902n, entity_type: 'minecraft:cow', position: { x: -2.5, y: 64, z: 4.5 }, metadata: [] })
  m.client.emit('add_player', { runtime_id: 990n, username: 'Steve', position: { x: 2.5, y: 65.62, z: 2.5 } })
  await m.wait(300)

  const { status, d } = await get('?r=12')
  const b = blocks(d)
  check('200, a 25×33×25 box round the feet', status === 200 && d.sx === 25 && d.sy === 33 && d.sz === 25 && d.y0 === 64 - 16, `${status} ${d.sx}×${d.sy}×${d.sz} y0 ${d.y0}`)
  check('… the grass under us', b.get('0,63,0') === 'grass_block', b.get('0,63,0'))
  check('… the stone right under the grass is buried: not sent', !b.has('0,62,0') && !b.has('0,60,0'), `${b.get('0,62,0')} ${b.get('0,60,0')}`)
  check('… the pillar\'s top and sides', b.get('-4,66,0') === 'stone' && b.get('-4,64,0') === 'stone', `${b.get('-4,66,0')} ${b.get('-4,64,0')}`)
  check('… the pond\'s water, and the stone under it shows through', b.get('6,63,3') === 'water' && b.get('6,62,3') === 'stone', `${b.get('6,63,3')} ${b.get('6,62,3')}`)
  check('… short grass is not drawn, the grass under it is', !b.has('2,64,2') && b.get('2,63,2') === 'grass_block', `${b.get('2,64,2')} ${b.get('2,63,2')}`)
  check('… the stone over air at the bottom shows (like a cave roof)', b.get('0,58,0') === 'stone', b.get('0,58,0'))
  check('… small: only the surface (well under the box)', d.idx.length < 25 * 25 * 3, `${d.idx.length} blocks`)
  check('… us, the cow and Steve with their feet heights', d.me.y === 64 && d.mobs.some(x => x.type === 'cow' && x.y === 64) && d.players.some(p => p.name === 'Steve' && p.y === 64), JSON.stringify({ me: d.me.y, mobs: d.mobs.map(x => [x.type, x.y]), players: d.players }))
  check('radius capped at 32', (await get('?r=500')).d.sx === 65)

  // the game's textures for the blocks (mc/block/<name>.png: top | side | bottom)
  const W = require('../webassets'); const fs = require('fs'); const path = require('path')
  const common = ['grass_block', 'stone', 'dirt', 'oak_log', 'oak_leaves', 'water', 'flowing_water', 'lava', 'sand', 'gravel', 'deepslate', 'cobblestone',
    'oak_planks', 'glass', 'snow', 'netherrack', 'sandstone', 'coal_ore', 'iron_ore', 'bedrock', 'grass_path', 'hardened_clay', 'dirt_with_roots', 'lit_furnace', 'andesite', 'tuff']
  const missing = common.filter(n => { const f = W.blockFaces(n); return !f || !f.every(x => fs.existsSync(path.join(W.assetRoot(), x))) })
  check('textures: common Bedrock blocks have a texture file for every face', missing.length === 0, missing.join(' ') || `${common.length} blocks`)
  const g = W.blockFaces('grass_block'); const log = W.blockFaces('oak_log')
  check('… grass: green top, grass side, dirt bottom; a log: rings on top, bark on the side', /grass_block_top/.test(g[0]) && /grass_block_side/.test(g[1]) && /dirt/.test(g[2]) && /oak_log_top/.test(log[0]) && /oak_log\.png/.test(log[1]), JSON.stringify([g, log]))
  {
    const res = await fetch('http://127.0.0.1:18310/mc/block/grass_block.png'); const img = W.decodePng(Buffer.from(await res.arrayBuffer()))
    const px = (x, y) => [...img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)]
    const [r, gr, b] = px(8, 8)
    check('… mc/block/grass_block.png: 48×16 and the grey top tinted green', res.status === 200 && img.width === 48 && img.height === 16 && gr > r && gr > b, `${res.status} ${img.width}×${img.height} top ${px(8, 8)}`)
    const water = W.decodePng(W.blockTexture('water'))
    check('… water: the first frame of the strip, tinted blue', water.height === 16 && water.data[2] > water.data[0], `${water.width}×${water.height} ${[...water.data.slice(0, 4)]}`)
    check('… a block with no texture: 404 (the page paints its colour)', (await fetch('http://127.0.0.1:18310/mc/block/no_such_block.png')).status === 404)
  }

  m.cleanup()
  process.exit(done() ? 1 : 0)
})()
