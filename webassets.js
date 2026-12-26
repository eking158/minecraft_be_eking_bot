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
  compass: 'compass_00', clock: 'clock_00', recovery_compass: 'recovery_compass_00',
  // (asked for 2026-12-17: fewer icons shown as a name — Bedrock ids whose Java texture has another name)
  hardened_clay: 'terracotta', grass_path: 'dirt_path_top', mob_spawner: 'spawner', frame: 'item_frame', glow_frame: 'glow_item_frame',
  empty_map: 'map', fence_gate: 'oak_planks', end_bricks: 'end_stone_bricks', netherbrick: 'nether_brick', red_nether_brick: 'red_nether_bricks',
  noteblock: 'note_block', normal_stone: 'stone', prismarine_bricks: 'prismarine_bricks', quartz_ore: 'nether_quartz_ore',
  silver_glazed_terracotta: 'light_gray_glazed_terracotta', slime: 'slime_block', small_dripleaf_block: 'small_dripleaf_top',
  stonecutter_block: 'stonecutter_top', trapdoor: 'oak_trapdoor', waterlily: 'lily_pad', waxed_copper: 'copper_block',
  wooden_button: 'oak_planks', wooden_pressure_plate: 'oak_planks', azalea_leaves_flowered: 'flowering_azalea_leaves',
  dirt_with_roots: 'rooted_dirt', frog_spawn: 'frogspawn', zombie_pigman_spawn_egg: 'zombified_piglin_spawn_egg', end_brick: 'end_stone_bricks',
  nether_brick_block: 'nether_bricks', red_shrub: 'dead_bush', chiseled_packed_ice: 'packed_ice'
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
  if (GENERATED[key]) return 'gen:' + key
  const look = name => {
    name = BEDROCK_ALIAS[name] || name
    if (itemMap.has(name)) return itemMap.get(name)
    for (const f of [`items/${name}.png`, `blocks/${name}.png`, `blocks/${name}_top.png`, `blocks/${name}_front.png`, `blocks/${name}_side.png`]) {
      if (fs.existsSync(path.join(root, f))) { itemMap.set(name, f); return f }
    }
    // (not in the package yet: Mojang's own Bedrock textures kept in assets/bedrock — see its SOURCE.md)
    for (const f of [`items/${BEDROCK_FILE[name] || name}.png`, `blocks/${BEDROCK_FILE[name] || name}.png`]) {
      if (fs.existsSync(path.join(BEDROCK_DIR, f))) { itemMap.set(name, 'bedrock:' + f); return 'bedrock:' + f }
    }
    return null
  }
  const found = look(key); if (found) return found
  // slabs, stairs, walls, pillars… are drawn in 3D from their block's texture: that block's picture; a cushion: its wool
  const base = key.replace(/^waxed_/, '').replace(/_(double_slab|slab|stairs|wall|pillar|fence|fence_gate|button|pressure_plate)$/, '').replace(/_cushion$/, '_wool')
  // (new Bedrock blocks with no picture yet — polished / brick forms of calcite, packed ice, snow: the plain block's)
  const plain = base.replace(/^(polished|chiseled)_/, '').replace(/_bricks?$/, '')
  for (const b of [...new Set([base, base + 's', base.replace(/_brick$/, '_bricks'), base + '_planks', base + '_block', plain, plain + '_block'])]) {
    const f = b !== key && look(b); if (f) { itemMap.set(key, f); return f }
  }
  return null
}
const BEDROCK_DIR = path.join(__dirname, 'assets', 'bedrock', 'textures')
// item id → its file name in Mojang's Bedrock pack where they differ
const BEDROCK_FILE = { sulfur_cube_spawn_egg: 'spawn_egg_sulfur_cube', sulfur_cube_bucket: 'bucket_sulfur_cube', sulfur_spike: 'sulfur_spike_up_tip' }
// items drawn in 3D in the game (chests, the shield, banners, statues): a 16×16 icon put together from their model's
// texture (its front faces), made once
const GENERATED = {
  chest: { tex: 'entity/chest/normal.png', make: 'chest' }, trapped_chest: { tex: 'entity/chest/trapped.png', make: 'chest' },
  ender_chest: { tex: 'entity/chest/ender.png', make: 'chest' }, copper_chest: { tex: 'entity/chest/copper.png', make: 'chest' },
  exposed_copper_chest: { tex: 'entity/chest/copper_exposed.png', make: 'chest' }, weathered_copper_chest: { tex: 'entity/chest/copper_weathered.png', make: 'chest' },
  oxidized_copper_chest: { tex: 'entity/chest/copper_oxidized.png', make: 'chest' },
  shield: { tex: 'entity/shield/shield_base_nopattern.png', make: 'face', rect: [1, 1, 12, 22] },
  banner: { tex: 'entity/banner/banner_base.png', make: 'face', rect: [1, 1, 20, 40] }
}
for (const w of ['', 'waxed_']) {
  for (const a of ['exposed_', 'weathered_', 'oxidized_']) if (w) GENERATED[`${w}${a}copper_chest`] = GENERATED[`${a}copper_chest`]
  // (a copper golem statue: the copper golem's spawn egg — its texture has no face that reads well at 16 pixels)
  for (const a of ['', 'exposed_', 'weathered_', 'oxidized_']) BEDROCK_ALIAS[`${w}${a}copper_golem_statue`] = 'copper_golem_spawn_egg'
}
GENERATED.waxed_copper_chest = GENERATED.copper_chest
const genCache = new Map()
function generated (key) {
  if (genCache.has(key)) return genCache.get(key)
  let out = null
  try {
    const g = GENERATED[key]; const img = decodePng(fs.readFileSync(path.join(assetRoot(), g.tex)))
    const s = img.width / 64 // (the textures' layouts are for 64 wide; some packs are bigger)
    const icon = new Uint8Array(16 * 16 * 4)
    const put = (sx, sy, sw, sh, dx, dy, dw, dh) => { // (nearest pixel, scaled)
      for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
        const px = Math.floor((sx + (x + 0.5) * sw / dw) * s); const py = Math.floor((sy + (y + 0.5) * sh / dh) * s)
        const i = (py * img.width + px) * 4; const o = ((dy + y) * 16 + dx + x) * 4
        if (img.data[i + 3] === 0) continue
        icon[o] = img.data[i]; icon[o + 1] = img.data[i + 1]; icon[o + 2] = img.data[i + 2]; icon[o + 3] = img.data[i + 3]
      }
    }
    if (g.make === 'chest') { // lid front (14×5), base front (14×10), the latch (2×4) over the seam
      put(14, 14, 14, 5, 1, 1, 14, 5); put(14, 33, 14, 10, 1, 6, 14, 10); put(1, 1, 2, 4, 7, 4, 2, 4)
    } else { // one face, as big as fits, centred
      const [x, y, w, h] = g.rect; const k = 16 / Math.max(w, h); const dw = Math.max(1, Math.round(w * k)); const dh = Math.max(1, Math.round(h * k))
      put(x, y, w, h, Math.floor((16 - dw) / 2), Math.floor((16 - dh) / 2), dw, dh)
    }
    out = encodePng(16, 16, icon)
  } catch {}
  genCache.set(key, out)
  return out
}
// PNG → { width, height, data: RGBA } (8-bit greyscale, RGB, palette (with transparency), grey+alpha, RGBA; palette
// also at 1/2/4 bits — what texture packs use)
function decodePng (buf) {
  let p = 8; let w = 0; let h = 0; let depth = 8; let type = 6; let pal = null; let trns = null; const idat = []
  while (p < buf.length) {
    const len = buf.readUInt32BE(p); const t = buf.toString('ascii', p + 4, p + 8); const d = buf.subarray(p + 8, p + 8 + len)
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; if (d[12]) throw new Error('interlaced') } else if (t === 'PLTE') pal = d; else if (t === 'tRNS') trns = d; else if (t === 'IDAT') idat.push(d); else if (t === 'IEND') break
    p += 12 + len
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type]
  const bpp = Math.max(1, (ch * depth) >> 3); const stride = (w * ch * depth + 7) >> 3
  const raw = zlib.inflateSync(Buffer.concat(idat)); const cur = Buffer.alloc(stride); let prev = Buffer.alloc(stride)
  const data = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0
      let v = line[i]
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1
      else if (f === 4) { const pp = a + b - c; const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      cur[i] = v & 255
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4
      const sample = k => depth === 8 ? cur[x * ch + k] : (cur[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1)
      if (type === 3) { const i = sample(0); data[o] = pal[i * 3]; data[o + 1] = pal[i * 3 + 1]; data[o + 2] = pal[i * 3 + 2]; data[o + 3] = trns && i < trns.length ? trns[i] : 255 }
      else if (type === 0 || type === 4) { const g = sample(0); data[o] = data[o + 1] = data[o + 2] = g; data[o + 3] = type === 4 ? sample(1) : 255 }
      else { data[o] = sample(0); data[o + 1] = sample(1); data[o + 2] = sample(2); data[o + 3] = type === 6 ? sample(3) : 255 }
    }
    prev = Buffer.from(cur)
  }
  return { width: w, height: h, data }
}

