// The whole-world map (asked for 2026-12-15): every chunk any bot has seen, one file per server world, shared by all
// the bots (the manager collects; a bot on its own keeps its own).
//
// What's kept per chunk (16×16 columns): the top block of each column as an index into the file's palette of block
// names (2 bytes: one byte held only 255 names, and every name seen after the 255th was drawn black — 2026-12-22) and
// its height (1 byte: y + 64, clamped to 0–255) — 768 bytes a chunk, nothing else. The file is
// gzipped (heights and the same block over and over pack well). A chunk seen again is only rewritten (and the bots only
// send it again) when something in it changed.
//
// File (worldmaps/<world>.wmap, gzip): "WMAP2" · u32 length · JSON header { key, name, palette, dims } · then records:
//   u8 dimension (0 overworld, 1 nether, 2 end, 3 the nether cut at the road's height) · i32 chunk x · i32 chunk z ·
//   256 palette indices (u16 LE, 0xFFFF: nothing seen) · 256 heights. "WMAP1" files (1-byte indices, 255: nothing) are
//   still read. A bot's chunk record (summarizeColumn) keeps 1-byte indices into its own per-chunk list of names.
//
// The nether's road layer (asked for 2026-12-19: a straight road being dug at y 15 under the nether's land, which the
// nether map — the floor under the roof — never shows): per column the first floor looking down from just above the
// road (ROAD_Y + 3), only if there's air within reach of the road's height; a column solid all round it is kept as the
// block at ROAD_Y with height 255 ("solid") and drawn dark, so the tunnels stand out. The road's blocks are drawn bright on this layer and
// on top of the plain nether map too. Which blocks are the road is a setting (asked for 2026-12-19; under the manager
// one list for all bots, in manager.json): cobblestone, cobbled deepslate, deepslate at first — setRoadBlocks(). The
// layer keeps every block, so a changed list repaints the map at once (no bot has to go there again).
//
// The web page gets it as 256×256 PNG tiles (s = blocks per pixel: 1, 2, 4…), drawn here from the chunks and cached
// until a chunk under them changes — the page never downloads the whole map.
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')
const { encodePng } = require('./webassets')

