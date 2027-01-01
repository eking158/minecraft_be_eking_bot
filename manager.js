// Several bots at once: `node manager.js` (npm run manager).
//
// - Every bot is its own bot.js process with its own folder bots/<name>/ (data.json, logs/, auth-cache/, and an
//   optional config.json that overrides the shared config.json). One crashing doesn't take the others down.
// - This process owns what there is only one of: the web page (one address, one password, one tunnel) and Discord
//   (one bot token, one channel). It forwards the web page's API calls to the chosen bot, and routes commands:
//     !<이름> 명령   → that bot only (the bot's name here, or its gamertag)
//     !all 명령 / !명령 → every bot
//   Game chat → Discord comes from one bot per world (no duplicates); Discord chat → the game goes in through one
//   bot per world.
// - Saved places belong to the world: every bot in the same world sees and edits the same list (manager.json).
//   So do chests (!chest: where they are and what to put in / take out) and farm fields (!field).
// - First start: the single bot's data.json / auth-cache/ move into bots/bot1/ (data.json is copied).
const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const readline = require('readline')
const zlib = require('zlib')
const { fork } = require('child_process')
const { WebGuard, Tunnel, STATE_KO, sendJson: sendJsonTo, readJson: readJsonFrom, guardRequest, webSetup } = require('./webguard')
const { CONFIG_KEYS, cleanConfig } = require('./configkeys')
const WebAssets = require('./webassets')
const WorldMaps = require('./worldmap')
// the whole-world maps: one per server world, fed by every bot (IPC 'worldmap'), saved to worldmaps/<world>.wmap
const worldMaps = new Map() // world key → WorldMap
const MAP_DIR = process.env.MANAGER_MAP_DIR || require('path').join(__dirname, 'worldmaps') // (tests: their own folder)
function worldMapFor (key, name) {
  let m = worldMaps.get(key)
  if (!m) { m = WorldMaps.WorldMap.load(key, MAP_DIR, name); worldMaps.set(key, m) }
  if (name && !m.name) m.name = name
  return m
}
// (the files already there: listed on the page even before a bot of ours is in that world again)
try { for (const f of require('fs').readdirSync(MAP_DIR)) if (f.endsWith('.wmap')) { const m = WorldMaps.WorldMap.loadFile(require('path').join(MAP_DIR, f)); if (m && !worldMaps.has(m.key)) worldMaps.set(m.key, m) } } catch {}
const mapFailed = err => console.log(`전체 지도 저장 실패: ${err.message}`)
const saveWorldMaps = () => { for (const m of worldMaps.values()) { try { m.save() } catch (err) { mapFailed(err) } } } // (at exit)
setInterval(() => { for (const m of worldMaps.values()) m.saveLater().catch(mapFailed) }, 60000).unref() // (the manager mustn't stand still)
const { DiscordLink, escapeMd, discordSettingsCommand } = require('./discordlink')
const MobWatch = require('./mobwatch')
const SpawnCap = require('./spawncap')
const { BdsHost, cleanName } = require('./bds')
const { HostLink } = require('./hostlink')
const BdsSignal = require('./bdssignal')

const ROOT = __dirname
const STATE_FILE = path.resolve(ROOT, process.env.MANAGER_FILE || 'manager.json')
const SHARED_CONFIG = path.resolve(ROOT, process.env.MANAGER_CONFIG_FILE || 'config.json') // (the map tab writes the shared values here)
const BOTS_DIR = path.resolve(ROOT, process.env.MANAGER_BOTS_DIR || 'bots')
const BOT_SCRIPT = process.env.MANAGER_BOT_SCRIPT || path.join(ROOT, 'bot.js')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))
const PREFIX = config.commandPrefix || '!'
const LEGACY_DIR = path.resolve(process.env.MANAGER_LEGACY_DIR || ROOT) // where the single bot kept its files

// names a bot can't have: they'd clash with commands ("!follow" must not mean a bot called follow)
const RESERVED = new Set(('all 모두 bots 봇 host 월드 use web 웹 webpass tunnel webapp discord worlds connect disconnect help 상태 내리기 add air autoeat chat 채팅 ' +
  'biome block boat del delplace drop eat explore find follow go goto health inv leave list mobs move none off on place places players ' +
  'pos range remind reminders remove rename ride route save sleep status stay stop take time timeout tp unstay wake weather where world say ' +
  'field 농경지 farm 농사 chest 상자 combat armor recover suicide road 도로 지옥도로 mine 광물 채굴 dig 파기 땅파기 fill 채우기 메우기 replace 교체 바꾸기 portal 지옥문 포탈').split(' '))
const ALIAS_RE = /^[A-Za-z0-9가-힣_-]{1,16}$/

// ---------- logging ----------
function log (kind, msg) {
  const line = `[${new Date().toLocaleString('ko-KR')}] [관리자] [${kind}] ${msg}`
  console.log(line)
}

// ---------- saved state ----------
let mgr = { bots: [], web: {}, discord: {}, places: {}, chests: {} }
function save () {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(mgr, null, 2)) } catch (err) { log('error', `${path.basename(STATE_FILE)} 저장 실패: ${err.message}`) }
}
if (fs.existsSync(STATE_FILE)) {
  try { mgr = { ...mgr, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } } catch (err) { log('error', `${path.basename(STATE_FILE)} 를 못 읽었어요: ${err.message}`); process.exit(1) }
} else migrate()
mgr.chests = mgr.chests || {}
mgr.fields = mgr.fields || {}
// shared by every bot (asked for 2026-12-17, set on the map tab): settings: the alerts and game-chat defaults (a bot that
// changed one itself keeps its own); learned: how this server wants things done (dig, eat, drop, inventory slots, boat…),
// found out by one bot, used by all
mgr.common = { settings: null, learned: {}, ...(mgr.common || {}) }
// 모을 몹 알림 (mobwatch.js, asked for 2026-12-18): one list for all bots; seen: per world, which mobs were told already
mgr.mobWatch = { list: [], seen: {}, ...(mgr.mobWatch || {}) }
try { mgr.mobWatch.list = MobWatch.cleanList(mgr.mobWatch.list) } catch { mgr.mobWatch.list = [] }
const watchTellers = new Map() // "<term>|<mob uid>" → the bot that told it (this run): who reports it gone
const watchGone = {} // world key → the "last seen" marks of told mobs gone out of sight, with their way (10 minutes; the map tab draws them)
const cleanTrail = t => (Array.isArray(t) ? t.slice(-300).map(p => [Number(p?.[0]), Number(p?.[1])]).filter(p => p.every(Number.isFinite)) : []) // (a told mob's way: [[x, z]])
function setMobWatch (list, reset, by) {
  mgr.mobWatch.list = MobWatch.cleanList(list)
  if (reset) mgr.mobWatch.seen = {}
  save()
  for (const b of botList()) b.send({ t: 'mobWatch', list: mgr.mobWatch.list, reset: !!reset })
  log('info', `모을 몹 알림 (${by}): ${MobWatch.listText(mgr.mobWatch.list)}${reset ? ' (이미 알린 몹도 다시 알리기)' : ''}`)
}
// the nether road's blocks (drawn yellow on the maps; worldmap.js, asked for 2026-12-19): one list for all bots
mgr.roadBlocks = Array.isArray(mgr.roadBlocks) ? mgr.roadBlocks : [...WorldMaps.ROAD_DEFAULT]
try { mgr.roadBlocks = WorldMaps.cleanRoadBlocks(mgr.roadBlocks); WorldMaps.setRoadBlocks(mgr.roadBlocks) } catch { mgr.roadBlocks = [...WorldMaps.ROAD_DEFAULT] }
function setRoadBlocks (list, by) {
  mgr.roadBlocks = WorldMaps.cleanRoadBlocks(list)
  WorldMaps.setRoadBlocks(mgr.roadBlocks); save()
  for (const b of botList()) b.send({ t: 'roadBlocks', list: mgr.roadBlocks })
  log('info', `지옥 도로 블록 (${by}): ${mgr.roadBlocks.join(', ') || '없음'}`)
}
const LEARNED_KEYS = ['digMethod', 'eatMethod', 'invSlotStyle', 'dropMethod', 'boatPlaceMethod', 'boatSteer', 'tradeBadVer', 'tradeBadMethods', 'tradeSending']
mgr.discord = { enabled: false, token: null, channelId: null, alerts: true, chat: true, commands: true, ...(mgr.discord || {}) }

// one bot → bots/bot1/: data.json is copied (bot.js alone still has its own), the login moves (tokens in one place)
function migrate () {
  const alias = 'bot1'
  const dir = path.join(BOTS_DIR, alias)
  fs.mkdirSync(dir, { recursive: true })
  const oldData = path.join(LEGACY_DIR, 'data.json')
  if (fs.existsSync(oldData) && !fs.existsSync(path.join(dir, 'data.json'))) {
    try {
      const d = JSON.parse(fs.readFileSync(oldData, 'utf8'))
      fs.copyFileSync(oldData, path.join(dir, 'data.json'))
      mgr.web = d.web || {}
      mgr.discord = d.discord || {}
      log('info', `기존 data.json 을 bots/${alias}/ 로 복사했어요 (웹 비밀번호·터널·디스코드 설정은 관리자가 가져가요)`)
    } catch (err) { log('warn', `기존 data.json 을 못 읽었어요: ${err.message}`) }
  }
  const oldAuth = path.resolve(LEGACY_DIR, config.authCacheDir || 'auth-cache')
  const newAuth = path.join(dir, 'auth-cache')
  if (fs.existsSync(oldAuth) && !fs.existsSync(newAuth)) {
    try { fs.renameSync(oldAuth, newAuth); log('info', `Xbox 로그인 정보(auth-cache/)를 bots/${alias}/ 로 옮겼어요`) } catch (err) { log('warn', `auth-cache 를 못 옮겼어요: ${err.message}`) }
  }
  mgr.bots = [{ alias }]
  save()
}

// ---------- bot processes ----------
const bots = new Map() // alias -> Bot
class Bot {
  constructor (alias) {
    this.alias = alias
    this.dir = path.join(BOTS_DIR, alias)
    this.proc = null; this.port = null; this.key = null; this.want = false
    this.state = {}; this.joinedKey = null; this.restarts = 0; this.timer = null
  }

  running () { return !!this.proc }
  ready () { return !!(this.proc && this.port) }

