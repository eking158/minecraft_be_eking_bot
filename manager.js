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
//   So do chests (!chest: where they are and what to put in / take out).
// - First start: the single bot's data.json / auth-cache/ move into bots/bot1/ (data.json is copied).
const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const readline = require('readline')
const { fork } = require('child_process')
const { WebGuard, Tunnel, LOGIN_PAGE } = require('./webguard')
const WebAssets = require('./webassets')
const WorldMaps = require('./worldmap')
// the whole-world maps: one per server world, fed by every bot (IPC 'worldmap'), saved to worldmaps/<world>.wmap
const worldMaps = new Map() // world key → WorldMap
const MAP_DIR = require('path').join(__dirname, 'worldmaps')
function worldMapFor (key, name) {
  let m = worldMaps.get(key)
  if (!m) { m = WorldMaps.WorldMap.load(key, MAP_DIR, name); worldMaps.set(key, m) }
  if (name && !m.name) m.name = name
  return m
}
// (the files already there: listed on the page even before a bot of ours is in that world again)
try { for (const f of require('fs').readdirSync(MAP_DIR)) if (f.endsWith('.wmap')) { const m = WorldMaps.WorldMap.loadFile(require('path').join(MAP_DIR, f)); if (m && !worldMaps.has(m.key)) worldMaps.set(m.key, m) } } catch {}
const saveWorldMaps = () => { for (const m of worldMaps.values()) { try { m.save() } catch (err) { console.log(`전체 지도 저장 실패: ${err.message}`) } } }
setInterval(saveWorldMaps, 60000).unref()
const { DiscordLink, escapeMd, discordSettingsCommand } = require('./discordlink')

const ROOT = __dirname
const STATE_FILE = path.resolve(ROOT, process.env.MANAGER_FILE || 'manager.json')
const BOTS_DIR = path.resolve(ROOT, process.env.MANAGER_BOTS_DIR || 'bots')
const BOT_SCRIPT = process.env.MANAGER_BOT_SCRIPT || path.join(ROOT, 'bot.js')
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))
const PREFIX = config.commandPrefix || '!'
const LEGACY_DIR = path.resolve(process.env.MANAGER_LEGACY_DIR || ROOT) // where the single bot kept its files

// names a bot can't have: they'd clash with commands ("!follow" must not mean a bot called follow)
const RESERVED = new Set(('all 모두 bots 봇 use web 웹 webpass tunnel discord worlds connect disconnect help 상태 내리기 add air autoeat chat 채팅 ' +
  'biome block boat del delplace drop eat explore find follow go goto health inv leave list mobs move none off on place places players ' +
  'pos range remind reminders remove rename ride route save sleep status stay stop take time timeout tp unstay wake weather where world say ' +
  'chest 상자 combat armor recover suicide road 도로 지옥도로 portal 지옥문 포탈').split(' '))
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
  if (t.named || t.all || !/^(help|remind|reminders)$/i.test(t.line.split(/\s+/)[0] || '')) return t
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
    out[name] = { x: p.x, y: p.y, z: p.z }
  }
  return out
}

// a world's chests: { name: { x, y, z, dim?, put: [item], take: { item: count } } }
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
    out[name] = { x: Math.floor(c.x), y: Math.floor(c.y), z: Math.floor(c.z), ...(dim ? { dim } : {}), put, take }
  }
  return out
}

