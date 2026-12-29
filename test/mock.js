// Loads bot.js against a fake Bedrock connection, for offline tests.
// - data.json and logs/ are redirected to a temp folder; the web page runs on a test port
// - every packet the bot sends goes through the real 1.26.60 encoder (a bad packet throws)
// - helpers to feed terrain (real-format chunks), chat, and to wait for replies
const path = require('path'); const fs = require('fs'); const os = require('os'); const { EventEmitter } = require('events')
const BOT = path.join(__dirname, '..')

function loadBot ({ port = 18090, config = {}, data = null } = {}) { // data: a data.json to start from (as after a restart)
  const r = m => require.resolve(m, { paths: [BOT] })
  const { createSerializer, createDeserializer } = require(r('bedrock-protocol/src/transforms/serializer'))
  const ser = createSerializer('1.26.60'); const des = createDeserializer('1.26.60')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botmock-'))
  if (data) fs.writeFileSync(path.join(tmp, 'data.json'), JSON.stringify(data))
  process.env.BOT_MAP_DIR = path.join(tmp, 'worldmaps') // (the whole-world map: not into the real worldmaps/)
  const DATA = path.join(BOT, 'data.json'); const CONF = path.join(BOT, 'config.json')
  const oR = fs.readFileSync; const oW = fs.writeFileSync; const oA = fs.appendFileSync
  fs.readFileSync = (f, ...a) => {
    if (f === DATA) f = path.join(tmp, 'data.json')
    const out = oR(f, ...a)
    if (f === CONF) return JSON.stringify({ ...JSON.parse(out), webPort: port, saveChunkSamples: false, logKeepDays: 0, timeAlerts: false, terminalInput: false, authCacheDir: path.join(tmp, 'auth-cache'), ...config })
    return out
  }
  fs.writeFileSync = (f, ...a) => oW(f === DATA ? path.join(tmp, 'data.json') : f, ...a)
  fs.appendFileSync = (f, ...a) => (String(f).startsWith(path.join(BOT, 'logs')) ? undefined : oA(f, ...a))

  const m = { sent: [], logs: [], client: null, hooks: [], tmp, port }
  require.cache[r('bedrock-protocol')] = {
    loaded: true,
    exports: {
      createClient (opts) {
        const c = new EventEmitter()
        c.opts = opts
        c.profile = { name: 'Yee 158' }; c.options = { version: '1.26.60' }; c.close = () => {}; c.disconnect = () => c.emit('close')
        c.queue = (name, params) => { ser.createPacketBuffer({ name, params }); if (name === 'player_auth_input' && new Set(params.input_data).size !== params.input_data.length) throw new Error(`input twice in one tick (BDS kicks for it): ${params.input_data}`); m.sent.push({ name, params }); for (const h of m.hooks) h(name, params) }
        m.client = c
        return c
      }
    }
  }
  // Microsoft login: an account counts as logged in when its cache file exists in the temp auth-cache/ (the configured
  // account starts logged in). Otherwise getXboxToken() shows a device code and waits for m.approveLogin(gamertag).
  const AUTH = path.join(tmp, 'auth-cache'); fs.mkdirSync(AUTH, { recursive: true })
  const { cacheHash } = require(path.join(BOT, 'xboxaccount.js'))
  const cacheFile = name => path.join(AUTH, `${cacheHash(name)}_live-cache.json`)
  m.gamertags = {} // cache name -> gamertag
  m.pendingAuth = [] // authflows waiting for a device-code login
  m.approveLogin = gamertag => { const a = m.pendingAuth.shift(); if (a) { m.gamertags[a.username] = gamertag; a.approve() } return !!a }
  class Authflow {
    constructor (username, dir, opts, onCode) { this.username = username; this.onCode = onCode; this.msa = { polling: false } }
    async getXboxToken () {
      if (fs.existsSync(cacheFile(this.username))) return { userXUID: '1', XSTSToken: 'SECRET-XSTS-TOKEN' }
      this.onCode?.({ user_code: 'TEST-CODE', verification_uri: 'https://www.microsoft.com/link', expires_in: 900, interval: 5 })
      this.msa.polling = true
      let ok = false
      this.approve = () => { ok = true }
      m.pendingAuth.push(this)
      while (this.msa.polling && !ok) await new Promise(resolve => setTimeout(resolve, 20))
      m.pendingAuth = m.pendingAuth.filter(a => a !== this)
      if (!ok) throw new Error('Authentication failed, timed out')
      this.msa.polling = false
      oW(cacheFile(this.username), JSON.stringify({ token: 'SECRET-LIVE-TOKEN' }))
      return { userXUID: '1', XSTSToken: 'SECRET-XSTS-TOKEN' }
    }
  }
  oW(cacheFile(JSON.parse(fs.readFileSync(CONF, 'utf8')).account || 'bot'), JSON.stringify({ token: 'SECRET-LIVE-TOKEN' }))
  require.cache[r('prismarine-auth')] = { loaded: true, exports: { Authflow, Titles: {} } }
  require.cache[r('prismarine-xbox-services')] = {
    loaded: true,
    exports: {
      XboxClient: class {
        constructor (authflow) { this.authflow = authflow }
        async getProfile () { return { xuid: '2535400000000001', gamertag: m.gamertags[this.authflow.username] || 'Yee 158' } }
        async getActivityHandles () { return [] }
      }
    }
  }
  const origLog = console.log
  console.log = (...a) => m.logs.push(a.join(' '))
  m.print = (...a) => origLog(...a)
  process.env.BOT_TEST = '1'
  require(path.join(BOT, 'bot.js'))
  m.botState = () => global.__botState

  m.wait = ms => new Promise(res => setTimeout(res, ms))
  m.chats = () => m.sent.filter(p => p.name === 'text').map(p => p.params.message)
  // the bot's own progress messages (arrived, put armor on, running from a mob...) go to Discord only by default:
  // tests that check them in the game chat turn them on
  m.chatAll = async () => { m.say('Eking The God', '!chat all'); await m.wait(200) }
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