  start () {
    if (this.proc) return
    this.want = true
    fs.mkdirSync(this.dir, { recursive: true })
    this.key = crypto.randomBytes(24).toString('hex')
    this.port = null
    const env = { ...process.env, BOT_HOME: this.dir, BOT_MANAGED: '1', BOT_ALIAS: this.alias, BOT_WEB_KEY: this.key, BOT_WEB_PORT: '0' }
    const p = this.proc = fork(BOT_SCRIPT, [], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    this.startedAt = Date.now()
    p.on('message', msg => { try { onBotMessage(this, msg) } catch (err) { log('error', `[${this.alias}] 메시지 처리 실패: ${err.message}`) } })
    p.on('exit', code => {
      if (this.proc !== p) return
      this.proc = null; this.port = null; this.state = { ...this.state, connected: false, status: 'stopped', worldKey: null }
      sendSiblings()
      if (!this.want || shuttingDown) return
      this.restarts = Date.now() - this.startedAt > 60e3 ? 1 : this.restarts + 1 // ran a while: start counting again
      const sec = Math.min(60, 5 * this.restarts)
      log('warn', `[${this.alias}] 봇 프로그램이 꺼졌어요 (코드 ${code}). ${sec}초 후 다시 켜요`)
      this.timer = setTimeout(() => { this.timer = null; if (this.want && !this.proc) this.start() }, sec * 1000)
    })
  }

  stop () {
    this.want = false
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (this.proc) { try { this.proc.kill('SIGTERM') } catch {} }
  }

  send (msg) { if (this.proc?.connected) { try { this.proc.send(msg) } catch {} } }

  info () {
    const s = this.state
    return { alias: this.alias, running: this.running(), connected: !!s.connected, status: this.running() ? s.status || 'starting' : 'stopped', world: s.world || null, host: s.host || null, gamertag: s.gamertag || null, loggedIn: s.loggedIn ?? null }
  }
}

const botList = () => mgr.bots.map(b => bots.get(b.alias)).filter(Boolean)
const findBot = name => {
  const t = String(name || '').trim().toLowerCase()
  return botList().find(b => b.alias.toLowerCase() === t) || botList().find(b => b.state.gamertag && b.state.gamertag.toLowerCase() === t) || null
}
// "봇1 follow Steve" → { targets: [봇1], line: 'follow Steve' }; "all stop" / "stop" → every bot.
// Bot names and gamertags (which can have spaces) are matched longest first.
function parseTarget (line) {
  const names = botList().flatMap(b => [[b.alias, b], [b.state.gamertag, b]]).filter(([n]) => n)
    .concat([['all', null], ['모두', null]]).sort((a, b) => b[0].length - a[0].length)
  const low = line.toLowerCase()
  for (const [n, b] of names) {
    const k = n.toLowerCase()
    if (low === k || low.startsWith(k + ' ')) return oneForHelp({ targets: b ? [b] : botList(), line: line.slice(n.length).trim(), named: !!b, all: !b })
  }
  return oneForHelp({ targets: botList(), line, named: false, all: false })
}
// "!help" / "!remind" / "!reminders" with no name: one bot takes it (the same help everywhere, one reminder not one per
// bot); "!all help" still asks every bot
function oneForHelp (t) {
  if (t.named || t.all || !/^(help|remind|reminders|watch|몹알림)$/i.test(t.line.split(/\s+/)[0] || '')) return t
  const one = botList().find(b => b.ready()) || botList()[0]
  return { ...t, targets: one ? [one] : [] }
}
// one bot per world: the first one (in list order) that is in it
function leaderOf (worldKey) { return botList().find(b => b.ready() && b.state.connected && b.state.worldKey === worldKey) || null }
function worldsInUse () { return new Set(botList().filter(b => b.state.connected && b.state.worldKey).map(b => b.state.worldKey)) }

function sendSiblings () {
  const list = botList().map(b => ({ alias: b.alias, gamertag: b.state.gamertag || null }))
  for (const b of botList()) b.send({ t: 'siblings', list: list.filter(x => x.alias !== b.alias) })
}

function cleanPlaces (places) {
  const out = {}
  if (!places || typeof places !== 'object') return out
  for (const [name, p] of Object.entries(places).slice(0, 500)) {
    if (typeof name !== 'string' || !name || name.length > 30) continue
    if (![p?.x, p?.y, p?.z].every(Number.isFinite)) continue
    const dim = ['nether', 'end'].includes(p.dim) ? p.dim : undefined // which dimension it's in (none: the overworld)
    out[name] = { x: p.x, y: p.y, z: p.z, ...(dim ? { dim } : {}), ...(p.portal ? { portal: true } : {}) }
  }
  return out
}

// a world's chests: { name: { x, y, z, dim?, put: [item], take: { item: count }, jobs?: { road|mine|…: order } } }
function cleanChests (chests) {
  const out = {}
  if (!chests || typeof chests !== 'object') return out
  for (const [name, c] of Object.entries(chests).slice(0, 200)) {
    if (typeof name !== 'string' || !name || name.length > 30) continue
    if (![c?.x, c?.y, c?.z].every(Number.isFinite)) continue
    const put = Array.isArray(c.put) ? c.put.filter(x => typeof x === 'string' && x && x.length <= 40).slice(0, 50) : []
    const take = {}
    for (const [k, v] of Object.entries(c.take || {}).slice(0, 50)) if (k && k.length <= 40 && Number.isFinite(v) && v > 0) take[k] = Math.min(2304, Math.round(v))
    const dim = ['overworld', 'nether', 'end'].includes(c.dim) ? c.dim : undefined // which dimension it's in
    const jobs = Object.fromEntries(['road', 'mine', 'mineTo', 'dig', 'digTo', 'fill', 'fillTo', 'chop', 'chopTo', 'farm', 'farmTo', 'farmSeed', 'tradeFrom', 'tradeTo', 'wither'].filter(k => Number.isInteger(c.jobs?.[k]) && c.jobs[k] > 0).map(k => [k, c.jobs[k]])) // whose supply chest it is
    out[name] = { x: Math.floor(c.x), y: Math.floor(c.y), z: Math.floor(c.z), ...(dim ? { dim } : {}), put, take, ...(Object.keys(jobs).length ? { jobs } : {}) }
  }
  return out
}

// a world's farm fields: { name: { x1, y1, z1, x2, y2, z2, dim? } }
function cleanFields (fields) {
  const out = {}; const KEYS = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2']
  if (!fields || typeof fields !== 'object') return out
  for (const [name, f] of Object.entries(fields).slice(0, 200)) {
    if (!name || name.length > 30 || !KEYS.every(k => Number.isFinite(f?.[k]))) continue
    out[name] = { ...Object.fromEntries(KEYS.map(k => [k, Math.floor(f[k])])), ...(['nether', 'end'].includes(f.dim) ? { dim: f.dim } : {}) }
  }
  return out
}

// a bot's change to a list its world's bots share: what it set and took out, on top of what's here (an older bot: its whole list)
const merged = (now, msg, whole) => { if (!msg.set) return whole; const out = { ...now, ...msg.set }; for (const n of msg.del || []) delete out[n]; return out }
// … and to every bot of the world that hasn't got it like that (the one it came from too, when another's was there)
function shareList (bot, t, key, list, had) {
  const same = JSON.stringify(Object.entries(list).sort()) === JSON.stringify(Object.entries(had || {}).sort())
  for (const b of botList()) if (b.joinedKey === key && (b !== bot || !same)) b.send({ t, worldKey: key, [t]: list })
}
function onBotMessage (bot, msg) {
  switch (msg?.t) {
    case 'web': // (started: what every bot shares)
      bot.port = Number(msg.port) || null; sendSiblings()
      bot.send({ t: 'common', settings: mgr.common.settings }); bot.send({ t: 'learned', values: mgr.common.learned })
      bot.send({ t: 'mobWatch', list: mgr.mobWatch.list })
      bot.send({ t: 'roadBlocks', list: mgr.roadBlocks })
      break
    case 'roadBlocksSet': // (changed with !roadblocks in a bot)
      try { setRoadBlocks(msg.list, bot.alias) } catch (err) { log('warn', `[${bot.alias}] 도로 블록 목록이 이상해요: ${err.message}`) }
      break
    case 'mobWatchSet': // (changed with !watch in a bot)
      try { setMobWatch(msg.list, !!msg.reset, bot.alias) } catch (err) { log('warn', `[${bot.alias}] 몹 알림 목록이 이상해요: ${err.message}`) }
      break
    case 'mobWatchHits': { // mobs of the list near a bot: the ones no bot told about yet in that world
      const key = String(msg.worldKey || '')
      if (!key || !Array.isArray(msg.hits)) break
      const seen = mgr.mobWatch.seen[key] = mgr.mobWatch.seen[key] || {}
      const told = []
      const lines = MobWatch.takeHits(seen, String(msg.who || bot.state.gamertag || bot.alias), msg.hits.slice(0, 200), Date.now(), told)
      for (const k of told) watchTellers.set(k, bot.alias) // (its "gone" is taken from this bot only)
      while (watchTellers.size > 2000) watchTellers.delete(watchTellers.keys().next().value)
      if (!lines.length) break
      save()
      bot.send({ t: 'mobWatchSay', lines })
      const w = worldsInUse().size > 1 && bot.state.world ? `[${escapeMd(bot.state.world)}] ` : ''
      discord.send(lines.map(l => `🔔 ${w}${escapeMd(l)}`).join('\n'), { everyone: true })
      log('info', `[${bot.alias}] 모을 몹: ${lines.join(' / ')}`)
      break
    }
    case 'mobWatchGone': { // a told mob went out of the sight of the bot that told: Discord (no coordinates), the map's mark
      const r = msg.rec
      if (!r || watchTellers.get(String(msg.key)) !== bot.alias) break
      watchTellers.delete(String(msg.key))
      const wk = String(r.worldKey || '')
      watchGone[wk] = MobWatch.keepGone(watchGone[wk], { u: String(r.u || ''), ko: String(r.ko || '?'), x: Number(r.x), y: Number(r.y), z: Number(r.z), dim: String(r.dim || 'overworld'), at: Number(r.at) || Date.now(), why: String(r.why || ''), d: Number(r.d) || 0, who: String(r.who || bot.alias), trail: cleanTrail(r.trail) })
      const text = MobWatch.goneText({ who: String(r.who || bot.alias), ko: String(r.ko || '?'), d: Number(r.d) || 0, why: r.why, mins: Number(msg.mins) || 0 })
      const w = worldsInUse().size > 1 && bot.state.world ? `[${escapeMd(bot.state.world)}] ` : ''
      discord.send(`🔕 ${w}모을 몹: ${escapeMd(text)} (마지막 위치는 웹 지도에)`)
      log('info', `[${bot.alias}] 모을 몹: ${text} · 마지막 위치 ${r.x}, ${r.y}, ${r.z} (${r.dim})`)
      break
    }
    case 'learned': { // a bot found out how this server wants something done (or that it stopped working): to all
      const vals = {}
      for (const k of LEARNED_KEYS) {
        if (!(k in (msg.values || {}))) continue
        if (msg.first && k in mgr.common.learned) continue // (a bot starting: what we know already wins)
        vals[k] = msg.values[k]
      }
      if (!Object.keys(vals).length) { if (msg.first) bot.send({ t: 'learned', values: mgr.common.learned }); break }
      for (const [k, v] of Object.entries(vals)) { if (v === null || v === undefined) delete mgr.common.learned[k]; else mgr.common.learned[k] = v }
      save()
      for (const b of botList()) if (b !== bot || msg.first) b.send({ t: 'learned', values: msg.first ? mgr.common.learned : vals })
      break
    }
    case 'state': {
      const before = bot.state.gamertag
      bot.state = msg
      if (msg.gamertag !== before) sendSiblings()
      break
    }
    case 'join': {
      const key = String(msg.worldKey || '')
      if (!key) break
      bot.joinedKey = key
      if (!mgr.places[key] && msg.seed) { mgr.places[key] = cleanPlaces(msg.seed); save(); log('info', `[${bot.alias}] 저장해 둔 장소 ${Object.keys(mgr.places[key]).length}개를 '${msg.world || key}' 월드 장소로 옮겼어요`) }
      bot.send({ t: 'places', worldKey: key, places: mgr.places[key] || {} })
      if (!mgr.chests[key] && msg.chestSeed) { mgr.chests[key] = cleanChests(msg.chestSeed); save() }
      bot.send({ t: 'chests', worldKey: key, chests: mgr.chests[key] || {} })
      if (!mgr.fields[key] && msg.fieldSeed) { mgr.fields[key] = cleanFields(msg.fieldSeed); save() }
      bot.send({ t: 'fields', worldKey: key, fields: mgr.fields[key] || {} })
      break
    }
    case 'fieldsSet': {
      const key = String(msg.worldKey || '')
      if (!key) break
      mgr.fields[key] = cleanFields(merged(mgr.fields[key], msg, msg.fields)); save()
      shareList(bot, 'fields', key, mgr.fields[key], cleanFields(msg.fields))
      break
    }
    case 'chestsSet': {
      const key = String(msg.worldKey || '')
      if (!key) break
      mgr.chests[key] = cleanChests(merged(mgr.chests[key], msg, msg.chests)); save()
      shareList(bot, 'chests', key, mgr.chests[key], cleanChests(msg.chests))
      break
    }
    case 'placesSet': {
      const key = String(msg.worldKey || '')
      if (!key) break
      mgr.places[key] = cleanPlaces(merged(mgr.places[key], msg, msg.places)); save()
      shareList(bot, 'places', key, mgr.places[key], cleanPlaces(msg.places))
      break
    }
    case 'worldmap': { // a bot's newly seen / changed chunks, and where it is
      const key = String(msg.worldKey || '')
      if (!key) break
      const m = worldMapFor(key, String(msg.name || ''))
      for (const r of Array.isArray(msg.records) ? msg.records.slice(0, 2000) : []) { try { m.merge(r) } catch {} }
      bot.mapPos = msg.pos ? { worldKey: key, x: Number(msg.pos.x), z: Number(msg.pos.z), dim: String(msg.pos.dim || 'overworld'), at: Date.now() } : null
      bot.mapWorld = key
      break
    }
    case 'discord': discordFromBot(bot, String(msg.kind || 'reply'), String(msg.text || ''), msg.worldKey || null); break
    case 'console': console.log(`[${bot.alias}] ${msg.text}`); break
  }
}

// ---------- Discord (one link for all bots) ----------
const discord = new DiscordLink({ getConfig: () => mgr.discord, log, onMessage: onDiscordMessage })
const many = () => mgr.bots.length > 1
function discordFromBot (bot, kind, text, worldKey) {
  const d = mgr.discord
  if (kind === 'alert' && !d.alerts) return
  if (kind === 'chat') {
    if (!d.chat) return
    if (worldKey && leaderOf(worldKey) !== bot) return // another bot in the same world already relays it
    const w = worldsInUse().size > 1 && bot.state.world ? `[${escapeMd(bot.state.world)}] ` : ''
    return discord.send(w + text)
  }
  discord.send((many() ? `[${escapeMd(bot.alias)}] ` : '') + text)
}
function botsSummary () {
  if (!botList().length) return [`봇이 없어요. 터미널에서 ${PREFIX}bots add <이름>`]
  const st = { connected: '접속 중', connecting: '접속하는 중', waiting: '재접속 대기', offline: '끊음', stopped: '꺼짐', starting: '켜는 중' }
  return botList().map(b => { const i = b.info(); return `${i.alias}${i.gamertag ? ` (${i.gamertag})` : ''} · ${st[i.status] || i.status}${i.connected && i.world ? ` · ${i.host || '?'} / ${i.world}` : ''}${i.loggedIn === false ? ' · Xbox 로그인 필요' : ''}` })
}
function onDiscordMessage ({ author, content }) {
  const reply = msg => discord.send(escapeMd(msg))
  const text = content.trim()
  log('discord', `<${author}> ${text}`)
  if (text.startsWith(PREFIX)) {
    if (!mgr.discord.commands) return reply('디스코드 명령어가 꺼져 있어요')
    const whole = text.slice(PREFIX.length).trim()
    const cmd = whole.split(/\s+/)[0].toLowerCase()
    if (['bots', '봇'].includes(cmd)) return reply(botsSummary().join('\n'))
    if (['web', '웹'].includes(cmd)) {
      const t = tunnel?.info()
      if (t?.state === 'on' && t.url) return discord.send(`🌐 웹 페이지 주소: ${t.url} (비밀번호로 로그인)`)
      return reply(`지금은 외부 접속 주소가 없어요 (터널 ${STATE_KO[t?.state] || '꺼짐'})`)
    }
    if (['webpass', 'tunnel', 'webapp', 'discord'].includes(cmd)) return reply('이 명령어는 관리자 프로그램을 켠 PC 의 터미널에서만 돼요')
    const { targets, line, named } = parseTarget(whole)
    if (!line) return reply(`사용법: ${PREFIX}<봇 이름> <명령>, ${PREFIX}all <명령>, 또는 ${PREFIX}<명령> (모든 봇). 봇 목록: ${PREFIX}bots`)
    if (!targets.length) return reply('봇이 없어요')
    for (const b of targets) {
      if (!b.ready()) { if (named || targets.length === 1) reply(`[${b.alias}] 봇 프로그램이 꺼져 있어요`); continue }
      b.send({ t: 'discordIn', author, content: PREFIX + line })
    }
    return
  }
  if (!mgr.discord.chat) return
  for (const key of worldsInUse()) leaderOf(key)?.send({ t: 'discordIn', author, content: text })
}

// ---------- bot list changes ----------
function checkAlias (alias, except = null) {
  alias = String(alias || '').trim()
  if (!ALIAS_RE.test(alias)) throw new Error('봇 이름은 1~16글자 (한글·영문·숫자·_·-) 로 정해주세요')
  if (RESERVED.has(alias.toLowerCase())) throw new Error(`'${alias}' 는 명령어와 겹쳐서 이름으로 못 써요`)
  if (botList().some(b => b !== except && b.alias.toLowerCase() === alias.toLowerCase())) throw new Error(`'${alias}' 봇이 이미 있어요`)
  return alias
}
function addBot (alias, by) {
  alias = checkAlias(alias)
  mgr.bots.push({ alias }); save()
  const b = new Bot(alias); bots.set(alias, b); b.start()
  log('info', `봇 추가 (${by}): ${alias}`)
  return `'${alias}' 봇을 만들었어요. 웹의 Xbox 계정 칸에서 이 봇이 쓸 계정으로 로그인하세요`
}
function removeBot (alias, by) {
  const b = findBot(alias)
  if (!b) throw new Error(`'${alias}' 봇이 없어요`)
  b.stop(); bots.delete(b.alias)
  mgr.bots = mgr.bots.filter(x => x.alias !== b.alias); save()
  sendSiblings()
  log('info', `봇 삭제 (${by}): ${b.alias} (폴더 bots/${b.alias}/ 는 남겨둬요)`)
  return `'${b.alias}' 봇을 껐고 목록에서 뺐어요. 로그인 정보와 데이터는 bots/${b.alias}/ 에 남아 있어요 (필요 없으면 직접 지우세요)`
}
// the bot is stopped, its folder bots/<old>/ renamed (data, logs, Xbox login go along), then started again
function renameBot (alias, to, by) {
  const b = findBot(alias)
  if (!b) throw new Error(`'${alias}' 봇이 없어요`)
  to = checkAlias(to, b)
  if (to === b.alias) throw new Error(`이미 '${to}' 이에요`)
  const oldAlias = b.alias; const oldDir = b.dir; const newDir = path.join(BOTS_DIR, to)
  const caseOnly = to.toLowerCase() === oldAlias.toLowerCase()
  if (!caseOnly && fs.existsSync(newDir)) throw new Error(`bots/${to}/ 폴더가 이미 있어요 (예전에 삭제한 봇?). 그 폴더를 지우거나 옮긴 뒤 다시 해주세요`)
  // the list changes right away; the folder moves once the bot program is off
  b.alias = to; bots.delete(oldAlias); bots.set(to, b)
  mgr.bots = mgr.bots.map(x => x.alias === oldAlias ? { ...x, alias: to } : x); save()
  sendSiblings()
  log('info', `봇 이름 바꾸기 (${by}): ${oldAlias} → ${to}`)
  const move = () => {
    try {
      if (fs.existsSync(oldDir)) fs.renameSync(oldDir, newDir)
      b.dir = newDir
    } catch (err) {
      log('error', `bots/${oldAlias}/ 폴더를 bots/${to}/ 로 못 옮겼어요: ${err.message}. 이름을 되돌려요`)
      b.alias = oldAlias; bots.delete(to); bots.set(oldAlias, b)
      mgr.bots = mgr.bots.map(x => x.alias === to ? { ...x, alias: oldAlias } : x); save()
    }
    b.restarts = 0; b.start()
  }
  if (b.proc) { b.proc.once('exit', move); b.stop() } else { b.stop(); move() }
  return `'${oldAlias}' 봇 이름을 '${to}' 로 바꿨어요. 봇을 잠깐 껐다가 다시 켜요 (Xbox 로그인은 그대로예요)`
}
function restartBot (alias, by) {
  const b = findBot(alias)
  if (!b) throw new Error(`'${alias}' 봇이 없어요`)
  log('info', `봇 다시 켜기 (${by}): ${b.alias}`)
  if (b.proc) { b.proc.once('exit', () => { b.restarts = 0; b.start() }); b.stop() } else b.start()
  return `'${b.alias}' 봇을 다시 켜요`
}

// ---------- web page (one address for every bot) ----------
let guard = null; let tunnel = null; let webPort = null

// ---------- the world this PC hosts (bds.js: Mojang's Bedrock Dedicated Server in bin/bds) ----------
const bdsHost = new BdsHost({ dir: path.resolve(ROOT, process.env.MANAGER_BDS_DIR || config.bdsDir || 'bin/bds'), program: process.env.MANAGER_BDS_PROGRAM || 'bedrock_server', portWaitMs: Number(process.env.MANAGER_BDS_PORT_WAIT_MS || 70000), log: (kind, msg) => log(kind, `[월드 열기] ${msg}`),
  onChange: () => { if (bdsHost.state === 'stopped' && hostLink) { hostLink.stop(); hostLink = null } } }) // (the server stopped by itself: the friends tab goes too)
const hostInfo = () => ({ ...bdsHost.info(), friends: hostLink ? hostLink.info() : null, hostAccount: mgr.hostAccount || '', accounts: hostAccounts() })
function setHostAccount (alias, by) {
  alias = String(alias || '').trim()
  if (/^(none|없음|끄기|off)$/i.test(alias)) alias = ''
  if (alias && !findBot(alias)) throw new Error(`'${alias}' 봇이 없어요`)
  if (alias && !hostAccountInfo(findBot(alias).alias)) throw new Error(`'${alias}' 봇이 아직 Xbox 로그인하지 않았어요`)
  mgr.hostAccount = alias ? findBot(alias).alias : ''; save()
  log('info', `[월드 열기] 월드 주인 계정: ${mgr.hostAccount || '없음'} (${by})`)
  return mgr.hostAccount ? `월드를 열면 ${mgr.hostAccount} 봇의 계정(${hostAccountInfo(mgr.hostAccount).gamertag})으로 친구 탭에 띄워요 (그동안 그 봇은 월드에 들어가지 않아요)` : '친구 탭에는 띄우지 않아요 (봇만 들어가요)'
}
// open a world; bots: aliases to send into it (by address: !connect http://127.0.0.1:<port>)
// the friends tab (hostlink.js): one of our bots' Xbox accounts publishes the world (mgr.hostAccount = that bot's name);
// while it does, that bot stays out of every world (one account, one place to be)
let hostLink = null
const hostAccountInfo = alias => {
  try { const d = JSON.parse(fs.readFileSync(path.join(BOTS_DIR, alias, 'data.json'), 'utf8')); return d.xbox?.key ? { key: d.xbox.key, gamertag: d.xbox.gamertag || null } : null } catch { return null }
}
function hostAccounts () { return botList().map(b => ({ alias: b.alias, gamertag: hostAccountInfo(b.alias)?.gamertag || null })).filter(a => a.gamertag) }
async function startFriendsTab (world) {
  const alias = mgr.hostAccount
  const acc = alias && hostAccountInfo(alias)
  if (!acc) throw new Error(`월드 주인 계정(${alias || '없음'})이 Xbox 로그인돼 있지 않아요`)
  const b = findBot(alias)
  if (b?.ready()) b.send({ t: 'console', line: `${PREFIX}disconnect` }) // (the host account can't also be in a world)
  const { Authflow, Titles } = require('prismarine-auth')
  const authflow = new Authflow(acc.key, path.join(BOTS_DIR, alias, 'auth-cache'), { authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo', flow: 'live' },
    () => { throw new Error(`${alias} 계정 로그인이 풀렸어요. 그 봇 탭의 Xbox 계정 칸에서 다시 로그인해 주세요`) })
  const info = await BdsSignal.probe(bdsHost.address)
  hostLink = new (global.__testHostLink || HostLink)({ authflow, bds: bdsHost.address, version: '1.26.70', log: (kind, msg) => log(kind, `[월드 열기] ${msg}`) })
  await hostLink.start({ hostName: acc.gamertag, name: world.title || info.level, version: info.version, protocol: info.protocol, maxMembers: info.maxPlayers })
  return acc.gamertag
}
async function hostStart (world, bots = [], by) {
  const info = await bdsHost.start(world)
  const sent = []
  for (const alias of bots) { const b = findBot(alias); if (b?.ready() && alias !== mgr.hostAccount) { b.send({ t: 'console', line: `${PREFIX}connect ${bdsHost.address}` }); sent.push(b.alias) } }
  let friends = ''
  if (mgr.hostAccount) {
    try { friends = ` · 친구 탭: ${await startFriendsTab(bdsHost.worlds().find(w => w.folder === info.world) || {})} 님의 친구들에게 보여요` } catch (err) { hostLink = null; friends = ` · 친구 탭에 띄우지 못했어요: ${err.message}`; log('warn', `[월드 열기] 친구 탭에 띄우지 못했어요: ${err.message}`) }
  }
  log('info', `[월드 열기] '${info.world}' 월드를 열었어요 (${by})${sent.length ? ` · 들어갈 봇: ${sent.join(', ')}` : ''}`)
  return `'${info.world}' 월드를 열었어요 (${bdsHost.address})${sent.length ? ` · ${sent.join(', ')} 봇이 들어가요` : ''}${friends}`
}
async function hostStop (by) {
  if (hostLink) { await hostLink.stop(); hostLink = null }
  if (!(await bdsHost.stop())) return '열려 있는 월드가 없어요'
  log('info', `[월드 열기] 월드를 닫았어요 (${by})`)
  return '월드를 닫았어요 (저장했어요)'
}
// a .mcworld file, sent in pieces: the tunnel refuses one very big request (live 2026-12-24: 781 MB from a phone
// → Cloudflare's 413 before anything reached us; 130 MB went through), and a phone's connection drops. POST ?id=&name=&size=&offset= with the piece as the body; a
// piece counts only when all of it came. GET ?id= tells how much we have (so the same file goes on where it stopped).
const UPLOAD_MAX = 2 * 1024 * 1024 * 1024; const PIECE_MAX = 32 * 1024 * 1024
const uploads = new Map() // id → { file, size, received, busy, done: the import's promise, timer }
const dropUpload = id => { const u = uploads.get(id); if (!u) return; clearTimeout(u.timer); uploads.delete(id); fs.rm(u.file, { force: true }, () => {}) }
function hostUpload (req, url, sendJson) {
  const id = url.searchParams.get('id') || ''; const name = url.searchParams.get('name') || ''
  const size = Number(url.searchParams.get('size')); const offset = Number(url.searchParams.get('offset'))
  const no = (code, error) => { req.resume(); sendJson(code, { error }) }
  if (!/^[\w-]{6,80}$/.test(id)) return no(400, '올리기 번호가 잘못됐어요')
  if (req.method === 'GET') return sendJson(200, { received: uploads.get(id)?.received || 0 })
  if (!Number.isInteger(size) || size < 1 || !Number.isInteger(offset) || offset < 0) return no(400, '파일 크기가 잘못됐어요')
  if (size > UPLOAD_MAX) return no(413, '월드 파일이 너무 커요 (2GB 까지)')
  if (bdsHost.state !== 'stopped' && bdsHost.world === cleanName(name)) return no(400, '지금 열려 있는 월드는 덮어쓸 수 없어요. 먼저 닫아 주세요')
  let u = uploads.get(id)
  if (!u) {
    if (uploads.size >= 3) return no(400, '올리는 중인 월드 파일이 너무 많아요. 잠시 뒤 다시 해 주세요')
    u = { file: path.join(require('os').tmpdir(), `mcworld-${process.pid}-${id}.zip`), size, received: 0, busy: false, done: null, timer: null }
    fs.writeFileSync(u.file, ''); uploads.set(id, u)
  }
  clearTimeout(u.timer); u.timer = setTimeout(() => dropUpload(id), 60 * 60 * 1000); u.timer.unref()
  const answer = () => u.done
    ? u.done.then(folder => sendJson(200, { ok: true, received: u.size, folder, message: `'${folder}' 월드를 가져왔어요`, host: hostInfo() }), err => sendJson(400, { error: err.message }))
    : sendJson(200, { ok: true, received: u.received })
  const chunks = []; let got = 0
  req.on('data', c => { got += c.length; if (got <= PIECE_MAX) chunks.push(c) })
  req.on('end', async () => {
    if (got > PIECE_MAX) return sendJson(413, { error: '조각이 너무 커요' })
    if (u.size !== size) return sendJson(400, { error: '파일이 바뀌었어요. 다시 올려 주세요' })
    // (a piece we have already, sent again because our answer was lost; or one still being written)
    if (u.done || u.busy || offset !== u.received) return answer()
    if (offset + got > size) return sendJson(400, { error: '파일 크기가 맞지 않아요' })
    u.busy = true
    try { await fs.promises.appendFile(u.file, Buffer.concat(chunks)); u.received += got } catch (err) { dropUpload(id); return sendJson(500, { error: `파일을 저장하지 못했어요: ${err.message}` }) } finally { u.busy = false }
    if (u.received === size) {
      u.done = bdsHost.importWorld(u.file, name)
      // (kept a minute: the last answer may get lost and be asked for again)
      u.done.catch(() => {}).then(() => { fs.rm(u.file, { force: true }, () => {}); clearTimeout(u.timer); u.timer = setTimeout(() => uploads.delete(id), 60000); u.timer.unref() })
    }
    answer()
  })
}
let tunnelPost, webpassCommand, tunnelCommand, webappCommand, appLink // (webSetup in webguard.js, made in startWeb)
const webInfo = req => ({ password: guard.hasPassword(), tunnel: tunnel.info(), tunnelAvailable: !!(tunnel.bin || Tunnel.findBin(ROOT, config.cloudflaredPath)), viaTunnel: WebGuard.viaTunnel(req), app: appLink?.(), managed: true })

function startWeb () {
  const port = process.env.MANAGER_WEB_PORT ? Number(process.env.MANAGER_WEB_PORT) : config.webPort || 8080
  const host = config.webHost || '127.0.0.1'
  const web = webSetup({ port, root: ROOT, cloudflaredPath: config.cloudflaredPath, prefix: PREFIX, log, web: () => mgr.web, setWeb: v => { mgr.web = v; save() }, announce: t => discord.send(t) })
  ;({ guard, tunnel, tunnelPost, webpassCommand, tunnelCommand, webappCommand, appLink } = web)
  web.autoStart()
  const page = () => fs.readFileSync(path.join(ROOT, 'status.html'))

  const handler = (req, res) => {
    res.setHeader('x-frame-options', 'DENY')
    res.setHeader('referrer-policy', 'no-referrer')
    const sendJson = (code, obj, headers = {}) => sendJsonTo(res, code, obj, headers)
    const readJson = handle => readJsonFrom(req, res, handle)
    const url = new URL(req.url, 'http://x')
    if (guardRequest(guard, req, res, url.pathname, p => p.startsWith('/api/') || /^\/b\/[^/]+\/api\//.test(p))) return
    if (url.pathname === '/api/tunnel' && req.method === 'POST') {
      return readJson(b => tunnelPost(req, b))
    }
    // the world this PC hosts: open / close, and a world file to add
    if (url.pathname === '/api/host' && req.method === 'GET') return sendJson(200, { host: hostInfo(), bots: botList().map(b => b.alias) })
    if (url.pathname === '/api/host/settings' && req.method === 'GET') {
      try { return sendJson(200, { settings: bdsHost.settings(url.searchParams.get('world') || '') }) } catch (err) { return sendJson(400, { error: err.message }) }
    }
    if (url.pathname === '/api/host/settings' && req.method === 'POST') {
      return readJson(b => {
        const world = String(b.world || ''); const settings = bdsHost.changeSettings(world, b.settings && typeof b.settings === 'object' ? b.settings : {})
        log('info', `[월드 열기] '${world}' 월드 설정을 바꿨어요 (${Object.keys(b.settings || {}).join(', ')})`)
        return { ok: true, message: '저장했어요. 다음에 월드를 열 때부터 적용돼요', settings, host: hostInfo() }
      })
    }
    if (url.pathname === '/api/host/upload' && (req.method === 'POST' || req.method === 'GET')) return hostUpload(req, url, sendJson)
    if (url.pathname === '/api/host' && req.method === 'POST') {
      return readJson(async b => {
        const message = b.action === 'start' ? await hostStart(String(b.world || ''), Array.isArray(b.bots) ? b.bots.map(String) : [], '웹') : b.action === 'stop' ? await hostStop('웹') : b.action === 'account' ? setHostAccount(b.alias, '웹') : null
        if (!message) throw new Error('알 수 없는 작업이에요')
        return { ok: true, message, host: hostInfo() }
      })
    }
    if (url.pathname === '/api/bots') {
      if (req.method === 'POST') {
        return readJson(b => {
          const message = b.action === 'add' ? addBot(b.alias, '웹') : b.action === 'remove' ? removeBot(b.alias, '웹') : b.action === 'restart' ? restartBot(b.alias, '웹') : b.action === 'rename' ? renameBot(b.alias, b.to, '웹') : null
          if (!message) throw new Error('알 수 없는 작업이에요')
          return { ok: true, message, bots: botList().map(x => x.info()) }
        })
      }
      return sendJson(200, { bots: botList().map(b => b.info()), web: webInfo(req), discord: discord.info(), host: { state: bdsHost.state, world: bdsHost.world, players: bdsHost.players.size } })
    }
    // the map tab: one map for all the bots (not under any bot's address)
    if (url.pathname === '/map') { res.writeHead(301, { location: '/map/' }); return res.end() }
    if (url.pathname === '/map/' || url.pathname === '/map/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page()) }
    // the tab for opening a world on this PC: the same page with only that card
    if (url.pathname === '/host') { res.writeHead(301, { location: '/host/' }); return res.end() }
    if (url.pathname === '/host/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page()) }
    if (url.pathname.startsWith('/host/mc/')) { WebAssets.serveAsset(url.pathname.slice(8), res); return }
    if (url.pathname.startsWith('/map/mc/')) { WebAssets.serveAsset(url.pathname.slice(7), res); return }
    if (url.pathname.startsWith('/map/api/worldmap/all')) return mapAll(url, res, sendJson)
    if (url.pathname === '/map/api/entities3d') return map3d(url, req, res)
    if (url.pathname === '/map/api/worldmap/lists') return mapLists(url, sendJson) // (the map tab: a world's places and chests)
    if (url.pathname.startsWith('/map/api/worldmap/')) {
      const first = botList().find(b => b.mapWorld)
      const lists = [mgr.places, mgr.chests, mgr.fields]; const listKeys = [...new Set(lists.flatMap(l => Object.keys(l)))].filter(k => lists.some(l => Object.keys(l[k] || {}).length))
      return WorldMaps.handleRequest(url, res, { maps: worldMaps, current: first?.mapWorld || null, extra: { listKeys } }) // (worlds with saved places / chests are listed too)
    }
    if (url.pathname === '/map/api/face') return faceFromAnyBot(url, res) // (a player's face: whichever bot has their skin)
    if (url.pathname === '/map/api/items') { // (the chest editor's item list: from the bot chosen, else any running one)
      const want = url.searchParams.get('bot') || ''
      const ready = botList().filter(b => b.ready())
      return (async () => {
        for (const b of [...ready.filter(b => b.alias === want), ...ready.filter(b => b.alias !== want)]) {
          const d = await askBot(b, '/api/items'); if (d) return sendJson(200, d)
        }
        sendJson(503, { error: '아이템 목록을 알려 줄 봇이 없어요' })
      })()
    }
    if ((url.pathname === '/map/api/places' || url.pathname === '/map/api/chests' || url.pathname === '/map/api/fields' || url.pathname === '/map/api/goto' || url.pathname === '/map/api/mine' || url.pathname === '/map/api/dig' || url.pathname === '/map/api/fill') && req.method === 'POST') return mapEdit(req, url.pathname.slice(4), sendJson)
    // the map tab's shared settings: alerts & chat for every bot, the shared config.json, Discord, the web password, the tunnel
    if (url.pathname === '/map/api/common' && req.method === 'GET') return commonInfo(req, sendJson)
    if (url.pathname === '/map/api/common' && req.method === 'POST') return readJson(b => commonSet(b, req))
    if (url.pathname === '/map/api/tunnel' && req.method === 'POST') {
      return readJson(b => tunnelPost(req, b))
    }
    if (url.pathname.startsWith('/map/api/')) return sendJson(404, { error: '지도 탭에서는 쓸 수 없는 요청이에요' })
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const first = botList()[0]
      if (first) { res.writeHead(302, { location: `/b/${encodeURIComponent(first.alias)}/` }); return res.end() }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page()) // no bots yet: the page offers "봇 추가"
    }
    const m = /^\/b\/([^/]+)(\/.*)?$/.exec(url.pathname)
    if (m) {
      let alias = ''
      try { alias = decodeURIComponent(m[1]) } catch {}
      const bot = botList().find(b => b.alias === alias)
      const rest = m[2] || ''
      if (!bot) {
        if (rest.startsWith('/api/')) return sendJson(404, { error: '그런 봇이 없어요' })
        res.writeHead(302, { location: '/' }); return res.end()
      }
      if (rest === '') { res.writeHead(301, { location: `/b/${encodeURIComponent(bot.alias)}/` }); return res.end() }
      if (rest === '/' || rest === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page()) }
      if (rest.startsWith('/mc/')) { WebAssets.serveAsset(rest.slice(3), res); return } // (the game's textures: no need to ask the bot)
      if (rest.startsWith('/api/worldmap/live')) return worldLive(bot, url, res, sendJson) // (what's round every bot in view)
      if (rest.startsWith('/api/worldmap/')) { // the whole-world map: kept here, for all the bots
        if (bot.mapWorld) worldMapFor(bot.mapWorld)
        const bots = botList().filter(b => b.mapPos && Date.now() - b.mapPos.at < 120000).map(b => ({ name: b.alias, worldKey: b.mapPos.worldKey, x: b.mapPos.x, z: b.mapPos.z, dim: b.mapPos.dim }))
        return WorldMaps.handleRequest(url, res, { maps: worldMaps, current: bot.mapWorld || null, extra: { bots } })
      }
      if (rest.startsWith('/api/')) return proxy(bot, rest + url.search, req, res, sendJson)
    }
    res.writeHead(404); res.end('not found')
  }

  // forward to the bot's own (internal) web server; /api/status gets the manager's web + Discord state
  function proxy (bot, target, req, res, sendJson) {
    if (!bot.ready()) return sendJson(503, { error: `'${bot.alias}' 봇 프로그램이 ${bot.want ? '켜지는 중이에요' : '꺼져 있어요'}`, stopped: true })
    const headers = { 'x-bot-key': bot.key }
    for (const h of ['content-type', 'content-length', 'accept-encoding']) if (req.headers[h]) headers[h] = req.headers[h]
    if (!target.startsWith('/api/voxels')) delete headers['accept-encoding'] // (only the 3D view's answers are packed; the status is read here)
    const isStatus = target.startsWith('/api/status')
    const preq = http.request({ host: '127.0.0.1', port: bot.port, path: target, method: req.method, headers }, pres => {
      if (!isStatus || pres.statusCode !== 200) {
        res.writeHead(pres.statusCode, { 'content-type': pres.headers['content-type'] || 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(pres.headers['content-encoding'] ? { 'content-encoding': pres.headers['content-encoding'] } : {}) })
        return pres.pipe(res)
      }
      let body = ''
      pres.setEncoding('utf8')
      pres.on('data', c => { body += c })
      pres.on('end', () => {
        try {
          const d = JSON.parse(body)
          d.web = webInfo(req); d.discord = discord.info(); d.alias = bot.alias
          sendJson(200, d)
        } catch { sendJson(502, { error: '봇 응답을 읽지 못했어요' }) }
      })
    })
    preq.on('error', err => { if (!res.headersSent) sendJson(502, { error: `봇에 연결하지 못했어요: ${err.message}` }) })
    req.pipe(preq)
  }

  const server = http.createServer(handler)
  server.on('error', err => log('error', `웹 페이지를 열지 못했어요 (${port}번 포트): ${err.message}`))
  server.listen(port, host, () => { webPort = server.address().port; log('info', `웹 페이지: http://localhost:${webPort} (봇 ${botList().length}개)`) })
  if (host === '127.0.0.1') http.createServer(handler).on('error', () => {}).listen(port, '::1')
}

// ---------- the map: what's round every bot ----------
// GET /b/<bot>/api/worldmap/live?world=&dim=&x0=&z0=&x1=&z1= — the mobs, players and items round the OTHER bots of
// ours in that world and dimension whose surroundings reach into the view (x0…x1, z0…z1), and where those bots are
// and face. Each such bot is asked for its surroundings without the blocks (api/map?t=0); the same mob seen by two
// bots once (its unique id), a player once (name). One answer per world+dimension is kept for a second: many pages
// open at once don't ask the bots any more often
const liveCache = new Map() // "world|dim" → { at, bots: [{ alias, data }] }
function askBot (b, target) {
  return new Promise(resolve => {
    if (!b.ready()) return resolve(null)
    const req = http.request({ host: '127.0.0.1', port: b.port, path: target, method: 'GET', headers: { 'x-bot-key': b.key }, timeout: 1500 }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', c => { body += c; if (body.length > 2e6) req.destroy() })
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null) } catch { resolve(null) } })
    })
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve(null)); req.end()
  })
}
// every bot's surroundings (no blocks) — asked at most once a second per bot; r: how far round it (64 in view,
// 8 when only its numbers are wanted)
const botLiveCache = new Map() // alias → { at, r, data }
async function botLive (b, r) {
  const c = botLiveCache.get(b.alias)
  if (c && Date.now() - c.at < 1000 && c.r >= r) return c.data
  const data = await askBot(b, `/api/map?r=${r}&t=0`)
  botLiveCache.set(b.alias, { at: Date.now(), r, data })
  if (data && b.mapPos) b.mapPos = { ...b.mapPos, x: data.me.x, z: data.me.z }
  return data
}
// GET /map/api/worldmap/all?world=&dim=&x0=&z0=&x1=&z1= — the map tab: every bot (where, which world, health / hunger /
// air as numbers), and the mobs, players and items round the bots of that world and dimension near the view (each
// once). One request a page every 2s; each bot is asked at most once a second whatever the number of pages
async function mapAll (url, res, sendJson) {
  const q = url.searchParams; const world = q.get('world') || ''; const dim = q.get('dim') || 'overworld'
  const box = ['x0', 'z0', 'x1', 'z1'].map(k => Number(q.get(k)))
  const R = Math.max(8, Math.min(160, Math.round(Number(q.get('r'))) || 64)) // (how far round each bot: the page's choice; the server sends ~10 chunks)
  const near = p => !box.every(Number.isFinite) || (p.x + R >= box[0] && p.x - R <= box[2] && p.z + R >= box[1] && p.z - R <= box[3])
  const list = botList()
  const got = await Promise.all(list.map(async b => {
    const here = b.mapPos && b.mapPos.worldKey === world && b.mapPos.dim === dim && near(b.mapPos)
    return { b, here, data: b.ready() ? await botLive(b, here ? R : 8) : null }
  }))
  const mobs = new Map(); const players = new Map(); const items = new Map(); const bots = []; const spawnLists = []; const trails = new Map()
  for (const { b, here, data } of got) {
    const me = data?.me
    bots.push({ path: (data?.path || []).slice(0, 300), goto: data?.goto || null, stay: data?.stay || null, name: b.alias, gamertag: me?.name || b.gamertag || null, world: b.mapPos?.worldKey || null, worldName: worldMaps.get(b.mapPos?.worldKey)?.name || null, dim: data?.dimension || b.mapPos?.dim || null, online: !!data, x: me?.x ?? null, z: me?.z ?? null, y: me?.y ?? null, yaw: me?.yaw ?? 0, health: me?.health ?? null, maxHealth: me?.maxHealth ?? 20, hunger: me?.hunger ?? null, air: me?.air ?? null, effects: me?.effects || [] })
    // 몹 한도 세기: every mob each bot of this world and dimension sees (near the view or not), each once
    if (data && data.dimension === dim && b.mapPos?.worldKey === world && data.spawn) spawnLists.push(data.spawn)
    if (!here || !data || data.dimension !== dim) continue
    const inR = e => Math.abs(e.x - me.x) <= R && Math.abs(e.z - me.z) <= R // (a cached answer may reach further)
    for (const m of data.mobs || []) if (inR(m)) { const k = m.u || `${b.alias}:${m.x},${m.z}`; if (!(mobs.get(k)?.keep === true)) mobs.set(k, m) } // (one bot saw it become persistent: persistent)
    for (const p of data.players || []) if (inR(p)) players.set(p.name, p)
    for (const it of data.items || []) if (inR(it)) items.set(it.u || `${b.alias}:${it.x},${it.z}`, it)
    for (const t of data.watchTrails || []) if (t?.u && (trails.get(t.u)?.trail.length || 0) < (t.trail?.length || 0)) trails.set(t.u, { u: t.u, ko: t.ko, trail: cleanTrail(t.trail) }) // (two bots following one: the longer way)
  }
  // the world's saved places and chests (kept here for all the bots), in this dimension
  const sameDim = o => (o?.dim || 'overworld').replace('the_end', 'end') === dim.replace('the_end', 'end')
  const places = Object.entries(mgr.places?.[world] || {}).filter(([, p]) => p && Number.isFinite(p.x) && sameDim(p)).map(([name, p]) => ({ name, x: p.x, z: p.z, ...(p.portal ? { portal: true } : {}) }))
  const chests = Object.entries(mgr.chests?.[world] || {}).filter(([, c]) => c && Number.isFinite(c.x) && sameDim(c)).map(([name, c]) => ({ name, x: c.x + 0.5, z: c.z + 0.5 }))
  const gone = MobWatch.freshGone(watchGone[world]).filter(g => sameDim(g))
  const spawn = { ...SpawnCap.addUp(spawnLists), bots: spawnLists.length, cap: 200 }
  sendJson(200, { r: R, bots, spawn, mobs: [...mobs.values()], players: [...players.values()], items: [...items.values()], places, chests, watchGone: gone, watchTrails: [...trails.values()] })
}
// GET /map/api/entities3d?world=&dim=&r= — the map's 3D side, its fast half: every bot of ours in that world and
// dimension, and the mobs, players, items, things and leads round them, each once. The page asks up to ten times a
// second: one answer is shared by all viewers for 80 ms (and while it is being gathered)
const dim3d = d => (d === 'the_end' ? 'end' : d)
const cache3d = new Map() // "world|dim|r" → { at, body: Promise<{ json, gz }> }
async function gather3d (world, dim, r) {
  const list = botList().filter(b => b.ready() && b.mapPos?.worldKey === world)
  const all = (await Promise.all(list.map(async b => ({ name: b.alias, data: await askBot(b, `/api/entities3d?r=${r}`) })))).filter(x => x.data)
  const got = all.filter(x => dim3d(x.data.dimension) === dim)
  const ours = new Set(got.map(x => x.data.me.name)) // (our bots are drawn as bots, not again as players)
  const by = (field, key) => [...new Map(got.flatMap(x => x.data[field] || []).map(e => [key(e), e])).values()]
  const json = JSON.stringify({
    bots: got.map(x => ({ name: x.name, me: x.data.me })),
    mobs: by('mobs', m => m.u), things: by('things', t => t.u), items: by('items', i => i.u), leads: by('leads', l => l.u),
    players: by('players', p => p.name).filter(p => !ours.has(p.name)),
    areas: all.flatMap(x => x.data.areas || []).filter(a => dim3d(a.dim) === dim) // (a bot in another dimension for supplies: its box still)
  })
  return { json, gz: zlib.gzipSync(json, { level: 1 }) }
}
function map3d (url, req, res) {
  const q = url.searchParams; const world = q.get('world') || ''; const dim = dim3d(q.get('dim') || 'overworld')
  const r = Math.max(8, Math.min(160, Math.round(Number(q.get('r'))) || 24))
  const key = `${world}|${dim}|${r}`
  let c = cache3d.get(key)
  if (!c || Date.now() - c.at >= 80) {
    if (cache3d.size > 50) cache3d.clear() // (many worlds or radii asked: start over)
    cache3d.set(key, c = { at: Date.now(), body: gather3d(world, dim, r) })
  }
  c.body.then(({ json, gz }) => {
    const packed = /\bgzip\b/.test(req.headers['accept-encoding'] || '')
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(packed ? { 'content-encoding': 'gzip' } : {}) })
    res.end(packed ? gz : json)
  })
}
// the map tab's places, chests and farm fields, per world (kept here for all the bots); a version so the page redraws only on change
const fp = o => { const t = JSON.stringify(o || {}); let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return `${t.length}:${h}` }
function mapLists (url, sendJson) {
  const world = url.searchParams.get('world') || ''
  const places = mgr.places?.[world] || {}; const chests = mgr.chests?.[world] || {}; const fields = mgr.fields[world] || {}
  const bots = botList().filter(b => b.ready() && b.mapPos?.worldKey === world).map(b => b.alias)
  sendJson(200, { world, places, placesVersion: fp(places), chests, chestsVersion: fp(chests), fields, fieldsVersion: fp(fields), bots })
}
function postBot (b, target, body) {
  return new Promise(resolve => {
    const data = Buffer.from(JSON.stringify(body))
    const req = http.request({ host: '127.0.0.1', port: b.port, path: target, method: 'POST', headers: { 'x-bot-key': b.key, 'content-type': 'application/json', 'content-length': data.length }, timeout: 4000 }, res => {
      let t = ''; res.setEncoding('utf8'); res.on('data', c => { t += c }); res.on('end', () => { let j = {}; try { j = JSON.parse(t) } catch {} resolve({ status: res.statusCode, body: j }) })
    })
    req.on('timeout', () => req.destroy()); req.on('error', err => resolve({ status: 502, body: { error: `봇에 연결하지 못했어요: ${err.message}` } })); req.end(data)
  })
}
// POST /map/api/places | /map/api/chests | /map/api/fields { world, bot?, action, … }: done by a bot of ours in that world (it saves and
// tells the others, as from its own page) — the chosen one, else any. "go" (walk there): that bot stops staying first
function mapEdit (req, target, sendJson) {
  let raw = ''
  req.on('data', c => { raw += c; if (raw.length > 20000) req.destroy() })
  req.on('end', async () => {
    let body = {}; try { body = JSON.parse(raw) } catch { return sendJson(400, { error: 'JSON 이 아니에요' }) }
    const world = String(body.world || ''); const want = String(body.bot || '')
    const inWorld = botList().filter(b => b.ready() && b.mapPos?.worldKey === world)
    const b = inWorld.find(x => x.alias === want) || (want ? null : inWorld[0])
    if (!b) return sendJson(409, { error: want ? `'${want}' 봇이 이 월드에 없어요` : '이 월드에 접속한 봇이 없어요 (장소·상자·농경지는 그 월드에 있는 봇을 거쳐 저장돼요)' })
    const { world: _w, bot: _b, ...rest } = body
    let pre = ''
    // a click on the map → "go there": !goto x z (or x y z), only in the dimension the bot is in
    let line = null
    if (target === '/api/goto') {
      const x = Math.floor(Number(rest.x)); const z = Math.floor(Number(rest.z)); const y = rest.y === undefined || rest.y === null || rest.y === '' ? null : Math.floor(Number(rest.y))
      if (!Number.isFinite(x) || !Number.isFinite(z) || (y !== null && !Number.isFinite(y))) return sendJson(400, { error: '좌표가 이상해요' })
      if (rest.dim && b.mapPos?.dim && rest.dim !== b.mapPos.dim) return sendJson(409, { error: `'${b.alias}' 봇은 지금 다른 차원(${b.mapPos.dim})에 있어요` })
      line = y === null ? `!goto ${x} ${z}` : `!goto ${x} ${y} ${z}`
    }
    // a click on the map → gather from there: !mine, ancient debris in the nether, diamonds in the overworld (y: the tunnels'
    // height; the bot checks the numbers; from another dimension it goes through the portal first)
    if (target === '/api/mine') {
      const n = ['want', 'len', 'x', 'y', 'z'].map(k => Math.floor(Number(rest[k] ?? NaN)))
      if (!n.every(Number.isFinite) || !['left', 'right'].includes(rest.side) || !['east', 'west', 'south', 'north'].includes(rest.dir) || !['debris', 'diamond'].includes(rest.ore || 'debris')) return sendJson(400, { error: '개수·칸수·좌표를 확인해 주세요' })
      const r = await postBot(b, '/api/console', { line: `!mine ${rest.ore || 'debris'} ${n[0]} ${n[1]} ${rest.side} ${rest.dir} ${n[2]} ${n[4]} 높이 ${n[3]}` })
      return sendJson(r.status, { ok: r.status === 200, message: `[${b.alias}] ${(r.body?.replies || []).join(' ') || '보냈어요'}` })
    }
    // two clicks on the map → everything between them dug away: !dig, made into one block: !fill, or one block changed for another:
    // !replace, or every log cut: !chop (the bot checks the numbers and the blocks; a way of its own, so a manager that doesn't know it doesn't dig instead)
    if (target === '/api/dig' || target === '/api/fill') {
      const what = target === '/api/dig' ? 'dig' : rest.what; const blocks = what === 'dig' || what === 'chop' ? [] : what === 'fill' ? [rest.block] : [rest.from, rest.block]
      const n = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].map(k => Math.floor(Number(rest[k] ?? NaN)))
      if (!n.every(Number.isFinite) || !['drop', 'keep'].includes(rest.mode) || !['overworld', 'nether', 'end'].includes(rest.dim)) return sendJson(400, { error: '좌표·높이를 확인해 주세요' })
      if (!['dig', 'fill', 'replace', 'chop'].includes(what) || !blocks.every(b => typeof b === 'string' && /^[a-z0-9_]{1,60}$/.test(b))) return sendJson(400, { error: '블록 이름을 확인해 주세요' })
      const r = await postBot(b, '/api/console', { line: `!${[what, ...n, ...blocks, ...(what === 'chop' ? [] : [rest.mode]), rest.dim].join(' ')}` })
      return sendJson(r.status, { ok: r.status === 200, message: `[${b.alias}] ${(r.body?.replies || []).join(' ') || '보냈어요'}` })
    }
    if (line || (target === '/api/places' && ['go', 'tp', 'through'].includes(rest.action))) {
      const now = await askBot(b, '/api/map?r=8&t=0') // (staying? it would walk straight back: unstay first)
      if (now?.stay) { const u = await postBot(b, '/api/console', { line: '!unstay' }); pre = (u.body?.replies || []).join(' ') || '자리 지키기를 껐어요' }
    }
    if (line) {
      const r = await postBot(b, '/api/console', { line })
      const msg = [pre, (r.body?.replies || []).join(' ') || `${line} 보냈어요`].filter(Boolean).join(' · ')
      return sendJson(r.status, { ok: r.status === 200, message: `[${b.alias}] ${msg}` })
    }
    const r = await postBot(b, target, rest)
    const msg = [pre, r.body?.message].filter(Boolean).join(' · ')
    sendJson(r.status, { ...r.body, ...(msg ? { message: `[${b.alias}] ${msg}` } : {}) })
  })
}
// GET /map/api/common: what the map tab's shared settings card shows (a bot's own settings as the start when nothing is
// shared yet; which bots keep their own alerts / chat)
async function commonInfo (req, sendJson) {
  const ready = botList().filter(b => b.ready())
  let sample = null; const own = {}
  for (const b of ready) {
    const st = await askBot(b, '/api/status')
    if (!st?.settings) continue
    if (!sample) sample = { settings: st.settings, mobCatalog: st.mobCatalog, radiusRange: st.radiusRange, watchCatalog: st.watchCatalog, watchSuggest: st.watchSuggest }
    if (st.settingsOwn?.length) own[b.alias] = st.settingsOwn
  }
  let rootConfig = {}; try { rootConfig = JSON.parse(fs.readFileSync(SHARED_CONFIG, 'utf8')) } catch {}
  const d = mgr.discord
  sendJson(200, {
    settings: mgr.common.settings, sample, own,
    config: Object.fromEntries(Object.keys(CONFIG_KEYS).map(k => [k, rootConfig[k] ?? null])), configKinds: CONFIG_KEYS,
    learned: Object.keys(mgr.common.learned),
    mobWatch: { list: mgr.mobWatch.list, radiusMax: MobWatch.RADIUS_MAX, radiusDefault: MobWatch.RADIUS_DEFAULT },
    roadBlocks: { list: mgr.roadBlocks, presets: WorldMaps.ROAD_PRESETS, defaults: WorldMaps.ROAD_DEFAULT },
    discord: { enabled: !!d.enabled, hasToken: !!d.token, channelId: d.channelId || '', alerts: d.alerts !== false, chat: d.chat !== false, commands: d.commands !== false, ...discord.info() },
    web: webInfo(req),
    guard: { viaTunnel: WebGuard.viaTunnel(req), needCurrent: guard.hasPassword() } // (password / Discord token / channel: see commonSet)
  })
}
// POST /map/api/common { settings? | config? | discord? | webpass? }
// The web password and the Discord token / channel are guarded twice: never through the tunnel (only from this PC
// or its network), and with the current web password again (a login left open elsewhere is not enough).
function commonSensitive (b) {
  const d = b.discord || {}
  return [
    b.webpass !== undefined && '웹 비밀번호',
    d.token && '디스코드 토큰',
    d.channelId !== undefined && String(d.channelId).trim() !== (mgr.discord.channelId || '') && '디스코드 채널'
  ].filter(Boolean)
}
function commonSet (b, req) {
  const out = []
  const sensitive = commonSensitive(b)
  if (sensitive.length) {
    if (WebGuard.viaTunnel(req)) throw new Error(`외부 주소(터널)로는 바꿀 수 없어요 (${sensitive.join(', ')}). 이 PC나 같은 네트워크에서 열어 바꿔 주세요`)
    if (guard.hasPassword()) {
      if (!b.currentPassword) throw new Error(`바꾸려면 지금 웹 비밀번호를 적어 주세요 (${sensitive.join(', ')})`)
      const v = guard.verify(req, b.currentPassword)
      if (!v.ok) throw new Error(v.error === '비밀번호가 틀렸어요' ? '지금 웹 비밀번호가 틀렸어요' : v.error)
    }
  }
  if (b.settings) {
    const s = b.settings; const c = {}
    if (s.alertMobs !== undefined) { if (!Array.isArray(s.alertMobs)) throw new Error('몹 목록이 이상해요'); c.alertMobs = s.alertMobs.map(String).slice(0, 200) }
    if (s.alertRadius !== undefined) c.alertRadius = Number(s.alertRadius)
    if (s.weatherAlerts !== undefined) c.weatherAlerts = { thunder: !!s.weatherAlerts.thunder, rain: !!s.weatherAlerts.rain }
    if (s.biomeAlerts !== undefined) c.biomeAlerts = !!s.biomeAlerts
    if (s.chat !== undefined) { if (!['quiet', 'all'].includes(s.chat)) throw new Error('게임 채팅은 quiet 또는 all 이에요'); c.chat = s.chat }
    mgr.common.settings = { ...(mgr.common.settings || {}), ...c }; save()
    for (const bot of botList()) bot.send({ t: 'common', settings: mgr.common.settings })
    out.push('알림·게임 채팅 공통 설정을 모든 봇에 보냈어요 (봇 탭에서 따로 바꾼 봇은 그 값을 지켜요)')
    log('info', `공통 설정 (웹): ${JSON.stringify(c).slice(0, 200)}`)
  }
  if (b.roadBlocks) {
    setRoadBlocks(b.roadBlocks.list, '웹')
    out.push(`지옥 도로 블록을 저장했어요: ${mgr.roadBlocks.map(WorldMaps.roadBlockLabel).join(', ') || '없음'}`)
  }
  if (b.mobWatch) {
    setMobWatch(b.mobWatch.list, !!b.mobWatch.reset, '웹')
    out.push(`모을 몹 알림을 모든 봇에 보냈어요: ${MobWatch.listText(mgr.mobWatch.list)}`)
  }
  if (b.config) {
    const c = cleanConfig(b.config)
    const file = SHARED_CONFIG
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...cur, ...c }, null, 2) + '\n')
    for (const bot of botList()) bot.send({ t: 'config' })
    out.push('기본 설정(config.json)을 저장했어요. 봇들이 바로 다시 읽어요')
    log('info', `config.json (웹): ${Object.keys(c).join(', ')}`)
  }
  if (b.discord) {
    const d = b.discord; const said = []; const reply = t => said.push(t)
    const run = args => discordSettingsCommand({ args, reply, d: mgr.discord, save, link: discord, send: t => discord.send(t), prefix: PREFIX })
    if (d.token) run(['token', String(d.token).trim()])
    if (d.channelId !== undefined && d.channelId !== mgr.discord.channelId) run(['channel', String(d.channelId).trim()])
    for (const k of ['alerts', 'chat', 'commands']) if (d[k] !== undefined && !!d[k] !== (mgr.discord[k] !== false)) run([k, d[k] ? 'on' : 'off'])
    if (d.enabled !== undefined && !!d.enabled !== !!mgr.discord.enabled) run([d.enabled ? 'on' : 'off'])
    else if (d.enabled && (d.token || d.channelId)) { discord.stop(); discord.start() } // (new token / channel: connect again)
    if (d.test) run(['test'])
    out.push(said.join(' · ') || '디스코드 설정은 그대로예요')
  }
  if (b.webpass !== undefined) {
    const pw = String(b.webpass || '')
    if (pw.length < 8) throw new Error('웹 비밀번호는 8글자 이상이어야 해요')
    guard.setPassword(pw); out.push('웹 비밀번호를 바꿨어요. 로그인한 사람은 모두 다시 로그인해야 해요')
  }
  return { ok: true, message: out.join(' / ') || '바뀐 게 없어요' }
}
async function faceFromAnyBot (url, res) {
  for (const b of botList().filter(x => x.ready())) {
    const ok = await new Promise(resolve => {
      const req = http.request({ host: '127.0.0.1', port: b.port, path: `/api/face?name=${encodeURIComponent(url.searchParams.get('name') || '')}`, headers: { 'x-bot-key': b.key }, timeout: 1500 }, r => {
        if (r.statusCode !== 200) { r.resume(); return resolve(false) }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=300' }); r.pipe(res); resolve(true)
      })
      req.on('timeout', () => req.destroy()); req.on('error', () => resolve(false)); req.end()
    })
    if (ok) return
  }
  res.writeHead(404); res.end()
}
async function worldLive (self, url, res, sendJson) {
  const q = url.searchParams; const world = q.get('world') || self.mapWorld || ''; const dim = q.get('dim') || 'overworld'
  const box = ['x0', 'z0', 'x1', 'z1'].map(k => Number(q.get(k)))
  const R = 64 // (what a bot reports round itself)
  const inView = p => !box.every(Number.isFinite) || (p.x + R >= box[0] && p.x - R <= box[2] && p.z + R >= box[1] && p.z - R <= box[3])
  const key = `${world}|${dim}`
  let c = liveCache.get(key)
  if (!c || Date.now() - c.at > 1000) {
    const bots = botList().filter(b => b.mapPos && b.mapPos.worldKey === world && b.mapPos.dim === dim && Date.now() - b.mapPos.at < 120000)
    const got = await Promise.all(bots.map(async b => ({ alias: b.alias, data: await askBot(b, `/api/map?r=${R}&t=0`) })))
    c = { at: Date.now(), bots: got.filter(g => g.data && g.data.dimension === dim) }
    liveCache.set(key, c)
    for (const g of c.bots) { const b = bots.find(x => x.alias === g.alias); if (b) b.mapPos = { ...b.mapPos, x: g.data.me.x, z: g.data.me.z } } // (fresher than the last chunk report)
  }
  const mobs = new Map(); const players = new Map(); const items = new Map(); const out = []
  for (const g of c.bots) {
    if (g.alias === self.alias || !inView(g.data.me)) continue
    out.push({ name: g.alias, x: g.data.me.x, z: g.data.me.z, yaw: g.data.me.yaw })
    for (const m of g.data.mobs || []) mobs.set(m.u || `${g.alias}:${m.x},${m.z}`, m)
    for (const p of g.data.players || []) players.set(p.name, p)
    for (const it of g.data.items || []) items.set(it.u || `${g.alias}:${it.x},${it.z}`, it)
  }
  sendJson(200, { bots: out, mobs: [...mobs.values()], players: [...players.values()], items: [...items.values()] })
}

