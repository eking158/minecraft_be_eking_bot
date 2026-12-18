// The whole-world map (asked for 2026-12-15): every chunk any bot has seen, one file per server world, shared by all
// the bots (the manager collects; a bot on its own keeps its own).
//
// What's kept per chunk (16×16 columns): the top block of each column as an index into the file's palette of block
// names (1 byte) and its height (1 byte: y + 64, clamped to 0–255) — 512 bytes a chunk, nothing else. The file is
// gzipped (heights and the same block over and over pack well). A chunk seen again is only rewritten (and the bots only
// send it again) when something in it changed.
//
// File (worldmaps/<world>.wmap, gzip): "WMAP1" · u32 length · JSON header { key, name, palette, dims } · then records:
//   u8 dimension (0 overworld, 1 nether, 2 end) · i32 chunk x · i32 chunk z · 256 palette indices · 256 heights
//
// The web page gets it as 256×256 PNG tiles (s = blocks per pixel: 1, 2, 4…), drawn here from the chunks and cached
// until a chunk under them changes — the page never downloads the whole map.
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { encodePng } = require('./webassets')

const DIMS = ['overworld', 'nether', 'end']
const dimIndex = d => Math.max(0, DIMS.indexOf(d === 'the_end' ? 'end' : d))
const CHUNK_BYTES = 512
const TILE = 256
const SCALES = [1, 2, 4, 8, 16, 32]

// block colours (the same rules the page's small map uses), [r, g, b]
const BLOCK_COLORS = [
  [/water|kelp|seagrass|bubble_column/, '#3f76e4'], [/lava|magma/, '#cf5a10'], [/ice/, '#9fc5f8'], [/snow|powder_snow/, '#f4f8ff'],
  [/^grass_block$|moss/, '#6aa84f'], [/leaves|azalea/, '#3b7d2b'], [/_log$|_wood$|stem$|hyphae/, '#6d4c2a'],
  [/short_grass|tall_grass|fern|flower|tulip|dandelion|poppy|orchid|allium|bluet|daisy|bush|sapling|vine/, '#5f9a46'],
  [/planks|door|fence|trapdoor|crafting|bookshelf|ladder|sign|stairs|slab/, '#a07a45'], [/chest|barrel/, '#a0522d'],
  [/sandstone|^sand$|suspicious_sand/, '#dccf8f'], [/red_sand/, '#c0703a'], [/gravel/, '#8b8680'], [/clay|terracotta/, '#b0705a'],
  [/dirt|farmland|path|mud|podzol|mycelium|rooted/, '#7a5536'], [/netherrack|nether_wart|crimson_nylium/, '#6e2b2b'],
  [/crimson/, '#8a2433'], [/warped/, '#167e86'], [/nether_brick/, '#3b1b1f'], [/basalt|blackstone/, '#3c3c44'],
  [/soul_sand|soul_soil/, '#5a4636'], [/glowstone|shroomlight|lantern|torch|lamp|froglight/, '#f7d774'],
  [/obsidian/, '#1b1330'], [/bedrock/, '#333333'], [/end_stone/, '#dbde9e'], [/glass/, '#c4e3ea'],
  [/stone|cobble|andesite|diorite|granite|deepslate|tuff|calcite|ore|brick/, '#808080']
]
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
function blockRgb (name) {
  const hit = BLOCK_COLORS.find(([re]) => re.test(name))
  if (hit) return hex(hit[1])
  let h = 0; for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360 // something else: a muted colour of its own
  const s = 0.35; const l = 0.55; const c = (1 - Math.abs(2 * l - 1)) * s; const x = c * (1 - Math.abs((h / 60) % 2 - 1)); const m = l - c / 2
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)]
}

const safeName = key => String(key || 'world').toLowerCase().replace(/[^a-z0-9가-힣_-]+/g, '_').slice(0, 80) || 'world'

class WorldMap {
  constructor (key, file, name = '') {
    this.key = key; this.file = file; this.name = name
    this.palette = []; this.byName = new Map()
    this.chunks = new Map() // "d:cx,cz" → Buffer(512)
    this.bounds = {} // dim → { minX, maxX, minZ, maxZ } in chunks
    this.dirty = false; this.rev = 0 // (rev: goes up with every change — the page fetches tiles again only then)
    // which tiles changed at which rev (the page asks "what changed since rev N" and fetches only those again, not every
    // tile in view whenever any chunk anywhere changed); epoch: this map's start — revs restart with the program
    this.changeLog = []; this.epoch = Date.now()
    this.tiles = new Map() // "d:s:tx,tz" → PNG (cache)
    this.colors = [] // palette index → [r, g, b]
  }

