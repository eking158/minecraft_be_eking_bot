// The whole-world map (worldmap.js): chunk summaries merged from several bots into one file per world, unchanged chunks
// not rewritten, the file saved and read back, tiles drawn, the size per chunk. Run: node test/worldmap-test.js
const fs = require('fs')
const os = require('os')
const path = require('path')
const { tester } = require('./mock')
const { check, done } = tester(console.log)
const { WorldMap, summarizeColumn, handleRequest } = require('../worldmap')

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
    check('a bot\'s own palette order: mapped onto the file\'s (one palette per file)', m.palette.includes('sand') && m.chunks.get('0:50,50')[0] === m.palette.indexOf('sand'))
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
  fs.rmSync(dir, { recursive: true, force: true })
  process.exit(done() ? 1 : 0)
})().catch(e => { console.log(e); process.exit(1) })