function onBotMessage (bot, msg) {
  switch (msg?.t) {
    case 'web': bot.port = Number(msg.port) || null; sendSiblings(); break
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
      break
    }
    case 'chestsSet': {
      const key = String(msg.worldKey || '')
      if (!key) break
      mgr.chests[key] = cleanChests(msg.chests); save()
      for (const b of botList()) if (b !== bot && b.joinedKey === key) b.send({ t: 'chests', worldKey: key, chests: mgr.chests[key] })
      break
    }
    case 'placesSet': {
      const key = String(msg.worldKey || '')
      if (!key) break
      mgr.places[key] = cleanPlaces(msg.places); save()
      for (const b of botList()) if (b !== bot && b.joinedKey === key) b.send({ t: 'places', worldKey: key, places: mgr.places[key] })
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
      return reply(`지금은 외부 접속 주소가 없어요 (터널 ${t?.state === 'starting' ? '켜는 중' : '꺼짐'})`)
    }
    if (['webpass', 'tunnel', 'discord'].includes(cmd)) return reply('이 명령어는 관리자 프로그램을 켠 PC 의 터미널에서만 돼요')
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
function setTunnelWanted (on) { mgr.web = { ...(mgr.web || {}), tunnel: on }; save() }
function startTunnel (by) {
  if (!guard.hasPassword()) throw new Error(`먼저 웹 비밀번호를 정해주세요: 터미널에서 ${PREFIX}webpass <8글자 이상>`)
  tunnel.bin = tunnel.bin || Tunnel.findBin(ROOT, config.cloudflaredPath)
  tunnel.start(); setTunnelWanted(true)
  log('info', `터널 켜기 (${by})`)
  return '터널을 켜는 중이에요. 몇 초 뒤 주소가 나와요 (웹 페이지 / 로그)'
}
const webInfo = req => ({ password: guard.hasPassword(), tunnel: tunnel.info(), tunnelAvailable: !!(tunnel.bin || Tunnel.findBin(ROOT, config.cloudflaredPath)), viaTunnel: WebGuard.viaTunnel(req), managed: true })

function startWeb () {
  const port = process.env.MANAGER_WEB_PORT ? Number(process.env.MANAGER_WEB_PORT) : config.webPort || 8080
  const host = config.webHost || '127.0.0.1'
  guard = new WebGuard({ get: () => mgr.web?.password || null, set: v => { mgr.web = { ...(mgr.web || {}), password: v }; save() } }, log)
  let toldUrl = null
  tunnel = new Tunnel({
    port,
    bin: Tunnel.findBin(ROOT, config.cloudflaredPath),
    log,
    onChange: info => {
      if (info.state !== 'on' || !info.url || info.url === toldUrl) return
      toldUrl = info.url
      discord.send(`🌐 웹 페이지 주소${mgr.web?.tunnelToken ? '' : '가 바뀌었어요'}: ${info.url} (비밀번호로 로그인)`)
    },
    named: () => (mgr.web?.tunnelToken ? { token: mgr.web.tunnelToken, url: mgr.web.tunnelUrl } : null)
  })
  if (mgr.web?.tunnel && guard.hasPassword()) { try { tunnel.start() } catch (err) { log('warn', `터널을 못 켰어요: ${err.message}`) } }
  const page = () => fs.readFileSync(path.join(ROOT, 'status.html'))

  const handler = (req, res) => {
    res.setHeader('x-frame-options', 'DENY')
    res.setHeader('referrer-policy', 'no-referrer')
    const sendJson = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)) }
    // JSON only: browsers must preflight a cross-site JSON POST, which this server never approves
    const readJson = handle => {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(415, { error: 'JSON 으로 보내주세요' })
      let body = ''
      req.on('data', c => { body += c; if (body.length > 20000) req.destroy() })
      req.on('end', () => { try { sendJson(200, handle(JSON.parse(body || '{}'))) } catch (err) { sendJson(400, { error: err.message }) } })
    }
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/api/login' && req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(415, { error: 'JSON 으로 보내주세요' })
      if (!guard.hasPassword()) return sendJson(400, { error: '비밀번호가 정해지지 않았어요' })
      let body = ''
      req.on('data', c => { body += c; if (body.length > 2000) req.destroy() })
      req.on('end', () => {
        let pw = ''
        try { pw = JSON.parse(body).password } catch {}
        const r = guard.login(req, pw)
        if (r.ok) sendJson(200, { ok: true }, { 'set-cookie': r.cookie }); else sendJson(r.retryAfterSec ? 429 : 401, { error: r.error })
      })
      return
    }
    if (!guard.allowed(req)) {
      if (!guard.hasPassword()) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('비밀번호가 정해지지 않아서 외부에서는 열 수 없어요') }
      if (url.pathname.startsWith('/api/') || /^\/b\/[^/]+\/api\//.test(url.pathname)) return sendJson(401, { error: '로그인이 필요해요', login: true })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(LOGIN_PAGE)
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') { guard.logout(req); return sendJson(200, { ok: true }, { 'set-cookie': 'botsid=; Path=/; Max-Age=0' }) }
    if (url.pathname === '/api/tunnel' && req.method === 'POST') {
      return readJson(b => {
        if (b.on) return { ok: true, message: startTunnel('웹') }
        tunnel.stop(); setTunnelWanted(false)
        return { ok: true, message: '터널을 껐어요' + (WebGuard.viaTunnel(req) ? ' (이 페이지도 곧 끊겨요)' : '') }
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
      return sendJson(200, { bots: botList().map(b => b.info()), web: webInfo(req), discord: discord.info() })
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const first = botList()[0]
      if (first) { res.writeHead(302, { location: `/b/${encodeURIComponent(first.alias)}/` }); return res.end() }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page()) // no bots yet: the page offers "봇 추가"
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
      if (rest === '/' || rest === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page()) }
      if (rest.startsWith('/mc/')) { WebAssets.serveAsset(rest.slice(3), res); return } // (the game's textures: no need to ask the bot)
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
    for (const h of ['content-type', 'content-length']) if (req.headers[h]) headers[h] = req.headers[h]
    const isStatus = target.startsWith('/api/status')
    const preq = http.request({ host: '127.0.0.1', port: bot.port, path: target, method: req.method, headers }, pres => {
      if (!isStatus || pres.statusCode !== 200) {
        res.writeHead(pres.statusCode, { 'content-type': pres.headers['content-type'] || 'application/json; charset=utf-8', 'cache-control': 'no-store' })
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
        case 'webpass':
          if (/^(off|끔)$/i.test(arg)) { if (tunnel.want) tunnel.stop(); guard.setPassword(null); return reply('웹 비밀번호를 지웠어요 (이 PC에서만 열려요, 터널도 껐어요)') }
          if (!arg) return reply(`웹 비밀번호: ${guard.hasPassword() ? '설정됨' : '없음'} (${PREFIX}webpass <8글자 이상> / ${PREFIX}webpass off)`)
          guard.setPassword(arg); return reply('웹 비밀번호를 바꿨어요. 로그인한 사람은 모두 다시 로그인해야 해요')
        case 'tunnel': {
          const [sub, ...rest] = args
          if (/^token$/i.test(sub || '')) {
            if (/^(off|끔)$/i.test(rest[0] || '')) { mgr.web = { ...mgr.web, tunnelToken: undefined, tunnelUrl: undefined }; save(); return reply('고정 터널 설정을 지웠어요 (다음부터 임시 주소)') }
            if (!rest[0] || rest[0].length < 50) return reply(`사용법: ${PREFIX}tunnel token <Cloudflare 터널 토큰> [https://내주소]`)
            mgr.web = { ...mgr.web, tunnelToken: rest[0], tunnelUrl: rest[1] || undefined }; save()
            return reply(`고정 터널 토큰을 저장했어요. ${PREFIX}tunnel off 후 on 하면 적용돼요`)
          }
          if (/^(on|켬|켜)$/i.test(arg)) return reply(startTunnel('터미널'))
          if (/^(off|끔|꺼)$/i.test(arg)) { tunnel.stop(); setTunnelWanted(false); return reply('터널을 껐어요') }
          const t = tunnel.info()
          return reply(`터널: ${t.state === 'on' ? '켜짐 ' + t.url : t.state === 'starting' ? '켜는 중' : '꺼짐'}${t.error ? ' (' + t.error + ')' : ''} (${PREFIX}tunnel on/off)`)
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
  if (tunnel) tunnel.stop()
  discord.stop()
  setTimeout(() => process.exit(0), 1500).unref()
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
if (process.env.MANAGER_TEST) global.__manager = { mgr, bots, botList, terminalLine, onDiscordMessage, discord, addBot, removeBot, renameBot, webPort: () => webPort, guard }