const DIMS = ['overworld', 'nether', 'end', 'nether_road']
const dimIndex = d => Math.max(0, DIMS.indexOf(d === 'the_end' ? 'end' : d))
const NETHER = 1; const ROAD = 3
const ROAD_Y = 15 // the height people walk at on the nether road
const ROAD_DEFAULT = ['cobblestone', 'cobbled_deepslate', 'deepslate'] // (the plain ones — not mossy cobblestone)
// blocks a road is often made of, with their Korean names (the web's buttons; '!roadblocks add 흑암' works with these)
const ROAD_PRESETS = [
  ['cobblestone', '조약돌'], ['cobbled_deepslate', '심층암 조약돌'], ['deepslate', '심층암'], ['mossy_cobblestone', '이끼 낀 조약돌'],
  ['stone', '돌'], ['stone_bricks', '석재 벽돌'], ['smooth_stone', '매끄러운 돌'], ['andesite', '안산암'], ['diorite', '섬록암'], ['granite', '화강암'],
  ['polished_deepslate', '깎은 심층암'], ['deepslate_bricks', '심층암 벽돌'], ['deepslate_tiles', '심층암 타일'], ['tuff', '응회암'],
  ['blackstone', '흑암'], ['polished_blackstone', '윤나는 흑암'], ['polished_blackstone_bricks', '윤나는 흑암 벽돌'],
  ['nether_bricks', '네더 벽돌'], ['red_nether_bricks', '붉은 네더 벽돌'], ['basalt', '현무암'], ['polished_basalt', '윤나는 현무암'], ['smooth_basalt', '매끄러운 현무암'],
  ['obsidian', '흑요석'], ['netherrack', '네더랙'], ['soul_soil', '영혼 흙'], ['glowstone', '발광석'], ['quartz_block', '석영 블록'],
  ['sandstone', '사암'], ['end_stone', '엔드 돌'], ['oak_planks', '참나무 판자'], ['dirt', '흙'], ['gravel', '자갈']
]
const ROAD_KO = new Map(ROAD_PRESETS)
const ROAD_BY_KO = new Map(ROAD_PRESETS.map(([id, ko]) => [ko.replace(/\s+/g, ''), id]))
const ROAD_MAX = 30
let roadSet = new Set(ROAD_DEFAULT); let roadVersion = 0
const isRoadBlock = name => roadSet.has(name)
const roadBlockLabel = id => (ROAD_KO.has(id) ? `${ROAD_KO.get(id)}(${id})` : id)
// a name as typed ('심층암 조약돌', 'Cobbled Deepslate', 'minecraft:cobbled_deepslate') → the block id, or null
function roadBlockId (text) {
  const t = String(text || '').trim()
  if (!t) return null
  const ko = ROAD_BY_KO.get(t.replace(/\s+/g, '')); if (ko) return ko
  const id = t.toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')
  return /^[a-z0-9_]{2,64}$/.test(id) ? id : null
}
// the list as given (names or ids) → ids, each once; throws on a name we can't read
function cleanRoadBlocks (list) {
  if (!Array.isArray(list)) throw new Error('도로 블록 목록이 이상해요')
  const out = []
  for (const x of list) { const id = roadBlockId(x); if (!id) throw new Error(`'${x}': 블록 이름이 이상해요`); if (!out.includes(id)) out.push(id) }
  if (out.length > ROAD_MAX) throw new Error(`도로 블록은 ${ROAD_MAX}가지까지예요`)
  return out
}
// the list the maps draw as road (this process: the manager's maps, or a bot's own); the maps repaint lazily
function setRoadBlocks (list) {
  const next = new Set(cleanRoadBlocks(list))
  if (next.size === roadSet.size && [...next].every(x => roadSet.has(x))) return false
  roadSet = next; roadVersion++
  return true
}
const roadBlocks = () => [...roadSet]
// !roadblocks [list | add <이름, 이름> | del <이름> | reset] → { list?: new list, msg }
function roadBlocksCommand (args, cur, prefix = '!') {
  const [sub, ...rest] = args; const names = rest.join(' ').split(/[,，]/).map(x => x.trim()).filter(Boolean)
  const show = l => l.length ? l.map(roadBlockLabel).join(', ') : '없음'
  const use = `사용법: ${prefix}roadblocks [list] | add 이름, 이름 | del 이름 | reset (지도에서 지옥 도로로 칠할 블록)`
  switch ((sub || 'list').toLowerCase()) {
    case 'list': case '목록': return { msg: `지옥 도로 블록 ${cur.length}가지: ${show(cur)}` }
    case 'add': case '추가': {
      const ids = names.map(roadBlockId); const bad = names.filter((_, i) => !ids[i])
      if (!names.length || bad.length) return { msg: bad.length ? `'${bad.join(', ')}': 블록 이름이 이상해요. ${use}` : use }
      const list = [...new Set([...cur, ...ids])]
      if (list.length > ROAD_MAX) return { msg: `도로 블록은 ${ROAD_MAX}가지까지예요` }
      return { list, msg: `도로 블록에 넣었어요: ${ids.map(roadBlockLabel).join(', ')} (지금 ${show(list)})` }
    }
    case 'del': case 'remove': case '삭제': case '빼기': {
      const ids = names.map(roadBlockId).filter(Boolean); const gone = ids.filter(id => cur.includes(id))
      if (!gone.length) return { msg: names.length ? `목록에 없어요: ${names.join(', ')} (지금 ${show(cur)})` : use }
      const list = cur.filter(x => !gone.includes(x))
      return { list, msg: `도로 블록에서 뺐어요: ${gone.map(roadBlockLabel).join(', ')} (지금 ${show(list)})` }
    }
    case 'reset': case '기본': return { list: [...ROAD_DEFAULT], msg: `도로 블록을 기본으로 돌렸어요: ${show(ROAD_DEFAULT)}` }
    default: return { msg: use }
  }
}
const ROAD_RGB = [255, 200, 40]
const SOLID = 255 // (the road layer's height byte: nothing open round the road's height)
const CHUNK_BYTES = 512 // (a bot's chunk record: 256 indices into its own names + 256 heights)
const STORE_BYTES = 768 // (a stored chunk: 256 u16 indices into the map's palette + 256 heights)
const NONE = 0xFFFF // (a stored column nothing was seen in)
const colIndex = (c, i) => c.readUInt16LE(i * 2) // stored chunk c, column i (z * 16 + x): palette index or NONE
const colHeight = (c, i) => c[512 + i] // … its height byte (y + 64; SOLID on the road layer)
const TILE = 256
const SCALES = [1, 2, 4, 8, 16, 32]