  // an existing file (its world key from its header)
  static loadFile (file) {
    const m = WorldMap.load('', path.dirname(file), '', file)
    return m.key ? m : null
  }

  static load (key, dir, name, fileOverride = null) {
    const file = fileOverride || path.join(dir, `${safeName(key)}.wmap`)
    const m = new WorldMap(key, file, name)
    try {
      const buf = zlib.gunzipSync(fs.readFileSync(file))
      if (buf.slice(0, 5).toString() !== 'WMAP1') throw new Error('not a world map file')
      const hl = buf.readUInt32LE(5); const head = JSON.parse(buf.slice(9, 9 + hl).toString('utf8'))
      if (head.name && !m.name) m.name = head.name
      if (head.key && !m.key) m.key = head.key
      for (const n of head.palette || []) m.paletteIndex(n)
      for (let o = 9 + hl; o + 9 + CHUNK_BYTES <= buf.length; o += 9 + CHUNK_BYTES) {
        const d = buf[o]; const cx = buf.readInt32LE(o + 1); const cz = buf.readInt32LE(o + 5)
        m.setChunk(d, cx, cz, Buffer.from(buf.slice(o + 9, o + 9 + CHUNK_BYTES)))
      }
    } catch (err) { if (err.code !== 'ENOENT') m.loadError = err.message }
    m.dirty = false
    return m
  }

  paletteIndex (name) {
    let i = this.byName.get(name)
    if (i !== undefined) return i
    if (this.palette.length >= 255) return 255 // (full: "something else")
    i = this.palette.length; this.palette.push(name); this.byName.set(name, i); this.colors[i] = blockRgb(name)
    return i
  }

  setChunk (d, cx, cz, buf) {
    this.chunks.set(`${d}:${cx},${cz}`, buf)
    const b = this.bounds[d] = this.bounds[d] || { minX: cx, maxX: cx, minZ: cz, maxZ: cz }
    b.minX = Math.min(b.minX, cx); b.maxX = Math.max(b.maxX, cx); b.minZ = Math.min(b.minZ, cz); b.maxZ = Math.max(b.maxZ, cz)
  }

  // a chunk as a bot sends it: { d, x, z, p: [names], b: base64 of 512 bytes with indices into p }; true when changed
  merge (rec) {
    const raw = Buffer.from(rec.b, 'base64')
    if (raw.length !== CHUNK_BYTES || !Array.isArray(rec.p)) return false
    const map = rec.p.map(n => this.paletteIndex(String(n)))
    const buf = Buffer.alloc(CHUNK_BYTES)
    for (let i = 0; i < 256; i++) { buf[i] = raw[i] === 255 ? 255 : (map[raw[i]] ?? 255); buf[256 + i] = raw[256 + i] }
    const key = `${rec.d}:${rec.x},${rec.z}`
    const old = this.chunks.get(key)
    if (old && old.equals(buf)) return false
    this.setChunk(rec.d, rec.x, rec.z, buf)
    this.dirty = true; this.rev++
    // the tiles over it, at every scale, are out of date
    for (const s of SCALES) {
      const span = TILE * s; const t = `${Math.floor(rec.x * 16 / span)},${Math.floor(rec.z * 16 / span)}`
      this.tiles.delete(`${rec.d}:${s}:${t}`)
      this.changeLog.push([this.rev, `${DIMS[rec.d] || rec.d}:${s}:${t}`])
    }
    if (this.changeLog.length > 20000) this.changeLog.splice(0, this.changeLog.length - 10000)
    return true
  }

  // the tiles changed after rev `since`, as { "dim:scale:tx,tz": rev } — or null when that's too far back to know (then
  // the page fetches every tile again)
  changesSince (since) {
    if (!(since >= 0)) return null
    if (since >= this.rev) return {}
    if (!this.changeLog.length || this.changeLog[0][0] > since + 1) return null
    const out = {}
    for (let i = this.changeLog.length - 1; i >= 0 && this.changeLog[i][0] > since; i--) if (!(this.changeLog[i][1] in out)) out[this.changeLog[i][1]] = this.changeLog[i][0]
    return Object.keys(out).length > 3000 ? null : out
  }

