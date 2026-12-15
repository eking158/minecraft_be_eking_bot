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
  check('a model-drawn item (chest) gets no plank texture: the page shows its name', W.itemTexture('chest') === null)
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
  }
  process.exit(done() ? 1 : 0)
})().catch(e => { console.log(e); process.exit(1) })