// ---------- terminal ----------
// !bots [add|remove|restart <이름> | rename <이름> <새 이름>], !webpass, !tunnel, !discord: the manager's own
// !<이름> 명령 → that bot, !all 명령 / !명령 → every bot, @<이름> <줄> → that bot's terminal as is (/명령, chat)
// /명령 and plain chat → one bot per world
function terminalLine (line, reply) {
  line = line.trim()
  if (!line) return
  if (line.startsWith('@')) {
    const sp = line.indexOf(' ')
    const b = findBot(sp > 0 ? line.slice(1, sp) : line.slice(1))
    if (!b) return reply(`그런 봇이 없어요. ${PREFIX}bots 로 목록 보기`)
    if (!b.ready()) return reply(`[${b.alias}] 봇 프로그램이 꺼져 있어요`)
    return b.send({ t: 'console', line: sp > 0 ? line.slice(sp + 1) : '' })
  }
  if (line.startsWith(PREFIX)) {
    const whole = line.slice(PREFIX.length).trim()
    const [cmd, ...args] = whole.split(/\s+/)
    const arg = args.join(' ')
    try {
      switch ((cmd || '').toLowerCase()) {
        case 'bots': case '봇': {
          const [sub, name] = args
          if (/^add$/i.test(sub || '')) return reply(addBot(name, '터미널'))
          if (/^(remove|del)$/i.test(sub || '')) return reply(removeBot(name, '터미널'))
          if (/^restart$/i.test(sub || '')) return reply(restartBot(name, '터미널'))
          if (/^rename$/i.test(sub || '')) {
            if (!name || !args[2]) return reply(`사용법: ${PREFIX}bots rename <지금 이름> <새 이름>`)
            return reply(renameBot(name, args[2], '터미널'))
          }
          botsSummary().forEach(l => reply(l))
          return reply(`${PREFIX}bots add|remove|restart <이름> · ${PREFIX}bots rename <이름> <새 이름> · ${PREFIX}<이름> <명령> · ${PREFIX}all <명령> · @<이름> <터미널 입력>`)
        }
        case 'discord': return discordSettingsCommand({ args, reply, d: mgr.discord, save, link: discord, send: t => discord.send(t), prefix: PREFIX })
        case 'webpass': return reply(webpassCommand(arg))
        case 'tunnel': return reply(tunnelCommand(args))
        case 'webapp': return reply(webappCommand(arg))
        case 'host': case '월드': { // !host [worlds | start <월드> [봇…|all] | stop]
          const [sub, ...rest] = args
          if (/^(start|open|열기)$/i.test(sub || '')) {
            // the world's name can have spaces: the longest start of the rest that names a world, then bot names
            const names = bdsHost.worlds().flatMap(w => [w.folder, w.title])
            let n = rest.length; while (n > 1 && !names.includes(rest.slice(0, n).join(' '))) n--
            const world = rest.slice(0, n).join(' '); const who = rest.slice(n)
            if (!world) return reply(`사용법: ${PREFIX}host start <월드> [봇 이름… | all]`)
            const bots = who.some(w => /^(all|모두)$/i.test(w)) ? botList().map(b => b.alias) : who
            hostStart(world, bots, '터미널').then(reply, err => reply(err.message)); return
          }
          if (/^(stop|close|닫기)$/i.test(sub || '')) { hostStop('터미널').then(reply, err => reply(err.message)); return }
          if (/^(account|계정)$/i.test(sub || '')) return reply(rest.length ? setHostAccount(rest.join(' '), '터미널') : `월드 주인 계정: ${mgr.hostAccount || '없음'} · ${PREFIX}host account <봇 이름|none>`)
          const i = bdsHost.info()
          if (!i.installed) return reply(`월드 서버 프로그램이 없어요 (bin/bds/bedrock_server, README 참고)`)
          reply(i.state === 'stopped' ? '열린 월드 없음' : `${i.state === 'running' ? '열림' : i.state === 'starting' ? '여는 중' : '닫는 중'}: ${i.world} (${i.address}) · 들어온 사람 ${i.players.length}명${i.players.length ? ': ' + i.players.map(p => p.name).join(', ') : ''}${hostLink ? ` · 친구 탭: ${hostLink.info().host || '?'} (${hostLink.info().state})` : ''}`)
          reply(`월드 주인 계정: ${mgr.hostAccount || '없음'}`)
          reply(`월드: ${i.worlds.map(w => w.folder === w.title ? w.folder : `${w.folder} (${w.title})`).join(', ') || '없음 (웹에서 .mcworld 파일을 올려요)'}`)
          return reply(`${PREFIX}host start <월드> [봇…|all] · ${PREFIX}host stop · ${PREFIX}host account <봇 이름|none>`)
        }
      }
    } catch (err) { return reply(err.message) }
    const { targets, line: rest } = parseTarget(whole)
    if (!rest) return reply(`사용법: ${PREFIX}<봇 이름> <명령>`)
    for (const b of targets) {
      if (!b.ready()) { reply(`[${b.alias}] 봇 프로그램이 꺼져 있어요`); continue }
      b.send({ t: 'console', line: PREFIX + rest })
    }
    return
  }
  const keys = worldsInUse()
  if (!keys.size) return reply('월드에 들어가 있는 봇이 없어요')
  for (const key of keys) leaderOf(key)?.send({ t: 'console', line })
}