  save () {
    if (!this.dirty) return false
    const head = Buffer.from(JSON.stringify({ key: this.key, name: this.name, palette: this.palette, savedAt: Date.now() }), 'utf8')
    const parts = [Buffer.from('WMAP1'), Buffer.alloc(4)]; parts[1].writeUInt32LE(head.length); parts.push(head)
    for (const [k, buf] of this.chunks) {
      const [d, rest] = k.split(':'); const [cx, cz] = rest.split(',').map(Number)
      const h = Buffer.alloc(9); h[0] = Number(d); h.writeInt32LE(cx, 1); h.writeInt32LE(cz, 5)
      parts.push(h, buf)
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, zlib.gzipSync(Buffer.concat(parts), { level: 9 }))
    fs.renameSync(tmp, this.file) // (never a half-written file)
    this.dirty = false
    return true
  }

  // what the page needs to know: dimensions with their extent (blocks) and chunk counts
  meta () {
    const dims = {}
    for (const [d, b] of Object.entries(this.bounds)) {
      let n = 0; for (const k of this.chunks.keys()) if (k.startsWith(`${d}:`)) n++
      dims[DIMS[d]] = { chunks: n, minX: b.minX * 16, maxX: b.maxX * 16 + 15, minZ: b.minZ * 16, maxZ: b.maxZ * 16 + 15 }
    }
    let size = 0; try { size = fs.statSync(this.file).size } catch {}
    return { key: this.key, name: this.name, dims, chunks: this.chunks.size, fileBytes: size, palette: this.palette.length, rev: this.rev, epoch: this.epoch }
  }

  // the top block of column x, z as last seen (the map tab's click): { name, y } or null
  blockAt (dimName, x, z) {
    const c = this.chunks.get(`${dimIndex(dimName)}:${Math.floor(x) >> 4},${Math.floor(z) >> 4}`)
    if (!c) return null
    const i = ((Math.floor(z) & 15) << 4) | (Math.floor(x) & 15)
    if (c[i] === 255) return null
    return { name: this.palette[c[i]] || '?', y: c[256 + i] - 64 }
  }

  // a 256×256 PNG of the area x = tx·256·s …, z = tz·256·s … (s blocks per pixel); null when we know nothing there.
  // Shaded like the game's maps: a column higher than the one north of it lighter, lower darker
  tile (dimName, s, tx, tz) {
    const d = dimIndex(dimName); s = SCALES.includes(s) ? s : 1
    const ck = `${d}:${s}:${tx},${tz}`
    if (this.tiles.has(ck)) return this.tiles.get(ck)
    const px = Buffer.alloc(TILE * TILE * 4)
    const x0 = tx * TILE * s; const z0 = tz * TILE * s
    let any = false
    const colAt = (x, z) => { const c = this.chunks.get(`${d}:${x >> 4},${z >> 4}`); return c ? c : null }
    for (let pz = 0; pz < TILE; pz++) {
      for (let pxi = 0; pxi < TILE; pxi++) {
        const x = x0 + pxi * s; const z = z0 + pz * s
        const c = colAt(x, z)
        if (!c) continue
        const i = ((z & 15) << 4) | (x & 15)
        const pi = c[i]; const h = c[256 + i]
        if (pi === 255) continue
        const n = colAt(x, z - s); const hn = n ? n[256 + ((((z - s) & 15) << 4) | (x & 15))] : h
        const f = h > hn ? 1.12 : h < hn ? 0.86 : 1
        const rgb = this.colors[pi] || [128, 128, 128]
        const o = (pz * TILE + pxi) * 4
        px[o] = Math.min(255, rgb[0] * f); px[o + 1] = Math.min(255, rgb[1] * f); px[o + 2] = Math.min(255, rgb[2] * f); px[o + 3] = 255
        any = true
      }
    }
    const png = any ? encodePng(TILE, TILE, px) : null
    if (this.tiles.size > 400) this.tiles.delete(this.tiles.keys().next().value) // (keep the cache small)
    this.tiles.set(ck, png)
    return png
  }
}

