// The web page's game textures (webassets.js): item icons by Bedrock id, entity/gui textures, nothing outside them,
// a player's face cut out of a skin. Run: node test/webassets-test.js
const { tester } = require('./mock')
const { check, done } = tester(console.log)
const W = require('../webassets')
const fake = () => { const r = { code: 0, body: null, writeHead (c) { r.code = c }, end (b) { r.body = b; r.done?.() } }; return r }
const get = rest => new Promise(resolve => { const r = fake(); r.done = () => resolve(r); W.serveAsset(rest, r) })

;(async () => {
  check('the textures are installed (minecraft-assets)', !!W.assetRoot(), W.assetRoot())
  for (const [id, want] of [['diamond_sword', 'items/diamond_sword.png'], ['rotten_flesh', 'items/rotten_flesh.png'], ['gold_block', 'blocks/gold_block.png'], ['appleEnchanted', 'items/golden_apple.png']]) {
    check(`item icon: ${id}`, W.itemTexture(id) === want, W.itemTexture(id))
  }
  check('a model-drawn item (chest) gets no plank texture: an icon made from its model instead', W.itemTexture('chest') === 'gen:chest')
  const icon = await get('/item/diamond_sword.png')
  check('…/mc/item/<id>.png: a PNG', icon.code === 200 && icon.body?.slice(1, 4).toString() === 'PNG')
  const zombie = await get('/tex/entity/zombie/zombie.png')
  check('…/mc/tex/entity/…: a PNG', zombie.code === 200)
  const pig = await get('/tex/entity/pig/temperate_pig.png')
  check('… one only in an older version (renamed in the newest): found there', pig.code === 200)
  const old = await get('/tex/v1.21.4/entity/pig/pig.png')
  check('…/mc/tex/v1.21.4/…: from that version (classic animal textures)', old.code === 200)
  const nover = await get('/tex/v9.9.9/entity/pig/pig.png')
  check('… a version we don\'t have: nothing', nover.code === 404)
  check('spawn eggs for the mobs without a face (horse, cod…)', !!W.itemTexture('horse_spawn_egg') && !!W.itemTexture('cod_spawn_egg'))
  // fewer items shown as a name (2026-12-17): Bedrock names, slabs / stairs / walls from their block, 3D items made up
  check('a Bedrock name: the Java texture (hardened_clay → terracotta, waterlily → lily pad)', /terracotta/.test(W.itemTexture('hardened_clay')) && /lily_pad/.test(W.itemTexture('waterlily')))
  check('slabs, stairs, walls, cushions: their block\'s picture', /black_concrete/.test(W.itemTexture('black_concrete_slab')) && /calcite/.test(W.itemTexture('calcite_wall')) && /red_wool/.test(W.itemTexture('red_cushion')))
  const chest = await get('/item/chest.png')
  const ci = chest.code === 200 && W.decodePng(chest.body)
  check('a chest (drawn in 3D in the game): a 16×16 icon made from its model\'s front', ci && ci.width === 16 && ci.data[(8 * 16 + 8) * 4 + 3] === 255)
  check('… the shield, a banner too', (await get('/item/shield.png')).code === 200 && (await get('/item/banner.png')).code === 200)
  const egg = await get('/item/sulfur_cube_spawn_egg.png')
  check('the sulfur cube\'s egg (not in the package yet): Mojang\'s own Bedrock texture', W.itemTexture('sulfur_cube_spawn_egg') === 'bedrock:items/spawn_egg_sulfur_cube.png' && egg.code === 200 && W.decodePng(egg.body).width > 0)
  check('… sulfur blocks too, and their slabs / stairs / walls from them', /bedrock:blocks\/sulfur_bricks/.test(W.itemTexture('sulfur_brick_stairs')) && /bedrock:blocks\/polished_sulfur/.test(W.itemTexture('polished_sulfur_wall')))
  check('… something with no picture anywhere: still none (its name instead)', W.itemTexture('cinnabar') === null && (await get('/item/cinnabar.png')).code === 404)
  { // the PNG reader: what the encoder wrote comes back
    const d = new Uint8Array(3 * 2 * 4).map((_, i) => i * 7 & 255)
    const back = W.decodePng(W.encodePng(3, 2, d))
    check('PNG read back: the same pixels', back.width === 3 && back.height === 2 && back.data.every((v, i) => v === d[i]))
  }
  for (const bad of ['/tex/v1.21.4/../package.json', '/tex/../package.json', '/tex/entity/../../x.png', '/tex/sounds.json', '/item/../x.png']) {
    const r = await get(bad)
    check(`refused: ${bad}`, r.code === 404)
  }
  { // a 64×64 skin: face pixels red, the hat layer half over it in blue at one pixel
    const w = 64; const h = 64; const data = new Uint8Array(w * h * 4)
    for (let y = 8; y < 16; y++) for (let x = 8; x < 16; x++) data.set([200, 0, 0, 255], (y * w + x) * 4)
    data.set([0, 0, 255, 255], (8 * w + 40) * 4) // hat over the top-left face pixel
    const png = W.faceFromSkin({ width: w, height: h, data })
    check('a face cut out of a skin: an 8×8 PNG', png && png.readUInt32BE(16) === 8 && png.readUInt32BE(20) === 8)
    check('… no skin data: nothing', W.faceFromSkin({ width: 0, height: 0, data: null }) === null)
    check('… the face pixels: from the skin (hat over it)', (() => { const f = W.decodePng(png).data; return f[0] === 0 && f[2] === 255 && f[4] === 200 })())
    const holey = new Uint8Array(data); holey.set([0, 0, 0, 0], (9 * w + 9) * 4) // one see-through pixel
    const fh = W.decodePng(W.faceFromSkin({ width: w, height: h, data: holey })).data
    check('… a see-through pixel: filled with the face colour, not black', fh[(1 * 8 + 1) * 4] > 150)
    check('… a see-through face (character-creator skins): nothing, the map shows the standard face', W.faceFromSkin({ width: w, height: h, data: new Uint8Array(w * h * 4) }) === null)
    const flat = new Uint8Array(w * h * 4); for (let i = 3; i < flat.length; i += 4) flat[i] = 255
    check('… one flat colour (all black): nothing either', W.faceFromSkin({ width: w, height: h, data: flat }) === null)
  }
  process.exit(done() ? 1 : 0)
})().catch(e => { console.log(e); process.exit(1) })
