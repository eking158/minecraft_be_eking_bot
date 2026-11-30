// Loads bot.js against a fake Bedrock connection, for offline tests.
// - data.json and logs/ are redirected to a temp folder; the web page runs on a test port
// - every packet the bot sends goes through the real 1.26.60 encoder (a bad packet throws)
// - helpers to feed terrain (real-format chunks), chat, and to wait for replies
const path = require('path'); const fs = require('fs'); const os = require('os'); const { EventEmitter } = require('events')
const BOT = path.join(__dirname, '..')

function loadBot ({ port = 18090, config = {} } = {}) {
  const r = m => require.resolve(m, { paths: [BOT] })
  const { createSerializer, createDeserializer } = require(r('bedrock-protocol/src/transforms/serializer'))
  const ser = createSerializer('1.26.60'); const des = createDeserializer('1.26.60')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botmock-'))
  const DATA = path.join(BOT, 'data.json'); const CONF = path.join(BOT, 'config.json')
  const oR = fs.readFileSync; const oW = fs.writeFileSync; const oA = fs.appendFileSync
  fs.readFileSync = (f, ...a) => {
    if (f === DATA) f = path.join(tmp, 'data.json')
    const out = oR(f, ...a)
    if (f === CONF) return JSON.stringify({ ...JSON.parse(out), webPort: port, saveChunkSamples: false, timeAlerts: false, terminalInput: false, ...config })
    return out
  }
  fs.writeFileSync = (f, ...a) => oW(f === DATA ? path.join(tmp, 'data.json') : f, ...a)
  fs.appendFileSync = (f, ...a) => (String(f).startsWith(path.join(BOT, 'logs')) ? undefined : oA(f, ...a))

  const m = { sent: [], logs: [], client: null, hooks: [], tmp, port }
  require.cache[r('bedrock-protocol')] = {
    loaded: true,
    exports: {
      createClient () {
        const c = new EventEmitter()
        c.profile = { name: 'Yee 158' }; c.options = { version: '1.26.60' }; c.close = () => {}; c.disconnect = () => c.emit('close')
        c.queue = (name, params) => { ser.createPacketBuffer({ name, params }); m.sent.push({ name, params }); for (const h of m.hooks) h(name, params) }
        m.client = c
        return c
      }
    }
  }
  require.cache[r('prismarine-auth')] = { loaded: true, exports: { Authflow: class { async getXboxToken () {} }, Titles: {} } }
  const origLog = console.log
  console.log = (...a) => m.logs.push(a.join(' '))
  m.print = (...a) => origLog(...a)
  process.env.BOT_TEST = '1'
  require(path.join(BOT, 'bot.js'))
  m.botState = () => global.__botState

  m.wait = ms => new Promise(res => setTimeout(res, ms))
  m.chats = () => m.sent.filter(p => p.name === 'text').map(p => p.params.message)
  m.lastChat = () => m.chats().at(-1)
  m.say = (from, message) => m.client.emit('text', { type: 'chat', source_name: from, message })
  m.realDecode = (name, params) => des.parsePacketBuffer(ser.createPacketBuffer({ name, params })).data.params
  m.waitFor = async (pred, ms = 20000) => { for (let i = 0; i < ms / 50; i++) { const v = pred(); if (v) return v; await m.wait(50) } return null }
  // reply to a command: the first chat after `since` matching one of the prefixes
  m.replyAfter = (since, ...prefixes) => m.chats().slice(since).find(c => prefixes.some(p => c.startsWith(p)))

  // terrain: chunks built with prismarine-chunk and sent in the real 1.26.40+ format (request mode + subchunk replies)
  const reg = require(r('prismarine-registry'))('bedrock_1.26.60')
  const Block = require(r('prismarine-block'))(reg)
  const Chunk = require(require.resolve('prismarine-chunk/src/bedrock/1.18/chunk', { paths: [BOT] }))(reg)
  const S = require(r('prismarine-chunk/src/bedrock/common/Stream'))
  const ow = S.prototype.writeUInt8; S.prototype.writeUInt8 = function (v) { return ow.call(this, v & 0xff) } // encoder quirk (negative section ids)
  m.reg = reg
  m.sid = (name, want) => {
    const b = reg.blocksByName[name]
    if (!want) return b.defaultState
    for (let s = b.minStateId; s <= b.maxStateId; s++) { const st = reg.blockStates[s].states; if (Object.entries(want).every(([k, v]) => st[k]?.value === v)) return s }
    throw new Error(`no state ${name} ${JSON.stringify(want)}`)
  }
  // build(x, z) -> [{ y, name, states? }, ...] for each column; biome(x, z) -> numeric id (optional)
  m.sendTerrain = async (cx0, cz0, cx1, cz1, build, biome) => {
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const col = new Chunk({ x: cx, z: cz })
        for (let lx = 0; lx < 16; lx++) {
          for (let lz = 0; lz < 16; lz++) {
            const x = cx * 16 + lx; const z = cz * 16 + lz
            for (const b of build(x, z)) col.setBlock({ x: lx, y: b.y, z: lz, l: 0 }, Block.fromStateId(m.sid(b.name, b.states), 0))
            if (biome) for (let y = -64; y < 320; y += 4) col.setBiomeId({ x: lx, y, z: lz }, biome(x, z))
          }
        }
        const bs = new S(); col.writeBiomes(bs); bs.writeZigZagVarInt(0)
        m.client.emit('level_chunk', { x: cx, z: cz, dimension: 0, sub_chunk_count: 0, highest_subchunk_count: 8, cache_enabled: false, payload: bs.getBuffer() })
        await m.wait(5)
        const entries = []
        for (let y = -4; y <= 8; y++) {
          const sec = col.getSectionAtIndex(y)
          entries.push(sec && y >= 0 ? { dx: 0, dy: y, dz: 0, result: 'success', payload: await col.networkEncodeSubChunkNoCache(y) } : { dx: 0, dy: y, dz: 0, result: 'success_all_air' })
        }
        m.client.emit('subchunk', { cache_enabled: false, dimension: 0, origin: { x: cx, y: 0, z: cz }, entries })
      }
    }
    await m.wait(80)
  }
  m.put = (x, y, z, name, states) => m.client.emit('update_block', { position: { x, y, z }, block_runtime_id: m.sid(name, states), flags: {}, layer: 0 })

  // standard start: spawn at (x, 64, z) feet
  m.spawn = async (x = 0.5, z = 0.5) => {
    await m.wait(50)
    m.client.emit('start_game', { runtime_entity_id: 1n, entity_id: -1n, player_position: { x, y: 65.62, z }, dimension: 'overworld', block_network_ids_are_hashes: false })
    m.client.emit('spawn')
    await m.wait(50)
  }
  m.cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} }
  return m
}

function tester (print) {
  let fails = 0
  const check = (label, ok, extra = '') => { if (!ok) fails++; print(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? '  → ' + extra : ''}`) }
  return { check, done: () => { print(`\n${fails ? fails + ' FAILED' : 'ALL PASSED'}`); return fails } }
}

module.exports = { loadBot, tester }