// The bot's side: a chunk column → a record to send (or null when it isn't loaded enough). top: the first block that
// isn't air looking down — from the sky; in the nether from under the roof (the first air below 127, then the floor)
function summarizeColumn (world, cx, cz, isAir) {
  const col = world.columns.get(`${cx},${cz}`)
  if (!col) return null
  const nether = world.dimension === 'nether'
  const hi = nether ? 126 : world.dimension === 'end' ? 255 : 319; const lo = nether ? 0 : -64
  const names = []; const byName = new Map(); const out = Buffer.alloc(CHUNK_BYTES, 0)
  const nameOf = sid => world.registry.blockStates[sid]?.name?.replace(/^minecraft:/, '') || 'unknown'
  let any = false
  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      const wx = cx * 16 + x; const wz = cz * 16 + z; const i = (z << 4) | x
      let found = -1; let fy = 0; let seenAir = !nether
      for (let Y = hi >> 4; Y >= lo >> 4 && found < 0; Y--) {
        if (col.getSectionAtIndex && !col.getSectionAtIndex(Y)) { seenAir = true; continue } // (no section: all air)
        for (let y = Math.min(hi, Y * 16 + 15); y >= Math.max(lo, Y * 16); y--) {
          const sid = world.stateIdAt(wx, y, wz)
          if (sid === null) { Y = -9999; break }
          const name = nameOf(sid)
          if (isAir(name)) { seenAir = true; continue }
          if (!seenAir) continue
          found = byName.get(name); if (found === undefined) { found = names.length; names.push(name); byName.set(name, found) }
          fy = y; break
        }
      }
      if (found < 0 || found > 254) { out[i] = 255; continue }
      out[i] = found; out[256 + i] = Math.max(0, Math.min(255, fy + 64)); any = true
    }
  }
  return any ? { d: dimIndex(world.dimension), x: cx, z: cz, p: names, b: out.toString('base64') } : null
}

// GET …/api/worldmap/meta and …/api/worldmap/tile?world=&dim=&s=&x=&z= — maps: key → WorldMap; current: the asking
// bot's world key (the page's default); extra: more for meta (the bots' positions)
function handleRequest (url, res, { maps, current, extra = {} }) {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)) }
  if (url.pathname.endsWith('/worldmap/meta')) {
    // (also the worlds with saved places / chests but no map yet: extra.listKeys)
    const keep = new Set(extra.listKeys || []); const rest = { ...extra }; delete rest.listKeys
    const worlds = [...maps.values()].map(m => m.meta()).filter(w => w.chunks > 0 || w.key === current || keep.has(w.key))
    for (const k of keep) if (!worlds.some(w => w.key === k)) worlds.push({ key: k, name: '', dims: {}, chunks: 0, fileBytes: 0, palette: 0, rev: 0 })
    // (?world=&since=: which of that world's tiles changed since the page last looked)
    const asked = maps.get(url.searchParams.get('world') || ''); const since = url.searchParams.get('since')
    const changes = asked && since !== null && Number(url.searchParams.get('epoch')) === asked.epoch ? asked.changesSince(Number(since)) : null
    return send(200, { current, worlds, ...rest, changes })
  }
  if (url.pathname.endsWith('/worldmap/block')) {
    const m = maps.get(url.searchParams.get('world') || current)
    const x = Number(url.searchParams.get('x')); const z = Number(url.searchParams.get('z'))
    if (!m || !Number.isFinite(x) || !Number.isFinite(z)) return send(404, { error: '그 자리를 몰라요' })
    return send(200, { x: Math.floor(x), z: Math.floor(z), block: m.blockAt(url.searchParams.get('dim') || 'overworld', x, z) })
  }
  if (url.pathname.endsWith('/worldmap/tile')) {
    const m = maps.get(url.searchParams.get('world') || current)
    const s = Number(url.searchParams.get('s')) || 1; const tx = Math.floor(Number(url.searchParams.get('x'))); const tz = Math.floor(Number(url.searchParams.get('z')))
    if (!m || !Number.isFinite(tx) || !Number.isFinite(tz)) { res.writeHead(404); return res.end() }
    const png = m.tile(url.searchParams.get('dim') || 'overworld', s, tx, tz)
    if (!png) { res.writeHead(204, { 'cache-control': 'no-store' }); return res.end() }
    // (the page names the tile's version in its address — &v=&e=: the browser may keep it; without one, not)
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': url.searchParams.get('e') ? 'private, max-age=86400' : 'no-store' }); return res.end(png)
  }
  send(404, { error: 'no such map request' })
}

module.exports = { WorldMap, summarizeColumn, handleRequest, safeName, blockRgb, TILE, SCALES }
