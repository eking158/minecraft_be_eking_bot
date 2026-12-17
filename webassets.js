// Minecraft textures for the web page (asked for 2026-12-14: the game's own item icons and mob faces), from the
// installed npm package minecraft-assets (its newest data folder). Served by both the bot's and the manager's web
// server under …/mc/:
//   mc/item/<id>.png   the icon of item <id> (Bedrock names; some differ from the Java names the textures use)
//   mc/tex/<path>.png  any texture under entity/, gui/, blocks/, items/ (the page crops mob faces out of these)
// And a tiny PNG encoder for the player faces cut out of their skins (bot.js /api/face).
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

let ROOT = null; let ROOTS = null
// every version folder, newest first (a texture missing in the newest — renamed or remodelled mobs — is looked for
// in the older ones)
function assetRoots () {
  if (ROOTS) return ROOTS
  try {
    const base = path.join(path.dirname(require.resolve('minecraft-assets/package.json')), 'minecraft-assets', 'data')
    const num = v => v.split('.').map(Number)
    ROOTS = fs.readdirSync(base).filter(v => /^\d+(\.\d+)*$/.test(v) && fs.existsSync(path.join(base, v, 'entity')))
      .sort((a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0 })
      .slice(0, 4).map(v => path.join(base, v))
  } catch { ROOTS = [] }
  return ROOTS
}
function assetRoot () {
  if (ROOT !== null) return ROOT
  try {
    const base = path.join(path.dirname(require.resolve('minecraft-assets/package.json')), 'minecraft-assets', 'data')
    // the newest version folder that has item textures
    const vers = fs.readdirSync(base).filter(v => /^\d+(\.\d+)*$/.test(v) && fs.existsSync(path.join(base, v, 'items_textures.json')))
    const num = v => v.split('.').map(Number)
    vers.sort((a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0 })
    ROOT = vers.length ? path.join(base, vers[0]) : ''
  } catch { ROOT = '' }
  return ROOT
}

// item id → texture file (relative to the root): the package's items_textures.json, then a few Bedrock-only names
const BEDROCK_ALIAS = {
  appleenchanted: 'enchanted_golden_apple', golden_apple: 'golden_apple', enchanted_golden_apple: 'enchanted_golden_apple',
  muttoncooked: 'cooked_mutton', muttonraw: 'mutton', fish: 'cod', cooked_fish: 'cooked_cod', clownfish: 'tropical_fish',
  reeds: 'sugar_cane', wooden_door: 'oak_door', boat: 'oak_boat', log: 'oak_log', log2: 'acacia_log', planks: 'oak_planks',
  wool: 'white_wool', carpet: 'white_carpet', concrete: 'white_concrete', stained_glass: 'white_stained_glass', dye: 'black_dye',
  bed: 'red_bed', banner: 'white_banner', undyed_shulker_box: 'shulker_box', yellow_flower: 'dandelion', red_flower: 'poppy',
  netherstar: 'nether_star', fireball: 'fire_charge', record_13: 'music_disc_13', web: 'cobweb', melon_block: 'melon',
  snow_layer: 'snow', grass: 'grass_block', stone_slab: 'stone_slab', brick_block: 'bricks', golden_rail: 'powered_rail',
  emerald_block: 'emerald_block', lit_pumpkin: 'jack_o_lantern', tallgrass: 'short_grass', deadbush: 'dead_bush',
  compass: 'compass_00', clock: 'clock_00', recovery_compass: 'recovery_compass_00'
}
let itemMap = null
function itemTexture (id) {
  const root = assetRoot()
  if (!root) return null
  if (!itemMap) {
    itemMap = new Map()
    try {
      for (const e of JSON.parse(fs.readFileSync(path.join(root, 'items_textures.json'), 'utf8'))) {
        const t = String(e.texture || '').replace(/^minecraft:/, '')
        if (!t || t === 'missingno') continue
        // (items drawn as 3D models — chest, shield, bed… — point at a plank texture: no icon, the name instead)
        if (/_planks$/.test(t) && !/plank|door|fence|sign|slab|stairs|boat|button|pressure|trapdoor|shelf/.test(e.name)) continue
        const file = t.replace(/^block\//, 'blocks/').replace(/^item\//, 'items/') + '.png'
        if (fs.existsSync(path.join(root, file))) itemMap.set(e.name, file)
      }
    } catch {}
  }
  const key = String(id || '').replace(/^minecraft:/, '').toLowerCase()
  const name = BEDROCK_ALIAS[key] || key
  if (itemMap.has(name)) return itemMap.get(name)
  for (const f of [`items/${name}.png`, `blocks/${name}.png`, `blocks/${name}_top.png`, `blocks/${name}_front.png`, `blocks/${name}_side.png`]) {
    if (fs.existsSync(path.join(root, f))) { itemMap.set(name, f); return f }
  }
  return null
}

const SAFE = /^[a-z0-9_/-]+\.png$/
// handle …/mc/<rest> (rest without the /mc prefix); true when it answered
function serveAsset (rest, res) {
  const root = assetRoot()
  const send = file => {
    if (!file) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no icon'); return true }
    fs.readFile(path.join(root, file), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(buf)
    })
    return true
  }
  if (!root) { res.writeHead(404); res.end('minecraft-assets is not installed'); return true }
  let m = /^\/item\/([a-z0-9_:.-]+)\.png$/i.exec(rest)
  if (m) return send(itemTexture(m[1]))
  // …/mc/tex/v1.21.4/<path>: from that version only (a mob's classic texture, whose face we know where to find —
  // the newest ones remodelled some animals)
  m = /^\/tex\/(?:v(\d+(?:\.\d+)*)\/)?(.+)$/.exec(rest)
  if (m && SAFE.test(m[2]) && !m[2].includes('..') && /^(entity|gui|blocks|items|mob_effect)\//.test(m[2])) {
    const roots = m[1] ? [path.join(path.dirname(assetRoot()), m[1])] : assetRoots()
    m = [m[0], m[2]]
    const r = roots.find(r => fs.existsSync(path.join(r, m[1])))
    if (!r) return send(null)
    fs.readFile(path.join(r, m[1]), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(buf)
    })
    return true
  }
  res.writeHead(404); res.end()
  return true
}

// ---- PNG (RGBA, no filter) ----
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c } return t })()
const crc32 = buf => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0 }
function chunk (type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function encodePng (w, h, rgba) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1) }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
// a player's face (8×8, the hat layer on top) cut out of their skin image ({ width, height, data: RGBA }); the
// standard layout scaled to the skin's size (64×32, 64×64, 128×128…)
function faceFromSkin (skin) {
  const W = Number(skin?.width); const H = Number(skin?.height); const d = skin?.data
  if (!W || !H || !d || d.length < W * H * 4) return null
  const s = W / 64
  const out = new Uint8Array(8 * 8 * 4)
  const px = (x, y) => { const i = (Math.floor(y) * W + Math.floor(x)) * 4; return [d[i], d[i + 1], d[i + 2], d[i + 3]] }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const base = px((8 + x + 0.5) * s, (8 + y + 0.5) * s)
      const hat = px((40 + x + 0.5) * s, (8 + y + 0.5) * s)
      const a = hat[3] / 255
      const o = (y * 8 + x) * 4
      for (let k = 0; k < 3; k++) out[o + k] = Math.round(hat[k] * a + base[k] * (1 - a))
      out[o + 3] = 255
    }
  }
  return encodePng(8, 8, out)
}

module.exports = { assetRoot, encodePng, faceFromSkin, itemTexture, serveAsset }