const SAFE = /^[a-z0-9_/-]+\.png$/
// handle …/mc/<rest> (rest without the /mc prefix); true when it answered
function serveAsset (rest, res) {
  const root = assetRoot()
  const send = file => {
    if (!file) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no icon'); return true }
    if (file.startsWith('bedrock:')) {
      fs.readFile(path.join(BEDROCK_DIR, file.slice(8)), (err, buf) => {
        if (err) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(buf)
      })
      return true
    }
    if (file.startsWith('gen:')) {
      const png = generated(file.slice(4))
      if (!png) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no icon'); return true }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(png); return true
    }
    fs.readFile(path.join(root, file), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(buf)
    })
    return true
  }
  if (!root) { res.writeHead(404); res.end('minecraft-assets is not installed'); return true }
  let m = /^\/item\/([a-z0-9_:.-]+)\.png$/i.exec(rest)
  if (m) return send(itemTexture(m[1]))
  m = /^\/block\/([a-z0-9_]+)\.png$/.exec(rest) // (the 3D view: a block's top | side | bottom)
  if (m) {
    const png = blockTexture(m[1])
    if (!png) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no texture'); return true }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(png); return true
  }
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

// ---- the 3D view's block faces (view in status.html, "3D 주변") ----
// GET …/mc/block/<Bedrock block name>.png → one 48×16 PNG: top | side | bottom, each 16×16, the first frame of an
// animated strip (water, lava), grey textures tinted the plains colour (grass top, leaves, water). The faces come from
// the package's Java block models (blocks_models.json: top/side/bottom, end, all… through the parent models); a block
// with no model gets its one picture (itemTexture) on every face. 404: no texture (the page paints the plain colour).
let models = null
const TINT = [ // (shortcut: one biome's colours, the plains; the real game tints by biome)
  [/^grass_block$/, 0x91bd59, [0]], [/^birch_leaves$/, 0x80a755], [/^spruce_leaves$/, 0x619961],
  [/^(oak|jungle|acacia|dark_oak|mangrove)_leaves$|^leaves2?$/, 0x48b518], [/water/, 0x3f76e4], [/^vine$|lily_pad|waterlily/, 0x48b518]
]
function blockFaces (name) {
  const root = assetRoot(); if (!root) return null
  // (Bedrock-only forms drawn like the plain block: flowing water, a lit furnace, hardened glass…)
  name = { portal: 'nether_portal', bubble_column: 'water', frosted_ice: 'ice', glowingobsidian: 'obsidian', underwater_torch: 'torch' }[name] ||
    name.replace(/^flowing_/, '').replace(/^(lit|unlit|hard)_/, '').replace(/^light_block_\d+$/, 'air')
  if (!models) { try { models = JSON.parse(fs.readFileSync(path.join(root, 'blocks_models.json'), 'utf8')) } catch { models = {} } }
  const key = n => String(n || '').replace(/^minecraft:/, '').replace(/^block\//, '')
  const model = models[name] || models[BEDROCK_ALIAS[name]]
  if (model) {
    const tex = {} // (the parents' textures first, the model's own over them)
    const chain = []; for (let m = model, i = 0; m && i < 10; m = models[key(m.parent)], i++) chain.unshift(m)
    for (const m of chain) for (const [k, v] of Object.entries(m.textures || {})) tex[k] = typeof v === 'object' ? v.sprite : v
    const get = k => { let v = tex[k]; for (let i = 0; i < 5 && typeof v === 'string' && v.startsWith('#'); i++) v = tex[v.slice(1)]; return v && !v.startsWith('#') ? 'blocks/' + key(v) + '.png' : null }
    const pick = (...ks) => ks.map(get).find(f => f && fs.existsSync(path.join(root, f))) || null
    const side = pick('side', 'east', 'south', 'all', 'particle')
    const faces = [pick('up', 'top', 'end', 'all', 'particle') || side, side, pick('down', 'bottom', 'end', 'all', 'particle') || side]
    if (faces.every(Boolean)) return faces
  }
  const one = itemTexture(name) // (a block with no model of that name: its single picture)
  return one && !one.startsWith('gen:') ? [one, one, one] : null
}
const blockCache = new Map()
function blockTexture (name) {
  if (blockCache.has(name)) return blockCache.get(name)
  let out = null
  try {
    const faces = blockFaces(name)
    if (faces) {
      const tint = TINT.find(([re]) => re.test(name))
      const png = new Uint8Array(48 * 16 * 4)
      faces.forEach((f, fi) => {
        const img = decodePng(fs.readFileSync(f.startsWith('bedrock:') ? path.join(BEDROCK_DIR, f.slice(8)) : path.join(assetRoot(), f)))
        const s = img.width / 16 // (the first frame: the top square; bigger packs scaled down, nearest pixel)
        const k = tint && (!tint[2] || tint[2].includes(fi)) ? tint[1] : null
        for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
          const i = (Math.floor((y + 0.5) * s) * img.width + Math.floor((x + 0.5) * s)) * 4; const o = (y * 48 + fi * 16 + x) * 4
          for (let c = 0; c < 3; c++) png[o + c] = k === null ? img.data[i + c] : Math.round(img.data[i + c] * ((k >> (16 - 8 * c)) & 255) / 255)
          png[o + 3] = img.data[i + 3]
        }
      })
      out = encodePng(48, 16, png)
    }
  } catch {}
  blockCache.set(name, out)
  return out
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
  const holes = [] // (pixels neither the face nor the hat layer covers)
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const base = px((8 + x + 0.5) * s, (8 + y + 0.5) * s)
      const hat = px((40 + x + 0.5) * s, (8 + y + 0.5) * s)
      const a = hat[3] / 255; const b = base[3] / 255
      const o = (y * 8 + x) * 4
      if (a + b * (1 - a) < 0.5) { holes.push(o); continue }
      for (let k = 0; k < 3; k++) out[o + k] = Math.round(hat[k] * a + base[k] * (1 - a))
      out[o + 3] = 255
    }
  }
  // a face that is mostly see-through there (character-creator skins keep the head elsewhere, and some skins leave it
  // empty): no face — the map shows the standard one instead of a black square
  if (holes.length > 16) return null
  const first = out.findIndex((v, i) => i % 4 === 3 && v) - 3
  if (first >= 0 && holes.length < 64 && [...Array(64).keys()].every(p => !out[p * 4 + 3] || (out[p * 4] === out[first] && out[p * 4 + 1] === out[first + 1] && out[p * 4 + 2] === out[first + 2]))) return null // (one flat colour: not a face either)
  const avg = [0, 1, 2].map(k => { let t = 0; let n = 0; for (let o = 0; o < out.length; o += 4) if (out[o + 3]) { t += out[o + k]; n++ } return n ? Math.round(t / n) : 0 })
  for (const o of holes) { out[o] = avg[0]; out[o + 1] = avg[1]; out[o + 2] = avg[2]; out[o + 3] = 255 }
  return encodePng(8, 8, out)
}

module.exports = { assetRoot, blockFaces, blockTexture, decodePng, encodePng, faceFromSkin, itemTexture, serveAsset }