// ---------- start ----------
let shuttingDown = false
function shutdown () {
  if (shuttingDown) return
  shuttingDown = true
  log('info', '관리자 종료: 봇들을 끄는 중')
  saveWorldMaps()
  for (const b of botList()) b.stop()
  const hosting = !!bdsHost.proc
  if (hosting) log('info', '열려 있는 월드를 저장하고 닫는 중')
  for (const id of [...uploads.keys()]) dropUpload(id)
  if (hostLink) hostLink.stop()
  const closed = bdsHost.stop() // (saves the world: wait for it, not only the usual 1.5 s)
  if (tunnel) tunnel.stop()
  discord.stop()
  if (!hosting) setTimeout(() => process.exit(0), 1500).unref()
  else { const t = setTimeout(() => process.exit(0), 35000); closed.then(() => { clearTimeout(t); process.exit(0) }) }
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('uncaughtException', err => log('error', err.stack || err.message))
process.on('unhandledRejection', err => log('error', `처리되지 않은 오류: ${err?.stack || err}`))

for (const { alias } of mgr.bots) bots.set(alias, new Bot(alias))
if (config.webPort !== 0) startWeb()
if (mgr.discord.enabled) discord.start()
for (const b of botList()) b.start()
if (process.stdin.isTTY && config.terminalInput !== false) {
  readline.createInterface({ input: process.stdin }).on('line', line => terminalLine(line, msg => log('console', msg)))
  log('info', `터미널: ${PREFIX}bots · ${PREFIX}<봇 이름> <명령> · ${PREFIX}all <명령> · @<봇 이름> <터미널 입력>`)
}
if (process.env.MANAGER_TEST) global.__manager = { mgr, bots, botList, terminalLine, onDiscordMessage, onBotMessage, discord, addBot, removeBot, renameBot, webPort: () => webPort, guard }