// block colours (the same rules the page's small map uses), [r, g, b]
const BLOCK_COLORS = [
  [/water|kelp|seagrass|bubble_column/, '#3f76e4'], [/lava|magma/, '#cf5a10'], [/ice/, '#9fc5f8'], [/snow|powder_snow/, '#f4f8ff'],
  [/^grass_block$|moss/, '#6aa84f'], [/leaf_litter/, '#a37546'], [/leaves|azalea/, '#3b7d2b'], [/_log$|_wood$|stem$|hyphae/, '#6d4c2a'],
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
    this.saving = false; this.saves = 0 // (saveLater() under way; how often save() has written)
    this.dirty = false; this.rev = 0 // (rev: goes up with every change — the page fetches tiles again only then)
    // which tiles changed at which rev (the page asks "what changed since rev N" and fetches only those again, not every
    // tile in view whenever any chunk anywhere changed); epoch: this map's start — revs restart with the program
    this.changeLog = []; this.epoch = Date.now()
    this.tiles = new Map() // "d:s:tx,tz" → PNG (cache)
    this.covered = new Set() // "d:s:tx,tz": the tiles with a chunk under them (for the 3D terrain's tile list)
    this.colors = [] // palette index → [r, g, b]
    this.road = [] // palette index → true for a road block (as of roadAt: the road list's version)
    this.roadAt = roadVersion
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
      const ver = buf.slice(0, 5).toString()
      if (ver !== 'WMAP1' && ver !== 'WMAP2') throw new Error('not a world map file')
      const size = ver === 'WMAP1' ? CHUNK_BYTES : STORE_BYTES
      const hl = buf.readUInt32LE(5); const head = JSON.parse(buf.slice(9, 9 + hl).toString('utf8'))
      if (head.name && !m.name) m.name = head.name
      if (head.key && !m.key) m.key = head.key
      for (const n of head.palette || []) m.paletteIndex(n)
      for (let o = 9 + hl; o + 9 + size <= buf.length; o += 9 + size) {
        const d = buf[o]; const cx = buf.readInt32LE(o + 1); const cz = buf.readInt32LE(o + 5)
        let c = Buffer.from(buf.slice(o + 9, o + 9 + size))
        if (size === CHUNK_BYTES) { const w = Buffer.alloc(STORE_BYTES); for (let i = 0; i < 256; i++) { w.writeUInt16LE(c[i] === 255 ? NONE : c[i], i * 2); w[512 + i] = c[256 + i] } c = w } // (an old file)
        m.setChunk(d, cx, cz, c)
      }
    } catch (err) { if (err.code !== 'ENOENT') m.loadError = err.message }
    m.dirty = false
    return m
  }

  paletteIndex (name) {
    let i = this.byName.get(name)
    if (i !== undefined) return i
    if (this.palette.length >= NONE) return NONE // (full: "something else")
    i = this.palette.length; this.palette.push(name); this.byName.set(name, i); this.colors[i] = blockRgb(name); this.road[i] = roadSet.has(name)
    return i
  }

  // the road list changed (setRoadBlocks): every tile is drawn again — a new epoch makes the page fetch them all
  syncRoad () {
    if (this.roadAt === roadVersion) return
    this.roadAt = roadVersion; this.road = this.palette.map(n => roadSet.has(n))
    this.tiles.clear(); this.changeLog = []; this.epoch = Math.max(Date.now(), this.epoch + 1)
  }

  setChunk (d, cx, cz, buf) {
    this.chunks.set(`${d}:${cx},${cz}`, buf)
    for (const s of SCALES) this.covered.add(`${d}:${s}:${Math.floor(cx * 16 / (TILE * s))},${Math.floor(cz * 16 / (TILE * s))}`)
    const b = this.bounds[d] = this.bounds[d] || { minX: cx, maxX: cx, minZ: cz, maxZ: cz }
    b.minX = Math.min(b.minX, cx); b.maxX = Math.max(b.maxX, cx); b.minZ = Math.min(b.minZ, cz); b.maxZ = Math.max(b.maxZ, cz)
  }

  // a chunk as a bot sends it: { d, x, z, p: [names], b: base64 of 512 bytes with indices into p }; true when changed
  merge (rec) {
    const raw = Buffer.from(rec.b, 'base64')
    if (raw.length !== CHUNK_BYTES || !Array.isArray(rec.p)) return false
    const map = rec.p.map(n => this.paletteIndex(String(n)))
    const buf = Buffer.alloc(STORE_BYTES)
    for (let i = 0; i < 256; i++) { buf.writeUInt16LE(raw[i] === 255 ? NONE : (map[raw[i]] ?? NONE), i * 2); buf[512 + i] = raw[256 + i] }
    const key = `${rec.d}:${rec.x},${rec.z}`
    const old = this.chunks.get(key)
    if (old && old.equals(buf)) return false
    this.setChunk(rec.d, rec.x, rec.z, buf)
    this.dirty = true; this.rev++
    // the tiles over it, at every scale, are out of date
    for (const s of SCALES) {
      const span = TILE * s; const t = `${Math.floor(rec.x * 16 / span)},${Math.floor(rec.z * 16 / span)}`
      // (the plain nether map shows the road too: its tiles go out of date with the road layer's)
      for (const d of rec.d === ROAD ? [ROAD, NETHER] : [rec.d]) {
        this.tiles.delete(`${d}:${s}:${t}`)
        this.changeLog.push([this.rev, `${DIMS[d] || d}:${s}:${t}`])
      }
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

  // the file's bytes, a few thousand chunks a piece — of the map as it is when this is called (merge() puts a new buffer
  // in an old one's place, never writes into it)
  pieces () {
    const head = Buffer.from(JSON.stringify({ key: this.key, name: this.name, palette: this.palette, savedAt: Date.now() }), 'utf8')
    const keys = [...this.chunks.keys()]; const bufs = [...this.chunks.values()]
    return (function * () {
      const len = Buffer.alloc(4); len.writeUInt32LE(head.length); yield Buffer.concat([Buffer.from('WMAP2'), len, head])
      for (let i = 0; i < keys.length; i += 4000) {
        const parts = []
        for (let j = i; j < keys.length && j < i + 4000; j++) {
          const [d, rest] = keys[j].split(':'); const [cx, cz] = rest.split(',').map(Number)
          const h = Buffer.alloc(9); h[0] = Number(d); h.writeInt32LE(cx, 1); h.writeInt32LE(cz, 5)
          parts.push(h, bufs[j])
        }
        yield Buffer.concat(parts)
      }
    })()
  }

  // written here and now (at exit); packed at gzip's usual level (9 took 8× as long for a file 3% smaller)
  save () {
    if (!this.dirty && !this.saving) return false
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, zlib.gzipSync(Buffer.concat([...this.pieces()])))
    fs.renameSync(tmp, this.file) // (never a half-written file)
    this.dirty = false; this.saves++
    return true
  }

  // the periodic save: packed while everything else goes on — a big map in one go stops the program for seconds
  async saveLater () {
    if (!this.dirty || this.saving) return false
    const pieces = this.pieces(); const saves = this.saves; const tmp = `${this.file}.later.tmp`
    this.dirty = false; this.saving = true
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
      await pipeline(Readable.from(pieces), zlib.createGzip(), fs.createWriteStream(tmp))
      if (saves === this.saves) fs.renameSync(tmp, this.file)
      else fs.rmSync(tmp, { force: true }) // (save() ran meanwhile: its file is the newer one)
    } catch (err) {
      this.dirty = true
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
      throw err
    } finally { this.saving = false }
    return true
  }

  // what the page needs to know: dimensions with their extent (blocks) and chunk counts
  meta () {
    this.syncRoad()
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
    const pi = colIndex(c, i); const h = colHeight(c, i)
    if (pi === NONE) return null
    if (h === SOLID && dimIndex(dimName) === ROAD) return { name: this.palette[pi] || '?', y: ROAD_Y, solid: true }
    return { name: this.palette[pi] || '?', y: h - 64 }
  }

  // the map's 3D terrain: which tiles to draw round (fx, fz) → [[s, tx, tz], …], fine near it and coarser further off
  // (a tile is split in four while the point is within half its width), only where something was seen
  terrainTiles (dimName, fx, fz) {
    const d = dimIndex(dimName); const out = []
    const walk = (s, tx, tz) => {
      const size = TILE * s; const x0 = tx * size; const z0 = tz * size
      if (!this.covered.has(`${d}:${s}:${tx},${tz}`)) return
      const far = Math.hypot(Math.max(x0 - fx, 0, fx - x0 - size), Math.max(z0 - fz, 0, fz - z0 - size))
      if (s === 1 || far >= size / 2) { out.push([s, tx, tz]); return }
      for (const dx of [0, 1]) for (const dz of [0, 1]) walk(s / 2, tx * 2 + dx, tz * 2 + dz)
    }
    const top = SCALES[SCALES.length - 1]
    for (const k of this.covered) { const [kd, ks, at] = k.split(':'); if (Number(kd) === d && Number(ks) === top) walk(top, ...at.split(',').map(Number)) }
    return out
  }

  // the heights under one tile, for the 3D terrain: n×n bytes (n 256 at one block a pixel, else 128 — every other
  // pixel), each the top block's y + 64 (1…255), 0 where nothing was seen; null when we know nothing there
  heightTile (dimName, s, tx, tz) {
    const d = dimIndex(dimName); s = SCALES.includes(s) ? s : 1
    const n = s === 1 ? TILE : TILE / 2; const step = TILE * s / n
    const out = Buffer.alloc(n * n); let any = false
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = tx * TILE * s + i * step; const z = tz * TILE * s + j * step
        const c = this.chunks.get(`${d}:${x >> 4},${z >> 4}`); if (!c) continue
        const k = ((z & 15) << 4) | (x & 15)
        if (colIndex(c, k) === NONE) continue
        out[j * n + i] = Math.max(1, colHeight(c, k)); any = true
      }
    }
    return any ? out : null
  }

  // a 256×256 PNG of the area x = tx·256·s …, z = tz·256·s … (s blocks per pixel); null when we know nothing there.
  // Shaded like the game's maps: a column higher than the one north of it lighter, lower darker
  tile (dimName, s, tx, tz) {
    const d = dimIndex(dimName); s = SCALES.includes(s) ? s : 1
    this.syncRoad()
    const ck = `${d}:${s}:${tx},${tz}`
    if (this.tiles.has(ck)) return this.tiles.get(ck)
    const px = Buffer.alloc(TILE * TILE * 4)
    const x0 = tx * TILE * s; const z0 = tz * TILE * s
    let any = false
    const colAt = (x, z) => { const c = this.chunks.get(`${d}:${x >> 4},${z >> 4}`); return c ? c : null }
    const roadAt = (x, z) => { const c = this.chunks.get(`${ROAD}:${x >> 4},${z >> 4}`); const pi = c ? colIndex(c, ((z & 15) << 4) | (x & 15)) : NONE; return pi !== NONE && this.road[pi] }
    for (let pz = 0; pz < TILE; pz++) {
      for (let pxi = 0; pxi < TILE; pxi++) {
        const x = x0 + pxi * s; const z = z0 + pz * s
        const c = colAt(x, z)
        if (!c) continue
        const i = ((z & 15) << 4) | (x & 15)
        const pi = colIndex(c, i); const h = colHeight(c, i)
        if (pi === NONE) continue
        const o = (pz * TILE + pxi) * 4
        // the road: bright, on the road layer and on the plain nether map (where it's under the land)
        if ((d === ROAD && this.road[pi] && h !== SOLID) || (d === NETHER && roadAt(x, z))) { px[o] = ROAD_RGB[0]; px[o + 1] = ROAD_RGB[1]; px[o + 2] = ROAD_RGB[2]; px[o + 3] = 255; any = true; continue }
        const n = colAt(x, z - s); const hn = n ? colHeight(n, (((z - s) & 15) << 4) | (x & 15)) : h
        let f = h > hn ? 1.12 : h < hn ? 0.86 : 1
        if (d === ROAD) f = h === SOLID ? 0.35 : 1 // (the road layer: rock round the tunnels dark, no hill shading)
        const rgb = this.colors[pi] || [128, 128, 128]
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

// The nether's road layer for one chunk column (d 3): looking down from ROAD_Y + 3, the first floor under air — air
// must show up by ROAD_Y - 3, else the column is solid there (the block at ROAD_Y, height SOLID). A deep hole goes on
// down to its floor (y 0 at most)
function summarizeSlice (world, cx, cz, isAir) {
  if (world.dimension !== 'nether' || !world.columns.get(`${cx},${cz}`)) return null
  const names = []; const byName = new Map(); const out = Buffer.alloc(CHUNK_BYTES, 0)
  const nameOf = sid => world.registry.blockStates[sid]?.name?.replace(/^minecraft:/, '') || 'unknown'
  const idx = name => { let f = byName.get(name); if (f === undefined) { f = names.length; names.push(name); byName.set(name, f) } return f }
  let any = false
  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      const wx = cx * 16 + x; const wz = cz * 16 + z; const i = (z << 4) | x
      let seenAir = false; let found = -1; let fy = 0; let solidName = null; let unknown = false
      for (let y = ROAD_Y + 3; y >= 0; y--) {
        const sid = world.stateIdAt(wx, y, wz)
        if (sid === null) { unknown = true; break }
        const name = nameOf(sid)
        if (y === ROAD_Y) solidName = name
        if (isAir(name)) { seenAir = true; continue }
        if (seenAir) { found = idx(name); fy = y; break }
        if (y <= ROAD_Y - 3) break // (no opening round the road's height: solid)
      }
      if (found >= 0 && found < 255) { out[i] = found; out[256 + i] = fy + 64; any = true; continue }
      if (!unknown && !seenAir && solidName) { const f = idx(solidName); if (f < 255) { out[i] = f; out[256 + i] = SOLID; any = true; continue } }
      out[i] = 255
    }
  }
  return any ? { d: ROAD, x: cx, z: cz, p: names, b: out.toString('base64') } : null
}

// GET …/api/worldmap/meta, …/tile and …/height?world=&dim=&s=&x=&z=, …/terrain?world=&dim=&x=&z= — maps: key → WorldMap; current: the asking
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
  if (url.pathname.endsWith('/worldmap/terrain')) {
    const m = maps.get(url.searchParams.get('world') || current)
    const x = Number(url.searchParams.get('x')); const z = Number(url.searchParams.get('z'))
    if (!m || !Number.isFinite(x) || !Number.isFinite(z)) return send(200, { tiles: [] })
    return send(200, { tiles: m.terrainTiles(url.searchParams.get('dim') || 'overworld', x, z) })
  }
  if (url.pathname.endsWith('/worldmap/height')) {
    const m = maps.get(url.searchParams.get('world') || current)
    const s = Number(url.searchParams.get('s')) || 1; const tx = Math.floor(Number(url.searchParams.get('x'))); const tz = Math.floor(Number(url.searchParams.get('z')))
    if (!m || !Number.isFinite(tx) || !Number.isFinite(tz)) { res.writeHead(404); return res.end() }
    const h = m.heightTile(url.searchParams.get('dim') || 'overworld', s, tx, tz)
    if (!h) { res.writeHead(204, { 'cache-control': 'no-store' }); return res.end() }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'cache-control': url.searchParams.get('e') ? 'private, max-age=86400' : 'no-store' }); return res.end(zlib.gzipSync(h))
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

module.exports = { colIndex, colHeight, NONE, WorldMap, summarizeColumn, summarizeSlice, ROAD_Y, ROAD_DEFAULT, ROAD_PRESETS, isRoadBlock, roadBlockLabel, roadBlockId, cleanRoadBlocks, setRoadBlocks, roadBlocks, roadBlocksCommand, handleRequest, safeName, blockRgb, TILE, SCALES }
