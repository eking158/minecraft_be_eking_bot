// The whole-world map (worldmap.js): chunk summaries merged from several bots into one file per world, unchanged chunks
// not rewritten, the file saved and read back, tiles drawn, the size per chunk. Run: node test/worldmap-test.js
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { tester } = require('./mock')
const { check, done } = tester(console.log)
const { colIndex, WorldMap, summarizeColumn, summarizeSlice, handleRequest, setRoadBlocks, roadBlocks, roadBlocksCommand, cleanRoadBlocks } = require('../worldmap')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmap-'))
// a chunk record the way a bot sends it: names + 512 bytes (256 palette indices, 256 heights)
function rec (d, x, z, fill) {
  const p = ['grass_block', 'water', 'stone']; const b = Buffer.alloc(512)
  for (let i = 0; i < 256; i++) { const [pi, h] = fill(i & 15, i >> 4); b[i] = pi; b[256 + i] = h }
  return { d, x, z, p, b: b.toString('base64') }
}
const hills = (x, z) => [(x + z) % 7 === 0 ? 1 : 0, 64 + 63 + ((x * 3 + z) % 5)]

;(async () => {
  { // two bots' chunks into one map; the same chunk again: not a change
    const m = WorldMap.load('lee germer|2025 survival', dir, 'Lee GerMer · 2025 Survival')
    check('a new world: empty', m.chunks.size === 0)
    let changed = 0
    for (let x = -10; x < 10; x++) for (let z = -10; z < 10; z++) if (m.merge(rec(0, x, z, hills))) changed++
    check('400 chunks from the bots: all new', changed === 400 && m.chunks.size === 400)
    check('… the same chunk again (another bot saw it too): no change, not rewritten', m.merge(rec(0, 3, 3, hills)) === false)
    check('… one block different in it: a change', m.merge(rec(0, 3, 3, (x, z) => x === 0 && z === 0 ? [2, 140] : hills(x, z))) === true)
    // a second bot sends its own palette order: names map to the file's palette
    const other = rec(0, 50, 50, () => [0, 130]); other.p = ['sand']
    m.merge(other)
    check('a bot\'s own palette order: mapped onto the file\'s (one palette per file)', m.palette.includes('sand') && colIndex(m.chunks.get('0:50,50'), 0) === m.palette.indexOf('sand'))
    m.merge(rec(1, 0, 0, hills)) // (the nether: its own dimension)
    check('saved: one file for the world', m.save() === true && fs.existsSync(m.file))
    const size = fs.statSync(m.file).size
    check(`… small: ${size} bytes for ${m.chunks.size} chunks (${(size / m.chunks.size).toFixed(0)} bytes a chunk, 512 before packing)`, size / m.chunks.size < 200, `${size} bytes`)
    check('… nothing changed since: not written again', m.save() === false)
    const back = WorldMap.load('lee germer|2025 survival', dir)
    check('read back: the same chunks, names and dimensions', back.chunks.size === m.chunks.size && back.palette.join() === m.palette.join() && back.chunks.get('0:3,3').equals(m.chunks.get('0:3,3')) && back.name === 'Lee GerMer · 2025 Survival')
    const byFile = WorldMap.loadFile(m.file)
    check('… or by the file alone (its world key in it)', byFile && byFile.key === 'lee germer|2025 survival')
    const meta = back.meta()
    check('meta: per dimension, chunk counts and extent', meta.dims.overworld.chunks === 401 && meta.dims.nether.chunks === 1 && meta.dims.overworld.minX === -160)
    // tiles
    const t = back.tile('overworld', 1, 0, 0)
    check('a tile where we have chunks: a 256×256 PNG', t && t.slice(1, 4).toString() === 'PNG' && t.readUInt32BE(16) === 256)
    check('… where we know nothing: none', back.tile('overworld', 1, 40, 40) === null)
    check('… zoomed out (32 blocks a pixel): drawn too', !!back.tile('overworld', 32, -1, -1))
    const again = back.tile('overworld', 1, 0, 0)
    check('… asked again: the cached one', again === t)
    back.merge(rec(0, 0, 0, () => [2, 100]))
    check('… a chunk under it changed: drawn anew', back.tile('overworld', 1, 0, 0) !== t)
    // only the tiles that changed are fetched again: what changed since a rev
    const r0 = back.rev
    back.merge(rec(0, 40, 40, () => [2, 90]))
    const ch = back.changesSince(r0)
    check('changes since a rev: the changed chunk\'s tile at each scale, nothing else', Object.keys(ch).length === 6 && ch['overworld:1:2,2'] === back.rev && ch['overworld:32:0,0'] === back.rev && !ch['overworld:1:0,0'], JSON.stringify(ch))
    check('… since now: nothing', Object.keys(back.changesSince(back.rev)).length === 0)
    check('… since before the program started (before any change it remembers): unknown (fetch all)', back.changesSince(-1) === null)
    // the web requests
    const res = () => { const r = { code: 0, headers: null, body: null, writeHead (c, h) { r.code = c; r.headers = h }, end (b) { r.body = b } }; return r }
    const maps = new Map([[back.key, back]])
    const r1 = res(); handleRequest(new URL('http://x/api/worldmap/meta'), r1, { maps, current: back.key, extra: { bots: [{ name: 'bot_1', worldKey: back.key, x: 5, z: 5, dim: 'overworld' }] } })
    const meta2 = JSON.parse(r1.body)
    check('…/api/worldmap/meta: the worlds and where the bots are', meta2.current === back.key && meta2.worlds.length === 1 && meta2.bots[0].name === 'bot_1')
    const r2 = res(); handleRequest(new URL(`http://x/api/worldmap/tile?world=${encodeURIComponent(back.key)}&dim=overworld&s=1&x=0&z=0`), r2, { maps, current: back.key })
    check('…/api/worldmap/tile: a PNG', r2.code === 200 && r2.headers['content-type'] === 'image/png')
    const r6 = res(); handleRequest(new URL(`http://x/api/worldmap/meta?world=${encodeURIComponent(back.key)}&since=${back.rev - 1}&epoch=${back.epoch}`), r6, { maps, current: back.key })
    check('…/api/worldmap/meta?since=: the tiles changed since', Object.keys(JSON.parse(r6.body).changes || {}).length === 6)
    const r7 = res(); handleRequest(new URL(`http://x/api/worldmap/meta?world=${encodeURIComponent(back.key)}&since=0&epoch=1`), r7, { maps, current: back.key })
    check('… from another run of the program (epoch): unknown — all again', JSON.parse(r7.body).changes === null)
    const r8 = res(); handleRequest(new URL(`http://x/api/worldmap/tile?world=${encodeURIComponent(back.key)}&dim=overworld&s=1&x=0&z=0&v=3&e=${back.epoch}`), r8, { maps, current: back.key })
    check('… a tile asked for by its version: the browser may keep it', /max-age/.test(r8.headers['cache-control']) && r2.headers['cache-control'] === 'no-store')
    const r4 = res(); handleRequest(new URL('http://x/api/worldmap/block?dim=overworld&x=-1&z=-1'), r4, { maps, current: back.key })
    const blk = JSON.parse(r4.body).block
    check('…/api/worldmap/block: the top block and its height there (a click on the map)', blk && blk.name === 'grass_block' && blk.y === 63 + ((15 * 3 + 15) % 5), JSON.stringify(blk))
    const r5 = res(); handleRequest(new URL('http://x/api/worldmap/block?dim=overworld&x=5000&z=5000'), r5, { maps, current: back.key })
    check('… nowhere any bot has been: nothing', JSON.parse(r5.body).block === null)
    const r3 = res(); handleRequest(new URL('http://x/api/worldmap/tile?dim=overworld&s=1&x=99&z=99'), r3, { maps, current: back.key })
    check('… nothing there: 204', r3.code === 204)
    // the 3D terrain: which tiles round a point, and the heights under one
    const q = `world=${encodeURIComponent(back.key)}&dim=overworld`
    const t1 = res(); handleRequest(new URL(`http://x/api/worldmap/terrain?${q}&x=0&z=0`), t1, { maps, current: back.key })
    const near = JSON.parse(t1.body).tiles
    const t2 = res(); handleRequest(new URL(`http://x/api/worldmap/terrain?${q}&x=90000&z=90000`), t2, { maps, current: back.key })
    const far = JSON.parse(t2.body).tiles
    check('…/api/worldmap/terrain: fine tiles near the point, one coarse tile per area far off, only where something was seen', near.some(t => t[0] === 1 && t[1] === -1 && t[2] === -1) && near.some(t => t[0] === 2 && t[1] === 1 && t[2] === 1) && far.length > 0 && far.every(t => t[0] === 32), `${t1.body} ${t2.body}`)
    const h1 = res(); handleRequest(new URL(`http://x/api/worldmap/height?${q}&s=1&x=-1&z=-1`), h1, { maps, current: back.key })
    const h = require('zlib').gunzipSync(h1.body)
    check('…/api/worldmap/height: the top block\'s y + 64 per column, 0 where nothing was seen', h1.headers['content-encoding'] === 'gzip' && h.length === 65536 && h[65535] === 64 + back.blockAt('overworld', -1, -1).y && h[0] === 0, `${h.length} ${h[65535]} ${h[0]}`)
    const h2 = res(); handleRequest(new URL(`http://x/api/worldmap/height?${q}&s=1&x=99&z=99`), h2, { maps, current: back.key })
    check('… nothing there: 204', h2.code === 204)
  }
  { // a bot's chunk column → its record: the top block of each column (air skipped), the nether from under its roof
    const blocks = { 1: 'air', 2: 'grass_block', 3: 'water', 4: 'bedrock', 5: 'netherrack' }
    const fakeWorld = (dimension, top) => ({
      dimension,
      registry: { blockStates: Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, { name: `minecraft:${v}` }])) },
      columns: new Map([['2,3', { getSectionAtIndex: () => ({}) }]]),
      stateIdAt: (x, y, z) => top(x, y, z)
    })
    const isAir = n => n === 'air'
    const over = summarizeColumn(fakeWorld('overworld', (x, y, z) => y > 70 ? 1 : y === 70 ? (x === 33 ? 3 : 2) : 2), 2, 3, isAir)
    const raw = Buffer.from(over.b, 'base64')
    check('overworld: the top block of each column and its height', over.p[raw[0]] === 'grass_block' && raw[256] === 70 + 64 && over.p[raw[1]] === 'water')
    const neth = summarizeColumn(fakeWorld('nether', (x, y, z) => y >= 120 ? 4 : y > 40 ? 1 : 5), 2, 3, isAir)
    const nraw = Buffer.from(neth.b, 'base64')
    check('nether: under the bedrock roof, the floor', neth.p[nraw[0]] === 'netherrack' && nraw[256] === 40 + 64)
    check('… a column not loaded: no record', summarizeColumn(fakeWorld('overworld', () => null), 9, 9, isAir) === null)
  }
  { // the nether's road layer (y 15 under the land): tunnels' floors, solid rock dark, the road's blocks bright
    const blocks = { 1: 'air', 2: 'netherrack', 3: 'cobblestone', 5: 'bedrock', 6: 'deepslate', 7: 'mossy_cobblestone', 8: 'cobbled_deepslate' }
    // x 0: a road of cobblestone (floor 14, air 15–16) under a big open cave (y 41–119, the plain map's floor at 40);
    // x 1: solid; x 2: a cave y 9–17 (floor 8); x 3 deepslate, x 4 mossy cobblestone, x 5 cobbled deepslate roads
    const floor = { 0: 3, 3: 6, 4: 7, 5: 8 }
    const at = (x, y) => {
      if (y >= 120) return 5
      if (x === 2) return y >= 9 && y <= 17 ? 1 : 2
      if (floor[x]) { if (y === 14) return floor[x]; if (y === 15 || y === 16) return 1 }
      return y > 40 ? 1 : 2
    }
    const w = {
      dimension: 'nether',
      registry: { blockStates: Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, { name: `minecraft:${v}` }])) },
      columns: new Map([['0,0', { getSectionAtIndex: () => ({}) }]]),
      stateIdAt: (x, y, z) => at(((x % 16) + 16) % 16, y)
    }
    const isAir = n => n === 'air'
    const r = summarizeSlice(w, 0, 0, isAir); const b = Buffer.from(r.b, 'base64')
    check('road layer: record d 3', r.d === 3)
    check('… a tunnel: its floor (cobblestone at 14)', r.p[b[0]] === 'cobblestone' && b[256] === 14 + 64)
    check('… solid round y 15: the block there, height "solid"', r.p[b[1]] === 'netherrack' && b[257] === 255)
    check('… a cave reaching y 15: its floor', r.p[b[2]] === 'netherrack' && b[258] === 8 + 64)
    check('… the overworld has no road layer', summarizeSlice({ ...w, dimension: 'overworld' }, 0, 0, isAir) === null)
    const m = new WorldMap('road', path.join(dir, 'road.wmap'))
    m.merge(summarizeColumn(w, 0, 0, isAir)); m.merge(r)
    check('… a click: the floor there / solid rock', m.blockAt('nether_road', 0, 0).y === 14 && m.blockAt('nether_road', 1, 0).solid === true)
    check('… the plain nether map still the floor under the roof', m.blockAt('nether', 0, 0).y === 40)
    // the tiles' pixels (decoded back from the PNG the page gets)
    const zlib = require('zlib')
    const pixels = png => { // (8-bit RGBA, filter bytes; the IDAT chunks)
      let o = 8; const idat = []
      while (o < png.length) { const len = png.readUInt32BE(o); const type = png.slice(o + 4, o + 8).toString(); if (type === 'IDAT') idat.push(png.slice(o + 8, o + 8 + len)); o += 12 + len }
      const raw = zlib.inflateSync(Buffer.concat(idat)); const W = 256; const out = Buffer.alloc(W * W * 4)
      for (let y = 0; y < W; y++) {
        const f = raw[y * (W * 4 + 1)]; const row = raw.slice(y * (W * 4 + 1) + 1, (y + 1) * (W * 4 + 1))
        for (let i = 0; i < W * 4; i++) { const left = i >= 4 ? out[y * W * 4 + i - 4] : 0; const up = y ? out[(y - 1) * W * 4 + i] : 0; const ul = y && i >= 4 ? out[(y - 1) * W * 4 + i - 4] : 0; const p = left + up - ul; const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - ul); out[y * W * 4 + i] = (row[i] + [0, left, up, (left + up) >> 1, pa <= pb && pa <= pc ? left : pb <= pc ? up : ul][f]) & 255 }
      }
      return x => [...out.slice(x * 4, x * 4 + 3)]
    }
    const road = pixels(m.tile('nether_road', 1, 0, 0)); const plain = pixels(m.tile('nether', 1, 0, 0))
    const yellow = c => c[0] === 255 && c[1] === 200 && c[2] === 40
    check('… road tile: cobblestone, deepslate, cobbled deepslate yellow', yellow(road(0)) && yellow(road(3)) && yellow(road(5)), JSON.stringify([road(0), road(3), road(5)]))
    check('… mossy cobblestone not road; solid rock darker than a cave floor', !yellow(road(4)) && road(1)[0] < road(2)[0], JSON.stringify([road(4), road(1), road(2)]))
    check('… the plain nether tile shows the road on top too', yellow(plain(0)) && !yellow(plain(1)), JSON.stringify([plain(0), plain(1)]))
    const before = m.rev; const t = m.changesSince(before)
    const r2 = summarizeSlice({ ...w, stateIdAt: (x, y, z) => (((x % 16) + 16) % 16 === 1 && y === 14 ? 3 : (((x % 16) + 16) % 16 === 1 && (y === 15 || y === 16)) ? 1 : at(((x % 16) + 16) % 16, y)) }, 0, 0, isAir)
    m.merge(r2); const ch = m.changesSince(before)
    check('… a new road bit: both the road tile and the plain nether tile changed', t && ch && 'nether_road:1:0,0' in ch && 'nether:1:0,0' in ch, JSON.stringify(ch))
    // the road's blocks are a setting: another list repaints at once (the layer keeps every block), new epoch
    const ep = m.meta().epoch
    setRoadBlocks(['netherrack', 'mossy_cobblestone'])
    const ep2 = m.meta().epoch
    const road2 = pixels(m.tile('nether_road', 1, 0, 0)); const plain2 = pixels(m.tile('nether', 1, 0, 0))
    check('setting: other road blocks → mossy cobblestone and cave floors yellow, cobblestone not', yellow(road2(4)) && yellow(road2(2)) && !yellow(road2(0)) && !yellow(road2(1)), JSON.stringify([road2(4), road2(2), road2(0), road2(1)]))
    check('… the plain nether map too; a new epoch (the page fetches every tile again)', !yellow(plain2(0)) && ep2 !== ep)
    check('… the same list again: no change', setRoadBlocks(['mossy_cobblestone', 'netherrack']) === false)
    setRoadBlocks(['cobblestone', 'cobbled_deepslate', 'deepslate'])
    check('… names: Korean, English, minecraft: → ids', cleanRoadBlocks(['심층암 조약돌', 'Polished Blackstone', 'minecraft:stone_bricks', '흑암']).join() === 'cobbled_deepslate,polished_blackstone,stone_bricks,blackstone')
    let bad = null; try { cleanRoadBlocks(['돌!!']) } catch (e) { bad = e.message }
    check('… a name that can\'t be a block: refused', /이상해요/.test(bad || ''))
    const c1 = roadBlocksCommand(['add', '흑암,', '석재', '벽돌'], roadBlocks())
    check('!roadblocks add 흑암, 석재 벽돌', c1.list?.join() === 'cobblestone,cobbled_deepslate,deepslate,blackstone,stone_bricks' && /흑암\(blackstone\)/.test(c1.msg), c1.msg)
    const c2 = roadBlocksCommand(['del', '조약돌'], c1.list)
    check('!roadblocks del 조약돌', c2.list?.join() === 'cobbled_deepslate,deepslate,blackstone,stone_bricks', c2.msg)
    check('!roadblocks reset / list', roadBlocksCommand(['reset'], c2.list).list.join() === 'cobblestone,cobbled_deepslate,deepslate' && /3가지/.test(roadBlocksCommand([], roadBlocks()).msg))
    check('!roadblocks del of one not in the list: nothing changes', !roadBlocksCommand(['del', '흙'], roadBlocks()).list)
  }
  { // more than 255 block names in one world (live, 2026-12-22: the 256th name on — the new 1.26 blocks, a chipped
    // anvil — was stored as "nothing seen" and drawn black)
    const m = WorldMap.load('many names', dir)
    for (let k = 0; k < 300; k++) { const r = rec(0, k, 0, () => [0, 130]); r.p = [`block_${k}`]; m.merge(r) }
    const b = m.blockAt('overworld', 299 * 16 + 3, 5)
    check('300 names: the last one still has its name and colour', m.palette.length === 300 && b?.name === 'block_299' && b.y === 130 - 64 && !!m.tile('overworld', 1, Math.floor(299 * 16 / 256), 0), JSON.stringify(b))
    m.save()
    const back = WorldMap.load('many names', dir)
    check('… saved and read back (2-byte indices)', back.blockAt('overworld', 299 * 16 + 3, 5)?.name === 'block_299' && fs.readFileSync(m.file).length > 0)
    // an old file (WMAP1: 1-byte indices, 255 = nothing seen): still read
    const head = Buffer.from(JSON.stringify({ key: 'old', name: '', palette: ['stone', 'water'] }))
    const chunk = Buffer.alloc(512); for (let i = 0; i < 256; i++) { chunk[i] = i === 1 ? 255 : 1; chunk[256 + i] = 70 }
    const hdr = Buffer.alloc(9); hdr[0] = 0; hdr.writeInt32LE(2, 1); hdr.writeInt32LE(-1, 5)
    const len = Buffer.alloc(4); len.writeUInt32LE(head.length)
    fs.writeFileSync(path.join(dir, 'old.wmap'), zlib.gzipSync(Buffer.concat([Buffer.from('WMAP1'), len, head, hdr, chunk])))
    const old = WorldMap.load('old', dir)
    check('an old (1-byte) file: read, blocks and unseen columns kept', old.blockAt('overworld', 32, -16)?.name === 'water' && old.blockAt('overworld', 33, -16) === null && old.blockAt('overworld', 32, -16).y === 6)
  }
  { // packing a big map takes seconds (live, 2026-12-29: 4 s for one, 49 s for another, every minute, and the manager
    // stood still meanwhile): the periodic save packs it while everything else goes on
    const m = WorldMap.load('big', dir)
    const noise = require('crypto').randomBytes(20000 * 768) // (doesn't pack: slow enough to see)
    for (let k = 0; k < 20000; k++) m.setChunk(0, k % 200, Math.floor(k / 200), noise.subarray(k * 768, (k + 1) * 768))
    const read = () => WorldMap.load('big', dir).chunks
    m.merge(rec(0, 300, 300, hills))
    let gap = 0; let last = performance.now()
    const tick = () => { const t = performance.now(); gap = Math.max(gap, t - last); last = t }
    const timer = setInterval(tick, 5)
    const saving = m.saveLater()
    m.merge(rec(0, 500, 500, hills)) // (a chunk arrives while it is being packed)
    const wrote = await saving
    tick(); clearInterval(timer)
    check('saved while the rest goes on: the program never stands still for long', wrote === true && gap < 250, `${Math.round(gap)} ms`)
    check('… what there was when it began is in the file, what came meanwhile goes with the next one', read().size === 20001 && !read().has('0:500,500') && await m.saveLater() === true && read().has('0:500,500'))
    m.merge(rec(0, 600, 600, hills))
    const late = m.saveLater()
    check('… a save at exit, while one is being packed: writes at once', m.save() === true && read().has('0:600,600'))
    m.merge(rec(0, 601, 601, hills)); m.save()
    await late
    check('… and the older one does not land on top of it', read().has('0:601,601'))
    const file = m.file; m.file = path.join(file, 'under-a-file'); m.merge(rec(0, 700, 700, hills))
    const failed = await m.saveLater().then(() => false, () => true)
    check('… a save that fails: said, and tried again the next time', failed && m.dirty === true)
    m.file = file
  }
  fs.rmSync(dir, { recursive: true, force: true })
  process.exit(done() ? 1 : 0)
})().catch(e => { console.log(e); process.exit(1) })
