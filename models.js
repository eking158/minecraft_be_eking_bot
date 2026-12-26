// The 3D view's shapes (view in status.html, "3D 주변"): blocks as the game's own block models, mobs and players as the
// game's own entity models. Everything comes out as a list of textured quads the page only has to draw:
//   { t: texture url (relative to the bot's page), c: tint colour or 0, p: 4 corners ×3 (in blocks), u: 4 corners ×2 }
// Corners go top-left, bottom-left, bottom-right, top-right as seen from outside; u is 0…1 with v from the top.
// Blocks: the Bedrock state → the Java state (minecraft-data's blocksB2J) → minecraft-assets' blocks_states/_models.
// Entities: assets/bedrock/{entity,models/entity} (Mojang's bedrock-samples — see assets/bedrock/SOURCE.md).
const fs = require('fs')
const path = require('path')
const { assetRoot } = require('./webassets')

const BEDROCK = path.join(__dirname, 'assets', 'bedrock')
const short = s => String(s || '').replace(/^minecraft:/, '')
const readJson = f => { // (the Bedrock files have comments)
  const s = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '')
  return JSON.parse(s)
}
const round = n => Math.round(n * 10000) / 10000

// ---------- Bedrock state → Java state ----------
let b2j = null // Bedrock name → [{ states, java }]
function loadB2J () {
  b2j = new Map()
  try {
    const base = path.join(path.dirname(require.resolve('minecraft-data/package.json')), 'minecraft-data', 'data', 'bedrock')
    const num = v => v.split('.').map(Number)
    const newest = fs.readdirSync(base).filter(v => fs.existsSync(path.join(base, v, 'blocksB2J.json')))
      .sort((a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0 })[0]
    for (const [k, java] of Object.entries(JSON.parse(fs.readFileSync(path.join(base, newest, 'blocksB2J.json'), 'utf8')))) {
      const { name, props } = parseState(k)
      if (!b2j.has(name)) b2j.set(name, [])
      b2j.get(name).push({ states: props, java })
    }
  } catch {}
}
// "minecraft:oak_stairs[facing=east,half=top]" ↔ { name, props }
function parseState (s) {
  const m = /^([^[]*)(?:\[(.*)\])?$/.exec(short(s))
  return { name: m[1], props: Object.fromEntries((m[2] || '').split(',').filter(Boolean).map(kv => kv.split('='))) }
}
const stateString = ({ name, props }) => { const k = Object.keys(props).sort(); return k.length ? `${name}[${k.map(p => `${p}=${props[p]}`).join(',')}]` : name }
// a Bedrock block state ({ name, states: { key: { value } } }) → { name, props } as Java calls it: of that block's
// entries the one with the most states alike (the table doesn't list every combination)
function javaState (bedrock) {
  if (!b2j) loadB2J()
  const name = short(bedrock?.name || 'unknown').replace(/^(hard|underwater)_/, '').replace(/^colored_torch_.*/, 'torch') // (education blocks: as the plain ones)
  const have = Object.entries(bedrock?.states || {}).map(([k, v]) => [k, String(v?.value ?? v)])
  let best = null; let score = -Infinity
  for (const e of b2j.get(name) || []) {
    const n = have.reduce((t, [k, v]) => t + (e.states[k] === v || (e.states[k] === 'true' && v === '1') || (e.states[k] === 'false' && v === '0') ? 100 : 0), 0) -
      Object.keys(e.states).length + (parseState(e.java).name === name ? 50 : 0) // (old states the table still has; its own name first)
    if (n > score) { score = n; best = e }
  }
  return best ? parseState(best.java) : { name, props: {} }
}

// ---------- quads ----------
// the four corners of a box's face, and the outward normal
const CORNERS = {
  up: [(a, b) => [a[0], b[1], a[2]], (a, b) => [a[0], b[1], b[2]], (a, b) => [b[0], b[1], b[2]], (a, b) => [b[0], b[1], a[2]]],
  down: [(a, b) => [a[0], a[1], b[2]], (a, b) => [a[0], a[1], a[2]], (a, b) => [b[0], a[1], a[2]], (a, b) => [b[0], a[1], b[2]]],
  north: [(a, b) => [b[0], b[1], a[2]], (a, b) => [b[0], a[1], a[2]], (a, b) => [a[0], a[1], a[2]], (a, b) => [a[0], b[1], a[2]]],
  south: [(a, b) => [a[0], b[1], b[2]], (a, b) => [a[0], a[1], b[2]], (a, b) => [b[0], a[1], b[2]], (a, b) => [b[0], b[1], b[2]]],
  west: [(a, b) => [a[0], b[1], a[2]], (a, b) => [a[0], a[1], a[2]], (a, b) => [a[0], a[1], b[2]], (a, b) => [a[0], b[1], b[2]]],
  east: [(a, b) => [b[0], b[1], b[2]], (a, b) => [b[0], a[1], b[2]], (a, b) => [b[0], a[1], a[2]], (a, b) => [b[0], b[1], a[2]]]
}
// uv rectangle [u1, v1, u2, v2] (already 0…1) → the four corners', turned by rot (clockwise, 90 at a time)
const corners = ([u1, v1, u2, v2], rot = 0) => { const c = [[u1, v1], [u1, v2], [u2, v2], [u2, v1]]; const k = (((rot / 90) % 4) + 4) % 4; return c.map((_, i) => c[(i + k) % 4]) }
// turn a point round an axis through o
function turn (p, axis, deg, o) {
  if (!deg) return p
  const r = deg * Math.PI / 180; const c = Math.cos(r); const s = Math.sin(r)
  const [x, y, z] = [p[0] - o[0], p[1] - o[1], p[2] - o[2]]
  const q = axis === 'x' ? [x, y * c - z * s, y * s + z * c] : axis === 'y' ? [x * c + z * s, y, -x * s + z * c] : [x * c - y * s, x * s + y * c, z]
  return [q[0] + o[0], q[1] + o[1], q[2] + o[2]]
}
const quad = (t, c, pts, uv) => ({ t, c, p: pts.flat().map(n => round(n / 16)), u: uv.flat().map(round) })
// a plain box (from/to in 16ths) with one texture (or faces(dir) → texture), each face showing its own part of it
function box (from, to, tex, tint = 0) {
  return Object.keys(CORNERS).map(dir => {
    const [x0, y0, z0] = from; const [x1, y1, z1] = to
    const uv = defaultUv(dir, from, to).map(n => Math.min(16, Math.max(0, n)) / 16)
    return quad(typeof tex === 'function' ? tex(dir) : tex, tint, CORNERS[dir].map(f => f([x0, y0, z0], [x1, y1, z1])), corners(uv))
  })
}
const defaultUv = (dir, [x0, y0, z0], [x1, y1, z1]) => ({
  up: [x0, z0, x1, z1], down: [x0, 16 - z1, x1, 16 - z0], north: [16 - x1, 16 - y1, 16 - x0, 16 - y0],
  south: [x0, 16 - y1, x1, 16 - y0], west: [z0, 16 - y1, z1, 16 - y0], east: [16 - z1, 16 - y1, 16 - z0, 16 - y0]
})[dir]

// ---------- block models ----------
let blockFiles = null
function loadBlockFiles () {
  if (blockFiles) return blockFiles
  const read = n => { try { return JSON.parse(fs.readFileSync(path.join(assetRoot(), n), 'utf8')) } catch { return {} } }
  blockFiles = { states: read('blocks_states.json'), models: read('blocks_models.json') }
  return blockFiles
}
const modelKey = n => short(n).replace(/^block\//, '')
// a model with its parents': the textures (the child's over the parent's) and the nearest elements
function resolveModel (name) {
  const { models } = loadBlockFiles()
  const chain = []
  for (let m = models[modelKey(name)], i = 0; m && i < 10; m = models[modelKey(m.parent)], i++) chain.push(m)
  const tex = {}
  for (const m of [...chain].reverse()) for (const [k, v] of Object.entries(m.textures || {})) tex[k] = typeof v === 'object' ? v.sprite : v
  const file = ref => { let v = ref; for (let i = 0; i < 8 && typeof v === 'string' && v.startsWith('#'); i++) v = tex[v.slice(1)]; return v && !v.startsWith('#') ? `mc/tex/blocks/${modelKey(v).replace(/^blocks\//, '')}.png` : null }
  return { tex, file, elements: chain.find(m => m.elements)?.elements || null }
}
// which models a state is made of (blockstates: one variant, or every multipart that applies)
function stateModels (name, props) {
  const def = loadBlockFiles().states[name]
  if (!def) return [{ model: name }]
  const first = a => Array.isArray(a) ? a[0] : a
  if (def.variants) {
    let best = null; let score = -Infinity
    for (const [key, v] of Object.entries(def.variants)) {
      let s = 0
      for (const kv of key.split(',').filter(Boolean)) { const [k, val] = kv.split('='); s += props[k] === undefined ? 0 : props[k] === val ? 1 : -100 }
      if (s > score) { score = s; best = v }
    }
    return best ? [first(best)] : []
  }
  const ok = when => !when ? true : when.OR ? when.OR.some(ok) : when.AND ? when.AND.every(ok)
    : Object.entries(when).every(([k, v]) => String(v).split('|').includes(props[k] ?? (k === 'up' ? 'true' : ['none', 'false'].find(d => String(v).split('|').includes(d)) ?? 'false')))
  return (def.multipart || []).filter(p => ok(p.when)).map(p => first(p.apply))
}
const TINTS = [ // (shortcut: one biome's colours, the plains; the real game tints by biome)
  [/^(grass_block|short_grass|tall_grass|fern|large_fern|potted_fern|sugar_cane|bush)$/, 0x91bd59], [/^birch_leaves$/, 0x80a755], [/^spruce_leaves$/, 0x619961],
  [/^(oak|jungle|acacia|dark_oak|mangrove)_leaves$|^vine$/, 0x48b518], [/^lily_pad$/, 0x208030], [/water|bubble/, 0x3f76e4],
  [/^redstone_wire$/, 0x8b0000], [/stem$/, 0x59c93c]
]
const tintOf = name => TINTS.find(([re]) => re.test(name))?.[1] || 0
function modelQuads (name, part) {
  const { file, elements } = resolveModel(part.model)
  const out = []; const seen = new Map()
  for (const el of elements || []) {
    const r = el.rotation
    for (const [dir, f] of Object.entries(el.faces || {})) {
      const t = file(f.texture); if (!t || !CORNERS[dir]) continue
      let pts = CORNERS[dir].map(c => c(el.from, el.to))
      if (r) {
        const turns = r.axis ? [[r.axis, r.angle]] : ['x', 'y', 'z'].map(a => [a, r[a]])
        for (const [axis, deg] of turns) if (deg) {
          pts = pts.map(p => turn(p, axis, deg, r.origin))
          if (r.rescale) { const k = 1 / Math.cos(Math.abs(deg) * Math.PI / 180); pts = pts.map(p => p.map((v, i) => i === 'xyz'.indexOf(axis) ? v : r.origin[i] + (v - r.origin[i]) * k)) }
        }
      }
      // (the variant's own turn, round the block's middle: x first, then y — both clockwise in the game's terms)
      for (const [axis, deg] of [['x', -(part.x || 0)], ['y', -(part.y || 0)]]) pts = pts.map(p => turn(p, axis, deg, [8, 8, 8]))
      // a face drawn over another in the same place (grass sides' overlay): a hair further out, or they flicker
      const key = pts.map(p => p.map(Math.round).join()).join()
      const over = seen.get(key) || 0; seen.set(key, over + 1)
      if (over) { const [a, b, c] = pts; const u = b.map((v, i) => v - a[i]); const w = c.map((v, i) => v - a[i]); const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]; const len = Math.hypot(...n) || 1; pts = pts.map(p => p.map((v, i) => v + n[i] / len * 0.02 * over)) }
      const uv = (f.uv || defaultUv(dir, el.from, el.to)).map(n => n / 16)
      out.push(quad(t, f.tintindex !== undefined ? tintOf(name) : 0, pts, corners(uv, f.rotation)))
    }
  }
  return out
}
// blocks the game draws as entities (no elements in their block model): made here
const COLOR = /^(white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|cyan|purple|blue|brown|green|red|black)_/
const FACING = { north: 0, east: 90, south: 180, west: 270 }
const faceTo = (quads, deg) => !deg ? quads : quads.map(q => { const p = []; for (let i = 0; i < 12; i += 3) p.push(...turn([q.p[i], q.p[i + 1], q.p[i + 2]], 'y', -deg, [0.5, 0.5, 0.5]).map(round)); return { ...q, p } })
function specialQuads (name, props) {
  const block = n => `mc/tex/blocks/${n}.png`
  if (/^(water|lava)$/.test(name)) return box([0, 0, 0], [16, props.under === 'true' ? 16 : 14, 16], block(`${name}_still`), tintOf(name))
  if (/chest$/.test(name)) {
    const kind = name.startsWith('ender') ? 'ender' : name.startsWith('trapped') ? 'trapped' : name.includes('copper') ? `copper${/exposed|weathered|oxidized/.exec(name) ? '_' + /exposed|weathered|oxidized/.exec(name)[0] : ''}` : 'normal'
    const t = `mc/tex/entity/chest/${kind}.png`
    return faceTo([...cube({ from: [1, 0, 1], size: [14, 10, 14], uv: [0, 19] }, t, 64, 64), ...cube({ from: [1, 10, 1], size: [14, 4, 14], uv: [0, 0] }, t, 64, 64), ...cube({ from: [7, 7, 0], size: [2, 4, 1], uv: [0, 0] }, t, 64, 64)], FACING[props.facing] || 0)
  }
  if (/_bed$/.test(name)) {
    const wool = block(`${COLOR.exec(name)?.[1] || 'red'}_wool`)
    return faceTo([...box([0, 3, 0], [16, 9, 16], wool), ...(props.part === 'head' ? box([1, 9, 1], [15, 11, 7], block('white_wool')) : []),
      ...(props.part === 'head' ? [...box([0, 0, 0], [3, 3, 3], block('oak_planks')), ...box([13, 0, 0], [16, 3, 3], block('oak_planks'))] : [...box([0, 0, 13], [3, 3, 16], block('oak_planks')), ...box([13, 0, 13], [16, 3, 16], block('oak_planks'))])], FACING[props.facing] || 0)
  }
  if (/_sign$/.test(name)) {
    const wood = block(`${name.replace(/_(wall_)?(hanging_)?sign$/, '')}_planks`)
    if (/_wall_sign$/.test(name)) return faceTo(box([0, 4.5, 14], [16, 12.5, 16], wood), FACING[props.facing] || 0)
    const rot = Number(props.rotation || 0) * 22.5 + (FACING[props.facing] || 0)
    return faceTo(/hanging/.test(name) ? [...box([1, 0, 7], [15, 10, 9], wood), ...box([3, 10, 7.5], [4, 16, 8.5], wood), ...box([12, 10, 7.5], [13, 16, 8.5], wood)]
      : [...box([7, 0, 7], [9, 8, 9], wood), ...box([0, 8, 7], [16, 16, 9], wood)], rot)
  }
  if (/_(head|skull)$/.test(name)) return box([4, 0, 4], [12, 8, 12], block(/wither|skeleton/.test(name) ? 'soul_sand' : /zombie|creeper/.test(name) ? 'moss_block' : 'terracotta'))
  if (/_banner$/.test(name)) return faceTo([...box([2, 0, 7], [14, 16, 9], block(`${COLOR.exec(name)?.[1] || 'white'}_wool`))], Number(props.rotation || 0) * 22.5 + (FACING[props.facing] || 0))
  return null
}
const SEE_THROUGH = /water|lava|bubble|glass|leaves|ice$|^ice|slime|honey_block|spawner|chest|bed$|_sign$|_head$|_skull$|_banner$/
const blockCache = new Map()
// a Java state string → { quads, full: a whole cube you can't see past } (quads null: nothing to draw it with)
function blockModel (state) {
  let out = blockCache.get(state)
  if (out) return out
  const { name, props } = parseState(state)
  let quads = null; let full = false
  try {
    quads = specialQuads(name, props)
    if (!quads) {
      let parts = stateModels(name, props)
      if (!parts.length && /_wall$/.test(name)) parts = stateModels(name, { ...props, up: 'true' }) // (a wall joined to nothing: its post)
      quads = parts.flatMap(p => modelQuads(name, p))
      full = !SEE_THROUGH.test(name) && parts.some(p => resolveModel(p.model).elements?.some(e => e.from.every(v => v === 0) && e.to.every(v => v === 16)))
      if (!quads.length) { // (no shape: a cube of its particle picture — shulker boxes, pots…)
        const t = parts.length ? resolveModel(parts[0].model).file('#particle') : null
        quads = t ? box([0, 0, 0], [16, 16, 16], t) : null
      }
    }
  } catch { quads = null }
  out = { quads, full: full || (!quads && !SEE_THROUGH.test(name)) }
  if (blockCache.size < 5000) blockCache.set(state, out)
  return out
}

// ---------- entity models ----------
let entityFiles = null
function loadEntityFiles () {
  if (entityFiles) return entityFiles
  const ents = new Map(); const geos = new Map()
  const list = d => { try { return fs.readdirSync(d).filter(f => f.endsWith('.json')).sort() } catch { return [] } }
  for (const f of list(path.join(BEDROCK, 'entity'))) {
    try {
      const d = readJson(path.join(BEDROCK, 'entity', f))['minecraft:client_entity'].description
      const id = short(d.identifier)
      if (!ents.has(id) || !f.includes('v1.0')) ents.set(id, d) // (sorted: horse_v3 over horse_v1; the old v1.0 files only when alone)
    } catch {}
  }
  const dir = path.join(BEDROCK, 'models', 'entity')
  for (const f of list(dir)) {
    try {
      const d = readJson(path.join(dir, f))
      for (const g of d['minecraft:geometry'] || []) geos.set(g.description.identifier, { bones: g.bones, w: g.description.texture_width, h: g.description.texture_height })
      for (const [k, v] of Object.entries(d)) if (k.startsWith('geometry.')) { const [id, parent] = k.split(':'); geos.set(id, { bones: v.bones, w: v.texturewidth, h: v.textureheight, parent }) }
    } catch {}
  }
  entityFiles = { ents, geos }
  return entityFiles
}
function geometry (id, depth = 0) {
  const g = loadEntityFiles().geos.get(id)
  if (!g) return null
  const p = g.parent && depth < 5 ? geometry(g.parent, depth + 1) : null
  const bones = new Map((p?.bones || []).map(b => [b.name, b]))
  for (const b of g.bones || []) { // (a woolly sheep is the shorn one with wool over it: both sets of cubes)
    const under = bones.get(b.name)
    bones.set(b.name, { ...under, ...b, ...(id.startsWith('geometry.sheep') && under?.cubes && b.cubes ? { cubes: [...under.cubes, ...b.cubes] } : {}) })
  }
  return { bones: [...bones.values()], w: g.w || p?.w, h: g.h || p?.h }
}
// one Bedrock cube ({ origin | from, size, uv, inflate, mirror }) → quads, uv in texels of a w×h texture
function cube (c, tex, w, h, mirrored = false) {
  const [sx, sy, sz] = c.size; const inf = c.inflate || 0
  const a = c.from || c.origin; const from = [a[0] - inf, a[1] - inf, a[2] - inf]; const to = [a[0] + sx + inf, a[1] + sy + inf, a[2] + sz + inf]
  const mirror = c.mirror ?? mirrored
  let faces
  if (Array.isArray(c.uv)) { // box uv: the cube unfolded
    const [u, v] = c.uv; const [W, H, D] = [sx, sy, sz].map(Math.floor)
    faces = { east: [u, v + D, u + D, v + D + H], north: [u + D, v + D, u + D + W, v + D + H], west: [u + D + W, v + D, u + 2 * D + W, v + D + H], south: [u + 2 * D + W, v + D, u + 2 * D + 2 * W, v + D + H], up: [u + D + W, v + D, u + D, v], down: [u + D + 2 * W, v, u + D + W, v + D] }
    if (mirror) { [faces.east, faces.west] = [faces.west, faces.east]; for (const k in faces) { const [u1, v1, u2, v2] = faces[k]; faces[k] = [u2, v1, u1, v2] } }
  } else {
    faces = {}
    for (const [dir, f] of Object.entries(c.uv || {})) {
      if (!f?.uv) continue
      const [u, v] = f.uv; const [du, dv] = f.uv_size || [0, 0]
      faces[dir] = dir === 'up' || dir === 'down' ? [u + du, v + dv, u, v] : [u, v, u + du, v + dv]
    }
  }
  return Object.entries(faces).map(([dir, r]) => quad(tex, 0, CORNERS[dir].map(f => f(from, to)), corners([r[0] / w, r[1] / h, r[2] / w, r[3] / h])))
}
// bones the game shows only sometimes (its render controllers, which we don't have): saddles, bags, what's held…
const HIDDEN = /^(mule|rein|bridle|bit[lr]$|bag|saddle|chest\d|helmet$|held_?item|cape|armor)|item$/i
const RAISED_ARMS = /^(zombie|husk|drowned|zombie_villager|zombie_villager_v2|zombie_pigman)$/
const BOAT = () => [...box([-6, 0, -12], [6, 2, 12], 'mc/tex/blocks/oak_planks.png'), ...box([-8, 2, -14], [-6, 7, 14], 'mc/tex/blocks/oak_planks.png'), ...box([6, 2, -14], [8, 7, 14], 'mc/tex/blocks/oak_planks.png'), ...box([-6, 2, -14], [6, 7, -12], 'mc/tex/blocks/oak_planks.png'), ...box([-6, 2, 12], [6, 7, 14], 'mc/tex/blocks/oak_planks.png')]
const entityCache = new Map()
// a mob / player / thing: { quads } facing north (−z) with its feet at 0,0,0, or null (no model: the page draws a box)
function entityModel (type, variant = '', baby = false) {
  const key = `${type}~${variant}~${baby ? 1 : 0}`
  if (entityCache.has(key)) return entityCache.get(key)
  let out = null
  try {
    const d = loadEntityFiles().ents.get(short(type))
    if (/boat|raft/.test(type)) out = { quads: BOAT() } // (the boat's model is built into the game)
    else if (d) {
      const gid = (baby && d.geometry?.baby) || d.geometry?.default || Object.values(d.geometry || {})[0]
      const g = geometry(gid)
      const textures = d.textures || {}
      const norm = s => String(s).toLowerCase().replace(/[_ ]/g, '')
      const want = norm(variant)
      const keys = Object.keys(textures)
      const pick = (want && (keys.find(k => norm(k) === want) || keys.find(k => norm(k) === 'base' + want) || keys.find(k => norm(k).includes(want)))) || (textures.default !== undefined ? 'default' : keys[0])
      const file = String(textures[pick] || '').replace(/\.(tga|png)$/, '')
      if (g && file && fs.existsSync(path.join(BEDROCK, file + '.png'))) {
        let w = g.w; let h = g.h
        if (!w || !h) { const png = fs.readFileSync(path.join(BEDROCK, file + '.png')); w = w || png.readUInt32BE(16); h = h || png.readUInt32BE(20) }
        const url = `mc/bedrock/${file}.png`
        const bones = new Map(g.bones.map(b => [b.name, b]))
        // Bedrock's x runs the other way from ours (as Blockbench reads these files): mirror x, turn x and y backwards
        const flip = v => [-v[0], v[1], v[2]]
        const turnBy = (p, rot, pivot) => ['x', 'y', 'z'].reduce((q, axis, i) => turn(q, axis, (i < 2 ? -1 : 1) * (rot[i] || 0), flip(pivot || [0, 0, 0])), p)
        const quads = []
        for (const b of g.bones) {
          if (b.neverRender || HIDDEN.test(b.name)) continue
          for (const c of b.cubes || []) {
            const origin = c.origin || [0, 0, 0]
            const at = [-(origin[0] + c.size[0]), origin[1], origin[2]]
            const made = cube({ ...c, origin: at }, url, w, h, b.mirror)
            const pivot = c.pivot || flip(at.map((v, i) => v + c.size[i] / 2)) // (no pivot: the cube turns round its middle)
            for (const q of made) {
              const pts = []
              for (let i = 0; i < 12; i += 3) {
                let p = [q.p[i] * 16, q.p[i + 1] * 16, q.p[i + 2] * 16]
                if (c.rotation) p = turnBy(p, c.rotation, pivot)
                for (let bone = b, n = 0; bone && n < 12; bone = bones.get(bone.parent), n++) {
                  const rot = bone.rotation || (n === 0 && bone.bind_pose_rotation) || // (the bind pose turns that bone's own cubes only)
                     (RAISED_ARMS.test(type) && /arm$/i.test(bone.name) ? [-90, 0, 0] : null)
                  if (rot) p = turnBy(p, rot, bone.pivot)
                }
                pts.push(...p.map(v => round(v / 16)))
              }
              quads.push({ ...q, p: pts })
            }
          }
        }
        const k = baby && !d.geometry?.baby ? 0.5 : 1
        const lift = /minecart/.test(type) ? Math.min(...quads.flatMap(q => [q.p[1], q.p[4], q.p[7], q.p[10]])) : 0 // (the game draws a cart lower than its model)
        if (quads.length) out = { quads: k === 1 && !lift ? quads : quads.map(q => ({ ...q, p: q.p.map((v, i) => round((v - (i % 3 === 1 ? lift : 0)) * k)) })) }
      }
    }
  } catch { out = null }
  if (entityCache.size < 2000) entityCache.set(key, out)
  return out
}

// ---------- web: …/mc/model/block/<state>.json, …/mc/model/entity/<type>~<variant>~<baby>.json, …/mc/bedrock/textures/….png ----------
function serve (rest, res) {
  const no = () => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no model') }
  let m = /^\/bedrock\/(textures\/[a-z0-9_./-]+\.png)$/i.exec(rest)
  if (m && !m[1].includes('..')) {
    return fs.readFile(path.join(BEDROCK, m[1]), (err, buf) => { if (err) return no(); res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); res.end(buf) })
  }
  m = /^\/model\/(block|entity)\/(.+)\.json$/.exec(rest)
  if (!m) return no()
  let name = ''
  try { name = decodeURIComponent(m[2]) } catch { return no() }
  if (name.length > 300 || !/^[\w:=,[\]~ .-]*$/.test(name)) return no()
  const found = m[1] === 'block' ? blockModel(name) : entityModel(...(([t, v, b]) => [t, v, b === '1'])(name.split('~')))
  if (!found?.quads) return no()
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' }); res.end(JSON.stringify(found.quads))
}

module.exports = { blockModel, entityModel, javaState, parseState, serve, stateString }
