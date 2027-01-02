// Minecraft Bedrock bot that joins a friend's Xbox-invite world (NetherNet).
// Features: auto reconnect, chat/terminal commands, follow/goto/tp, places, stay, alerts, reminders, web status page.
const fs = require('fs')
const http = require('http')
const readline = require('readline')
const { randomUUID } = require('crypto')
const path = require('path')
// Bedrock 1.26.70 support until the libraries ship it — must load before bedrock-protocol / minecraft-data
const proto12670 = require('./proto-1.26.70')
const bedrock = require('bedrock-protocol')
const { Authflow, Titles } = require('prismarine-auth')
const bedrockAuth = require('bedrock-protocol/src/client/auth')
const { title: xboxTitle } = require('bedrock-protocol/src/client/xboxSession')
const { XboxClient } = require('prismarine-xbox-services')
const { World, isAirLike } = require('./world')
const zlib = require('zlib')
const { voxelSections, beacons, stateName } = require('./voxels') // (the web page's 3D view)
const RoadMap = require('./worldmap') // (the nether road's blocks: a setting; the page's live map shows the road too)
const { ROAD_Y } = RoadMap
const { Brain, Tracked, Job, Phases } = require('./brain')
const { Pathfinder } = require('./pathfinder')
const { WebGuard, Tunnel, STATE_KO, sendJson: sendJsonTo, readJson, guardRequest, webSetup } = require('./webguard')
const Skin = require('./skin')
const BdsSignal = require('./bdssignal')
BdsSignal.install()
const { CONFIG_KEYS, cleanConfig } = require('./configkeys')
const WebAssets = require('./webassets')
const { XboxAccount } = require('./xboxaccount')
const { DiscordLink, escapeMd, discordSettingsCommand } = require('./discordlink')

// Newer hosts (seen on 1.26.65) advertise a PmsgId next to the NetherNetId and only answer on the
// JSON-RPC signalling service, addressed by that PmsgId. The legacy path answers "Player not found".
// Wrap the library's friend-world lookup so it switches to PmsgId + JSON-RPC when one is present.
const originalWorldAuth = bedrockAuth.worldAuthenticate
bedrockAuth.worldAuthenticate = async (client, options) => {
  await originalWorldAuth(client, options)
  const conns = client.nethernet?.session?.current?.properties?.custom?.SupportedConnections || []
  const pmsg = conns.find(c => c.PmsgId)?.PmsgId
  if (pmsg && config.usePmsgId !== false) {
    options.nethernet.networkId = pmsg
    options.nethernet._signallingProtocol = 'jsonrpc'
    log('info', `새 시그널링(JSON-RPC) 방식으로 연결합니다 (PmsgId ${pmsg})`)
  }

  // After we join the Xbox session, the host writes a per-player nonce to
  // properties.custom.nonces[<our xuid>]. It must be sent as ClientData.Nonce in the login,
  // otherwise the host kicks us with "nonce_missing". skinData is merged into ClientData.
  const sessionName = client.nethernet?.session?.current?.sessionRef?.name || client.nethernet?.session?.name
  const nonce = await waitForNonce(options.authflow, sessionName, client)
  if (nonce) {
    options.skinData = { ...(options.skinData || {}), Nonce: nonce }
    log('info', '호스트가 발급한 접속 nonce 를 받았어요')
  } else {
    log('warn', '호스트 nonce 를 받지 못했어요. 그대로 접속을 시도합니다 (nonce_missing 으로 킥될 수 있어요)')
  }
}

async function waitForNonce (authflow, sessionName, client, timeoutMs = 15000) {
  const xbox = new XboxClient(authflow, xboxTitle)
  const me = await xbox.getProfile('me')
  if (!sessionName) {
    const [h] = (await xbox.getActivityHandles(me.xuid)).filter(h => h.customProperties?.SupportedConnections)
    sessionName = h?.sessionRef?.name
  }
  if (!sessionName) return null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !client._closed) {
    const s = await xbox.getSession(sessionName).catch(() => null)
    const nonce = s?.properties?.custom?.nonces?.[me.xuid]
    if (nonce) return nonce
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return null
}

// The NetherNet client broadcasts a LAN discovery request every 2 s for its whole life, even when it connects through
// online/HTTP signalling and never uses LAN. A BDS 1.26.71 with a nethernet-id set crashed on them (its "NetherNet LAN"
// thread, live 2026-12-24). The bot never joins by LAN discovery, so it sends none.
require('nethernet').Client.prototype.sendDiscoveryRequest = function () {}

const ROOT = __dirname
// Several bots (manager.js): each bot runs as its own process with its own folder (BOT_HOME = bots/<name>/) for
// data.json, logs/ and auth-cache/, plus an optional config.json there that overrides the shared one.
// The manager owns the web page, the tunnel and Discord, and talks to the bot over IPC (see "managed mode" below).
const HOME = process.env.BOT_HOME ? path.resolve(process.env.BOT_HOME) : ROOT
const MANAGED = !!(process.env.BOT_MANAGED && process.send)
const ALIAS = process.env.BOT_ALIAS || ''
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))
const OWN_CONFIG = path.join(HOME, 'config.json') // (this bot's own values over the shared ones; managed bots only)
const readOwnConfig = () => { if (HOME === ROOT) return {}; try { return JSON.parse(fs.readFileSync(OWN_CONFIG, 'utf8')) } catch { return {} } }
Object.assign(config, readOwnConfig())
if (MANAGED) config.terminalInput = false // the manager's terminal forwards lines ("!이름 명령")
// the shared config.json changed (the map tab) or this bot's own: read both again — most settings apply at once (the
// ones read at start, like the web port or the account, need a restart and aren't offered)
function reloadConfig () {
  let root = {}; try { root = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) } catch { return }
  Object.assign(config, root, readOwnConfig())
  if (MANAGED) config.terminalInput = false
}
// the keys a bot may keep its own value of (the same list the manager offers for the shared file: configkeys.js)
function setOwnConfig (own) {
  if (HOME === ROOT) throw new Error('봇 하나만 쓸 때는 config.json 을 직접 고쳐요')
  const out = cleanConfig(own)
  const keep = Object.fromEntries(Object.entries(readOwnConfig()).filter(([k]) => !CONFIG_KEYS[k])) // (other keys in the file stay)
  const all = { ...keep, ...out }
  if (Object.keys(all).length) fs.writeFileSync(OWN_CONFIG, JSON.stringify(all, null, 2) + '\n'); else { try { fs.unlinkSync(OWN_CONFIG) } catch {} }
  reloadConfig()
  return out
}
const PREFIX = config.commandPrefix || '!'
const LOG_DIR = path.join(HOME, 'logs')
const PROFILES = path.resolve(HOME, config.authCacheDir || 'auth-cache') // Microsoft login tokens are cached here
fs.mkdirSync(LOG_DIR, { recursive: true })

// ---------- logging ----------
const recentLog = [] // last lines, shown on the web status page
let logsPrunedDay = null // (pruneLogs, below)
function log (kind, msg) {
  const now = new Date()
  const line = `[${now.toLocaleString('ko-KR')}] [${kind}] ${msg}`
  console.log(ALIAS ? `[${ALIAS}] ${line}` : line)
  recentLog.push({ at: now.getTime(), kind, msg })
  if (recentLog.length > 200) recentLog.shift()
  const day = now.toISOString().slice(0, 10)
  if (day !== logsPrunedDay) pruneLogs(day)
  try { fs.appendFileSync(path.join(LOG_DIR, `${day}.log`), line + '\n') } catch {}
}
// logs/<date>.log older than config.logKeepDays days are deleted, once a day (default 14; 0 = keep them all).
// A bot digging a nether road writes ~16 MB a day.
function pruneLogs (today) {
  logsPrunedDay = today
  const days = config.logKeepDays ?? 14
  if (!(days > 0)) return
  const cutoff = new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10)
  try {
    for (const f of fs.readdirSync(LOG_DIR)) if (/^\d{4}-\d{2}-\d{2}\.log$/.test(f) && f.slice(0, 10) < cutoff) fs.unlinkSync(path.join(LOG_DIR, f))
  } catch {}
}

// ---------- session picking ----------
function describeSession (s) {
  const c = s.customProperties || {}
  return `${c.hostName || '?'} / 월드: ${c.worldName || '?'} / 버전: ${c.version || '?'} / 인원: ${c.MemberCount ?? '?'}/${c.MaxMemberCount ?? '?'}`
}

function pickSession (sessions) {
  log('info', `참가 가능한 친구 월드 ${sessions.length}개:`)
  sessions.forEach((s, i) => log('info', `  [${i}] ${describeSession(s)}`))
  shared.worlds = { at: Date.now(), list: sessions.map(worldInfo) }
  const wantName = targetHost()
  const want = wantName.toLowerCase()
  let chosen
  if (want) {
    chosen = sessions.find(s => (s.customProperties?.hostName || '').toLowerCase() === want)
    if (!chosen) throw Error(`'${wantName}' 님의 월드가 지금 열려 있지 않아요. 위 목록에서 고르거나 (웹 / ${PREFIX}connect), 친구가 월드를 열 때까지 기다려요.`)
  } else {
    chosen = sessions[0]
    log('warn', '접속할 친구를 정하지 않아서 첫 번째 월드를 선택합니다 (웹이나 터미널 !connect 로 고를 수 있어요).')
  }
  log('info', `접속할 월드: ${describeSession(chosen)}`)
  return chosen
}

const worldInfo = s => {
  const c = s.customProperties || {}
  return { host: c.hostName || '?', world: c.worldName || '?', version: c.version || '?', members: c.MemberCount ?? null, max: c.MaxMemberCount ?? null }
}
const targetHost = () => (data.target ?? config.friendGamertag ?? '') || ''

// ---------- math helpers ----------
const dist2d = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
const dist3d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const yawTo = (from, to) => -Math.atan2(to.x - from.x, to.z - from.z) * 180 / Math.PI
const pitchTo = (from, to) => -Math.atan2(to.y - from.y, dist2d(from, to)) * 180 / Math.PI
const fmt = p => `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}`
const shortName = s => String(s || '').replace(/^minecraft:/, '')
// game ticks -> "19:00" (tick 0 = 06:00) and day number
const timeOfDay = t => ((Number(t) % 24000) + 24000) % 24000
const gameClock = t => {
  const d = timeOfDay(t)
  return `${String(Math.floor((d / 1000 + 6) % 24)).padStart(2, '0')}:${String(Math.floor((d % 1000) * 60 / 1000)).padStart(2, '0')}`
}
const gameDay = t => Math.floor(Number(t) / 24000) + 1
const isNight = t => { const d = timeOfDay(t); return d >= 13000 && d < 23000 }

// ---------- saved data (bookmarks, stay spot, reminders) ----------
const DATA_FILE = path.join(HOME, 'data.json')
let data = { bookmarks: {}, stays: {}, reminders: [] }
try { data = { ...data, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) } } catch {}
if (!data.stays || typeof data.stays !== 'object') data.stays = {}
// the spot to keep (!stay) in the world we're in: one per world (data.stays[worldKey] = { x, y, z, dim }), so a bot
// moved to another world doesn't head for the old world's spot (live 2026-12-10: walked 500 blocks in the test world).
// An old single data.stay (from before) becomes the spot of the first world joined (joinedWorld).
const stayKey = () => shared.worldKey || '?' // ('?': not in a world yet — offline tests)
const stayHere = () => data.stays[stayKey()] || null
function saveData () {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)) } catch (err) { log('error', `data.json 저장 실패: ${err.message}`) }
  shareLearned()
}
// how this server wants things done (found out by trying): shared with the other bots through the manager, so a new
// bot doesn't have to find it all out again (asked for 2026-12-17)
var LEARNED_KEYS = ['digMethod', 'eatMethod', 'invSlotStyle', 'dropMethod', 'boatPlaceMethod', 'boatSteer', 'tradeBadVer', 'tradeBadMethods', 'tradeSending']
var learnedSent = null
function shareLearned (first) {
  if (!MANAGED || (learnedSent === null && !first)) return // (before the first exchange with the manager: nothing yet)
  const now = Object.fromEntries(LEARNED_KEYS.map(k => [k, data[k] === undefined ? null : data[k]]))
  const was = learnedSent || {}
  const changed = Object.fromEntries(LEARNED_KEYS.filter(k => JSON.stringify(now[k]) !== JSON.stringify(was[k])).map(k => [k, now[k]]))
  learnedSent = now
  if (first) return ipcSend({ t: 'learned', first: true, values: Object.fromEntries(Object.entries(now).filter(([, v]) => v !== null)) })
  if (Object.keys(changed).length) ipcSend({ t: 'learned', values: changed })
}
function takeLearned (values) {
  let any = false
  for (const k of LEARNED_KEYS) {
    if (!(k in (values || {}))) continue
    const v = values[k]
    if (JSON.stringify(v ?? null) === JSON.stringify(data[k] ?? null)) continue
    if (v === null || v === undefined) delete data[k]; else data[k] = v
    any = true
  }
  learnedSent = Object.fromEntries(LEARNED_KEYS.map(k => [k, data[k] === undefined ? null : data[k]])) // (not sent back)
  if (any) { try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)) } catch {} }
}

// ---------- mob alert settings (editable by chat, terminal and web page; stored in data.json) ----------
// [entity id without "minecraft:", Korean name, hostile by default?]
const MOB_CATALOG = [
  ['zombie', '좀비', true], ['zombie_villager_v2', '좀비 주민', true], ['husk', '허스크', true], ['drowned', '드라운드', true],
  ['skeleton', '스켈레톤', true], ['stray', '스트레이', true], ['bogged', '보그드', true], ['parched', '파치드', true],
  ['wither_skeleton', '위더 스켈레톤', true], ['creeper', '크리퍼', true], ['spider', '거미', true], ['cave_spider', '동굴 거미', true],
  ['witch', '마녀', true], ['slime', '슬라임', true], ['magma_cube', '마그마 큐브', true], ['phantom', '팬텀', true],
  ['blaze', '블레이즈', true], ['ghast', '가스트', true], ['guardian', '가디언', true], ['elder_guardian', '엘더 가디언', true],
  ['shulker', '셜커', true], ['silverfish', '좀벌레', true], ['endermite', '엔더마이트', true], ['vex', '벡스', true],
  ['vindicator', '변명자', true], ['evocation_illager', '소환사', true], ['pillager', '약탈자', true], ['ravager', '파괴수', true],
  ['hoglin', '호글린', true], ['zoglin', '조글린', true], ['piglin_brute', '난폭한 피글린', true], ['breeze', '브리즈', true],
  ['creaking', '삐걱이', true], ['warden', '워든', true], ['zombie_nautilus', '좀비 앵무조개', true], ['wither', '위더', true],
  ['ender_dragon', '엔더 드래곤', true],
  ['piglin', '피글린', true], // (attacks whoever wears no gold: we never do. Live, 2027-01-02: 9 deaths to their crossbows without a hit back)
  // neutral: only attack when provoked, off by default
  ['enderman', '엔더맨', false], ['zombie_pigman', '좀비화 피글린', false],
  ['wolf', '늑대', false], ['polar_bear', '북극곰', false], ['bee', '벌', false], ['llama', '라마', false],
  ['iron_golem', '철 골렘', false], ['panda', '판다', false], ['dolphin', '돌고래', false], ['goat', '염소', false]
]
const MOB_KO = new Map(MOB_CATALOG.map(([id, ko]) => [id, ko]))
const HOSTILE_IDS = MOB_CATALOG.filter(m => m[2]).map(m => m[0])
// entities that aren't creatures (left off the web map's mob markers)
const NOT_A_MOB = /arrow|trident|snowball|egg$|fireball|xp_orb|experience|potion|pearl|firework|wind_charge|^item|tnt|falling_block|boat|minecart|armor_stand|painting|lightning|area_effect|fishing_hook|leash_knot|shulker_bullet|dragon_fireball|eye_of_ender/
const HORSE_TYPES = /^(horse|donkey|mule|skeleton_horse|zombie_horse)$/ // (they have a jump strength; the map shows their numbers)
// animals and other mobs not in the alert list (for logs and chat)
const OTHER_MOB_KO = { cow: '소', pig: '돼지', sheep: '양', chicken: '닭', rabbit: '토끼', mooshroom: '무시룸', horse: '말', donkey: '당나귀', mule: '노새',
  camel: '낙타', strider: '스트라이더', villager_v2: '주민', villager: '주민', cat: '고양이', parrot: '앵무새', fox: '여우', squid: '오징어', glow_squid: '발광 오징어',
  cod: '대구', salmon: '연어', tropicalfish: '열대어', pufferfish: '복어', turtle: '거북', axolotl: '아홀로틀', frog: '개구리', armadillo: '아르마딜로', sniffer: '스니퍼' }
const mobLabel = id => MOB_KO.get(id) || OTHER_MOB_KO[id] || id
// kinds of one mob (the web map's icon and name): what the server sends → [key, Korean word in front of the name].
// Sources: live (2026-12-18, 2025 Survival: pig/cow/chicken climate, cat 0–10, wolf, horse, llama, fox, mooshroom,
// panda) and Mojang's bedrock-samples behavior_pack/entities/*.json for the numbers (wolf, horse markings,
// parrot, rabbit, axolotl, frog, goat, villager, sheep wool = dye order, zombie nautilus) — see docs/mob-variants.md
const CLIMATE = { temperate: '온대', warm: '열대', cold: '한대' }
const VARIANT_OF = {
  cat: ['white', 'tuxedo', 'red', 'siamese', 'british', 'calico', 'persian', 'ragdoll', 'tabby', 'black', 'jellie'],
  wolf: ['pale', 'ashen', 'black', 'chestnut', 'rusty', 'snowy', 'spotted', 'striped', 'woods'],
  horse: ['white', 'creamy', 'chestnut', 'brown', 'black', 'gray', 'darkbrown'],
  llama: ['creamy', 'white', 'brown', 'gray'], trader_llama: ['creamy', 'white', 'brown', 'gray'],
  fox: ['red', 'arctic'], mooshroom: ['red', 'brown'],
  panda: ['normal', 'lazy', 'worried', 'playful', 'brown', 'weak', 'aggressive'],
  parrot: ['red', 'blue', 'green', 'cyan', 'silver'],
  rabbit: ['brown', 'white', 'black', 'splotched', 'desert', 'salt'],
  axolotl: ['lucy', 'cyan', 'gold', 'wild', 'blue'],
  frog: ['temperate', 'cold', 'warm'], goat: ['normal', 'screaming'],
  villager_v2: ['unskilled', 'farmer', 'fisherman', 'shepherd', 'fletcher', 'librarian', 'cartographer', 'cleric', 'armorer', 'weaponsmith', 'toolsmith', 'butcher', 'leatherworker', 'mason', 'nitwit']
}
const VARIANT_KO = {
  cat: { white: '흰', tuxedo: '턱시도', red: '주황', siamese: '샴', british: '브리티시 쇼트헤어', calico: '삼색', persian: '페르시안', ragdoll: '랙돌', tabby: '얼룩', black: '검은', jellie: '젤리' },
  wolf: { pale: '창백한', ashen: '잿빛', black: '검은', chestnut: '밤색', rusty: '적갈색', snowy: '눈', spotted: '점박이', striped: '줄무늬', woods: '숲' },
  horse: { white: '흰', creamy: '크림색', chestnut: '밤색', brown: '갈색', black: '검은', gray: '회색', darkbrown: '진갈색' },
  llama: { creamy: '크림색', white: '흰', brown: '갈색', gray: '회색' },
  fox: { red: '', arctic: '흰' }, mooshroom: { red: '빨간', brown: '갈색' },
  panda: { normal: '', lazy: '게으른', worried: '걱정 많은', playful: '장난꾸러기', brown: '갈색', weak: '약한', aggressive: '공격적인' },
  parrot: { red: '빨간', blue: '파란', green: '초록', cyan: '하늘색', silver: '회색' },
  rabbit: { brown: '갈색', white: '흰', black: '검은', splotched: '흰 얼룩', desert: '금색', salt: '소금후추' },
  axolotl: { lucy: '분홍', cyan: '청록', gold: '금색', wild: '야생', blue: '파란' },
  goat: { normal: '', screaming: '울부짖는' },
  frog: CLIMATE, pig: CLIMATE, cow: CLIMATE, chicken: CLIMATE,
  villager_v2: { unskilled: '직업 없는', farmer: '농부', fisherman: '어부', shepherd: '양치기', fletcher: '화살 제조인', librarian: '사서', cartographer: '지도 제작자', cleric: '성직자', armorer: '갑옷 제조인', weaponsmith: '무기 대장장이', toolsmith: '도구 대장장이', butcher: '도살업자', leatherworker: '가죽 세공인', mason: '석공', nitwit: '멍청이' },
  zombie_nautilus: { default: '', coral: '산호' }
}
VARIANT_KO.trader_llama = VARIANT_KO.llama
const HORSE_MARKS = ['', '흰 발', '흰 얼룩', '흰 점', '검은 점']
// a villager's clothes (mark_variant, Mojang villager_v2.json): the map puts a small badge for it on the face
const VILLAGER_BIOMES = ['plains', 'desert', 'jungle', 'savanna', 'snow', 'swamp', 'taiga']
const VILLAGER_BIOME_KO = { plains: '평원', desert: '사막', jungle: '정글', savanna: '사바나', snow: '눈', swamp: '늪', taiga: '타이가' }
const WOOL = ['흰', '주황', '자홍', '하늘색', '노란', '연두', '분홍', '회색', '회백색', '청록', '보라', '파란', '갈색', '초록', '빨간', '검은']
// a mob's kind: { key, ko } (key: for the web map's picture; ko: its whole name) or null when it has no kinds / not known yet
function mobVariant (mob) {
  const t = shortName(mob.type); const base = mobLabel(t)
  let key = null
  if (mob.props?.climate_variant && CLIMATE[mob.props.climate_variant]) key = mob.props.climate_variant // pig, cow, chicken
  else if (t === 'zombie_nautilus' && mob.props?.variant) key = String(mob.props.variant)
  else if (VARIANT_OF[t] && Number.isInteger(mob.variant)) key = VARIANT_OF[t][mob.variant] || null
  let word = key != null ? VARIANT_KO[t]?.[key] : null
  if (t === 'sheep' && Number.isInteger(mob.color)) { key = String(mob.color); word = WOOL[mob.color] }
  const biome = t === 'villager_v2' ? VILLAGER_BIOMES[mob.markVariant] || null : null
  if ((key == null || word == null) && !biome) return null
  let ko = word ? `${word} ${base}` : base
  if (biome) ko = `${VILLAGER_BIOME_KO[biome]} ${ko}` // ("사막 사서 주민")
  if (t === 'horse' && HORSE_MARKS[mob.markVariant]) ko += ` (${HORSE_MARKS[mob.markVariant]})`
  return { key: word == null ? null : key, ko, ...(biome ? { biome } : {}) }
}
// accepts "크리퍼", "creeper", "minecraft:creeper", "좀비 주민"
function resolveMob (text) {
  const t = String(text || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, ' ')
  if (!t) return null
  const hit = MOB_CATALOG.find(([id, ko]) => id === t || ko === t || ko.replace(/ /g, '') === t.replace(/ /g, ''))
  if (hit) return hit[0]
  return /^[a-z0-9_]+$/.test(t) ? t : null // unknown but valid-looking entity id (e.g. a new mob)
}

// "모을 몹 알림" (mobwatch.js): mobs someone collects; the list is the manager's when managed (one list for all bots)
const MobWatch = require('./mobwatch')
const SpawnCap = require('./spawncap')
const WATCH_CATALOG = [...MOB_CATALOG.map(([id, ko]) => ({ id, ko })), ...Object.entries(OTHER_MOB_KO).map(([id, ko]) => ({ id, ko }))]
// (the web page's suggestions: every kind's name, "사서 주민", "사막 주민", "검은 양"...)
const WATCH_SUGGEST = [...new Set([...WATCH_CATALOG.map(c => c.ko),
  ...Object.entries(VARIANT_KO).flatMap(([t, m]) => Object.values(m).filter(Boolean).map(w => `${w} ${mobLabel(t)}`)),
  ...Object.values(VILLAGER_BIOME_KO).map(b => `${b} 주민`), ...WOOL.map(w => `${w} 양`)])]
if (!data.mobWatch || typeof data.mobWatch !== 'object') data.mobWatch = { list: [], seen: {} }
if (!data.mobWatch.seen || typeof data.mobWatch.seen !== 'object') data.mobWatch.seen = {}
let watchList = []
if (!MANAGED) { try { watchList = MobWatch.cleanList(data.mobWatch.list || []) } catch { watchList = [] } }
const watchSent = new Set() // "<term>|<mob uid>" handed on this run (managed: the manager knows which were told before)
const watchTrack = new Map() // mob unique id → { key, ko, at, trail: [[x, z]] }: told mobs we keep an eye on until they're gone (trail: where it swam, for the map)
let watchGoneMarks = [] // the map's "last seen" marks of told mobs that went out of sight (mobwatch.js keepGone; an hour)
function watchCmd (args, reply) {
  const r = MobWatch.watchCommand(args, watchList, WATCH_CATALOG, PREFIX)
  if (r.list || r.reset) setWatch(r.list || watchList, !!r.reset, '명령어')
  reply(r.msg)
}
// the nether road's blocks on the map (worldmap.js; asked for 2026-12-19): the manager's list when managed (one for
// all bots, it sends it), else our own in data.json
if (!MANAGED && Array.isArray(data.roadBlocks)) { try { RoadMap.setRoadBlocks(data.roadBlocks) } catch {} }
function roadBlocksCmd (args, reply) {
  const r = RoadMap.roadBlocksCommand(args, RoadMap.roadBlocks(), PREFIX)
  if (r.list) {
    if (MANAGED) ipcSend({ t: 'roadBlocksSet', list: r.list })
    else { RoadMap.setRoadBlocks(r.list); data.roadBlocks = r.list; saveData() }
    log('info', `지옥 도로 블록 (명령어): ${r.list.join(', ')}`)
  }
  reply(r.msg)
}
function setWatch (list, reset, by) {
  watchList = list
  if (reset) watchSent.clear()
  if (MANAGED) ipcSend({ t: 'mobWatchSet', list, reset })
  else { data.mobWatch.list = list; if (reset) data.mobWatch.seen = {}; saveData() }
  log('info', `모을 몹 알림 (${by}): ${MobWatch.listText(list)}${reset ? ' (이미 알린 몹도 다시 알리기)' : ''}`)
}

const RADIUS_MIN = 1
const RADIUS_MAX = 64
if (!data.settings) data.settings = {}
if (!Array.isArray(data.settings.alertMobs)) data.settings.alertMobs = [...HOSTILE_IDS]
if (!Number.isFinite(data.settings.alertRadius)) data.settings.alertRadius = config.alertRadius || 8
if (typeof data.settings.weatherAlerts !== 'object' || !data.settings.weatherAlerts) data.settings.weatherAlerts = { thunder: true, rain: false }
if (typeof data.settings.autoEat !== 'object' || !data.settings.autoEat) data.settings.autoEat = { enabled: true, below: 14 }
if (typeof data.settings.combat !== 'object' || !data.settings.combat) data.settings.combat = { enabled: false, hunt: true }
if (!Number.isFinite(data.settings.combat.huntBelow)) data.settings.combat.huntBelow = 8
if (!['melee', 'ranged'].includes(data.settings.combat.style)) data.settings.combat.style = 'melee' // preferred fighting style
if (!Number.isFinite(data.settings.combat.range)) data.settings.combat.range = 4 // only mobs this close are dealt with (asked for: never gone after)
if (!Number.isFinite(data.settings.combat.huntRadius)) data.settings.combat.huntRadius = 32 // !hunt: round the spot it was given
delete data.settings.combat.witherTactic; delete data.settings.combat.witherOpen // (how to fight a wither, until 2026-12-28: always in the open now)
if (!Array.isArray(data.settings.combat.witherChests)) data.settings.combat.witherChests = data.settings.combat.witherChest ? [data.settings.combat.witherChest] : [] // (one name until 2026-12-28; the world's since 2026-12-30: moveOldJobChests)
delete data.settings.combat.witherChest
if (data.settings.combat.shieldHit === undefined) data.settings.combat.shieldHit = true // keep the shield up while hitting (live: 3 hits instead of 5 against 12 mobs, the hits still land)
if (data.settings.combat.shield === undefined) data.settings.combat.shield = true // hold a shield in the left hand and block // hunt animals only with this much food or less
// going back for our things after dying: on/off and which items count as worth it (parts of item ids; '인챈트' = anything enchanted)
const RECOVER_DEFAULT = ['diamond', 'netherite', 'emerald', 'elytra', 'totem_of_undying', 'enchanted_golden_apple', 'shulker_box', 'trident', 'nether_star', 'heart_of_the_sea', 'beacon', '인챈트']
if (typeof data.settings.recover !== 'object' || !data.settings.recover) data.settings.recover = { enabled: true, items: [...RECOVER_DEFAULT] }
// whole groups the recover list can name (parts of item ids), shown first in the web picker
const RECOVER_GROUPS = [{ id: 'diamond', ko: '다이아몬드로 된 모든 것' }, { id: 'netherite', ko: '네더라이트로 된 모든 것' }, { id: 'iron', ko: '철로 된 모든 것' }, { id: 'gold', ko: '금으로 된 모든 것' }, { id: 'emerald', ko: '에메랄드로 된 모든 것' }, { id: 'shulker_box', ko: '모든 셜커 상자' }, { id: '인챈트', ko: '인챈트된 모든 것' }]
const RECOVER_ALIAS = { 다이아: 'diamond', 다이아몬드: 'diamond', 네더라이트: 'netherite', 에메랄드: 'emerald', 겉날개: 'elytra', 엘리트라: 'elytra',
  토템: 'totem_of_undying', 불사의토템: 'totem_of_undying', 셜커: 'shulker_box', 셜커상자: 'shulker_box', 삼지창: 'trident', 금: 'gold', 철: 'iron',
  황금사과: 'golden_apple', 마법황금사과: 'enchanted_golden_apple', 인챈트북: 'enchanted_book', 네더별: 'nether_star', 신호기: 'beacon', 바다의심장: 'heart_of_the_sea', 인챈트: '인챈트' }
if (typeof data.settings.biomeAlerts !== 'boolean') data.settings.biomeAlerts = true
// game chat: 'quiet' = only answers to commands, item requests and day/night (everything else goes to Discord); 'all'
if (!['quiet', 'all'].includes(data.settings.chat)) data.settings.chat = 'quiet'
// movement: time limit for !goto/!go (0 = none), sprinting, swimming, keeping away from dangerous mobs
data.settings.move = { timeoutSec: config.gotoTimeoutSec ?? 120, sprint: true, swim: true, avoidMobs: true, boat: true, escape: true, ...(data.settings.move || {}) }
const TIMEOUT_MAX = 3600
data.settings.version = data.settings.version || 1

// Single place that validates and applies a settings change, whoever makes it.
// alerts and game chat can be shared by all the bots (the map tab, through the manager): the ones this bot changed
// itself (data.settingsOwn) stay its own until it goes back to the shared ones
const COMMON_SETTINGS = ['alertMobs', 'alertRadius', 'weatherAlerts', 'biomeAlerts', 'chat']
data.settingsOwn = Array.isArray(data.settingsOwn) ? data.settingsOwn.filter(k => COMMON_SETTINGS.includes(k)) : []
let commonSettings = null
function applyCommon () {
  if (!commonSettings) return
  const take = Object.fromEntries(COMMON_SETTINGS.filter(k => commonSettings[k] !== undefined && !data.settingsOwn.includes(k)).map(k => [k, commonSettings[k]]))
  if (!Object.keys(take).length) return
  const before = JSON.stringify(COMMON_SETTINGS.map(k => data.settings[k]))
  try { updateSettings(take, '공통') } catch (err) { log('warn', `공통 설정을 못 썼어요: ${err.message}`) }
  if (JSON.stringify(COMMON_SETTINGS.map(k => data.settings[k])) === before) data.settings.version-- // (nothing really changed)
}
function useCommonSettings () { data.settingsOwn = []; saveData(); applyCommon() }
function updateSettings ({ alertMobs, alertRadius, weatherAlerts, autoEat, biomeAlerts, move, combat, autoArmor, recover, chat, trade }, by) {
  const s = data.settings
  const commonBefore = Object.fromEntries(COMMON_SETTINGS.map(k => [k, JSON.stringify(s[k])]))
  if (chat !== undefined) {
    if (!['quiet', 'all'].includes(chat)) throw new Error('게임 채팅은 quiet(필요한 것만) 또는 all(전부)이에요')
    s.chat = chat
  }
  if (combat !== undefined) {
    if (combat.enabled !== undefined) s.combat.enabled = !!combat.enabled
    if (combat.hunt !== undefined) s.combat.hunt = !!combat.hunt
    if (combat.style !== undefined) {
      if (!['melee', 'ranged'].includes(combat.style)) throw new Error('전투 스타일은 melee(근접) 또는 ranged(원거리)예요')
      s.combat.style = combat.style
    }
    if (combat.shield !== undefined) s.combat.shield = !!combat.shield
    if (combat.huntBelow !== undefined) {
      const n = Number(combat.huntBelow)
      if (!Number.isFinite(n) || n < 0 || n > 256) throw new Error('사냥 기준 음식 개수는 0~256 이어야 해요')
      s.combat.huntBelow = Math.round(n)
    }
  }
  if (trade !== undefined) { // (the form on the bot's tab; in the game !trade area / times / add)
    const t = {}
    if (trade.area !== undefined && !(t.area = findPlaceName(trade.area))) throw new Error(`'${trade.area}' 장소가 이 월드에 없어요`)
    for (const [k, ko, lo, hi] of [['radius', '반경', 4, 96], ['height', '위아래', 2, 128]]) {
      if (trade[k] === undefined) continue
      const n = Number(trade[k]); if (trade[k] === '' || !Number.isInteger(n) || n < lo || n > hi) throw new Error(`${withEun(ko)} ${lo}~${hi} 사이의 정수로 적어 주세요`)
      t[k] = n
    }
    if (trade.times !== undefined) {
      const L = trade.times
      if (!Array.isArray(L) || !L.length || L.length > 4 || !L.every(x => Number.isInteger(x) && x >= 0 && x < 24000)) throw new Error('거래 시간은 0~23999 사이의 게임 시간으로 4개까지 적어 주세요')
      t.times = [...new Set(L)].sort((x, y) => x - y)
    }
    if (trade.deals !== undefined) t.deals = cleanDeals(trade.deals)
    s.trade = { ...s.trade, ...t }
  }
  if (autoArmor !== undefined) s.autoArmor = !!autoArmor
  if (recover !== undefined) {
    if (recover.enabled !== undefined) s.recover.enabled = !!recover.enabled
    if (recover.items !== undefined) {
      const list = (Array.isArray(recover.items) ? recover.items : String(recover.items).split(','))
        .map(x => String(x).trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_')).filter(Boolean)
      if (list.length > 60) throw new Error('귀한 아이템은 60개까지 적을 수 있어요')
      s.recover.items = [...new Set(list.map(x => RECOVER_ALIAS[x.replace(/_/g, '')] || x))]
    }
  }
  if (alertMobs !== undefined) {
    if (!Array.isArray(alertMobs)) throw new Error('alertMobs 는 목록이어야 해요')
    s.alertMobs = [...new Set(alertMobs.map(resolveMob).filter(Boolean))]
  }
  if (alertRadius !== undefined) {
    const r = Number(alertRadius)
    if (!Number.isFinite(r) || r < RADIUS_MIN || r > RADIUS_MAX) throw new Error(`범위는 ${RADIUS_MIN}~${RADIUS_MAX} 블록이어야 해요`)
    s.alertRadius = Math.round(r)
  }
  if (biomeAlerts !== undefined) s.biomeAlerts = !!biomeAlerts
  if (autoEat !== undefined) {
    if (autoEat.enabled !== undefined) s.autoEat.enabled = !!autoEat.enabled
    if (autoEat.below !== undefined) {
      const b = Number(autoEat.below)
      if (!Number.isFinite(b) || b < 1 || b > 19) throw new Error('자동 먹기 기준은 1~19 사이여야 해요')
      s.autoEat.below = Math.round(b)
    }
  }
  if (weatherAlerts !== undefined) {
    for (const k of ['thunder', 'rain']) if (weatherAlerts[k] !== undefined) s.weatherAlerts[k] = !!weatherAlerts[k]
  }
  if (move !== undefined) {
    if (move.timeoutSec !== undefined) {
      const t = Number(move.timeoutSec)
      if (!Number.isFinite(t) || t < 0 || t > TIMEOUT_MAX || (t > 0 && t < 10)) throw new Error(`이동 제한 시간은 10~${TIMEOUT_MAX}초, 또는 0(제한 없음)이어야 해요`)
      s.move.timeoutSec = Math.round(t)
    }
    for (const k of ['sprint', 'swim', 'avoidMobs', 'boat', 'escape']) if (move[k] !== undefined) s.move[k] = !!move[k]
  }
  s.version++
  if (by !== '공통') for (const k of COMMON_SETTINGS) if (JSON.stringify(s[k]) !== commonBefore[k] && !data.settingsOwn.includes(k)) data.settingsOwn.push(k)
  saveData()
  log('info', `알림 설정 변경 (${by}): 몹 ${s.alertMobs.length}종, 범위 ${s.alertRadius}블록, 뇌우 ${s.weatherAlerts.thunder ? '켬' : '끔'}, 비 ${s.weatherAlerts.rain ? '켬' : '끔'}, 자동 먹기 ${s.autoEat.enabled ? s.autoEat.below + ' 이하' : '끔'}, 전투 ${s.combat?.enabled ? '켬' : '끔'}, 동물 사냥 ${s.combat?.hunt === false ? '끔' : '켬'}, 방어구 자동 ${s.autoArmor === false ? '끔' : '켬'}, 아이템 찾으러 가기 ${s.recover?.enabled === false ? '끔' : '켬'}, 게임 채팅 ${s.chat === 'all' ? '전부' : '필요한 것만'}, ${moveSummary()}`)
}

const fmtTimeout = t => (!t ? '제한 없음' : t % 60 ? `${t}초` : `${t / 60}분`)
const moveSummary = () => { const m = data.settings.move; return `이동 제한 시간 ${fmtTimeout(m.timeoutSec)}, 달리기 ${m.sprint ? '켬' : '끔'}, 수영 ${m.swim ? '켬' : '끔'}, 몹 피하기 ${m.avoidMobs ? '켬' : '끔'}, 보트 ${m.boat ? '켬' : '끔'}, 구덩이 탈출 ${m.escape !== false ? '켬' : '끔'}` }

// ---------- death messages ----------
// The server announces deaths as a translation key + parameters: death.attack.mob [victim, %entity.zombie.name], ...
const killerName = k => { // "%entity.zombie.name" → 좀비, a player name stays as it is
  const m = /^%?entity\.([a-z_0-9]+)\.name$/.exec(String(k || ''))
  return m ? mobLabel(m[1]) : String(k || '')
}
function deathCause (key, killer) {
  // death.attack.<kind>[.player|.item] ; every death.fell.* is a fall
  const kind = /^death\.fell\./.test(key) ? 'fall' : key.replace(/^death\.attack\./, '').split('.')[0]
  const k = killerName(killer)
  const causes = {
    mob: `${k}에게 당했어요`, player: `${k}님에게 당했어요`, arrow: `${k}의 화살에 맞았어요`, trident: `${k}의 삼지창에 맞았어요`,
    explosion: k ? `${k} 폭발에 휘말렸어요` : '폭발에 휘말렸어요', fireball: `${k}의 화염구에 맞았어요`, thorns: `${withEul(k)} 공격하다 가시에 찔렸어요`,
    fall: '높은 곳에서 떨어졌어요', accident: '높은 곳에서 떨어졌어요', outOfWorld: '공허로 떨어졌어요', drown: '물에 빠졌어요',
    lava: '용암에 빠졌어요', inFire: '불길에 휩싸였어요', onFire: '불에 탔어요', starve: '굶주렸어요', cactus: '선인장에 찔렸어요',
    magic: '마법에 당했어요', indirectMagic: `${k}의 마법에 당했어요`, wither: '위더 효과에 당했어요', lightningBolt: '번개에 맞았어요',
    freeze: '얼어붙었어요', anvil: '모루에 맞았어요', fallingBlock: '떨어지는 블록에 맞았어요', inWall: '블록에 끼였어요',
    sweetBerry: '가시덤불에 찔렸어요', flyIntoWall: '벽에 부딪혔어요', fireworks: '폭죽에 맞았어요', sonicBoom: `${k || '워든'}의 음파에 당했어요`,
    stalactite: '종유석에 찔렸어요', stalagmite: '석순에 찔렸어요', magma: '마그마 블록에 데었어요', bullet: `${k}의 탄환에 맞았어요`
  }
  return causes[kind] || '쓰러졌어요'
}
const pick = list => list[Math.floor(Math.random() * list.length)]
const SAD_LINES = [
  n => `아이고, ${n}… 너무 안타까워요`,
  n => `헉, ${n}! 괜찮으세요?`,
  n => `${n}… 정말 아쉽네요`,
  n => `안돼요! ${n}… 마음이 아파요`
]
const CHEER_LINES = [
  '리스폰하고 다시 가봐요, 응원할게요!',
  '괜찮아요, 다음엔 꼭 이길 거예요! 화이팅!',
  '포기하지 마세요! 떨어진 아이템 얼른 챙겨요!',
  '한 번 쓰러져도 다시 일어나면 돼요. 힘내요!',
  '이번엔 운이 없었을 뿐이에요. 다시 가요!'
]
const SELF_LINES = ['으악, 저 쓰러졌어요… 그래도 금방 다시 일어날게요!', '아야… 저도 당했네요. 다시 힘낼게요!']

// ---------- food (auto-eat) ----------
// [item id, Korean name, hunger points, eating ticks]. Order = preference (best first).
const FOODS = [
  ['cooked_beef', '스테이크', 8, 32], ['cooked_porkchop', '익힌 돼지고기', 8, 32], ['golden_carrot', '황금 당근', 6, 32],
  ['cooked_mutton', '익힌 양고기', 6, 32], ['cooked_salmon', '익힌 연어', 6, 32], ['rabbit_stew', '토끼 스튜', 10, 32],
  ['baked_potato', '구운 감자', 5, 32], ['bread', '빵', 5, 32], ['cooked_chicken', '익힌 닭고기', 6, 32],
  ['cooked_rabbit', '익힌 토끼고기', 5, 32], ['beetroot_soup', '비트 수프', 6, 32], ['mushroom_stew', '버섯 스튜', 6, 32],
  ['pumpkin_pie', '호박 파이', 8, 32], ['cooked_cod', '익힌 대구', 5, 32], ['apple', '사과', 4, 32], ['carrot', '당근', 3, 32],
  ['beef', '익히지 않은 소고기', 3, 32], ['porkchop', '익히지 않은 돼지고기', 3, 32], ['mutton', '익히지 않은 양고기', 2, 32],
  ['rabbit', '익히지 않은 토끼고기', 3, 32], ['salmon', '익히지 않은 연어', 2, 32], ['cod', '익히지 않은 대구', 2, 32],
  ['melon_slice', '수박 조각', 2, 32], ['sweet_berries', '달콤한 열매', 2, 32], ['glow_berries', '발광 열매', 2, 32],
  ['cookie', '쿠키', 2, 32], ['potato', '감자', 1, 32], ['beetroot', '비트', 1, 32], ['tropical_fish', '열대어', 1, 32],
  ['dried_kelp', '말린 켈프', 1, 16], ['honey_bottle', '꿀이 담긴 병', 6, 40],
  // off by default: valuable, or bad side effects (hunger/poison/nausea/random teleport)
  ['golden_apple', '황금 사과', 4, 32, true], ['enchanted_golden_apple', '마법이 부여된 황금 사과', 4, 32, true], ['milk_bucket', '우유', 0, 32, true], // (risky: never as plain food — healCheck uses them)
  ['chicken', '익히지 않은 닭고기', 2, 32, true], ['rotten_flesh', '썩은 살점', 4, 32, true], ['spider_eye', '거미 눈', 2, 32, true],
  ['poisonous_potato', '독이 있는 감자', 2, 32, true], ['pufferfish', '복어', 1, 32, true], ['chorus_fruit', '후렴과', 4, 32, true],
  ['suspicious_stew', '수상한 스튜', 6, 32, true]
]
const FOOD = new Map(FOODS.map(([id, ko, points, ticks, risky]) => [id, { id, ko, points, ticks, risky: !!risky }]))
// armor in Korean: '<material> <piece>' (iron_helmet → 철 투구)
const ARMOR_KO_MAT = { leather: '가죽', chainmail: '사슬', iron: '철', golden: '금', diamond: '다이아몬드', netherite: '네더라이트', copper: '구리', wooden: '나무', stone: '돌' }
const ARMOR_KO_PIECE = { helmet: '투구', chestplate: '흉갑', leggings: '레깅스', boots: '부츠', sword: '검', axe: '도끼', pickaxe: '곡괭이', shovel: '삽', hoe: '괭이' }
function armorLabel (id) {
  if (id === 'turtle_helmet') return '거북 등딱지'
  const m = /^([a-z]+)_(helmet|chestplate|leggings|boots|sword|axe|pickaxe|shovel|hoe)$/.exec(id || '')
  return m && ARMOR_KO_MAT[m[1]] ? `${ARMOR_KO_MAT[m[1]]} ${ARMOR_KO_PIECE[m[2]]}` : null
}
const ITEM_KO = { chest: '상자', trapped_chest: '덫 상자', ender_chest: '엔더 상자', barrel: '통', furnace: '화로', blast_furnace: '용광로', smoker: '훈연기', hopper: '호퍼', dispenser: '발사기', dropper: '공급기', crafter: '제작기', brewing_stand: '양조기', ancient_debris: '고대의 잔해', gravel: '자갈', flint: '부싯돌', quartz_ore: '네더 석영 광석', nether_gold_ore: '네더 금 광석', undyed_shulker_box: '셜커 상자', bedrock: '기반암', portal: '지옥문', soul_soil: '영혼 흙', soul_sand: '영혼 모래', magma: '마그마 블록', bone_block: '뼈 블록', gold_block: '금 블록', crying_obsidian: '우는 흑요석', obsidian: '흑요석', glowstone: '발광석', polished_basalt: '윤나는 현무암', basalt: '현무암', cracked_polished_blackstone_bricks: '금 간 윤나는 흑암 벽돌', polished_blackstone_bricks: '윤나는 흑암 벽돌', gilded_blackstone: '금 박힌 흑암', blackstone: '흑암', nether_brick_stairs: '네더 벽돌 계단', nether_brick_fence: '네더 벽돌 울타리', red_nether_brick: '붉은 네더 벽돌', nether_brick: '네더 벽돌', netherrack: '네더랙', fishing_rod: '낚싯대', waterlily: '수련잎', name_tag: '이름표', nautilus_shell: '앵무조개 껍데기', tripwire_hook: '철사 덫 갈고리', lily_pad: '수련잎', enchanted_book: '마법이 부여된 책', glass_bottle: '유리병', ink_sac: '먹물 주머니', leather_boots: '가죽 부츠', potion: '물약', bowl: '그릇', shears: '가위', bow: '활', arrow: '화살', shield: '방패', crossbow: '쇠뇌', carrot_on_a_stick: '당근 낚싯대', warped_fungus_on_a_stick: '뒤틀린 균 낚싯대', saddle: '안장', leather: '가죽', feather: '깃털', wool: '양털', white_wool: '흰색 양털', rabbit_hide: '토끼 가죽', rotten_flesh: '썩은 살점', bone: '뼈', arrow: '화살', gunpowder: '화약', string: '실', spider_eye: '거미 눈', diamond: '다이아몬드', emerald: '에메랄드', iron_ingot: '철 주괴', gold_ingot: '금 주괴', dirt: '흙', cobblestone: '조약돌', egg: '달걀', wheat_seeds: '밀 씨앗', beetroot_seeds: '비트 씨앗', torch: '횃불', stick: '막대기', coal: '석탄', oak_planks: '참나무 판자', oak_log: '참나무 원목', wheat: '밀', hay_block: '밀 블럭', pumpkin: '호박', melon_block: '수박', glistering_melon_slice: '반짝이는 수박 조각', cake: '케이크', campfire: '모닥불', cod_bucket: '대구가 담긴 양동이', black_dye: '검은색 염료', gray_dye: '회색 염료', lime_dye: '연두색 염료', light_blue_dye: '하늘색 염료', white_dye: '하얀색 염료', yellow_dye: '노란색 염료', red_dye: '빨간색 염료', painting: '그림', dried_kelp_block: '말린 켈프 블록', paper: '종이', glass_pane: '유리판', compass: '나침반', empty_map: '빈 지도', frame: '아이템 액자', rabbit_foot: '토끼발', turtle_scute: '거북 인갑', nether_wart: '네더 사마귀', redstone: '레드스톤 가루', lapis_lazuli: '청금석', ender_pearl: '엔더 진주', experience_bottle: '경험치 병', lava_bucket: '용암 양동이', bell: '종', book: '책', writable_book: '책과 깃펜', bookshelf: '책장', lantern: '랜턴', glass: '유리', clock: '시계', yellow_candle: '노란색 양초', red_candle: '빨간색 양초', clay_ball: '점토 덩이', stone: '돌', granite: '화강암', andesite: '안산암', diorite: '섬록암', polished_andesite: '윤나는 안산암', quartz: '네더 석영', brick: '벽돌', chiseled_stone_bricks: '조각된 석재 벽돌', quartz_block: '석영 블록', dripstone_block: '점적석 블록' }
const itemLabel = id => FOOD.get(id)?.ko || armorLabel(id) || ITEM_KO[id] || (/(^|_)bed$/.test(id || '') ? '침대' : id)
// Korean words for common blocks → search term for World.matchNames (which matches every id containing it)
const BLOCK_ALIASES = {
  다이아: 'diamond', 다이아몬드: 'diamond', 철: 'iron_ore', 철광석: 'iron_ore', 금: 'gold_ore', 금광석: 'gold_ore', 석탄: 'coal_ore',
  구리: 'copper_ore', 청금석: 'lapis', 레드스톤: 'redstone_ore', 에메랄드: 'emerald', 고대잔해: 'ancient_debris', 네더라이트: 'ancient_debris',
  상자: 'chest', 침대: 'bed', 화로: 'furnace', 작업대: 'crafting_table', 스포너: 'mob_spawner', 물: 'water', 용암: 'lava',
  흙: 'dirt', 돌: 'stone', 모래: 'sand', 나무: '_log', 원목: '_log', 잎: 'leaves', 유리: 'glass', 횃불: 'torch', 포탈: 'portal',
  흑요석: 'obsidian', 수박: 'melon_block', 호박: 'pumpkin', 사탕수수: 'reeds', 밀: 'wheat', 당근: 'carrots', 감자: 'potatoes'
}

// ---------- saved places (shared by chat/terminal commands and the web page) ----------
// Player positions in Bedrock packets are at eye height; places are stored at feet height like the in-game coordinates.
const EYE_HEIGHT = 1.62
const toFeet = p => ({ x: +p.x.toFixed(1), y: +(p.y - EYE_HEIGHT).toFixed(1), z: +p.z.toFixed(1) })
data.placesVersion = data.placesVersion || 1
function cleanPlaceName (name) {
  const n = String(name || '').replace(/[\u0000-\u001f]/g, '').trim().replace(/\s+/g, ' ')
  if (!n) throw new Error('장소 이름을 적어주세요')
  if (n.length > 30) throw new Error('장소 이름은 30자까지 돼요')
  return n
}
function cleanPos (pos) {
  const out = {}
  for (const k of ['x', 'y', 'z']) {
    const v = Number(pos?.[k])
    if (!Number.isFinite(v) || Math.abs(v) > 30000000) throw new Error('좌표가 올바르지 않아요')
    out[k] = Math.round(v * 10) / 10
  }
  return out
}
// Managed: places belong to the world and are shared by every bot in it (the manager keeps them).
const worldKeyOf = (host, world) => `${String(host || '?').toLowerCase()}|${String(world || '?').toLowerCase()}`
// What we changed in a list all the world's bots share, against what the manager last had from us or gave us: only that
// goes to it (the whole list from two bots at the same moment, and the later one wiped out what the other had just added)
const synced = {} // { places | chests: { name: json } }
const noteSynced = (what, list) => { synced[what] = Object.fromEntries(Object.entries(list).map(([n, v]) => [n, JSON.stringify(v)])) }
function sharedDiff (what, list) {
  const was = synced[what] || {}; const set = Object.fromEntries(Object.entries(list).filter(([n, v]) => was[n] !== JSON.stringify(v))); const del = Object.keys(was).filter(n => !(n in list))
  noteSynced(what, list); return { set, del }
}
function placesChanged () {
  if (MANAGED && shared.worldKey) ipcSend({ t: 'placesSet', worldKey: shared.worldKey, places: data.bookmarks, ...sharedDiff('places', data.bookmarks) })
}
// Find a saved place by name, ignoring case and extra spaces.
function findPlaceName (text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase()
  return Object.keys(data.bookmarks).find(n => n.toLowerCase() === t) || null
}
const placesReady = () => { if (MANAGED && !shared.worldKey) throw new Error('월드에 들어간 뒤에 장소를 바꿀 수 있어요 (장소는 월드마다 따로예요)') }

// ---------- chests: where they are and what the bot puts in / takes out (per world, shared by the world's bots) ----------
// data.chests = the current world's { name: { x, y, z, put: [item], take: { item: count } } }. Managed: the manager keeps
// them per world (like places); alone: data.chestWorlds[worldKey] keeps each world's list.
data.chests = data.chests || {}
data.chestWorlds = data.chestWorlds || {}
data.chestsVersion = data.chestsVersion || 1
// every item the server knows (from its item registry, kept after a disconnect) for the web page's item pickers
let knownItems = []
// the game's own creative inventory (the server's creative_content: tabs 건축 / 장비 / 아이템 / 자연, groups inside them, the
// order items show in), by item name — so the chest editor can sort items the way the game does
let creativeRaw = null; let creativeOf = null // name → { cat, group, ord }
const CREATIVE_CATS = { 1: 'construction', 2: 'nature', 3: 'equipment', 4: 'items' }
function creativeIndex (names) {
  if (!creativeRaw || !names.size) return null
  if (creativeOf) return creativeOf
  const out = new Map()
  for (const it of creativeRaw.items || []) {
    const name = names.get(it.item?.network_id); if (!name || out.has(name)) continue
    const g = creativeRaw.groups?.[it.group_index] || {}
    const cat = typeof g.category === 'string' ? g.category : CREATIVE_CATS[g.category]
    if (!['construction', 'nature', 'equipment', 'items'].includes(cat)) continue
    out.set(name, { cat, group: String(g.name || '').replace(/^itemGroup\.name\./, ''), ord: out.size })
  }
  return (creativeOf = out.size ? out : null)
}
function itemChoices () {
  const names = new Set(knownItems.length ? knownItems : [...Object.keys(ITEM_KO), ...FOOD.keys()])
  const held = new Set((current?.status()?.inventory || []).map(it => it.name))
  for (const n of held) names.add(n)
  const cr = creativeIndex(current?.itemNames?.() || new Map())
  return [...names].sort().map(id => ({ id, ko: itemLabel(id) !== id ? itemLabel(id) : '', en: itemEnglish(id), held: held.has(id), icon: !!WebAssets.itemTexture(id), ...(cr?.get(id) || {}) }))
}
// English display names (minecraft-data), so the web picker can be searched by them too
let itemEnNames = null
function itemEnglish (id) {
  if (!itemEnNames) {
    itemEnNames = {}
    try {
      const md = require('minecraft-data')
      const v = md.versions.bedrock[0].minecraftVersion
      for (const it of md(`bedrock_${v}`).itemsArray) itemEnNames[it.name] = it.displayName
    } catch {}
  }
  return itemEnNames[id] || ''
}
// '철 삽' → '철 삽으로', '돌 곡괭이' → '돌 곡괭이로' (a final consonant other than ㄹ takes 으로)
const { withI, withEul, withEun, withRo } = require('./korean') // '좀비' → '좀비가', '다이아몬드 검' → '다이아몬드 검을', '집' → '집으로'
const TRADE_PROFS = require('./tasks/trade').PROFS
const cleanItemKey = t => String(t || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_').slice(0, 40)
// the item a player means by an id, a Korean or an English name (null: no such item)
function itemIdOf (text) {
  const norm = x => String(x || '').toLowerCase().replace(/^minecraft:/, '').replace(/[\s_]+/g, ''); const q = norm(text)
  return (q && itemChoices().find(o => [o.id, o.ko, o.en].some(n => n && norm(n) === q))?.id) || null
}
// the villager trades to make (tasks/trade.js), checked: throws with the words to show
function cleanDeals (deals) {
  const had = (data.settings.trade?.deals || []).flatMap(d => d.from || []) // (another world's chest stays as it is)
  if (!Array.isArray(deals) || deals.length > 20) throw new Error('거래는 20개까지 정할 수 있어요')
  const seen = new Set()
  return deals.map((d, i) => {
    const at = `${i + 1}번째 거래: `
    if (!Object.hasOwn(TRADE_PROFS, d?.prof)) throw new Error(`${at}'${d?.prof ?? ''}' 직업을 몰라요 (${Object.values(TRADE_PROFS).join(', ')})`)
    const [give, get] = [d.give, d.get].map((t, j) => { const id = itemIdOf(t); if (!id) throw new Error(`${at}${t ? `'${t}' 이름의 아이템이 없어요` : `${j ? '받을 것' : '줄 것'}을 적어 주세요`}`); return id })
    const count = d.count === 'max' ? 'max' : Number(d.count)
    if (count !== 'max' && (!Number.isInteger(count) || count < 1 || count > 2304)) throw new Error(`${at}개수는 1~2304 사이의 정수로 적어 주세요`)
    if (give === get) throw new Error(`${at}줄 것과 받을 것이 같아요`)
    const key = `${d.prof} ${give} ${get}`; if (seen.has(key)) throw new Error(`${at}같은 거래가 이미 있어요`)
    seen.add(key)
    if (d.from !== undefined && !Array.isArray(d.from)) throw new Error(`${at}재료 상자는 목록으로 보내 주세요`)
    const from = [...new Set((d.from || []).map(n => { const real = findChestName(n) || (had.includes(n) && n); if (!real) throw new Error(`${at}'${n}' 상자가 이 월드에 없어요`); return real }))]
    return { prof: d.prof, give, get, count, from }
  })
}
// chests renamed (here or by another bot; before: as they were): the trades that take from them follow, by where they are
function followChests (before) {
  const at = c => `${c.x},${c.y},${c.z},${c.dim || 'overworld'}`
  const now = n => (!data.chests[n] && before[n] && Object.keys(data.chests).find(k => at(data.chests[k]) === at(before[n]))) || n
  for (const d of data.settings.trade?.deals || []) if (d.from) d.from = d.from.map(now)
}
function chestsChanged () {
  data.chestsVersion++
  if (shared.worldKey) data.chestWorlds[shared.worldKey] = data.chests
  saveData()
  if (MANAGED && shared.worldKey) ipcSend({ t: 'chestsSet', worldKey: shared.worldKey, chests: data.chests, ...sharedDiff('chests', data.chests) })
}
function findChestName (text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase()
  return Object.keys(data.chests).find(n => n.toLowerCase() === t) || null
}
// each job's supply chests, the same for every bot of the world: kept on the chest itself (jobs: { mine: 1 }, the number
// is the order they're gone to), so they're shared, renamed and deleted with it
const JOB_CHESTS = ['road', 'mine', 'mineTo', 'dig', 'digTo', 'fill', 'fillTo', 'chop', 'chopTo', 'farm', 'farmTo', 'farmSeed', 'tradeFrom', 'tradeTo', 'wither']
const jobChests = job => Object.entries(data.chests).filter(([, c]) => c.jobs?.[job]).sort((a, b) => a[1].jobs[job] - b[1].jobs[job]).map(([n]) => n)
function setJobChests (job, names, by) {
  chestsReady()
  if (!JOB_CHESTS.includes(job)) throw new Error('보급 상자를 정할 수 없는 작업이에요')
  for (const [n, c] of Object.entries(data.chests)) {
    const { [job]: _, ...jobs } = c.jobs || {}; const i = names.indexOf(n)
    if (i >= 0) jobs[job] = i + 1
    if (Object.keys(jobs).length) c.jobs = jobs; else delete c.jobs
  }
  chestsChanged()
  log('info', `작업 보급 상자 (${by}): ${job} [${jobChests(job).join(', ')}]`)
}
// the lists each bot kept for itself until 2026-12-29: the names this world has become the world's (the rest wait for theirs)
function moveOldJobChests () {
  const t = data.settings.trade || {}; const F = data.farm?.worldKey === shared.worldKey && data.farm // (its own chest until 2027-01-01)
  const old = { road: data.roadChests, mine: data.mineChests, tradeFrom: String(t.source || '').split(','), tradeTo: [t.dest], farmTo: F ? [F.chest] : [], wither: data.settings.combat.witherChests }
  const left = {}
  for (const job of JOB_CHESTS) {
    const names = (old[job] || []).filter(Boolean); const here = names.map(findChestName).filter(Boolean)
    left[job] = names.filter(n => !findChestName(n)); if (!here.length) continue
    setJobChests(job, [...new Set([...jobChests(job), ...here])], '예전 설정')
  }
  if (F) delete F.chest
  data.roadChests = left.road; data.mineChests = left.mine; data.settings.combat.witherChests = left.wither
  if (data.settings.trade) { t.source = left.tradeFrom.join(','); t.dest = left.tradeTo[0] || '' }
  saveData()
}
const chestsReady = () => { if (!shared.worldKey) throw new Error('월드에 들어간 뒤에 상자를 정할 수 있어요 (상자는 월드마다 따로예요)') }
const chests = {
  save (name, pos, by) {
    chestsReady()
    name = String(name || '').replace(/[\u0000-\u001f]/g, '').trim().replace(/\s+/g, ' ')
    if (!name) throw new Error('상자 이름을 적어주세요')
    if (name.length > 30) throw new Error('상자 이름은 30자까지 돼요')
    const p = cleanPos(pos)
    const existing = findChestName(name)
    const old = existing ? data.chests[existing] : null
    if (existing && existing !== name) delete data.chests[existing]
    const dim = ['overworld', 'nether', 'end'].includes(pos?.dim) ? pos.dim : old?.dim
    data.chests[name] = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), ...(dim ? { dim } : {}), put: old?.put || [], take: old?.take || {}, ...(old?.jobs ? { jobs: old.jobs } : {}) }
    chestsChanged()
    log('info', `상자 ${old ? '위치 바꿈' : '저장'} (${by}): ${name} = ${data.chests[name].x}, ${data.chests[name].y}, ${data.chests[name].z}`)
    return { name, chest: data.chests[name], overwritten: !!old }
  },
  remove (name, by) {
    chestsReady()
    const real = findChestName(name)
    if (!real) throw new Error(`'${name}' 상자가 없어요`)
    delete data.chests[real]; chestsChanged()
    log('info', `상자 삭제 (${by}): ${real}`)
    return real
  },
  rename (oldName, newName, by) {
    chestsReady()
    const real = findChestName(oldName)
    if (!real) throw new Error(`'${oldName}' 상자가 없어요`)
    newName = String(newName || '').replace(/[\u0000-\u001f]/g, '').trim().replace(/\s+/g, ' ')
    if (!newName) throw new Error('새 이름을 적어주세요')
    if (newName.length > 30) throw new Error('상자 이름은 30자까지 돼요')
    const clash = findChestName(newName)
    if (clash && clash !== real) throw new Error(`'${clash}' 이름의 상자가 벌써 있어요`)
    const before = { ...data.chests }; const c = data.chests[real]; delete data.chests[real]; data.chests[newName] = c
    followChests(before); chestsChanged()
    log('info', `상자 이름 변경 (${by}): ${real} → ${newName}`)
    return { from: real, to: newName }
  },
  // put: items to put in (list; replaces it), take: { item: count } to take out (replaces it)
  rules (name, { put, take }, by) {
    chestsReady()
    const real = findChestName(name)
    if (!real) throw new Error(`'${name}' 상자가 없어요`)
    const c = data.chests[real]
    if (put !== undefined) c.put = [...new Set((Array.isArray(put) ? put : String(put).split(',')).map(cleanItemKey).filter(Boolean))].slice(0, 50)
    if (take !== undefined) {
      const out = {}
      for (const [k, v] of Object.entries(take || {})) {
        const key = cleanItemKey(k); const n = Math.round(Number(v))
        if (!key) continue
        if (!Number.isFinite(n) || n < 1 || n > 2304) throw new Error(`'${key}' 개수는 1~2304 사이여야 해요`)
        out[key] = n
      }
      c.take = out
    }
    chestsChanged()
    log('info', `상자 규칙 (${by}): ${real} 넣기 [${c.put.join(', ')}] / 빼기 [${Object.entries(c.take).map(([k, v]) => `${k} ${v}개`).join(', ')}]`)
    return { name: real, chest: c }
  }
}
// ---------- farm fields: a box between two corners (per world, shared by the world's bots, like the chests) ----------
// data.fields = the current world's { name: { x1, y1, z1, x2, y2, z2, dim? } }, lowest corner first
data.fields = data.fields || {}
data.fieldWorlds = data.fieldWorlds || {}
data.fieldsVersion = data.fieldsVersion || 1
const FIELD_SIDE = 64; const FIELD_HIGH = 16 // (crops only grow round the bot, so a wider one wouldn't grow anyway)
function fieldsChanged () {
  data.fieldsVersion++
  if (shared.worldKey) data.fieldWorlds[shared.worldKey] = data.fields
  saveData()
  if (MANAGED && shared.worldKey) ipcSend({ t: 'fieldsSet', worldKey: shared.worldKey, fields: data.fields, ...sharedDiff('fields', data.fields) })
}
function findFieldName (text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase()
  return Object.keys(data.fields).find(n => n.toLowerCase() === t) || null
}
// a field renamed (here or by another bot): the farm at work on it follows, by where it is (as the trades do with chests)
function followFields (before) {
  const F = data.farm; const old = F?.worldKey === shared.worldKey && !data.fields[F.field] && before[F.field]
  const now = old && Object.keys(data.fields).find(n => JSON.stringify(data.fields[n]) === JSON.stringify(old))
  if (now) F.field = now
}
const fieldName = name => {
  name = String(name || '').replace(/[\u0000-\u001f]/g, '').trim().replace(/\s+/g, ' ')
  if (!name) throw new Error('농경지 이름을 적어주세요')
  if (name.length > 30) throw new Error('농경지 이름은 30자까지 돼요')
  return name
}
const fieldsReady = () => { if (!shared.worldKey) throw new Error('월드에 들어간 뒤에 농경지를 정할 수 있어요 (농경지는 월드마다 따로예요)') }
const fields = {
  // a, b: two opposite corners, in any order
  save (name, a, b, dim, by) {
    fieldsReady(); name = fieldName(name)
    if ([a, b].some(c => ['x', 'y', 'z'].some(k => c?.[k] === '' || c?.[k] == null))) throw new Error('시작점과 끝점의 x, y, z 를 모두 적어주세요') // (cleanPos takes an empty one as 0)
    const [p, q] = [cleanPos(a), cleanPos(b)]; const lo = k => Math.floor(Math.min(p[k], q[k])); const hi = k => Math.floor(Math.max(p[k], q[k]))
    const f = { x1: lo('x'), y1: lo('y'), z1: lo('z'), x2: hi('x'), y2: hi('y'), z2: hi('z') }
    const [w, h, l] = [f.x2 - f.x1 + 1, f.y2 - f.y1 + 1, f.z2 - f.z1 + 1]
    if (w > FIELD_SIDE || l > FIELD_SIDE) throw new Error(`농경지가 너무 커요 (가로 ${w} × 세로 ${l}). 가로·세로 ${FIELD_SIDE}칸까지 돼요`)
    if (h > FIELD_HIGH) throw new Error(`시작점과 끝점의 높이 차이가 너무 커요 (${h}칸). ${FIELD_HIGH}칸까지 돼요`)
    const existing = findFieldName(name); const old = existing && data.fields[existing]
    const d = ['overworld', 'nether', 'end'].includes(dim) ? dim : old ? old.dim : current?.dimension?.()
    if (existing && existing !== name) delete data.fields[existing]
    data.fields[name] = { ...f, ...(d && d !== 'overworld' ? { dim: d } : {}) }
    if (existing && data.farm?.worldKey === shared.worldKey && data.farm.field === existing) data.farm.field = name
    fieldsChanged()
    log('info', `농경지 ${old ? '범위 바꿈' : '저장'} (${by}): ${name} = ${Object.values(f).join(', ')}`)
    return { name, field: data.fields[name], w, l, overwritten: !!old }
  },
  remove (name, by) {
    fieldsReady()
    const real = findFieldName(name)
    if (!real) throw new Error(`'${name}' 농경지가 없어요`)
    delete data.fields[real]; fieldsChanged()
    log('info', `농경지 삭제 (${by}): ${real}`)
    return real
  },
  rename (oldName, newName, by) {
    fieldsReady()
    const real = findFieldName(oldName)
    if (!real) throw new Error(`'${oldName}' 농경지가 없어요`)
    newName = fieldName(newName)
    const clash = findFieldName(newName)
    if (clash && clash !== real) throw new Error(`'${clash}' 이름의 농경지가 벌써 있어요`)
    const before = { ...data.fields }; const f = data.fields[real]; delete data.fields[real]; data.fields[newName] = f
    followFields(before); fieldsChanged()
    log('info', `농경지 이름 변경 (${by}): ${real} → ${newName}`)
    return { from: real, to: newName }
  }
}
// a place's dimension (like a chest's): saved with it; old places without one are in the overworld
const DIMS = ['overworld', 'nether', 'end']
const placeDim = p => (DIMS.includes(p?.dim) ? p.dim : 'overworld')
const places = {
  // pos.dim: which dimension (else: the old place's when it's being moved, else where the bot is now);
  // pos.portal: true for a nether portal (kept when moving it, false clears it)
  save (name, pos, by) {
    placesReady()
    name = cleanPlaceName(name)
    const existing = findPlaceName(name)
    const old = existing ? data.bookmarks[existing] : null
    const dim = DIMS.includes(pos?.dim) ? pos.dim : old ? placeDim(old) : (DIMS.includes(current?.dimension?.()) ? current.dimension() : 'overworld')
    const portal = pos?.portal !== undefined ? !!pos.portal : !!old?.portal
    pos = { ...cleanPos(pos), ...(dim !== 'overworld' ? { dim } : {}), ...(portal ? { portal: true } : {}) }
    if (existing && existing !== name) delete data.bookmarks[existing]
    data.bookmarks[name] = pos
    data.placesVersion++; saveData(); placesChanged()
    log('info', `장소 ${existing ? '덮어씀' : '저장'} (${by}): ${name} = ${fmt(pos)}`)
    return { name, pos, overwritten: !!existing }
  },
  remove (name, by) {
    placesReady()
    const real = findPlaceName(name)
    if (!real) throw new Error(`'${name}' 장소가 없어요`)
    delete data.bookmarks[real]
    data.placesVersion++; saveData(); placesChanged()
    log('info', `장소 삭제 (${by}): ${real}`)
    return real
  },
  rename (oldName, newName, by) {
    placesReady()
    const real = findPlaceName(oldName)
    if (!real) throw new Error(`'${oldName}' 장소가 없어요`)
    newName = cleanPlaceName(newName)
    const clash = findPlaceName(newName)
    if (clash && clash !== real) throw new Error(`'${clash}' 이름이 이미 있어요`)
    const pos = data.bookmarks[real]
    delete data.bookmarks[real]
    data.bookmarks[newName] = pos
    data.placesVersion++; saveData(); placesChanged()
    log('info', `장소 이름 변경 (${by}): ${real} → ${newName}`)
    return { from: real, to: newName }
  }
}

// "1h30m", "10m", "45s", "2h" -> milliseconds
function parseDuration (text) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(text || '')
  if (!m || !(m[1] || m[2] || m[3])) return null
  return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000
}
function formatDuration (ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60
  return [h && `${h}시간`, m && `${m}분`, (sec || (!h && !m)) && `${sec}초`].filter(Boolean).join(' ')
}

// ---------- bot ----------
let reconnectTimer = null
let followTarget = config.defaultFollow || ''
let gotoTarget = null // { x, y|null, z, silent? } while walking to coordinates
let current = null // API of the currently connected bot (null while disconnected)
const shared = { connected: false, world: null, since: null, status: 'connecting', offline: false, client: null, worlds: null, switchNow: false }

// ---------- joining / leaving on request (web, terminal) ----------
async function listWorlds (force) {
  if (!force && shared.worlds && Date.now() - shared.worlds.at < 15000) return shared.worlds.list
  const authflow = new Authflow(account.key(), PROFILES, AUTH_OPTIONS, () => { throw new Error('먼저 봇 계정 로그인이 필요해요 (웹 페이지의 Xbox 계정 / 터미널 확인)') })
  const xbox = new XboxClient(authflow, xboxTitle)
  const me = await xbox.getProfile('me')
  const sessions = await xbox.getActivityHandles(me.xuid)
  shared.worlds = { at: Date.now(), list: sessions.map(worldInfo) }
  return shared.worlds.list
}
// (data.offline: kept, so a restart — the bot's or the manager's — leaves a bot that was told to leave out; asked 2026-12-20)
function disconnectBot (by) {
  shared.offline = true
  if (!data.offline) { data.offline = true; saveData() }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  log('info', `접속 끊기 요청 (${by})`)
  if (current) current.leave('접속 끊기')
  else if (shared.client) { try { shared.client.close() } catch {} }
  shared.status = 'offline'
}
// host: gamertag of the friend whose world to join ('' = whatever is open first), undefined = keep the choice
function connectBot (host, by) {
  if (host !== undefined) {
    data.target = String(host || '').slice(0, 64)
    saveData()
  }
  const target = targetHost()
  log('info', `접속 요청 (${by}): ${target || '열려 있는 첫 월드'}`)
  const wasOffline = shared.offline
  shared.offline = false
  if (data.offline) { delete data.offline; saveData() }
  const sameWorld = shared.connected && (BdsSignal.isServerAddress(target) ? shared.address === target : !shared.address && (!target || (shared.host || '').toLowerCase() === target.toLowerCase()))
  if (sameWorld) return shared.address ? `이미 ${shared.address} 서버에 있어요` : `이미 ${shared.host} 님의 월드에 있어요`
  if (current || shared.client) { // in (or joining) another world: leave it, then join the chosen one
    shared.switchNow = true
    if (current) current.leave('다른 월드로 옮겨요'); else { try { shared.client.close() } catch {} }
    return `${target || '첫 번째'} 월드로 옮겨요`
  }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  start()
  return wasOffline ? '접속을 시작해요' : '바로 다시 접속해요'
}

// Same auth settings bedrock-protocol uses by default
const AUTH_OPTIONS = { authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo', flow: 'live' }

// ---------- Xbox account (log in / switch / log out from the web page) ----------
// The active account's cache name is data.xbox.key (set by a web login), else config.account.
// A new web login: when it works, the bot leaves and joins again as the new account.
function rejoinAsNewAccount (by) {
  shared.worlds = null // the friend list belongs to the old account
  shared.offline = false
  if (data.offline) { delete data.offline; saveData() }
  log('info', `계정이 바뀌어서 다시 접속해요 (${by})`)
  if (current || shared.client) {
    shared.switchNow = true
    if (current) current.leave('계정을 바꿔요'); else { try { shared.client.close() } catch {} }
    return
  }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  start()
}
const account = new XboxAccount({
  dir: PROFILES,
  store: { get: () => data.xbox || null, set: v => { data.xbox = v; saveData() } },
  defaultKey: config.account || 'bot',
  makeAuthflow: (key, onCode) => new Authflow(key, PROFILES, AUTH_OPTIONS, onCode),
  fetchProfile: authflow => new XboxClient(authflow, xboxTitle).getProfile('me'),
  log,
  onLogin: () => rejoinAsNewAccount('Xbox 로그인'),
  onLogout: () => { shared.worlds = null; disconnectBot('Xbox 로그아웃') },
  onCancelBot: () => disconnectBot('Xbox 로그인 취소')
})

async function start () {
  // ---- KIT (generated by tools/split-task.js: what the task files use) ----
  const bot = {
    get aimAt () { return aimAt },
    get airText () { return airText },
    get ARMOR_KO_MAT () { return ARMOR_KO_MAT },
    get ARMOR_SLOTS () { return ARMOR_SLOTS },
    get armorEnchants () { return armorEnchants },
    get armorScore () { return armorScore },
    get archerOnUs () { return archerOnUs },
    get arrowCount () { return arrowCount },
    get askInventory () { return askInventory },
    get bestToolFor () { return bestToolFor },
    get bestWeapon () { return bestWeapon },
    get biomeOf () { return biomeOf },
    get BLOCK_ALIASES () { return BLOCK_ALIASES },
    get blockInfo () { return blockInfo },
    get boatSlot () { return boatSlot },
    get bowSlot () { return bowSlot },
    get brain () { return brain },
    get busyOtherwise () { return busyOtherwise },
    get cancelTasks () { return cancelTasks },
    get canSeeBlock () { return canSeeBlock },
    get canSeeMob () { return canSeeMob },
    get clearLine () { return clearLine },
    get clearShot () { return clearShot },
    get checkArmor () { return checkArmor },
    get ChestJob () { return ChestJob },
    get chests () { return chests },
    get chestStandCell () { return chestStandCell },
    get cleanItemKey () { return cleanItemKey },
    get cleanDeals () { return cleanDeals },
    get clickBlock () { return clickBlock },
    get client () { return client },
    get closeInvScreen () { return closeInvScreen },
    get closestBotTo () { return closestBotTo },
    get COMBAT_MIN_HEALTH () { return COMBAT_MIN_HEALTH },
    get combatOn () { return combatOn },
    get config () { return config },
    get craftCommand () { return craftCommand },
    get crafter () { return crafter },
    get craftStep () { return craftStep },
    get data () { return data }, set data (v) { data = v },
    get deadlyDrop () { return deadlyDrop },
    get digBlock () { return digBlock },
    get digFace () { return digFace },
    get digSec () { return digSec },
    get digWalkTo () { return digWalkTo },
    get debrisInSight () { return debrisInSight },
    get debrisItemNear () { return debrisItemNear },
    get hurtFloor () { return hurtFloor },
    get lavaBehind () { return lavaBehind },
    get lavaToSeal () { return lavaToSeal },
    get placeable () { return placeable },
    get reach () { return reach },
    get roadBusy () { return roadBusy },
    get roadFree () { return roadFree },
    get roadSay () { return roadSay },
    get roadTrip () { return roadTrip },
    get cobbleCount () { return cobbleCount },
    get roadCell () { return roadCell },
    get trailRoute () { return trailRoute },
    get storeGathered () { return storeGathered },
    get workData () { return workData },
    get workHere () { return workHere },
    get workName () { return workName },
    get goHome () { return goHome },
    get AREA () { return AREA },
    get areaHoming () { return areaHoming },
    get areaLava () { return areaLava },
    get areaTake () { return areaTake },
    get areaTick () { return areaTick },
    get bodyCells () { return bodyCells },
    get digChests () { return digChests },
    get digCommand () { return digCommand },
    get digHere () { return digHere },
    get digIsJunk () { return digIsJunk },
    get digJunk () { return digJunk },
    get digNeeds () { return digNeeds },
    get digProgress () { return digProgress },
    get digStatus () { return digStatus },
    get fill () { return fill },
    get freeSlots () { return freeSlots },
    get goodPick () { return goodPick },
    get fitTool () { return fitTool },
    get toolNotFound () { return toolNotFound },
    get storeFull () { return storeFull },
    get isGround () { return isGround },
    get isLavaSource () { return isLavaSource },
    get lootSlots () { return lootSlots },
    get mayDig () { return mayDig },
    get noteWay () { return noteWay },
    get pauseWork () { return pauseWork },
    get roadResupply () { return roadResupply },
    get roadTick () { return roadTick },
    get standable () { return standable },
    get toHotbar () { return toHotbar },
    get valuableMatch () { return valuableMatch },
    get workCmd () { return workCmd },
    get workProgress () { return workProgress },
    get leaveMine () { return leaveMine },
    get mayMine () { return mayMine },
    get mineChests () { return mineChests },
    get mineCommand () { return mineCommand },
    get mineGot () { return mineGot },
    get mineHere () { return mineHere },
    get mineHoming () { return mineHoming },
    get mineNext () { return mineNext },
    get mineProgress () { return mineProgress },
    get nextLeg () { return nextLeg },
    get noteMinePlaced () { return noteMinePlaced },
    get noteStored () { return noteStored },
    get DIM_KO () { return DIM_KO },
    get DIRS4 () { return DIRS4 },
    get dist2d () { return dist2d },
    get dist3d () { return dist3d },
    get dropSlots () { return dropSlots },
    get endGoto () { return endGoto },
    get equipRequest () { return equipRequest },
    get escapeThenResume () { return escapeThenResume },
    get EYE_HEIGHT () { return EYE_HEIGHT },
    get FACE_DIRS () { return FACE_DIRS },
    get faceSpeaker () { return faceSpeaker },
    get feetCell () { return feetCell },
    get findChestName () { return findChestName },
    get jobChests () { return jobChests },
    get setJobChests () { return setJobChests },
    get findPlaceName () { return findPlaceName },
    get findPlayer () { return findPlayer },
    get findVisible () { return findVisible },
    get finishChestMove () { return finishChestMove },
    get finishEquip () { return finishEquip },
    get finishOffhand () { return finishOffhand },
    get finishTradeRequest () { return finishTradeRequest },
    get finishWeaponMove () { return finishWeaponMove },
    get fmt () { return fmt },
    get fmtTimeout () { return fmtTimeout },
    get followTarget () { return followTarget }, set followTarget (v) { followTarget = v },
    get FOOD () { return FOOD },
    get FOOD_ANIMALS () { return FOOD_ANIMALS },
    get foodCount () { return foodCount },
    get foodTake () { return foodTake },
    get FOODS () { return FOODS },
    get formatDuration () { return formatDuration },
    get gameClock () { return gameClock },
    get gameDay () { return gameDay },
    get handleDoor () { return handleDoor },
    get gotoTarget () { return gotoTarget }, set gotoTarget (v) { gotoTarget = v },
    get guardRange () { return guardRange },
    get hasBow () { return hasBow },
    get hasShieldOff () { return hasShieldOff },
    get HIT_EVERY_MS () { return HIT_EVERY_MS },
    get hitEntity () { return hitEntity },
    get holdWeapon () { return holdWeapon },
    get HOSTILE_IDS () { return HOSTILE_IDS },
    get huntOrderText () { return huntOrderText },
    get huntRadius () { return huntRadius },
    get idleText () { return idleText },
    get inRoad () { return inRoad },
    get ipcSend () { return ipcSend },
    get isNight () { return isNight },
    get isSibling () { return isSibling },
    get itemIdOf () { return itemIdOf },
    get itemLabel () { return itemLabel },
    get itemNbt () { return itemNbt },
    get leaveBoat () { return leaveBoat },
    get listVillagers () { return listVillagers },
    get log () { return log },
    get lootText () { return lootText },
    get MANAGED () { return MANAGED },
    get MELEE_TARGETS () { return MELEE_TARGETS },
    get mobLabel () { return mobLabel },
    get lull () { return lull },
    get resupplyAfterDeath () { return resupplyAfterDeath }, // (test/chest-test.js)
    get mobOnUs () { return mobOnUs },
    get offLevel () { return offLevel },
    get skullComing () { return skullComing },
    get moveSummary () { return moveSummary },
    get multiBotHelp () { return multiBotHelp },
    get myName () { return myName },
    get NATURAL () { return NATURAL },
    get navigate () { return navigate },
    get nbtVal () { return nbtVal },
    get nearestChest () { return nearestChest },
    get nearestPortal () { return nearestPortal },
    get nextToWalkable () { return nextToWalkable },
    get notify () { return notify },
    get watchCmd () { return watchCmd },
    get everyCmd () { return everyCmd },
    get planCmd () { return planCmd },
    get stopPlan () { return stopPlan },
    get PROFS () { return PROFS },
    get handleCommand () { return handleCommand },
    get roadBlocksCmd () { return roadBlocksCmd },
    get onlyDefend () { return onlyDefend },
    get onTheMove () { return onTheMove },
    get otherDim () { return otherDim },
    get parseDuration () { return parseDuration },
    get parseStops () { return parseStops },
    get pickFood () { return pickFood },
    get pitchTo () { return pitchTo },
    get placeableSlot () { return placeableSlot },
    get placeAt () { return placeAt },
    get placeDim () { return placeDim },
    get places () { return places },
    get placeUnderFeet () { return placeUnderFeet },
    get planDrop () { return planDrop },
    get PREFIX () { return PREFIX },
    get RADIUS_MAX () { return RADIUS_MAX },
    get RADIUS_MIN () { return RADIUS_MIN },
    get REACH () { return REACH },
    get RECOVER_ALIAS () { return RECOVER_ALIAS },
    get RECOVER_DEFAULT () { return RECOVER_DEFAULT },
    get RecoverJob () { return RecoverJob },
    get resolveMob () { return resolveMob },
    get isJunk () { return isJunk },
    get isOreItem () { return isOreItem },
    get workDim () { return workDim },
    get aboveMine () { return aboveMine },
    get floorAt () { return floorAt },
    get inLeg () { return inLeg },
    get inTunnels () { return inTunnels },
    get wayOut () { return wayOut },
    get onOurWay () { return onOurWay },
    get kindOf () { return kindOf },
    get mineApproach () { return mineApproach },
    get mineEntry () { return mineEntry },
    get mineReturn () { return mineReturn },
    get shapeOf () { return shapeOf },
    get roadHere () { return roadHere },
    get roadHereActive () { return roadHereActive },
    get roadStatus () { return roadStatus },
    get runCommand () { return runCommand },
    get saveData () { return saveData },
    get say () { return say },
    get selectSlot () { return selectSlot },
    get sendStackRequest () { return sendStackRequest },
    get setupRoad () { return setupRoad },
    get shared () { return shared },
    get shortName () { return shortName },
    get mobVariant () { return mobVariant },
    get WATCH_CATALOG () { return WATCH_CATALOG },
    get startBoatRide () { return startBoatRide },
    get startChest () { return startChest },
    get startChestJob () { return startChestJob },
    get toolHomes () { return toolHomes },
    get startEat () { return startEat },
    get startExplore () { return startExplore },
    get startGoto () { return startGoto },
    get startHuntOrder () { return startHuntOrder },
    get startRecover () { return startRecover },
    get startRide () { return startRide },
    get startRoute () { return startRoute },
    get startSleep () { return startSleep },
    get fishCommand () { return fishCommand },
    get mendCommand () { return mendCommand },
    get farmCommand () { return farmCommand },
    get fieldCommand () { return fieldCommand },
    get fields () { return fields },
    get findFieldName () { return findFieldName },
    get mendForWork () { return mendForWork },
    get stockForWork () { return stockForWork },
    get noteStock () { return noteStock },
    get stockCommand () { return stockCommand },
    get buyCost () { return buyCost },
    get mendable () { return mendable },
    get startSuicide () { return startSuicide },
    get startTradeRun () { return startTradeRun },
    get onLadder () { return onLadder },
    get state () { return state },
    get stayHere () { return stayHere },
    get stayKey () { return stayKey },
    get stopRoad () { return stopRoad },
    get suicidePlan () { return suicidePlan },
    get takeBoat () { return takeBoat },
    get surfaceFeet () { return surfaceFeet },
    get teleportTo () { return teleportTo },
    get takesUse () { return takesUse },
    get toFeet () { return toFeet },
    get toolLeft () { return toolLeft },
    get tradeLook () { return tradeLook },
    get tradeSettings () { return tradeSettings },
    get dealText () { return dealText },
    get trappedHere () { return trappedHere },
    get startEscape () { return startEscape },
    get travelDim () { return travelDim },
    get TravelJob () { return TravelJob },
    get updateSettings () { return updateSettings },
    get witherReady () { return witherReady },
    get useItemData () { return useItemData },
    get wake () { return wake },
    get walkableArea () { return walkableArea },
    get walkOnto () { return walkOnto },
    get weatherName () { return weatherName },
    get wildAnimal () { return wildAnimal },
    get withEul () { return withEul },
    get withI () { return withI },
    get withEun () { return withEun },
    get withRo () { return withRo },
    get yawTo () { return yawTo }
  }
  // ---- KIT end ----
  reconnectTimer = null
  if (shared.offline || shuttingDown) return
  shared.status = 'connecting'
  log('info', BdsSignal.isServerAddress(targetHost()) ? `서버 ${targetHost()} 에 접속 시도 중...` : '친구 월드에 접속 시도 중...')

  // Log in first (no deadline), so the Xbox lookups' 15s timeout never includes typing the code.
  // Tokens are cached in auth-cache/, so this only asks once.
  // The code also shows up on the web page (Xbox 계정), so it can be done from there.
  const accountKey = account.key()
  const authflow = new Authflow(accountKey, PROFILES, AUTH_OPTIONS, (data) => {
    account.noteBotCode(data, authflow)
    log('auth', `브라우저에서 ${data.verification_uri} 에 접속해 코드 ${data.user_code} 를 입력하고, 봇용 Microsoft 계정으로 로그인하세요. (웹 페이지의 'Xbox 계정' 칸에도 나와요)`)
  })
  try {
    await authflow.getXboxToken()
  } catch (err) {
    account.botLoginDone(err)
    if (account.key() !== accountKey) return // switched accounts meanwhile: that start() takes over
    log('error', `Microsoft 로그인 실패: ${err.message}`)
    if (!shared.offline) { shared.status = 'waiting'; reconnectTimer = setTimeout(start, (config.reconnectDelaySec || 15) * 1000) }
    return
  }
  account.botLoginDone(null)
  if (account.key() !== accountKey) return // a web login switched accounts meanwhile: that start() takes over
  account.learnProfile(authflow, accountKey)
  if (shared.offline || shuttingDown) { shared.status = 'offline'; return } // "disconnect" pressed while logging in

  proto12670.onUnreadablePacket((name, err) => log('warn', `서버가 보낸 '${name}' 패킷을 읽지 못해 건너뛰었어요 (1.26.70 임시 지원): ${err.message}`))
  const clientOptions = {
    username: accountKey,
    profilesFolder: PROFILES,
    authflow,
    ...AUTH_OPTIONS,
    world: {
      pickSession: (sessions) => {
        const chosen = pickSession(sessions)
        shared.world = chosen.customProperties?.worldName || null
        shared.host = chosen.customProperties?.hostName || null
        // skipPing leaves the library on its default version: speak the world's own version when we know it
        const version = proto12670.pickVersion(chosen.customProperties?.version)
        if (version) clientOptions.version = version
        else delete clientOptions.version
        log('info', `프로토콜 버전: ${version || `${chosen.customProperties?.version || '?'} 모름 → 기본값`}`)
        joinedWorld()
        return chosen
      }
    },
    skipPing: true
  }
  const serverAddress = BdsSignal.isServerAddress(targetHost()) ? targetHost() : null
  shared.address = serverAddress
  if (serverAddress) { // a server's address (a Bedrock Dedicated Server, e.g. the world the manager hosts): straight there
    delete clientOptions.world
    let info
    try { info = await BdsSignal.probe(serverAddress) } catch (err) {
      log('error', `${serverAddress} 서버에 닿지 않아요: ${err.message}`)
      if (!shared.offline) { shared.status = 'waiting'; reconnectTimer = setTimeout(start, (config.reconnectDelaySec || 15) * 1000) }
      return
    }
    if (shared.offline || shuttingDown) { shared.status = 'offline'; return }
    shared.world = info.level || null
    shared.host = info.name || serverAddress
    const version = proto12670.pickVersion(info.version)
    if (version) clientOptions.version = version
    log('info', `서버 ${serverAddress} (${shared.host} / ${shared.world || '?'} / ${info.version || '?'}, ${info.players ?? '?'}/${info.maxPlayers ?? '?'}명), 프로토콜 버전: ${version || '기본값'}`)
    clientOptions.transport = 'nethernet'
    clientOptions.nethernet = { networkId: '1', signalling: 'services', _signallingProtocol: 'http', _signallingHost: serverAddress }
    joinedWorld()
  }
  if (data.skin) clientOptions.skinData = { ...(clientOptions.skinData || {}), ...Skin.loginSkin(data.skin) } // (our own skin, set on the web page)
  const client = bedrock.createClient(clientOptions)
  client.on('packet_violation_warning', p => log('warn', `서버가 잘못된 패킷이래요: ${JSON.stringify(p, (k, v) => typeof v === 'bigint' ? String(v) : v).slice(0, 300)}`))
  shared.client = client

  const state = {
    me: { runtimeId: null, pos: null, yaw: 0, pitch: 0, health: null, maxHealth: 20, hunger: null },
    entities: new Map(), // player runtime_id -> { name, pos }
    names: new Map(), // username(lowercase) -> runtime_id
    mobs: new Map(), // mob runtime_id -> { type, pos }
    uniqueToRuntime: new Map(), // unique_id -> runtime_id (remove_entity uses unique ids)
    online: new Map(), // player uuid -> name (everyone in the world, near or far)
    items: new Map(), // item network id -> name
    inventory: [],
    tick: 0n,
    time: null,
    daylightCycle: true,
    phase: null, // 'day' | 'night'
    weather: { rain: false, thunder: false },
    mobAlerts: new Map(), // `${mobId}:${player}` -> last alert ms
    lastProgress: { pos: null, at: 0 },
    stayCooldownUntil: 0,
    loop: null,
    spawned: false,
    ended: false
  }

  const myName = () => client.profile?.name || account.info().gamertag || accountKey
  // several of our bots in one world (manager.js): world-wide alerts come from one of them
  const worldVoice = () => speaksForWorld(myName(), [...state.online.values()])
  // alerts about one player (biome, mobs near them): from the bot of ours closest to them; one we can't see is far away
  function closestBotTo (pos) {
    if (!pos || !state.me.pos || !siblings.length) return true
    const mine = dist3d(state.me.pos, pos); const me = String(myName() || '').toLowerCase()
    for (const e of state.entities.values()) {
      if (!isSibling(e.name) || !e.pos) continue
      const d = dist3d(e.pos, pos)
      if (d < mine - 0.5 || (Math.abs(d - mine) <= 0.5 && e.name.toLowerCase() < me)) return false
    }
    return true
  }

  // in the game chat (and Discord): answers to commands, item requests, day / night, reminders
  function say (message, toDiscord = true) {
    if (!state.spawned) return
    if (toDiscord && !String(message).startsWith('[디스코드]')) discordOut('alert', `🤖 ${escapeMd(message)}`)
    client.queue('text', {
      needs_translation: false,
      category: 'authored',
      type: 'chat',
      source_name: myName(),
      message,
      xuid: '',
      platform_chat_id: '',
      has_filtered_message: false
    })
  }

  // everything else the bot has to tell (arrived in a biome, put armor on, running from a mob, died...): Discord, and
  // the game chat only with !chat all (it covered the players' chat)
  function notify (message) {
    if (!state.spawned) return
    discordOut('alert', `🤖 ${escapeMd(message)}`)
    if (data.settings.chat === 'all') say(message, false)
  }

  function findPlayer (name) {
    const id = state.names.get(String(name).toLowerCase())
    return id ? state.entities.get(id) : null
  }

  function nearestPlayer (maxDistance) {
    let best = null
    for (const e of state.entities.values()) {
      if (isSibling(e.name)) continue // (our other bots: side by side they'd stare at each other, not at the player)
      const d = dist3d(e.pos, state.me.pos)
      if (d <= maxDistance && (!best || d < best.d)) best = { ...e, d }
    }
    return best
  }

  function setPos (id, x, y, z) {
    const e = state.entities.get(id) || state.mobs.get(id) || state.droppedItems?.get(id)
    if (!e) return
    // how fast it's going (blocks per second; for dodging wither skulls): from the last two positions
    const now = Date.now()
    const last = e.posAt || e.seenAddAt // (the first move: from where it appeared)
    if (e.pos0 && now - e.at0 > 120) { const dt = (now - e.at0) / 1000; e.vel = { x: ((x ?? e.pos.x) - e.pos0.x) / dt, y: ((y ?? e.pos.y) - e.pos0.y) / dt, z: ((z ?? e.pos.z) - e.pos0.z) / dt } } else if (e.pos0 && e.vel) { /* (the server's own, until we've seen it fly a while) */ } else if (last && now - last > 20 && now - last < 1000) { const dt = (now - last) / 1000; e.vel = { x: ((x ?? e.pos.x) - e.pos.x) / dt, y: ((y ?? e.pos.y) - e.pos.y) / dt, z: ((z ?? e.pos.z) - e.pos.z) / dt } }
    // a wither charging (below half it does so by the clock: tasks/combat.js clockMove)
    if (/wither$/.test(e.type || '') && e.vel && now - (e.dashAt || 0) > 2000 && Math.hypot(e.vel.x, e.vel.y, e.vel.z) > 27) { e.dashAt = now; e.volley = 0; if (state.boss?.half) log('boss', `위더 돌진 (${dist3d(e.pos, state.me.pos).toFixed(0)}블록)`) }
    e.posAt = now
    if (x !== undefined) e.pos.x = x
    if (y !== undefined) e.pos.y = y
    if (z !== undefined) e.pos.z = z
  }

  // ---- packets: world & self ----
  // ---- loading screen ----
  // Recent clients tell the server when their loading screen starts and ends. Until the end arrives the server
  // keeps a 'loading_screen' ability layer on the player, which stops it from moving or using items.
  function loadingScreen (type, id) { // type 1 = start, 2 = end
    try {
      client.queue('serverbound_loading_screen', { type, loading_screen_id: id })
      log('move', `로딩 화면 ${type === 1 ? '시작' : '끝'} 신호 보냄${id !== undefined ? ` (id ${id})` : ''}`)
    } catch (err) { log('warn', `로딩 화면 신호 실패: ${err.message}`) }
  }
  // Going through a portal (or respawning in another dimension): the server sends change_dimension, then the new
  // dimension's chunks. Like a real client we stand still until the ground around us has arrived, then end the
  // loading screen and send player_action dimension_change_ack. Until that ack the server ignores our movement
  // (live: no corrections at all, our own guess drifted into the netherrack and we suffocated; dying there then
  // got us kicked with unexpected_packet).
  client.on('change_dimension', p => {
    const dim = DIMENSIONS[p.dimension] || 'overworld'
    const from = state.world?.dimension
    state.world?.changeDimension(dim)
    state.settledAt = Date.now()
    // everything we knew about is in the old dimension
    state.mobs.clear(); state.droppedItems?.clear(); state.hunt = null; state.assist = null
    for (const [id, e] of state.entities) { if (e.name) state.names.delete(e.name.toLowerCase()); state.entities.delete(id) }
    state.pf = null; state.nav = null; state.dig = null; state.place = null; state.flee = null; state.stepIn = null
    // (a respawn into another dimension comes without a loading screen id: sending the loading screen then got us
    //  kicked with unexpected_packet)
    if (p.loading_screen_id != null) loadingScreen(1, p.loading_screen_id)
    // (live, the position given was about our feet, not our eyes like move_player: the server corrects the rest)
    state.me.pos = { ...p.position, y: p.position.y + EYE_HEIGHT }
    state.dimChange = { at: Date.now(), id: p.loading_screen_id, dim, from }
    log('move', `차원 이동: ${DIM_KO[from] || from || '?'} → ${DIM_KO[dim] || dim} (${fmt(p.position)})`)
  })
  // called every tick while a dimension change is pending: done once the chunk we stand in has arrived (2s at least,
  // 15s at most)
  function checkDimChange () {
    const c = state.dimChange
    if (!c) return
    const waited = Date.now() - c.at
    const f = toFeet(state.me.pos)
    const loaded = state.world.blockAt(Math.floor(f.x), Math.floor(f.y), Math.floor(f.z)) != null
    if (waited < 2000 || (!loaded && waited < 15000)) return
    state.dimChange = null
    if (c.id != null) loadingScreen(2, c.id)
    const zero = { x: 0, y: 0, z: 0 }
    client.queue('player_action', { runtime_entity_id: BigInt(state.me.runtimeId), action: 'dimension_change_ack', position: zero, result_position: zero, face: 0 })
    log('move', `차원 이동 완료 신호 보냄 (${(waited / 1000).toFixed(1)}초, 땅 ${loaded ? '받음' : '아직'})`)
    if (c.from && c.from !== c.dim) notify(`${DIM_KO[c.from] || c.from}에서 ${withRo(DIM_KO[c.dim] || c.dim)} 넘어왔어요${state.dead ? ' (죽어서 리스폰)' : ''}: ${fmt(toFeet(state.me.pos))}`)
    if (state.dead) { state.respawnRequestedAt = 0; setTimeout(() => { if (state.dead) requestRespawn() }, 300) }
    onDimensionArrived(c)
  }

  // ---- what the server says about our ability to move (diagnostics) ----
  client.on('update_client_input_locks', p => {
    const locked = Object.entries(p.locks || {}).filter(([, v]) => v).map(([k]) => k)
    log('move', `서버 입력 잠금: ${locked.length ? locked.join(', ') : '없음'}`)
    state.inputLocks = locked
  })
  client.on('update_abilities', p => {
    if (String(p.entity_unique_id) !== String(state.me.uniqueId)) return
    const layers = (p.abilities || []).map(l => {
      const on = Object.entries(l.enabled || {}).filter(([, v]) => v).map(([k]) => k)
      return `${l.type}(걷기속도 ${Number(l.walk_speed).toFixed(2)}${on.length ? ', ' + on.join('/') : ''})`
    })
    state.abilityLayers = (p.abilities || []).map(l => l.type)
    log('move', `서버 능력 레이어: ${layers.join(' | ') || '없음'} / 권한 ${p.permission_level}`)
  })
  client.on('update_player_game_type', p => log('move', `게임 모드 변경: ${p.gamemode}`))
  client.on('set_player_game_type', p => log('move', `게임 모드 변경: ${p.gamemode}`))
  client.on('set_entity_data', p => {
    const mob = state.mobs.get(String(p.runtime_entity_id))
    if (mob) { noteMobProps(mob, p.properties); noteMobData(mob, p.metadata) }
    if (String(p.runtime_entity_id) !== state.me.runtimeId) return
    // air supply (in ticks; 300 = 10 bubbles): shown by !health / !air and on the web page
    for (const m of p.metadata || []) {
      if (m.key === 'air' && Number.isFinite(Number(m.value))) state.me.air = Number(m.value)
      if (m.key === 'max_airdata_max_air' && Number(m.value) > 0) state.me.maxAir = Number(m.value)
    }
    const ext = (p.metadata || []).find(m => m.key === 'flags_extended')?.value
    // (flags_extended.sleeping is NOT used: live it flipped every few seconds while awake and sneaking with a shield)
    void ext
    // the player's own flags byte: bit 2 shows up while asleep in a bed — but it also flips while sneaking (live:
    // "asleep / awake" every few seconds with the shield up), so only believe it right after we used a bed, and for waking up
    const pf = (p.metadata || []).find(m => m.key === 'player_flags')
    if (pf && Number.isFinite(Number(pf.value))) {
      const v = Number(pf.value)
      if (v !== state.playerFlags) { state.playerFlags = v; log('move', `player_flags=${v}`) }
      const bedJustUsed = state.sleepTask?.clickedAt && Date.now() - state.sleepTask.clickedAt < 5000
      if ((v & 2) && bedJustUsed) onSleepingFlag(true)
      else if (!(v & 2) && state.sleeping) onSleepingFlag(false)
    }
    // right after using a bed: log what the server says about us (to see how it tells us we're asleep)
    if (state.sleepTask?.clickedAt && Date.now() - state.sleepTask.clickedAt < 3000) {
      log('info', `침대 사용 뒤 상태 값: ${(p.metadata || []).map(m => `${m.key}=${typeof m.value === 'object' ? JSON.stringify(m.value, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 80) : m.value}`).join(' ').slice(0, 400)}`)
    }
    const flags = (p.metadata || []).find(m => m.key === 'flags')?.value
    if (!flags || typeof flags !== 'object') return
    // head under water: 'breathing' goes off (fast swimming watches this to come up for air)
    if (flags.breathing !== undefined) {
      const b = !!flags.breathing
      if (!b && state.me.breathing !== false) state.me.airLostAt = Date.now()
      state.me.breathing = b
    }
    // 'moving'/'action'(using an item)/'sprinting'/'breathing'/'swimming' flip all the time; only log the other flags changing
    const on = Object.entries(flags).filter(([k, v]) => v === true && !['moving', 'action', 'sprinting', 'breathing', 'swimming'].includes(k)).map(([k]) => k)
    const key = on.sort().join(',')
    if (key === state.selfFlagsKey) return // only log changes
    state.selfFlagsKey = key
    log('move', `봇 상태 플래그: ${on.join(', ') || '없음'}`)
  })

  client.on('start_game', p => {
    state.me.runtimeId = String(p.runtime_entity_id)
    state.me.uniqueId = String(p.entity_id)
    try { state.world?.handleStartGame(p) } catch (err) { log('warn', `블록 정보 준비 실패: ${err.message}`) }
    state.me.pos = { ...p.player_position }
    log('move', `게임 모드: ${p.player_gamemode} (월드 기본 ${p.world_gamemode})`)
    loadingScreen(1)
    // number our input packets from the server's own tick, like the real client
    try { if (p.current_tick !== undefined) state.tick = BigInt(p.current_tick) } catch {}
    const rule = (p.gamerules || []).find(r => r.name === 'dodaylightcycle')
    if (rule) state.daylightCycle = !!rule.value
    state.weather = { rain: p.rain_level > 0, thunder: p.lightning_level > 0 }
    state.weatherLevels = { rain: p.rain_level, lightning: p.lightning_level }
    log('weather', `접속 시 날씨 값: 비 ${Number(p.rain_level).toFixed(3)}, 번개 ${Number(p.lightning_level).toFixed(3)} → ${p.lightning_level > 0 ? '뇌우' : p.rain_level > 0 ? '비' : '맑음'}`)
    log('info', `월드 정보 수신. 시작 위치 ${fmt(toFeet(state.me.pos))}`)
  })

  client.on('game_rules_changed', p => {
    const rule = (p.rules || []).find(r => r.name === 'dodaylightcycle')
    if (rule) state.daylightCycle = !!rule.value
  })

  client.on('creative_content', p => {
    creativeRaw = { groups: p.groups || [], items: p.items || [] }; creativeOf = null
    log('info', `크리에이티브 목록을 받았어요: 아이템 ${creativeRaw.items.length}개, 묶음 ${creativeRaw.groups.length}개`)
  })
  client.on('item_registry', p => {
    creativeOf = null
    for (const it of p.itemstates || []) state.items.set(it.runtime_id, shortName(it.name))
    knownItems = [...new Set(state.items.values())].filter(n => n && !/^(element_\d|info_update|reserved|unknown|client_request|chemistry|compound|lab_table|material_reducer|element_constructor|camera$|.*_placeholder)/.test(n)).sort()
  })

  client.on('spawn', () => {
    loadingScreen(2) // the world is loaded: let the server lift the loading-screen restrictions
    state.spawned = true
    state.settledAt = Date.now() // (every mob round us arrives now: none of them "appeared")
    shared.connected = true
    shared.status = 'connected'
    shared.since = Date.now()
    current = api
    log('info', `스폰 완료! (${myName()})`)
    discordOut('alert', `🟢 ${escapeMd(shared.host || '')} 님의 월드${shared.world ? ` (${escapeMd(shared.world)})` : ''}에 접속했어요`)
    notify(`${myName()} 봇이 접속했어요. ${PREFIX}help 로 명령어를 볼 수 있어요.`)
    state.loop = setInterval(tick, 50) // 20 ticks/s
  })

  // effects on us (wither, poison, regeneration…): { id → { amp, until } } — healCheck drinks milk / eats golden apples
  client.on('mob_effect', p => {
    if (String(p.runtime_entity_id) !== state.me.runtimeId) return
    state.me.effects = state.me.effects || new Map()
    if (p.event_id === 'remove') state.me.effects.delete(p.effect_id)
    else state.me.effects.set(p.effect_id, { amp: p.amplifier, until: Date.now() + Math.max(0, p.duration) * 50 })
    if ([10, 19, 20].includes(p.effect_id)) log('info', `효과 ${{ 10: '재생', 19: '독', 20: '시듦' }[p.effect_id]} ${p.event_id}${p.event_id === 'remove' ? '' : ` (${p.amplifier + 1}단계, ${(p.duration / 20).toFixed(0)}초)`}`)
  })
  client.on('update_attributes', p => {
    if (String(p.runtime_entity_id) !== state.me.runtimeId) { // a mob's health (the wither's: which phase it's in)
      const mob = state.mobs.get(String(p.runtime_entity_id))
      const h = mob && (p.attributes || []).find(a => a.name === 'minecraft:health')
      if (h) { if (mob.health != null && h.current < mob.health) mob.hurtAt = Date.now(); mob.health = h.current; mob.maxHealth = h.max; if (/wither$/.test(mob.type) && Date.now() - (mob.hpLogAt || 0) > 1000) { mob.hpLogAt = Date.now(); log('boss', `위더 체력 ${h.current}/${h.max}`) } }
      noteMobAttrs(mob, p.attributes)
      return
    }
    for (const a of p.attributes || []) {
      if (a.name === 'minecraft:health') {
        noteHurt(state.me.health, a.current)
        state.me.health = a.current; state.me.maxHealth = a.max
        if (a.current <= 0) onDeath(); else if (state.dead && state.respawnRequestedAt) onAlive()
      }
      if (a.name === 'minecraft:absorption') { state.me.absorption = a.current }
      if (a.name === 'minecraft:player.hunger') { state.me.hunger = a.current; onHungerChanged() }
    }
  })
  // lost health: say how much and what was round us (to see which mobs get hits in — asked for: no hits at all)
  function noteHurt (before, now) {
    if (before == null || now == null || now >= before || state.dead || !state.me.pos) return
    const f = toFeet(state.me.pos)
    const near = [...state.mobs.values()].filter(m => HOSTILE_IDS.includes(shortName(m.type)) && dist3d(m.pos, f) < 16).map(m => ({ t: mobLabel(shortName(m.type)), d: dist3d(m.pos, f) })).sort((a, b) => a.d - b.d).slice(0, 4)
    log('hurt', `체력 ${before} → ${now} (-${+(before - now).toFixed(1)})${near.length ? `, 가까운 몹: ${near.map(n => `${n.t} ${n.d.toFixed(1)}`).join(', ')}` : ''}${state.shieldUp ? ' · 방패 듦' : ''}`)
    state.hurtLog = [...(state.hurtLog || []).filter(h => Date.now() - h.at < 600000), { at: Date.now(), d: before - now }]
  }
  client.on('set_health', p => {
    noteHurt(state.me.health, p.health)
    state.me.health = p.health
    if (p.health <= 0) onDeath(); else if (state.dead && state.respawnRequestedAt) onAlive()
  })

  const itemName = it => state.items.get(it.network_id) || `item#${it.network_id}`
  // keep the raw item too: using an item means sending it back exactly as the server described it
  const toSlot = it => (it?.network_id ? { name: itemName(it), count: it.count, raw: it } : null)
  // every window the server describes (inventory = hotbar 0-8 + backpack 9-35, armor, offhand, ...)
  state.windows = {}
  state.invEvents = [] // recent inventory-related packets, shown on the web page for troubleshooting
  function invEvent (text) {
    state.invEvents.push({ at: Date.now(), text })
    if (state.invEvents.length > 30) state.invEvents.shift()
    log('inv', text)
  }
  const itemText = it => (it ? `${itemLabel(it.name)} x${it.count}` : '빈칸')
  client.on('inventory_content', p => {
    const w = String(p.window_id)
    noteValuables()
    const slots = (p.input || []).map(toSlot)
    state.windows[w] = slots
    if (w === 'inventory') { state.inventory = slots; state.invAt = Date.now(); onInventoryChanged() }
    if (w === 'armor') onArmorChanged()
    const filled = slots.map((it, i) => it && `${i + 1}:${itemText(it)}`).filter(Boolean)
    invEvent(`인벤토리 전체 수신 [${w}${p.container ? '/' + p.container.container_id : ''}] ${slots.length}칸, 찬 칸: ${filled.join(', ') || '없음'}`)
  })
  client.on('inventory_slot', p => {
    const w = String(p.window_id)
    noteValuables()
    state.windows[w] = state.windows[w] || []
    state.windows[w][p.slot] = toSlot(p.item)
    if (w === 'inventory') { state.inventory[p.slot] = state.windows[w][p.slot]; state.invAt = Date.now(); onInventoryChanged(p.slot) }
    if (w === 'armor') onArmorChanged()
    invEvent(`칸 변경 [${w}${p.container ? '/' + p.container.container_id : ''}] ${p.slot + 1}번 칸 → ${itemText(toSlot(p.item))}`)
  })
  client.on('player_hotbar', p => {
    if (p.select_slot) state.selectedSlot = p.selected_slot
  })
  // dropped items near the bot, and who picked them up
  state.droppedItems = new Map() // item entity runtime id -> { name, count, pos }
  client.on('add_item_entity', p => {
    const it = toSlot(p.item)
    if (!it) return
    const id = String(p.runtime_entity_id)
    state.droppedItems.set(id, { name: it.name, count: it.count, pos: { ...p.position }, raw: it.raw, uid: p.entity_id_self !== undefined ? String(p.entity_id_self) : undefined })
    if (p.entity_id_self !== undefined) state.uniqueToRuntime.set(String(p.entity_id_self), id) // remove_entity uses this id
    const d = state.me.pos ? dist3d(p.position, state.me.pos) : Infinity
    if (d <= 8) invEvent(`봇 근처 ${d.toFixed(1)}블록에 아이템 떨어짐: ${itemText(it)}`)
  })
  client.on('take_item_entity', p => {
    const id = String(p.runtime_entity_id)
    const it = state.droppedItems.get(id)
    state.droppedItems.delete(id)
    const who = String(p.target) === state.me.runtimeId ? '봇' : (state.entities.get(String(p.target))?.name || `엔티티 ${p.target}`)
    if (it && (who === '봇' || (state.me.pos && dist3d(it.pos, state.me.pos) <= 8))) invEvent(`${withI(who)} ${itemText(it)} 주움`)
    if (it && who === '봇') addPickedUp(it)
    // ancient debris picked up while on the nether road (whichever way: dug and walked over, or gone to fetch): tell
    // everyone in the game chat (and Discord) — asked for
    if (it && who === '봇' && isOreItem(it.name) && workData()?.active && workHere()) {
      const D = workData(); const ko = D.kind ? kindOf(D).ko : '고대의 잔해'
      D.stats.debrisPicked = (D.stats.debrisPicked || 0) + it.count; saveData()
      const tell = D.kind === 'diamond' ? roadSay : say // (diamonds come by the dozen: Discord only)
      tell(`${withEul(ko)} 주웠어요! (${D.kind ? `${mineGot(D)}/${D.want}개` : `지금까지 ${D.stats.debrisPicked}개`})`)
    }
  })
  // This server doesn't always send the slot update when we pick something up (seen: none for 2+ minutes), so
  // put it in ourselves the way the game does: onto a matching stack first, else the first empty slot (hotbar
  // first). The next full inventory from the server replaces our guess.
  // tell the server our inventory doesn't match (what a client does when it's unsure): it answers with the whole
  // inventory, real slots and stack ids — this server doesn't send them after a pickup by itself
  function askInventory () {
    if (state.invAskTimer) return
    state.invAskTimer = setTimeout(() => {
      state.invAskTimer = null
      client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'inventory_mismatch', actions: [] } })
      log('inv', '인벤토리를 다시 보내 달라고 했어요 (주운 아이템 확인)')
    }, 400)
  }
  function addPickedUp (it) {
    const max = state.world?.registry?.itemsByName?.[it.name]?.stackSize ?? 64
    let left = it.count
    const changed = []
    for (let i = 0; i < 36 && left > 0; i++) {
      const s = state.inventory[i]
      if (!s || s.name !== it.name || s.count >= max) continue
      const add = Math.min(left, max - s.count)
      state.inventory[i] = { ...s, count: s.count + add, raw: { ...s.raw, count: s.count + add } }
      left -= add; changed.push(i)
    }
    for (let i = 0; i < 36 && left > 0; i++) {
      if (state.inventory[i]) continue
      const n = Math.min(left, max)
      state.inventory[i] = { name: it.name, count: n, raw: { ...it.raw, count: n }, guessed: true }
      left -= n; changed.push(i)
    }
    for (let i = 0; i < 36; i++) if (state.inventory[i] === undefined) state.inventory[i] = null
    if (changed.length) invEvent(`주운 아이템을 인벤토리에 넣었어요 (서버 확인 전): ${changed.map(i => `${i + 1}번 칸`).join(', ')}`)
    if (changed.length) askInventory()
    for (const i of changed) onInventoryChanged(i)
    if (armorSlotOf(it.name) >= 0 || it.name === 'shield') setTimeout(() => { checkArmor(); shieldTick() }, 300) // new armor / shield: put it on now
  }

  client.on('set_time', p => { state.time = p.time })
  // 1.26 sends the time as "world clocks": a list once (initialize_registry), then periodic sync_state updates.
  // Use the clock whose name looks like the day/overworld clock, else the first one.
  state.clocks = new Map() // id -> name
  client.on('sync_world_clocks', p => {
    if (p.payload_type === 'initialize_registry') {
      for (const c of p.clocks || []) state.clocks.set(String(c.id), c.name)
      const pick = (p.clocks || []).find(c => /overworld|day|time/i.test(c.name)) || p.clocks?.[0]
      if (pick) {
        state.clockId = String(pick.id); state.time = pick.time; state.daylightCycle = !pick.paused
        log('info', `게임 시계: ${[...state.clocks.values()].join(', ')} → '${pick.name}' 사용 (시간 ${pick.time}${pick.paused ? ', 멈춤' : ''})`)
      }
    } else if (p.payload_type === 'sync_state') {
      for (const c of p.sync_states || []) {
        if (state.clockId === undefined) state.clockId = String(c.clock_id)
        if (String(c.clock_id) !== state.clockId) continue
        state.time = c.time; state.daylightCycle = !c.paused
      }
    }
  })

  // ---- weather ----
  const weatherName = w => w.thunder ? '뇌우' : w.rain ? '비' : '맑음'
  // diagnostics: log each kind of level_event the first time it shows up (to learn how this server signals weather)
  state.seenLevelEvents = new Set()
  client.on('level_event', p => {
    const kind = String(p.event)
    if (state.seenLevelEvents.has(kind) || /particle|sound/.test(kind)) return
    state.seenLevelEvents.add(kind)
    log('event', `새 종류의 level_event: ${kind} (data ${p.data})`)
  })
  client.on('level_event', p => {
    const change = { start_rain: ['rain', true], stop_rain: ['rain', false], start_thunder: ['thunder', true], stop_thunder: ['thunder', false] }[p.event]
    if (!change) return
    const [kind, on] = change
    // diagnostics: every weather event as the server sent it (data = intensity, 0..65535), without repeats
    const raw = `${p.event} ${p.data}`
    if (raw !== state.lastWeatherRaw) { state.lastWeatherRaw = raw; log('weather', `서버 날씨 이벤트: ${p.event} (세기 ${p.data})`) }
    if (state.weather[kind] === on) return // servers repeat these; only react to real changes
    state.weather[kind] = on
    if (kind === 'thunder' && on) state.weather.rain = true
    const clock = state.time == null ? '' : ` (게임 시간 ${gameClock(state.time)})`
    log('weather', `날씨: ${weatherName(state.weather)}${clock}`)
    if (!state.spawned || !data.settings.weatherAlerts[kind] || !worldVoice()) return // the first events arrive before spawn
    if (kind === 'thunder') notify(on ? `뇌우가 시작됐어요! 번개와 몬스터를 조심하세요${clock}` : `뇌우가 그쳤어요${clock}`)
    else notify(on ? `비가 오기 시작했어요${clock}` : `비가 그쳤어요${clock}`)
  })

  // ---- death & respawn ----
  // The server sends respawn state 0 ("searching for a spawn point") and then state 1 ("ready to spawn").
  // Like pressing the Respawn button, we answer state 1 with player_action 'respawn' + respawn state 2 ("client ready").
  // We count as alive again once the health goes back above 0; if that doesn't happen we ask again every 5s.
  state.dead = false
  function onDeath (cause, messages) {
    if (!state.dead && state.road && workData()) { // the road carries on after the respawn — unless we keep dying
      const D = workData(); const how = workProgress(D); const cmd = workCmd()
      D.stats.deaths = (D.stats.deaths || 0) + 1
      D.deathTimes = [...(D.deathTimes || []).filter(t => Date.now() - t < 10 * 60000), Date.now()]
      state.road = null
      // (live: 3 deaths in 2 minutes on the way to the start, each one losing a chest's worth of cobblestone)
      if (D.deathTimes.length >= 3) { D.active = false; D.deathTimes = []; notify(`${workName()}: 10분 안에 3번 죽어서 작업을 멈췄어요 (${how}). 위험한 곳인지 확인한 뒤 ${cmd} 로 이어서 해요`) }
      saveData()
    }
    if (state.dead) { if (cause && state.deathLoot && !state.deathLoot.cause) state.deathLoot.cause = cause; return } // the reason came after the health hit 0
    // what happened, for Discord (a moment later: the chat death message may still bring the killer's name)
    if (state.spawned && state.me.pos) {
      const doing = (d => (d === '쉬는 중' ? null : d))(brain.describe())
      const r = state.deathReport = { key: /^death\./.test(cause || '') ? cause : null, killer: (messages || [])[1], pos: toFeet(state.me.pos), doing, hunger: state.me.hunger, air: state.me.air }
      setTimeout(() => sendDeathReport(r), 1500)
    }
    if (state.spawned && state.me.pos) noteDeathLoot(cause)
    if (state.recover && state.deathLoot) state.deathLoot.onRecover = true // (died going back for our things: see startRecover)
    state.dead = true
    state.deadSince = Date.now()
    const wh = state.witherHunt || (Date.now() - (state.witherLeft?.lastSeen || 0) < 1500 ? state.witherLeft : null) // (left a moment ago: the bag emptied as we died)
    state.witherDied = wh && Date.now() - wh.lastSeen < 15000 && state.me.pos ? { pos: wh.lastPos, dim: state.world?.dimension, at: Date.now() } : state.witherDied
    // a wither right where we respawn: 44 deaths in 8 minutes, each within seconds of the last (live 2026-12-28). Dead we're
    // no target and lose nothing more: back a minute later, one more minute each time (5 at most)
    state.campedDeaths = Date.now() - (state.aliveAt || 0) < 45000 && state.me.pos && [...state.mobs.values()].some(m => shortName(m.type) === 'wither' && dist3d(m.pos, state.me.pos) < 64) ? (state.campedDeaths || 0) + 1 : 0
    state.respawnHold = state.campedDeaths ? Date.now() + Math.min(5, state.campedDeaths) * 60000 : 0
    if (state.respawnHold) notify(`살아나자마자 근처의 위더에게 또 죽었어요. ${Math.min(5, state.campedDeaths)}분 뒤에 살아날게요`)
    state.witherFight = null
    state.respawnTries = 0
    state.eat = null
    gotoTarget = null // follow and stay continue after respawn
    if (state.escape) { log('move', '구덩이 탈출 중에 죽었어요'); state.escape.why = '죽음'; state.escape = null; state.dig = null; state.place = null }
    if (state.suicide) { log('info', `스스로 죽었어요 (${state.suicide.text})`); state.suicide.result = 'done'; state.suicide = null; state.place = null }
    const lowHp = state.lowHpExplore && Date.now() - state.lowHpExplore.at < 120000 ? state.lowHpExplore.e : null
    state.lowHpExplore = null
    if (state.explore || lowHp) {
      // exploring stays on the Brain's stack while we're dead (everything else stops); after the respawn going back
      // for our things goes on top of it, and when that's over it carries on by itself (ExploreJob.resume)
      const e = state.explore || lowHp
      notify('죽었어요. 리스폰하면 다시 탐험할게요')
      const kept = state.explore === e && e.job && brain.isRunning(e.job) ? e.job : null
      brain.cancelAll('죽음', { keep: kept }); state.lowHpExplore = null
      if (!kept) { state.explore = { ...e, result: undefined }; brain.start(new ExploreJob(state.explore)) } // (it had stopped for low health)
      state.explore.dead = true
    } else if (state.route) { notify('경로 이동을 멈췄어요 (죽었어요)'); cancelTasks() }
    recoverDied() // (going back for our things when we died: over)
    log('info', `봇이 죽었어요${cause ? ` (${cause})` : ''}. 리스폰을 기다려요`)
  }
  function requestRespawn () {
    if (!state.me.runtimeId || Date.now() < (state.respawnHold || 0)) return
    const rid = BigInt(state.me.runtimeId)
    const zero = { x: 0, y: 0, z: 0 }
    client.queue('player_action', { runtime_entity_id: rid, action: 'respawn', position: zero, result_position: zero, face: -1 })
    client.queue('respawn', { position: zero, state: 2, runtime_entity_id: rid })
    state.respawnRequestedAt = Date.now()
    state.respawnTries = (state.respawnTries || 0) + 1
    log('info', `리스폰 요청 (${state.respawnTries}번째)`)
  }
  function onAlive () {
    if (!state.dead) return
    state.dead = false
    state.aliveAt = Date.now()
    const secs = ((Date.now() - state.deadSince) / 1000).toFixed(0)
    log('info', `리스폰 완료 (${secs}초 만에)`)
    notify('다시 살아났어요!')
    setTimeout(() => { // give the spawn area's chunks a moment to arrive
      if (state.dead || !state.me.pos) return
      state.respawnAt = { ...toFeet(state.me.pos), dim: state.world.dimension }
      if (resupplyAfterDeath()) return // (in a wither fight, with a supply chest: a new kit first — bare-handed to our things, it's waiting there)
      const ej = state.explore?.dead ? state.explore.job : null // (exploring, waiting for us to come back)
      // died working on the nether road with nothing left to work or fight with: the supply chests first, then back
      // for our things (asked for) — the road's own loop does the supplying and starts the recovery after it
      if (state.deathLoot && workData()?.active && workHere() && roadNeeds().length) {
        state.recoverAfterSupply = true
        log('info', '보급품부터 챙기고 죽은 자리로 아이템을 찾으러 갈게요')
        return
      }
      // valuable things dropped where we died: fetch them first (on top of exploring, which then carries on)
      if (startRecover({ parent: ej })) return
      if (ej && brain.isRunning(ej)) ej.carryOn()
    }, 3000)
  }
  client.on('death_info', p => onDeath(p.cause, p.messages))
  function sendDeathReport (r) {
    if (state.deathReport !== r) return
    state.deathReport = null
    let why = r.key ? deathCause(r.key, r.killer) : null
    if (!why) why = r.hunger === 0 ? '굶주린 것 같아요 (서버가 이유를 안 알려줬어요)' : '이유를 몰라요 (서버가 안 알려줬어요)'
    const text = `💀 ${myName()} 죽었어요: ${why}. 위치 ${fmt(r.pos)}${r.doing ? ` (${r.doing}이었어요)` : ''}`
    log('death', text)
    discordOut('alert', escapeMd(text))
  }
  // where we come back after dying (our bed, else the world's spawn): the server says so on joining and when a bed is used
  client.on('set_spawn_position', p => {
    const q = p.player_position; if (p.spawn_type !== 'player' || !q || Math.abs(q.x) > 3e7 || Math.abs(q.z) > 3e7) return // (none: the lowest number there is)
    state.respawnAt = { x: q.x, y: q.y, z: q.z, dim: DIMS[Number(p.dimension)] || 'overworld' }
    log('info', `리스폰 위치: ${q.x}, ${q.y}, ${q.z} (${state.respawnAt.dim})`)
  })
  client.on('respawn', p => {
    if (p.state === 0) { // searching for a spawn point: we're dead (or logged in while dead)
      onDeath()
    } else if (p.state === 1) { // server ready: press "Respawn"
      state.me.pos = { ...p.position }
      state.settledAt = Date.now()
      // died in another dimension: the server moves us first; answering before we've acked that got us kicked
      // (unexpected_packet, live 2026-12-05), so press "Respawn" once the dimension change is done
      if (state.dimChange) state.dimChange.respawnAfter = true
      else if (state.dead) requestRespawn()
    }
  })

  // ---- terrain (world.js keeps the blocks around the bot) ----
  if (process.env.BOT_TEST) { global.__botState = state; global.__botData = data } // offline tests (test/mock.js) look inside
  const world = new World({ version: client.options?.version || '1.26.60', log, sampleDir: config.saveChunkSamples === false ? null : path.join(LOG_DIR, 'chunk-samples') })
  state.world = world
  const DIMENSIONS = { 0: 'overworld', 1: 'nether', 2: 'end' }
  const DIM_KO = { overworld: '오버월드', nether: '지옥', end: '엔드' }
  client.on('level_chunk', p => {
    world.handleLevelChunk(p)
      .then(req => { if (req && !state.ended) client.queue('subchunk_request', req) })
      .catch(err => world.fail(`청크 처리 오류: ${err.message}`))
  })
  client.on('subchunk', p => { world.handleSubChunk(p).catch(err => world.fail(`섹션 처리 오류: ${err.message}`)) })
  client.on('update_block', p => {
    // (diagnostics) a cobblestone of the road's walls/floor vanishing while we work on it
    if (state.road && (p.layer || 0) === 0) {
      const before = shortName(world.blockAt(p.position.x, p.position.y, p.position.z)?.name || '')
      world.handleUpdateBlock(p)
      const after = shortName(world.blockAt(p.position.x, p.position.y, p.position.z)?.name || '')
      if (before === 'cobblestone' && after !== 'cobblestone' && !workData()?.kind) log('warn', `[${workName()}] 조약돌이 사라졌어요: (${p.position.x}, ${p.position.y}, ${p.position.z}) → ${after}, 캐는 중: ${state.dig ? `${state.dig.name} (${state.dig.pos.x}, ${state.dig.pos.y}, ${state.dig.pos.z}) ${state.dig.phase}` : '없음'}, 내 위치 ${fmt(toFeet(state.me.pos))}`)
      return
    }
    world.handleUpdateBlock(p)
    if ((p.layer || 0) === 0 && state.me.pos) blockPlacedNear(p.position) // (someone walling us in: step away)
  })
  client.on('update_subchunk_blocks', p => world.handleUpdateSubchunkBlocks(p))
  // gravel and sand: gone from where it was as it starts to fall, and there again where it lands (live: neither comes as
  // update_block — the bot thought the cell was empty and kept trying to step into landed gravel)
  client.on('update_block_synced', p => world.handleUpdateBlock(p))
  client.on('block_entity_data', p => world.handleBlockEntity(p))
  client.on('network_chunk_publisher_update', p => world.handlePublisherUpdate(p))
  client.on('biome_definition_list', p => { try { world.handleBiomeDefinitions(p) } catch (err) { log('warn', `바이옴 목록 해석 실패: ${err.message}`) } })

  // ---- packets: players & mobs ----
  client.on('add_player', p => {
    const id = String(p.runtime_id)
    state.entities.set(id, { name: p.username, pos: { ...p.position }, yaw: p.yaw || 0 })
    state.names.set(p.username.toLowerCase(), id)
    if (p.unique_id !== undefined) state.uniqueToRuntime.set(String(p.unique_id), id)
  })

  // mob properties (a pig's climate variant, ...): the server lists each kind's properties once (sync_entity_property,
  // their names and enum values), then sends a mob's values by number in add_entity / set_entity_data
  client.on('sync_entity_property', p => {
    try {
      const v = require('prismarine-nbt').simplify(p.nbt)
      const type = shortName(v.type); if (!type) return
      state.entityProps = state.entityProps || new Map()
      state.entityProps.set(type, (v.properties || []).map(d => ({ name: shortName(d.name), type: d.type, enum: d.enum || null })))
    } catch (err) { log('event', `sync_entity_property 읽기 실패: ${err.message}`) }
  })
  client.on('add_entity', p => {
    const id = String(p.runtime_id)
    state.mobs.set(id, { type: p.entity_type, pos: { ...p.position }, uid: String(p.unique_id), seenAddAt: Date.now(), yaw: p.yaw })
    fishHookAdded(id, p)
    // things that fly straight (wither skulls, fireballs): where it set off, for its speed over the whole way — from one
    // packet to the next the timing jitters (skulls coming at us were taken for misses, and not stepped from)
    if (/wither_skull/.test(p.entity_type)) for (const w of state.mobs.values()) if (/wither$/.test(w.type || '') && w.pos && dist3d(w.pos, p.position) < 5) { if (Date.now() - (w.skullAt || 0) > 2000) { w.volley = (w.volley || 0) + 1; w.inVolley = 0 } w.inVolley = (w.inVolley || 0) + 1; w.volleyOut = /dangerous/.test(p.entity_type) && w.inVolley >= 3; /* (its first half: a blue one ends it — now and then one begins it too) */ w.skullAt = Date.now(); if (/dangerous/.test(p.entity_type)) { w.blueAt = w.skullAt; w.blacks = 0 } else w.blacks = (w.blacks || 0) + 1 } // (when it last fired one; the blue one ends a volley, after three black)
    if (/skull|fireball/.test(p.entity_type)) { const e = state.mobs.get(id); e.pos0 = { ...p.position }; e.at0 = Date.now(); const v = p.velocity; if (v && Math.hypot(v.x, v.y, v.z) > 0.05) e.vel = { x: v.x * 20, y: v.y * 20, z: v.z * 20 } }
    noteMobProps(state.mobs.get(id), p.properties)
    noteMobAttrs(state.mobs.get(id), p.attributes)
    if (/wither(?!_skeleton)/.test(p.entity_type) && state.me.pos) log('boss', `나타남: ${p.entity_type} (${fmt(p.position)}, ${dist3d(p.position, state.me.pos).toFixed(1)}블록)`) // (the wither and its skulls)
    noteMobData(state.mobs.get(id), p.metadata)
    noteMobOrigin(state.mobs.get(id))
    state.uniqueToRuntime.set(String(p.unique_id), id)
    if (isBoatType(p.entity_type)) onBoatAdded(id, p)
  })
  client.on('set_entity_link', p => onEntityLink(p.link))
  // the player we follow swinging: remembered for a moment, to tell which hurt mob they hit (see onMobHurt)
  const noteSwing = id => { const e = state.entities.get(String(id)); if (e?.name && followTarget && sameName(e.name, followTarget)) state.followSwingAt = Date.now() }
  client.on('animate', p => { if (p.action_id === 'swing_arm' || p.action_id === 'critical_hit') noteSwing(p.runtime_entity_id) })
  client.on('entity_event', p => { // e.g. hurt_animation when our hit on a boat counted
    const id = String(p.runtime_entity_id)
    if (p.event_id === 'arm_swing') noteSwing(id)
    if (p.event_id.startsWith('fish_hook')) fishEvent(id, p.event_id)
    if (p.event_id === 'hurt_animation' && state.mobs.has(id)) onMobHurt(id)
    if (p.event_id === 'death_animation' && state.mobs.has(id)) state.mobs.get(id).diedAt = Date.now() // (a watched mob gone: it died)
    if (isBoatType(state.mobs.get(id)?.type) && state.me.pos && dist3d(state.mobs.get(id).pos, state.me.pos) < 8) log('boat', `보트 반응: ${p.event_id}`)
  })

  client.on('move_player', p => {
    const id = String(p.runtime_id)
    if (id === state.me.runtimeId) { serverSetPos(p.position, 'move'); return } // server teleported / corrected us
    setPos(id, p.position.x, p.position.y, p.position.z)
    const e = state.entities.get(id); if (e && Number.isFinite(p.yaw)) e.yaw = p.yaw
  })
  client.on('move_entity', p => {
    const id = String(p.runtime_entity_id)
    setPos(id, p.position.x, p.position.y, p.position.z)
    const mob = state.mobs.get(id)
    if (mob && p.rotation && Number.isFinite(p.rotation.yaw)) mob.yaw = p.rotation.yaw
    const b = state.boat
    if (b?.riding && b.boatId === id && b.pos) {
      const off = dist3d(b.pos, p.position)
      if (off > 1.5) { log('boat', `서버가 보트 위치를 고쳤어요 (${off.toFixed(1)}블록): ${fmt(p.position)}`); b.pos = { ...p.position } } else b.pos.y = p.position.y
    }
  })
  client.on('move_entity_delta', p => {
    setPos(String(p.runtime_entity_id), p.x, p.y, p.z)
    const mob = state.mobs.get(String(p.runtime_entity_id))
    if (mob && p.rot_y != null) mob.yaw = p.rot_y * 360 / 256 // sent as a byte
  })

  // movement diagnostics: how often the server corrects where we think we are
  state.moveDiag = { corrections: 0, serverMoves: 0, lastLogAt: 0 }
  function serverSetPos (pos, kind, said = pos) { // (said: the server's own words, for a tick gone by)
    const before = state.me.pos
    const off = before ? dist3d(before, pos) : 0
    state.me.pos = { ...pos }
    if (off > 16) state.settledAt = Date.now() // (teleported: the mobs where we land arrive at once)
    if (kind !== 'correction') state.sentPos = []
    state.moveDiag.lastServer = { pos: { ...said }, at: Date.now(), off }
    if (kind === 'correction') state.moveDiag.corrections++; else state.moveDiag.serverMoves++
    // a big correction while walking: we weren't where we thought (that's how we slip off edges). Stand still a
    // moment and plan again from where the server says we are (back on our path in a straight line: keep walking it)
    if (kind === 'correction' && off >= 1.5 && (gotoTarget || followTarget) && !state.place) {
      const kept = keepPath(toFeet(pos))
      if (!kept) state.nav = null
      state.holdUntil = Date.now() + (kept || state.boss ? 100 : 500) // (a wither's blasts throw us about: on at once)
    }
    // small corrections are normal while walking (server physics vs our estimate); only log big jumps
    if (off >= 2 && Date.now() - state.moveDiag.lastLogAt > 3000) {
      state.moveDiag.lastLogAt = Date.now()
      log('move', `서버 ${kind === 'correction' ? '위치 보정' : '위치 지정'}: ${fmt(toFeet(pos))} (예측과 ${off.toFixed(1)}블록 차이, 보정 누적 ${state.moveDiag.corrections}회)`)
    }
  }
  // a correction is about the tick it names, which may be long gone: how far off were we THEN, and we are that far off now
  // (live 2026-12-31, a server 0.7 s behind: taken as "now" it threw us 2-4 blocks back on every ladder and we slid down)
  state.sentPos = [] // [{ tick, pos }]: the positions of our last inputs
  client.on('correct_player_move_prediction', p => {
    if (p.prediction_type !== 'player') return
    const i = state.sentPos.findIndex(s => s.tick === BigInt(p.tick ?? -1)); const was = state.sentPos[i]?.pos
    if (!was || !state.me.pos) return serverSetPos(p.position, 'correction')
    const err = { x: p.position.x - was.x, y: p.position.y - was.y, z: p.position.z - was.z }
    const moved = q => ({ x: q.x + err.x, y: q.y + err.y, z: q.z + err.z })
    state.moveDiag.lag = state.sentPos.length - 1 - i
    // a fence or wall between the two: we never got through it, we are where the server says (live 2027-01-01: a gate shut
    // on us, the server had bot_1 inside its field and we planned on from outside, 30 s at a time)
    const walled = state.pf?.wallBetween(toFeet(p.position), toFeet(moved(state.me.pos)))
    state.sentPos = state.sentPos.slice(i).map(s => ({ tick: s.tick, pos: walled ? { ...p.position } : moved(s.pos) })) // (the next ones on their way don't know of this one yet)
    if (walled) state.nav = state.navJob = null
    serverSetPos(walled ? p.position : moved(state.me.pos), 'correction', p.position)
  })

  client.on('remove_entity', p => {
    const uid = String(p.entity_id_self)
    const id = state.uniqueToRuntime.get(uid) || uid
    state.uniqueToRuntime.delete(uid)
    const e = state.entities.get(id)
    if (e) { state.names.delete(e.name.toLowerCase()); state.entities.delete(id) }
    const goneMob = state.mobs.get(id)
    state.mobs.delete(id)
    if (goneMob) { onMobGone(id, goneMob); watchGone(goneMob) }
    // an item on the ground vanished without being picked up: usually the server merged it into a stack of the
    // same item next to it, so add its count there (picking that one up then gives the right number)
    const gone = state.droppedItems.get(id)
    if (gone) {
      state.droppedItems.delete(id)
      let into = null
      for (const it of state.droppedItems.values()) if (it.name === gone.name && dist3d(it.pos, gone.pos) < 2.5 && (!into || dist3d(it.pos, gone.pos) < dist3d(into.pos, gone.pos))) into = it
      if (into) into.count += gone.count
    }
  })

  client.on('player_list', p => {
    // The decoder gives `records` as a plain array of { type: 'add' | 'remove', uuid, username, ... }
    const records = Array.isArray(p.records) ? p.records : (p.records?.records || [])
    for (const r of records) {
      if (r.type === 'add' && r.username) {
        // their face for the web map (8×8 PNG out of the skin; only the face is kept)
        try {
          const sk = r.skin_data?.skin_data || r.skin_data
          const f = WebAssets.faceFromSkin(sk)
          if (f) {
            state.skins = state.skins || new Map(); state.skins.set(r.username.toLowerCase(), f)
            // (the whole skin, for the 3D view's players — only the standard layouts)
            if ([64, 128].includes(sk.width) && [32, 64, 128].includes(sk.height)) { state.skinsFull = state.skinsFull || new Map(); state.skinsFull.set(r.username.toLowerCase(), WebAssets.encodePng(sk.width, sk.height, sk.data)) }
          }
        } catch {}
        const isNew = !state.online.has(r.uuid)
        state.online.set(r.uuid, r.username)
        if (isNew && r.username !== myName()) {
          log('join', `${r.username} 님이 들어왔어요`)
          // the first list arrives before spawn with everyone already online: don't greet those
          if (state.spawned && config.greet !== false && !isSibling(r.username) && worldVoice()) notify(`${r.username}님 어서 오세요!`)
        }
      } else if (r.type === 'remove') {
        const name = state.online.get(r.uuid)
        state.online.delete(r.uuid)
        if (name && name !== myName()) {
          log('leave', `${name} 님이 나갔어요`)
          if (state.spawned && config.greet !== false && !isSibling(name) && worldVoice()) notify(`${name}님이 나갔어요. 다음에 또 봐요!`)
        }
      }
    }
  })

  // ---- chat ----
  // 1.26.70 added a separate signed 'chat' packet; treat it like a chat-type text packet
  client.on('chat', p => onText({ type: 'chat', source_name: p.author_name || '', message: p.redacted_text || p.scan_text || '' }))
  client.on('text', p => onText(p))
  function onText (p) {
    const from = (p.source_name || '').replace(/§./g, '') // strip color codes like §r
    const msg = p.message || ''
    onDeathMessage(p, msg)
    if (msg.startsWith('tile.bed.') || msg.startsWith('%tile.bed.')) onBedMessage(msg.replace(/^%/, ''))
    else if (msg.includes('tile.bed.')) { // JSON text: {"rawtext":[{"text":"§7"},{"translate":"tile.bed.tooFar"}]}
      const key = msg.match(/tile\.bed\.[A-Za-z]+/)?.[0]
      if (key) onBedMessage(key)
    }
    if (p.type === 'chat' || p.type === 'whisper') log('chat', `<${from}> ${msg}`)
    const sibling = isSibling(from) // another of our bots: neither relayed nor obeyed
    if (p.type === 'chat' && from && from !== myName() && !sibling) discordOut('chat', `**${escapeMd(from)}**: ${escapeMd(msg)}`)
    else if (!sibling) log('server', `${msg}${p.parameters?.length ? ' ' + p.parameters.join(', ') : ''}`)
    if (p.type !== 'chat' || from === myName() || sibling || !msg.startsWith(PREFIX)) return
    const whole = msg.slice(PREFIX.length).trim()
    const line = commandForMe(whole, myName())
    if (line == null) return
    if (line === whole && ONE_BOT_COMMANDS.test(line.split(/\s+/)[0]) && !worldVoice()) return // "!help" / "!remind" with no name: one bot answers
    handleCommand(from, line, say)
  }

  // ---- someone died: say something sad + something encouraging ----
  state.deathSaidAt = new Map() // victim -> time (the same death is often announced twice)
  function onDeathMessage (p, msg) {
    if (config.deathMessages === false) return
    let key = null; let params = p.parameters || []
    const m = /(?:^|%)(death\.[A-Za-z.]+)/.exec(msg)
    if (m) key = m[1]
    else if (msg.includes('"translate":"death.')) { // JSON text form
      try {
        const j = JSON.parse(msg); const t = (j.rawtext || []).find(x => /^death\./.test(x.translate || ''))
        if (t) { key = t.translate; params = (t.with?.rawtext || t.with || []).map(x => x.text ?? x.translate ?? x) }
      } catch {}
    }
    if (!key) return
    const victim = String(params[0] || '').replace(/§./g, '')
    if (!victim) return
    const now = Date.now()
    if (now - (state.deathSaidAt.get(victim) || 0) < 10000) return
    state.deathSaidAt.set(victim, now)
    const cause = deathCause(key, params[1])
    log('death', `${victim} 님이 ${cause} (${key})`)
    if (victim === myName() && state.deathReport) { state.deathReport.key = key; if (params[1]) state.deathReport.killer = params[1] } // more detail for the Discord report
    setTimeout(() => { // after the server's own death message
      if (victim === myName()) notify(pick(SELF_LINES))
      else if (!isSibling(victim) && worldVoice()) notify(`${pick(SAD_LINES)(`${victim}님이 ${cause}`)} / ${pick(CHEER_LINES)}`)
    }, 600)
  }

  // ---- slash commands sent as the bot (e.g. /tp) ----
  const pendingCommands = new Map() // request_id -> { command, reply }
  function runCommand (command, reply = say) {
    const requestId = randomUUID()
    pendingCommands.set(requestId, { command, reply })
    client.queue('command_request', {
      command,
      origin: { type: 'player', uuid: randomUUID(), request_id: requestId, player_entity_id: 0n },
      internal: false,
      version: 'latest'
    })
  }

  client.on('command_output', p => {
    const pending = pendingCommands.get(p.origin?.request_id) || { command: '명령어', reply: say }
    pendingCommands.delete(p.origin?.request_id)
    const ok = p.success_count > 0
    const detail = (p.output || []).map(o => [o.message_id, ...(o.parameters || [])].join(' ')).join(' / ')
    log(ok ? 'info' : 'warn', `${pending.command} → ${ok ? '성공' : '실패'} ${detail}`)
    // only a permission problem needs cheats / operator; other failures (bad syntax, nothing to clear...) say what the game said
    const perm = /permission|commands\.generic\.(unknown|disabled)|cheat/i.test(detail)
    if (!ok) pending.reply(`${pending.command} 실패: ${perm ? '치트가 켜져 있고 봇에게 운영자 권한이 있어야 해요' : '게임이 받아주지 않았어요'} (${detail})`)
  })

  const { checkEat, onHungerChanged, onInventoryChanged, pickFood, startEat, useItemData } = require('./tasks/eat')(bot)

  function sendStackRequest (entry) {
    if (entry.method === 'auth') state.authStackQueue.push(entry.request) // tick() puts it in player_auth_input
    else client.queue('item_stack_request', { requests: [entry.request] })
  }

  const { dropSlots } = require('./tasks/items')(bot)

  const { ARMOR_SLOTS, armorEnchants, armorScore, armorSlotOf, armorTick, checkArmor, equipRequest, finishEquip, itemNbt, nbtVal, onArmorChanged } = require('./tasks/armor')(bot)

  // ---- fighting and hunting ----
  // Combat mode (!combat on) needs a diamond or netherite sword/axe (asks for one otherwise). With it:
  //  - standing about (no walk, follow, route or exploring going on): wander around where combat mode was turned
  //    on, chasing and killing hostile mobs we can see, then picking up what they drop
  //  - on the move: keep going, only hitting hostile mobs that come within reach on the way
  // Creepers, flying/water/boss mobs are left alone (creepers we keep running from).
  // Without combat mode, a stone-or-better sword is used to hunt farm animals for food while we're standing about,
  // when we're short of food — only wild ones: no babies, named, tamed, leashed, saddled or bred-in-love animals,
  // none near fences/walls (a pen) and none within 100 blocks of the world's saved places (someone's home/farm).
  const MELEE_TARGETS = new Set(['zombie', 'zombie_villager_v2', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'parched',
    'wither_skeleton', 'spider', 'cave_spider', 'witch', 'slime', 'magma_cube', 'silverfish', 'endermite', 'vindicator', 'pillager',
    'evocation_illager', 'vex', 'hoglin', 'zoglin', 'piglin_brute', 'piglin', 'zombie_pigman'])
  const FOOD_ANIMALS = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom'])
  const WEAPON_TIER = { wooden: 1, golden: 1, stone: 2, copper: 2, iron: 3, diamond: 4, netherite: 5 }
  const REACH = 3.0 // eyes to the mob's middle
  const COMBAT_MIN_HEALTH = 2 // at or below this (1 heart) no chasing / hunting, only hitting back what is right on us
  const HIT_EVERY_MS = 550 // a mob can't be hurt again for ~0.5s after a hit
  function weaponTier (name) {
    const m = /^([a-z]+)_(sword|axe)$/.exec(name || '')
    return m ? { tier: WEAPON_TIER[m[1]] || 0, kind: m[2] } : null
  }
  // the best weapon in the inventory: { slot, it, tier, kind } (swords beat axes of the same material)
  function bestWeapon (kinds = ['sword', 'axe']) {
    let best = null
    state.inventory.forEach((it, i) => {
      const w = it && weaponTier(it.name)
      if (!w || !kinds.includes(w.kind)) return
      const rank = w.tier * 2 + (w.kind === 'sword' ? 1 : 0) - (toolLeft(it) <= 0.10 ? 0.5 : 0) // (of two the same, not the nearly broken one)
      if (!best || rank > best.rank) best = { slot: i, it, ...w, rank }
    })
    return best
  }
  // { ints: [{index, value}], floats: [...] } → mob.props { climate_variant: 'cold', ... } (by the kind's list)
  function noteMobProps (mob, props) {
    if (!mob || !props) return
    const defs = state.entityProps?.get(shortName(mob.type)) || []
    for (const e of [...(props.ints || []), ...(props.floats || [])]) {
      const d = defs[e.index]; const name = d?.name || `#${e.index}`
      mob.props = mob.props || {}
      mob.props[name] = d?.enum && Number.isInteger(e.value) ? d.enum[e.value] ?? e.value : d?.type === 2 ? !!e.value : e.value
    }
  }
  // a horse's (donkey's, mule's) speed and jump, as the server sends them: add_entity has `value`, update_attributes `current`
  function noteMobAttrs (mob, attrs) {
    if (!mob || !HORSE_TYPES.test(shortName(mob.type))) return
    for (const a of attrs || []) {
      const v = a.current ?? a.value
      if (a.name === 'minecraft:movement') mob.moveSpeed = v
      if (a.name === 'minecraft:horse.jump_strength') mob.jumpStrength = v
      if (a.name === 'minecraft:health' && mob.health == null) { mob.health = v; mob.maxHealth = a.max }
    }
  }
  function noteMobVariantSeen (mob) { // (one log line per kind and variant combination: what the server really sends)
    const k = `${shortName(mob.type)} v=${mob.variant ?? '-'} m=${mob.markVariant ?? '-'}${mob.color != null ? ` c=${mob.color}` : ''} ${JSON.stringify(mob.props || {})} → ${mobVariant(mob)?.ko || '-'}`
    state.variantsSeen = state.variantsSeen || new Set()
    if (state.variantsSeen.has(k) || state.variantsSeen.size > 400) return
    state.variantsSeen.add(k); log('mob', `몹 종류 값: ${k}`)
  }
  function noteMobData (mob, metadata) {
    for (const m of metadata || []) {
      if (m.key === 'flags' && m.value && typeof m.value === 'object') {
        for (const k of ['baby', 'tamed', 'leashed', 'saddled', 'chested', 'inlove', 'sitting', 'no_ai']) if (m.value[k] !== undefined) mob[k] = !!m.value[k]
      }
      if (m.key === 'nametag') { mob.nametag = String(m.value || '').replace(/§./g, '').trim(); mob.named = !!String(m.value || '').trim() }
      if (m.key === 'variant') mob.variant = Number(m.value) // (a villager's profession, a falling block's block)
      if (m.key === 'mark_variant') mob.markVariant = Number(m.value)
      if (m.key === 'color') mob.color = Number(m.value) // (a sheep's wool)
      if (m.key === 'lead_holder_eid') mob.leadHolder = String(m.value) // (the unique id of who holds its lead; -1: nobody)
      if (m.key === 'boundingbox_width' && Number(m.value) > 0) mob.width = Number(m.value) // (slimes, magma cubes: their size)
      if (m.key === 'boundingbox_height' && Number(m.value) > 0) mob.height = Number(m.value)
      if (m.key === 'owner_eid') mob.owned = m.value !== undefined && String(m.value) !== '-1' && String(m.value) !== '0'
    }
    if (mob.type && !HOSTILE_IDS.includes(shortName(mob.type)) || /nautilus/.test(mob.type || '')) noteMobVariantSeen(mob)
    // seen once as someone's (tamed, leashed, named, bred / fed into love mode, born as a baby, saddled...): it stays
    // someone's for good, even after the leash comes off or the baby grows up (remembered across restarts)
    if (mob.uid && !HOSTILE_IDS.includes(shortName(mob.type)) && (mob.baby || mob.tamed || mob.leashed || mob.saddled || mob.chested || mob.inlove || mob.named || mob.owned || mob.sitting) && !keptMob(mob)) {
      data.keptMobs = [...(data.keptMobs || []), mob.uid].slice(-5000)
      state.keptDirty = true
    }
  }
  const keptMob = mob => !!mob.uid && (data.keptMobs || []).includes(mob.uid)
  // 몹 한도 세기 (spawncap.js): how far the nearest player was when we first saw this mob, and whether it appeared right
  // next to one (persistent: an egg, a command...) or picked an item up — remembered by unique id, across reconnects
  function noteMobOrigin (mob) {
    if (!mob || !state.me.pos || NOT_A_MOB.test(shortName(mob.type))) return
    let d = dist3d(mob.pos, state.me.pos)
    for (const e of state.entities.values()) if (e.pos) d = Math.min(d, dist3d(mob.pos, e.pos))
    mob.firstD = d
    const before = data.spawnSeen?.[mob.uid]
    if (before && before.startsWith('pickup:') && SpawnCap.spawnsWith(mob.type, before.slice(7))) { const { [mob.uid]: _gone, ...rest } = data.spawnSeen; data.spawnSeen = rest } // (gear it spawns with after all)
    else if (before) { mob.appeared = before; if (before.startsWith('pickup:')) mob.pickedLabel = itemLabel(before.slice(7)); return }
    const settled = !!state.settledAt && Date.now() - state.settledAt > (config.spawnSettleMs ?? SpawnCap.SETTLE_MS)
    const spawnerNear = () => { // (a few blocks round it only — whole chunks scanned for ten mobs at once slowed a fight)
      const w = state.world; const isSp = state.spawnerSids || (state.spawnerSids = new Map())
      const bx = Math.floor(mob.pos.x); const by = Math.floor(mob.pos.y); const bz = Math.floor(mob.pos.z)
      for (let dy = -5; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) for (let dx = -5; dx <= 5; dx++) {
        const sid = w.stateIdAt(bx + dx, by + dy, bz + dz); if (sid === null || sid === undefined) continue
        let v = isSp.get(sid); if (v === undefined) { v = /^(minecraft:)?(mob_spawner|trial_spawner)$/.test(w.registry?.blockStates?.[sid]?.name || ''); isSp.set(sid, v) }
        if (v) return true
      }
      return false
    }
    const how = SpawnCap.appeared({ type: mob.type, d, settled, spawnerNear: settled && d < SpawnCap.NEAR && spawnerNear() })
    if (!how) return
    mob.appeared = how
    data.spawnSeen = SpawnCap.keep(data.spawnSeen, mob.uid, how)
    log('mob', `${mobLabel(shortName(mob.type))} 나타남: 플레이어에게서 ${d.toFixed(1)}블록 (${fmt(mob.pos)}) → ${how === 'spawner' ? '스포너 몹 (사라질 수 있음)' : '안 사라짐 (스폰 알·명령어·번식 등)'}`)
    if (!state.spawnSaveTimer) state.spawnSaveTimer = setTimeout(() => { state.spawnSaveTimer = null; saveData() }, 5000)
  }
  // a mob's hands / armour (mob_equipment, mob_armor_equipment): something its kind never spawns with, or an item that
  // comes after the mob's own gear, was picked up → that mob never despawns now (remembered like the above)
  function noteMobGear (id, slot, item, where) {
    const mob = state.mobs.get(String(id))
    if (!mob || NOT_A_MOB.test(shortName(mob.type))) return
    const nid = Number(item?.network_id) || 0
    const name = nid ? state.items.get(nid) || `#${nid}` : null
    mob.gear = mob.gear || {}
    const changed = SpawnCap.pickedUp({ type: shortName(mob.type), gear: mob.gear, slot, id: nid, seenAt: mob.seenAddAt })
    if (!changed && !(name && SpawnCap.oddGear(mob.type, name, where))) return
    if (String(mob.appeared || '').startsWith('pickup')) return
    mob.appeared = `pickup:${name}`; mob.pickedLabel = itemLabel(name)
    data.spawnSeen = SpawnCap.keep(data.spawnSeen, mob.uid, mob.appeared)
    log('mob', `${mobLabel(shortName(mob.type))}가 아이템을 주웠어요: ${mob.pickedLabel} (${fmt(mob.pos)}) → 안 사라짐`)
    if (!state.spawnSaveTimer) state.spawnSaveTimer = setTimeout(() => { state.spawnSaveTimer = null; saveData() }, 5000)
  }
  client.on('mob_equipment', p => noteMobGear(p.runtime_entity_id, `${p.window_id}:${p.slot}`, p.item, 'hand'))
  client.on('mob_armor_equipment', p => { for (const k of ['helmet', 'chestplate', 'leggings', 'boots', 'body']) noteMobGear(p.runtime_entity_id, k, p[k], k) })
  // an animal nobody keeps: see the list above
  function wildAnimal (mob) {
    if (mob.baby || mob.tamed || mob.leashed || mob.saddled || mob.chested || mob.inlove || mob.named || mob.owned || mob.no_ai) return false
    if (keptMob(mob)) return false // was someone's at some point (see noteMobData)
    const p = mob.pos
    const t = shortName(mob.type)
    for (const o of state.mobs.values()) { // a baby of its kind close by: these were bred here (a farm)
      if (o !== mob && o.baby && shortName(o.type) === t && dist2d(o.pos, p) < 10) return false
    }
    for (const [, e] of state.entities) { // a player close by (not one of our bots): could be theirs, leave it
      if (e.name && e.name !== myName() && !isSibling(e.name) && e.pos && dist2d(e.pos, p) < 16) return false
    }
    for (const pl of Object.values(data.bookmarks || {})) if (pl && Number.isFinite(pl.x) && placeDim(pl) === state.world.dimension && dist2d(pl, p) < 100) return false // near a saved place (someone's home / farm)
    const bx = Math.floor(p.x); const by = Math.floor(p.y); const bz = Math.floor(p.z)
    for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) for (let dy = -1; dy <= 2; dy++) {
      if (/fence|_wall$|fence_gate/.test(blockInfo(bx + dx, by + dy, bz + dz)?.name || '')) return false // a pen
    }
    return true
  }
  const foodCount = () => state.inventory.reduce((n, it) => n + (it && FOOD.has(it.name) && !FOOD.get(it.name).risky ? it.count : 0), 0)
  // what we're doing that counts as "on the move" (combat then only hits what's in reach)
  const onTheMove = () => !!((gotoTarget && !gotoTarget.hunt && !state.road) || followTarget || state.route || state.explore || state.boat)
  // ---- what the bot is doing: one table instead of lists of flags (docs/statemachine-plan.md, step 2) ----
  // Each task bot.js runs is tracked here with the questions it counts for (tags):
  //   holdsHunt    – no hunting / fighting on our own meanwhile (huntTick)
  //   letsDefend   – … but a hostile mob in reach still gets hit back, with a weapon, never walked after (when every
  //                  task holding hunting says so: onlyDefend)
  //   holdsShield  – the shield stays down (shieldTick)
  //   roadStallOk  – the road isn't stuck, it's waiting on this (the 20s "stuck step" check)
  //   roadWaits    – the road work loop waits until this is over
  //   work         – on a job: no looking at players / glancing about when standing still
  // A new task gets one row here. cancel: what !stop / a new order does to it (rows in the old cancelTasks order).
  // (The tags copied the old lists exactly in step 2. 2026-12-12, asked for: going back for our things, a portal trip,
  //  walking to a chest and staying put only hit back what's on us — a portal trip used to hunt freely, the others not
  //  even hit back: live, bot_2 died to magma cubes on the way back for its things.)
  const brain = new Brain({ log: msg => log('brain', msg) })
  const idleText = d => (d === '쉬는 중' ? '대기 중' : d) // (nothing going on)
  const roadHereActive = () => !!(state.road || (workData()?.active && workHere())) // (the road, or the mine: tasks/mine.js)
  for (const [name, o] of [
    ['탐험', { show: 'hidden', active: () => state.explore, tags: ['holdsShield', 'work'] }], // (shown by the ExploreJob)
    ['경로 이동', { show: 'hidden', active: () => state.route, tags: ['holdsShield', 'work'] }], // (shown by the RouteJob)
    ['아이템 찾으러 가기', { show: 'hidden', order: 3, text: () => `죽은 자리로 아이템 찾으러 가는 중 (${lootText(state.recover.items || [])})`, active: () => state.recover, cancel: () => { log('info', '아이템 찾으러 가기 중지'); state.recover = null }, tags: ['holdsHunt', 'letsDefend', 'holdsShield', 'roadWaits', 'work'] }],
    ['침대 놓기', { show: 'hidden', active: () => state.bedTask, tags: ['holdsHunt', 'holdsShield'] }], // (shown by the SleepJob)
    ['상자 정리', {
      show: 'hidden', // (shown by the ChestJob itself)
      order: 4,
      text: () => { const T = state.chestTask; return `'${T.name}' 상자 정리하는 중 (${({ walk: '가는 중', opening: '여는 중', loading: '여는 중', moving: '옮기는 중' })[T.phase] || T.phase})` },
      active: () => state.chestTask,
      cancel: () => { const T = state.chestTask; state.chestTask = null; if (T.windowId !== undefined) client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'container', server: false }); log('info', '상자 정리 중지') },
      tags: ['holdsHunt', 'letsDefend', 'holdsShield', 'roadStallOk', 'roadWaits', 'work'] // (letsDefend: only while walking, onlyDefend)
    }],
    ['구덩이 탈출', { show: 'hidden', active: () => state.escape, tags: ['holdsHunt', 'holdsShield', 'roadWaits', 'work'] }], // (shown by the EscapeJob)
    ['수선 자리', { show: 'hidden', active: () => mendHolds(), tags: ['holdsHunt', 'holdsShield', 'work'] }], // (at the farm, shown by the MendJob: it does the hitting)
    ['스스로 죽기', { show: 'hidden', active: () => state.suicide, tags: ['holdsHunt', 'holdsShield'] }], // (shown by the SuicideJob)
    ['지옥문 이동', { show: 'hidden', order: 2, text: () => `지옥문으로 ${state.portalTrip.want === 'nether' ? '지옥에' : '지상으로'} 가는 중`, active: () => state.portalTrip, cancel: () => { log('info', '지옥문 이동 중지'); state.portalTrip = null; state.stepIn = null }, tags: ['holdsHunt', 'letsDefend', 'holdsShield', 'roadStallOk', 'roadWaits', 'work'] }],
    ['좌표로 이동', { order: 13, text: () => (gotoTarget.hunt ? '몹에게 가는 중' : `(${Math.round(gotoTarget.x)}, ${Math.round(gotoTarget.z)}) 로 이동 중`), active: () => gotoTarget, tags: ['roadStallOk', 'roadWaits', 'work'] }],
    ['걸어서 이동', { show: 'hidden', active: () => gotoTarget && !gotoTarget.hunt, tags: ['holdsShield'] }], // (walking after a mob doesn't lower the shield)
    ['따라가기', { order: 11, text: () => `${followTarget} 님 따라가는 중`, active: () => followTarget, tags: ['holdsShield'] }],
    ['직접 조종', { show: 'reflex', text: () => '웹에서 직접 조종하는 중', active: () => driving(), tags: ['holdsHunt'], priority: 95 }],
    ['죽음', { show: 'reflex', text: () => '죽음 · 리스폰 기다리는 중', active: () => state.dead, tags: ['holdsHunt'], priority: 100 }],
    ['자는 중', { show: 'reflex', text: () => '침대에서 자는 중', active: () => state.sleeping, tags: ['holdsHunt', 'holdsShield'] }],
    ['침대로 가기', { show: 'hidden', active: () => state.sleepTask, tags: ['holdsHunt', 'holdsShield'] }], // (shown by the SleepJob)
    ['먹기', { show: 'reflex', text: () => `${state.eat.food?.ko || '음식'} 먹는 중`, active: () => state.eat, tags: ['holdsHunt', 'holdsShield', 'roadStallOk', 'roadWaits'], priority: 90 }],
    ['블록 캐기', { show: 'action', active: () => state.dig, tags: ['holdsHunt', 'holdsShield', 'roadStallOk', 'roadWaits'] }],
    ['블록 놓기', { show: 'action', active: () => state.place, tags: ['holdsHunt', 'holdsShield', 'roadStallOk', 'roadWaits'] }],
    ['크리퍼 피하기', { show: 'reflex', text: () => '위험한 몹을 피하는 중!', active: () => state.flee, tags: ['holdsHunt', 'holdsShield', 'roadWaits'], priority: 90 }],
    ['들어가기', { show: 'action', text: () => '한 칸 들어가기', active: () => state.stepIn, tags: ['roadStallOk', 'roadWaits'] }],
    ['무기 옮기기', { show: 'action', active: () => state.weaponMove, tags: ['roadWaits'] }],
    ['활 쏘기', { show: 'action', active: () => state.bow, tags: ['holdsShield'] }],
    ['보트', { show: 'hidden', active: () => state.boat, tags: ['holdsShield'] }], // (getting on: the BoardJob / BoatTripJob show it)
    ['타고 있음', { order: 12, text: () => { const b = state.boat; return b.kind ? `${rideLabel(b)} 타는 중` : b.target ? `보트로 (${Math.round(b.target.x)}, ${Math.round(b.target.z)}) 가는 중` : '보트에 타 있어요' }, active: () => state.boat?.riding && !state.boatTrip }], // (sitting in it: a state of the body, not a job; shown only)
    ['블록 계획', { order: 3, text: () => planText(), active: () => state.plan, tags: ['work'] }], // (tasks/plan.js; !stop stops it, not cancelTasks: its steps cancel what went before)
    ['자리 지키기', { order: 99, alone: true, text: () => '자리 지키는 중', active: () => stayHere() && !state.road, tags: ['holdsHunt', 'letsDefend'], priority: 10 }]
  ]) brain.track(new Tracked(name, o))
  if (process.env.BOT_TEST) { global.__botBrain = brain; global.__botKit = bot }
  const busyOtherwise = () => brain.any('holdsHunt')
  // holding hunting, but only things that still let a mob on us be hit back (a chest: not once its window is open)
  const onlyDefend = () => !brain.activeTracked('holdsHunt').some(j => !j.tags.has('letsDefend')) && !(state.chestTask && state.chestTask.phase !== 'walk')

  state.hunt = null // { id, kind: 'combat' | 'food', since, hits, lastHit }
  state.loot = null // { pos, until }: pick up what dropped where something we killed died
  state.roam = null // { anchor, nextAt }
  function combatOn () { return !!data.settings.combat?.enabled }

  const { archerOnUs, arrowCount, bowSlot, closeInvScreen, finishOffhand, finishWeaponMove, fireballTick, guardRange, guardTick, hasBow, hasShieldOff, hitEntity, holdWeapon, hopTick, huntOrderText, huntRadius, lull, mobOnUs, offLevel, onMobGone, onMobHurt, resupplyAfterDeath, shieldTick, skullComing, startHuntOrder, strafeTick, witherReady } = require('./tasks/combat')(bot)

  const { RecoverJob, lootText, noteDeathLoot, noteValuables, recoverDied, startRecover, valuableMatch } = require('./tasks/recover')(bot)

  const { ChestJob, chestStandCell, finishChestMove, nearestChest, startChest, startChestJob, toolHomes } = require('./tasks/chest')(bot)

  // which slots to drop for "<item> [count|all]"
  function planDrop (term, countText) {
    const t = String(term || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_')
    if (!t) return { error: '버릴 아이템 이름을 적어주세요' }
    const slots = []
    state.inventory.forEach((it, i) => {
      if (!it) return
      const ko = itemLabel(it.name).replace(/\s+/g, '_')
      if (it.name === t || ko === t || it.name.includes(t) || ko.includes(t)) slots.push(i)
    })
    if (!slots.length) return { error: `인벤토리에 '${term}'이(가) 없어요` }
    const names = [...new Set(slots.map(i => state.inventory[i].name))]
    if (names.length > 1 && !names.includes(t)) return { error: `'${term}'에 해당하는 아이템이 여러 개예요: ${names.map(itemLabel).join(', ')}. 더 정확히 적어주세요` }
    const name = names.includes(t) ? t : names[0]
    const mine = slots.filter(i => state.inventory[i].name === name)
    const total = mine.reduce((a, i) => a + state.inventory[i].count, 0)
    let want = countText === undefined || /^(all|전부|모두)$/i.test(countText) ? total : Number(countText)
    if (!Number.isInteger(want) || want < 1) return { error: '개수는 1 이상의 숫자나 all 로 적어주세요' }
    want = Math.min(want, total)
    const plan = []
    let left = want
    for (const i of mine) { if (!left) break; const n = Math.min(left, state.inventory[i].count); plan.push({ slot: i, count: n }); left -= n }
    return { plan, label: itemLabel(name), count: want }
  }

  function faceSpeaker (from) {
    const sp = from && findPlayer(from)
    if (sp && state.me.pos) { state.me.yaw = yawTo(state.me.pos, sp.pos); state.me.pitch = 10; state.faceUntil = Date.now() + 1500 }
  }

  const { nextToWalkable, onBedMessage, onSleepingFlag, startSleep, wake, walkableArea } = require('./tasks/sleep')(bot)

  const { aimAt, airBubbles, airText, biomeOf, checkBiomes, checkFlee, checkStuck, closeDoorsBehind, endGoto, handleDoor, keepPath, navigate, noteDoorsWeAreIn, onLadder, startGoto, underWaterByServer, watchAir, waterWayOut } = require('./core/movement')(bot)

  const { DIRS4, FACE_DIRS, NATURAL, bestToolFor, blockInfo, canSeeBlock, canSeeMob, checkDig, checkPlace, clearLine, clearShot, clickBlock, digBlock, digFace, digSec, digTick, feetCell, findVisible, placeAt, placeTick, placeUnderFeet, placeableSlot, selectSlot, toolLeft, takesUse } = require('./core/blocks')(bot)

  const { boatSlot, boatTick, cantSteer, checkBoatTrip, isBoatType, leaveBoat, maybeBoatTrip, mountTick, onBoatAdded, onEntityLink, rideLabel, rideTick, startBoatRide, startRide, takeBoat } = require('./tasks/boat')(bot)

  const { escapeMoveTick, escapeThenResume, trappedHere, startEscape, idleTrapCheck, blockPlacedNear } = require('./tasks/escape')(bot)

  const { driveOrder, driveTick, driving } = require('./tasks/drive')(bot)

  const { TravelJob, nearestPortal, onDimensionArrived, otherDim, sendStillInput, stepInTick, travelDim, walkOnto } = require('./tasks/portal')(bot)

  const { bodyCells, fill, foodTake, freeSlots, goodPick, isLavaSource, pauseWork, roadResupply, roadTick, standable, toHotbar, workCmd, workProgress, cobbleCount, debrisInSight, debrisItemNear, digWalkTo, hurtFloor, inRoad, isJunk, isOreItem, lavaBehind, lavaToSeal, noteTrail, saveTrail, placeable, reach, roadBusy, roadCell, roadFree, roadHere, roadNeeds, roadSay, roadStatus, roadTrip, setupRoad, stopRoad, storeGathered, trailRoute, workData, workDim, workHere, workName } = require('./tasks/road')(bot)
  const { aboveMine, floorAt, goHome, inLeg, inTunnels, isGround, kindOf, leaveMine, mayMine, mineApproach, mineChests, mineCommand, mineEntry, mineGot, mineHere, mineHoming, mineNext, mineProgress, mineReturn, mineStatus, nextLeg, noteMinePlaced, noteStored, onOurWay, shapeOf, wayOut } = require('./tasks/mine')(bot)
  const { AREA, areaHoming, areaLava, areaTake, areaTick, digChests, digCommand, digHere, digIsJunk, digJunk, digNeeds, digProgress, digStatus, fitTool, lootSlots, mayDig, noteWay, storeFull, toolNotFound } = require('./tasks/area')(bot)

  const { deadlyDrop, startSuicide, suicidePlan, suicideTick } = require('./tasks/suicide')(bot)
  const { PROFS, buyCost, craftCommand, crafter, craftStep, dealText, finishTradeRequest, listVillagers, startTradeRun, tradeLook, tradeSchedule, tradeSettings } = require('./tasks/trade')(bot)
  const { mapTick, worldMapRequest } = require('./tasks/mapper')(bot)
  const { fishCommand, fishStatus, fishHookAdded, fishEvent } = require('./tasks/fish')(bot)
  const { mendCommand, mendForWork, mendHolds, mendable } = require('./tasks/mend')(bot)
  const { farmCommand, farmStatus, fieldCommand } = require('./tasks/farm')(bot)
  const { noteStock, stockCommand, stockForWork } = require('./tasks/stock')(bot)

  // a new order / !stop: what each task does is in its row of the task table (brain.track, near busyOtherwise)
  function cancelTasks () {
    brain.cancelAll()
    state.lowHpExplore = null
    state.witherHunt = null; state.witherFight = null // (no more looking for a wither that flew off)
  }

  const { ExploreJob, parseStops, startExplore, startRoute, surfaceFeet, teleportTo } = require('./tasks/explore')(bot)

  const { handleCommand } = require('./core/commands')(bot)
  const { everyCmd, planCmd, planStatus, planText, planTick, planWeb, stopPlan } = require('./tasks/plan')(bot)

  // ---- periodic checks: day/night, mobs near players, stay spot ----
  function checkTime () {
    if (state.time == null) return
    if (state.daylightCycle) state.time += 1 // set_time only arrives now and then; advance locally
    const phase = isNight(state.time) ? 'night' : 'day'
    if (state.phase && phase !== state.phase && config.timeAlerts !== false && worldVoice()) {
      const when = `(${gameDay(state.time)}일째 ${gameClock(state.time)})`
      say(phase === 'night' ? `밤이 됐어요! 몬스터 조심하세요 ${when}` : `아침이 됐어요 ${when}`)
      log('info', `${phase === 'night' ? '밤이 됨' : '아침이 됨'} ${when}`)
    }
    state.phase = phase
  }

  function checkMobs () {
    const types = new Set(data.settings.alertMobs)
    const radius = data.settings.alertRadius
    const people = [...state.entities.values()]
    const now = Date.now()
    for (const [id, mob] of state.mobs) {
      if (!types.has(shortName(mob.type))) continue
      if (!canSeeMob(mob)) continue // only mobs the bot can actually see
      for (const person of people) {
        if (isSibling(person.name) || !closestBotTo(person.pos)) continue // our other bots aren't warned; the closest bot of ours warns
        const d = dist3d(mob.pos, person.pos)
        if (d > radius) continue
        const key = `${id}:${person.name}`
        if (now - (state.mobAlerts.get(key) || 0) < 30000) continue
        state.mobAlerts.set(key, now)
        notify(`[주의] ${person.name}님 근처 ${d.toFixed(0)}블록에 ${mobLabel(shortName(mob.type))}!`)
        log('alert', `${person.name} 근처 ${d.toFixed(0)}블록에 ${mobLabel(shortName(mob.type))}`)
      }
    }
  }

  // 모을 몹 알림: wild mobs of the watch list within their radius, each told once (game chat + Discord @everyone)
  function checkWatch () {
    // (every second) where each told mob is now: a point a block or more on from the last (asked 2026-12-20: by the time
    // the alert was read the mob was gone from the map — its way shows where it went)
    if (watchTrack.size) {
      for (const mob of state.mobs.values()) {
        const t = mob.uid && watchTrack.get(mob.uid); if (!t || !mob.pos) continue
        const tr = t.trail || (t.trail = []); const l = tr[tr.length - 1]
        if (!l || Math.hypot(mob.pos.x - l[0], mob.pos.z - l[1]) >= 1) { tr.push([+mob.pos.x.toFixed(1), +mob.pos.z.toFixed(1)]); if (tr.length > 300) tr.shift() }
      }
    }
    if (!watchList.length || !state.me.pos) return
    const wk = shared.worldKey || '?' // (told once per world)
    const hits = []
    for (const mob of state.mobs.values()) {
      const id = shortName(mob.type)
      if (!mob.uid || !mob.pos || NOT_A_MOB.test(id)) continue
      if (mob.tamed || mob.owned || mob.leashed || mob.named || mob.sitting || mob.saddled || mob.chested) continue // someone's already
      const v = mobVariant(mob)
      const it = { id, base: mobLabel(id), ko: v?.ko || mobLabel(id) }
      const d = dist3d(mob.pos, state.me.pos)
      const term = watchList.find(w => d <= w.radius && MobWatch.matches(w.name, it))
      if (!term) continue
      const key = `${term.name}|${mob.uid}`
      if (watchSent.has(key)) continue
      watchSent.add(key)
      hits.push({ key, u: mob.uid, ko: it.ko, radius: term.radius, pos: { x: +mob.pos.x.toFixed(1), y: +mob.pos.y.toFixed(1), z: +mob.pos.z.toFixed(1) }, d: +d.toFixed(1) }) // (mobs: feet)
    }
    if (!hits.length) return
    // (the coordinates: in the log only — not in the chat / Discord line, asked for 2026-12-18)
    for (const h of hits) log('mob', `모을 몹 위치: ${h.ko} ${fmt(h.pos)} (봇에서 ${h.d}블록, ${state.world.dimension || 'overworld'})`)
    const track = keys => {
      for (const h of hits) if (keys.includes(h.key)) watchTrack.set(h.u, { key: h.key, ko: h.ko, at: Date.now(), trail: [[h.pos.x, h.pos.z]] })
      while (watchTrack.size > 500) watchTrack.delete(watchTrack.keys().next().value) // (the oldest: long gone without us seeing it go)
    }
    if (MANAGED) { track(hits.map(h => h.key)); return ipcSend({ t: 'mobWatchHits', worldKey: wk, who: myName(), hits }) } // (it says them back; it only takes "gone" from the bot that told)
    const seen = data.mobWatch.seen[wk] = data.mobWatch.seen[wk] || {}
    const told = []
    const lines = MobWatch.takeHits(seen, myName(), hits, Date.now(), told)
    track(told)
    if (!lines.length) return
    saveData()
    watchSay(lines)
    discordOut('watch', lines.map(l => `🔔 ${escapeMd(l)}`).join('\n'))
  }
  // a told mob went out of sight (remove_entity): why (died / out of view / removed close by), its last spot to the log
  // and the map, a line (no coordinates) to Discord — under the manager it posts it (once, from the bot that told)
  function watchGone (mob) {
    const t = mob?.uid && watchTrack.get(mob.uid)
    if (!t) return
    watchTrack.delete(mob.uid)
    if (!mob.pos || !state.me.pos) return
    const d = dist3d(mob.pos, state.me.pos); const now = Date.now()
    const why = MobWatch.goneWhy({ died: mob.diedAt && now - mob.diedAt < 10000, d })
    const mins = (now - t.at) / 60000
    const rec = { u: mob.uid, ko: t.ko, x: +mob.pos.x.toFixed(1), y: +mob.pos.y.toFixed(1), z: +mob.pos.z.toFixed(1), dim: state.world.dimension || 'overworld', worldKey: shared.worldKey || '?', at: now, why, d: +d.toFixed(1), who: myName(), trail: [...(t.trail || []), [+mob.pos.x.toFixed(1), +mob.pos.z.toFixed(1)]].slice(-300) }
    const text = MobWatch.goneText({ who: myName(), ko: t.ko, d, why, mins })
    log('alert', `모을 몹: ${text} · 마지막 위치 ${fmt(rec)} (${rec.dim})`)
    watchGoneMarks = MobWatch.keepGone(watchGoneMarks, rec)
    if (MANAGED) ipcSend({ t: 'mobWatchGone', key: t.key, rec, mins })
    else discordOut('alert', `🔕 모을 몹: ${escapeMd(text)} (마지막 위치는 웹 지도에)`)
  }
  function watchSay (lines) { // (game chat; the Discord part goes with @everyone)
    for (const l of lines.slice(0, 3)) say(l, false)
    if (lines.length > 3) say(`그 밖에 ${lines.length - 3}가지가 더 있어요 (디스코드에 전부 보냈어요)`, false)
    log('alert', `모을 몹: ${lines.join(' / ')}`)
  }

  function checkStay () {
    const spot = stayHere()
    if (!spot || followTarget || gotoTarget || state.plan || Date.now() < state.stayCooldownUntil) return // (a plan: back once it ends)
    if ((spot.dim || 'overworld') !== state.world.dimension || state.portalTrip || state.road) return // the spot is in the other dimension / busy
    const d = dist2d(state.me.pos, spot)
    if (d <= 2) return
    state.stayCooldownUntil = Date.now() + 30000
    if (d > (config.stayTpDistance || 32) && config.stayUseTp !== false) {
      log('info', `지킬 자리에서 ${d.toFixed(0)}블록 떨어져서 텔레포트로 돌아갑니다`)
      teleportTo(spot, msg => log('warn', msg))
    } else {
      log('info', `지킬 자리로 걸어서 돌아갑니다 (${d.toFixed(0)}블록)`)
      startGoto(spot, { silent: true })
    }
  }

  // ---- movement (sent every tick, server simulates physics from our inputs) ----
  // ---- the body: one thing uses it per tick (docs/statemachine-plan.md, step 4) ----
  // The first row that wants the body gets it this tick (and walking stops); its step adds to the inputs and may set
  // out.forward (move forward by hand), out.blockActions (digging), out.placeJump. Order = who comes first.
  // (digging waits while we eat or drink: it would switch back to the pickaxe mid-bite — live: withered in the tunnel
  //  we dug, never healed)
  const BODY = [
    { name: '직접 조종', wants: () => driving(), step: driveTick }, // (tasks/drive.js: someone at the web page's 3D map has the wheel)
    { name: '블록 캐기', wants: () => state.dig && !state.eat, step: (inputs, out) => { out.blockActions = digTick(state.dig); if (out.blockActions) inputs.push('block_action'); checkDig() } },
    { name: '구덩이 탈출', wants: () => state.escape?.move, step: (inputs, out) => { if (escapeMoveTick(state.escape, inputs)) out.forward = true } },
    { name: '스스로 죽기', wants: () => state.suicide && ['drown', 'fall', 'wait'].includes(state.suicide.phase), step: (inputs, out) => { if (suicideTick(state.suicide, inputs)) out.forward = true } },
    { name: '블록 놓기', wants: () => state.place && !state.eat, step: (inputs, out) => { out.placeJump = placeTick(state.place); checkPlace() } },
    { name: '들어가기', wants: () => state.stepIn, step: (inputs, out) => { if (stepInTick(inputs)) out.forward = true } },
    { name: '치명타 점프', wants: () => state.hop, step: inputs => hopTick(inputs) } // (guardTick: hit on the way down)
  ]
  // checks run while alive, before moving, in this order: [every n ticks, at tick % n === offset, what]
  const WHILE_ALIVE = [
    [20n, 0n, () => { checkMobs(); checkWatch(); if (!state.sleeping && !state.sleepTask) checkStay() }],
    [1n, 0n, () => noteDoorsWeAreIn()],
    [5n, 0n, () => closeDoorsBehind()], // (at a run 1.4 blocks between two looks: its reach is 5)
    [20n, 10n, () => checkBiomes()], // (exploring: the ExploreJob's tick)
    [20n, 15n, () => tradeSchedule()], // (!trade on: the twice-a-day trading round)
    [5n, 2n, () => planTick()], // (blocks of what to do, one after another, and when they're due: tasks/plan.js)
    [40n, 37n, () => mapTick()], // (the whole-world map: changed chunks, every 2s)
    [100n, 61n, () => idleTrapCheck()], // (standing about, walled into a box: dig out, every 5s)
    // (getting on a boat, crossing water by boat: the BoardJob / BoatTripJob, every tick)
    [1n, 0n, () => { if (!state.sleeping) checkEat() }]
  ]
  // the tasks' own ticks, after walking is worked out, in this order (the old cadences: they time server answers)
  const TASK_TICKS = [
    [20n, 5n, () => watchAir()],
    [60n, 7n, () => { if (state.spawned) armorTick() }],
    [1n, 0n, () => { if (!driving()) brain.tick({}, state.tick) }], // the Brain's jobs, each at its old cadence: hunting (5) alongside, then the main job (chest 5, portal 10, sleep 1 / bed 5 …), then the shield (4)
    [1n, 0n, () => noteTrail()] // (every tick: every 4th, sprinting, it missed cells and the way back was cut off)
  ]
  const runEvery = list => { for (const [n, at, fn] of list) if (state.tick % n === at) fn() }

  function tick () {
    if (!state.spawned || !state.me.pos) return
    state.tick++
    brain.observe() // (for how long each task has been going on: brain.describe)
    fireballTick()
    guardTick() // (hostile mobs within combat.range: hit, spread over all of them)
    if (state.dimChange) { checkDimChange(); if (state.dimChange) { sendStillInput(); return } }
    checkTime()
    if (state.dead) {
      // still dead: ask again if the server hasn't respawned us after 5s (also covers a missed "ready" packet)
      if (Date.now() - (state.respawnRequestedAt || state.deadSince) > 5000 && Date.now() - state.deadSince > 1500) requestRespawn()
    } else runEvery(WHILE_ALIVE)

    if (state.boat?.riding) {
      // (the Brain doesn't tick while we ride: a crossing's checks run here, every tick as before)
      if (state.boatTrip && !state.dead) checkBoatTrip()
      // on something we can steer and asked to go somewhere: ride there
      if (state.boat.kind && (gotoTarget || followTarget) && !state.boat.leaving && !gotoTarget?.hunt) {
        const why = cantSteer(state.boat)
        if (!why) { mountTick(); return }
        if (!state.boat.toldWhy) { state.boat.toldWhy = true; log('boat', `${why}: 내려서 걸어가요`) }
      }
      // asked to walk somewhere (goto / follow / route ...) while sitting in a boat: get out first
      if ((gotoTarget || followTarget) && !state.boat.target && !state.boat.waypoints && !state.boat.trip && !state.boat.leaving) {
        state.boat.leaving = true
        log('boat', `걸어서 이동하라고 해서 ${rideLabel(state.boat)}에서 내려요`)
        leaveBoat(msg => log('boat', msg))
      }
      if (state.boat.kind) { rideTick(); return } // a passenger on something else: no steering
      boatTick(); return // in a boat: steering replaces walking
    }
    const me = state.me
    const inputs = []
    let move = { x: 0, z: 0 }
    let target = followTarget ? findPlayer(followTarget) : null
    let stopDistance = config.followDistance || 3
    if (gotoTarget) {
      target = { pos: { x: gotoTarget.x, y: gotoTarget.y != null ? gotoTarget.y + EYE_HEIGHT : me.pos.y, z: gotoTarget.z } }
      const within = gotoTarget.within ?? 1
      stopDistance = within
      // arrived: horizontally close and, when the target has a height, at about that height (not on a roof above it)
      const levelOk = gotoTarget.y == null || Math.abs(toFeet(me.pos).y - gotoTarget.y) <= (gotoTarget.yTol ?? 0.5)
      if (!levelOk && dist2d(me.pos, target.pos) <= stopDistance) stopDistance = 0.2 // keep navigating to the right level
      // on a ladder with more of the way to go: not there yet (live 2026-12-31: 0.7 from the top, let go, 15 blocks down)
      const climbing = levelOk && state.nav?.i < state.nav?.path.length && (onLadder() || !!state.nav.path[state.nav.i - 1]?.climb)
      if (climbing) stopDistance = 0.2
      if (levelOk && !climbing && dist2d(me.pos, target.pos) <= within) {
        if (!gotoTarget.silent) say(`도착했어요: ${fmt(toFeet(me.pos))}`)
        log('info', `좌표 도착: ${fmt(toFeet(me.pos))}`)
        endGoto('arrived')
        target = null
      } else if ((gotoTarget.timeoutSec ?? data.settings.move.timeoutSec) && Date.now() - state.gotoStartedAt > (gotoTarget.timeoutSec ?? data.settings.move.timeoutSec) * 1000) {
        if (!gotoTarget.silent) say(`${fmtTimeout(data.settings.move.timeoutSec)} 안에 도착하지 못했어요. 지금 위치: ${fmt(toFeet(me.pos))}, 목표까지 ${dist2d(me.pos, target.pos).toFixed(0)}블록 (${PREFIX}move time <초> 로 늘리거나 ${PREFIX}tp 를 써보세요)`)
        log('warn', `좌표 이동 시간 초과, 현재 ${fmt(toFeet(me.pos))}`)
        endGoto('timeout')
        target = null
      }
    }

    let useTx // item use carried inside this player_auth_input ('auth' eating method)
    const stackReq = state.authStackQueue.shift() // queued inventory request ('auth' drop method)
    if (stackReq) inputs.push('item_stack_request')
    if (state.dead) target = null
    if (state.bow) { // drawing the bow: stand still, keep aiming, tell the server we're using the item
      target = null
      if (!state.bow.flagSent) { inputs.push('start_using_item'); state.bow.flagSent = true }
    }
    // shield up = sneaking (Bedrock raises a shield while sneaking)
    if (state.shieldUp !== !!state.sneaking) { inputs.push(state.shieldUp ? 'start_sneaking' : 'stop_sneaking', state.shieldUp ? 'sneak_pressed_raw' : 'sneak_released_raw'); state.sneaking = state.shieldUp }
    if (state.sneaking) inputs.push('sneak_down', 'sneaking', 'sneak_current_raw')
    if (state.road?.resting) { target = null; if (state.gotoStartedAt) state.gotoStartedAt += 50 } // (walled in to heal, tasks/road.js: the walk goes on after)
    if (state.eat) {
      target = null // stand still while eating
      if (!state.eat.flagSent) { inputs.push('start_using_item'); state.eat.flagSent = true }
      if (state.eat.authUse) { useTx = state.eat.authUse; state.eat.authUse = null; inputs.push('item_interact') }
    }
    if (state.dead) { state.dig = null; state.place = null }
    // a creeper close by: run away from it first (whatever we were doing carries on afterwards) — a step aside under way
    // stops: both at once walked twice in one tick
    const flee = !state.dead && !state.sleeping && !driving() ? checkFlee() : null
    if (flee) state.stepIn = null
    // the body: the first BODY row that wants it (digging, getting out of a pit, …) — walking waits
    const out = { forward: false, blockActions: undefined, placeJump: false }
    const owner = BODY.find(b => b.wants())
    if (owner) { target = null; owner.step(inputs, out) }
    state.bodyOwner = owner?.name || null
    const { forward, placeJump } = out
    let blockActions = out.blockActions
    // a dig just ended: tell the server we stopped mining there (live, 2026-12-11: after the last of a run of instant
    // breaks the server kept "mining" that cell, and every cobblestone put there — even by /setblock — broke again
    // ~10s later, the bare-hand time; the road was reported finished with a hole in its last floor corner)
    // (also a dig dropped half way — !stop, the road pausing — or a new one somewhere else)
    const mined = state.minedAt; const nowDig = state.dig
    if (mined && !state.dead && (!nowDig || nowDig.pos.x !== mined.pos.x || nowDig.pos.y !== mined.pos.y || nowDig.pos.z !== mined.pos.z)) {
      state.minedAt = null
      blockActions = [{ action: 'abort_break', position: { ...mined.pos }, face: mined.face }, ...(blockActions || [])]
      if (!inputs.includes('block_action')) inputs.push('block_action')
    }
    if (blockActions && nowDig) state.minedAt = { pos: { ...nowDig.pos }, face: nowDig.face }
    if (state.dead) state.minedAt = null
    // head stuck in a block over the water (no air by the server, our own eyes out above it): out from under it first, whatever
    // else we're after — walking, every path fails from there (live 2026-12-27: 95 s in a village's path, drowned)
    const clipped = me.breathing === false && Date.now() - (me.airLostAt || 0) > 3000 && state.suicide?.phase !== 'drown' && (f => state.pf?.isWater(f.x, f.y, f.z) && !state.pf.isWater(f.x, Math.floor(me.pos.y), f.z) && [f.y + 1, Math.floor(me.pos.y)].some(y => blockInfo(f.x, y, f.z)?.solid))({ x: Math.floor(me.pos.x), y: Math.floor(toFeet(me.pos).y + 0.05), z: Math.floor(me.pos.z) })
    if (clipped) target = null
    if (state.holdUntil > Date.now()) target = null // just corrected by the server: re-plan before walking on
    if (flee && !forward) { target = { pos: { x: flee.x, y: me.pos.y, z: flee.z } }; stopDistance = 1 }

    if (target && dist2d(me.pos, target.pos) > stopDistance && state.tick % 200n === 0n) {
      const d = state.moveDiag
      log('move', `이동 중: 예측 위치 ${fmt(toFeet(me.pos))}, 목표까지 ${dist2d(me.pos, target.pos).toFixed(1)}블록, 서버 보정 ${d.corrections}회 / 서버 위치 지정 ${d.serverMoves}회${d.lag != null ? `, 서버가 ${(d.lag / 20).toFixed(1)}초 늦음` : ''}`)
    }
    // on the nether road or the way out of the mine (core/movement.js startGoto): its next point stands in for the target until the last one
    let onRoute = null
    if (target && gotoTarget?.route && !flee) {
      const R = gotoTarget.route
      while (R.i < R.points.length && dist2d(me.pos, R.points[R.i]) < 3) R.i++
      if (R.i < R.points.length) { onRoute = R.points[R.i]; target = { pos: { x: onRoute.x, y: onRoute.y + EYE_HEIGHT, z: onRoute.z } }; stopDistance = 1 } else { gotoTarget.route = null; log('move', `${R.name} 끝: 여기서부터 바로 가요`) }
    }
    // pick where to walk this tick: along a planned path when we know the terrain, else straight at the target
    let aim = null; let jump = false; let climb = null; let navInfo = null
    if (target && (dist2d(me.pos, target.pos) > stopDistance || (!flee && !onRoute && gotoTarget && gotoTarget.y != null && Math.abs(toFeet(me.pos).y - gotoTarget.y) > 0.5))) {
      const exact = gotoTarget && !flee
      const goalY = flee ? undefined : onRoute ? onRoute.y : gotoTarget ? gotoTarget.y : target.pos.y - EYE_HEIGHT // feet height of the goal (players: eye - 1.62)
      // following a player: any spot near them is fine, height can differ more (they may be on a slab, jumping...)
      const nav = navInfo = navigate({ x: target.pos.x, y: goalY ?? undefined, z: target.pos.z, yTolerance: onRoute ? 1.5 : exact ? (gotoTarget.yTol ?? 0.5) : 1.6 }, exact ? Math.min(0.8, gotoTarget.within ?? 1) : flee ? 2 : Math.max(1, stopDistance - 1), me)
      if (!nav) { // no terrain data here: old behaviour (straight line, jump when not making progress)
        aim = target.pos
        const now = Date.now(); const lp = state.lastProgress
        if (!lp.pos || dist2d(lp.pos, me.pos) > 0.5) { state.lastProgress = { pos: { ...me.pos }, at: now } }
        jump = now - lp.at > 600 || target.pos.y - me.pos.y > 0.8
        if (target.pos.y > me.pos.y + 0.5) me.pos.y = Math.min(target.pos.y, me.pos.y + 0.4)
      } else if (nav.dig) { // leaves in the way: break them, then walk on
        if (!state.dig) {
          const lw = nav.wp
          log('move', `나뭇잎을 부수고 지나가요 (${nav.dig.x}, ${nav.dig.y}, ${nav.dig.z})`)
          digBlock(nav.dig, r => { if (r !== 'ok') { log('move', `나뭇잎을 못 부쉈어요 (${r}): 다른 길로 가요`); state.pf.avoidNode(lw.x, lw.y, lw.z); state.nav = null } })
        }
      } else if (nav.point && !flee && maybeBoatTrip()) {
        // wide water ahead: taking the boat out (the boat steps take over from the next tick)
      } else if (nav.point) {
        if (nav.door && handleDoor(nav.door)) aim = null // stopped at a closed door/hatch, opening it
        else if (nav.climb) climb = nav // on a ladder: climb up or let ourselves slide down
        else { aim = nav.point; jump = nav.jump || nav.stuck }
      } else if (nav.blocked && (flee || nav.failed >= 3)) {
        if (flee) { // no way to that spot: pick another direction (the next tick re-picks since we're "there")
          state.flee.x = me.pos.x; state.flee.z = me.pos.z
        } else if (onRoute) { // the road's next point out of reach (blocked since the map saw it): on without the road
          log('move', `${gotoTarget.route.name} 경유지 (${Math.round(onRoute.x)}, ${Math.round(onRoute.z)})로 못 가서 바로 가요`)
          gotoTarget.route = null
        } else if (gotoTarget && gotoTarget.y != null && dist2d(me.pos, target.pos) <= 1.5 && Math.abs(toFeet(me.pos).y - gotoTarget.y) <= 3) {
          // right there, only the height is off (swimming below the surface, goal on a block we can't step onto): count it as arrived
          if (!gotoTarget.silent) say(`도착했어요: ${fmt(toFeet(me.pos))}`)
          log('info', `좌표 도착 (높이 ${(toFeet(me.pos).y - gotoTarget.y).toFixed(1)} 차이): ${fmt(toFeet(me.pos))}`)
          endGoto('arrived')
        } else if (gotoTarget && escapeThenResume()) { // shut in a pit: get out first
        } else if (gotoTarget) { // give up on unreachable coordinates
          if (!gotoTarget.silent) say(`그쪽으로 가는 길을 못 찾았어요 (벽이나 물, 울타리로 막혀 있어요). 지금 위치: ${fmt(toFeet(me.pos))}, 목표까지 ${dist2d(me.pos, target.pos).toFixed(0)}블록. ${PREFIX}tp 를 써보세요`)
          log('warn', `길 찾기 실패: (${Math.round(target.pos.x)}, ${Math.round(target.pos.z)}), 현재 ${fmt(toFeet(me.pos))}`)
          endGoto('noway')
        } else if (nav.failed === 3) log('move', `${followTarget} 님에게 가는 길이 없어서 기다려요`)
        state.nav = null
      } else if (nav.pathEnd && nav.complete && exact && !onRoute && dist2d(me.pos, target.pos) <= (gotoTarget.within ?? 1) + 0.3 && Math.abs(toFeet(me.pos).y - (gotoTarget.y ?? toFeet(me.pos).y)) <= (gotoTarget.yTol ?? 0.5)) {
        // at the end of a whole path, a hair short (its last cell counts from 0.3 off): there (live 2026-12-31: stood 1.004 from a place saved in whole numbers for good)
        if (!gotoTarget.silent) say(`도착했어요: ${fmt(toFeet(me.pos))}`)
        log('info', `좌표 도착 (길 끝): ${fmt(toFeet(me.pos))}`)
        endGoto('arrived')
      }
      // (pathEnd of a partial path / blocked: stand still this tick; the next tick plans again)
    } else if (!(state.holdUntil > Date.now())) state.nav = null // (held for a moment: the path is still good)

    if (climb) {
      // stay centred on the ladder column; up: push toward the ladder's wall + jump; down: no input, slide down
      const c = climb.point
      if (climb.climb === 'up') {
        me.pos.x += (c.x - me.pos.x) * 0.3; me.pos.z += (c.z - me.pos.z) * 0.3
        me.yaw = climb.push ? -Math.atan2(climb.push[0], climb.push[1]) * 180 / Math.PI : yawTo(me.pos, c)
        me.pitch = -30
        move = { x: 0, z: 1 }
        inputs.push('up', 'jump_down', 'jumping', 'want_up')
        me.pos.y = Math.min(me.pos.y + 0.2, c.y + 0.3)
      } else {
        // a little off its wall: the ladder is a plate 0.19 thick, 0.03 past the middle we stand on its top edge for good (live
        // 2026-12-31, bot_test 79.00; bot_1 stood 20 s at the top of the shop's)
        const [px, pz] = climb.push || [0, 0]; const off = { x: c.x - px * 0.12, z: c.z - pz * 0.12 }; const d = dist2d(me.pos, off)
        if (d > 0.04) {
          const step = Math.min(0.1, d); me.yaw = yawTo(me.pos, off); move = { x: 0, z: step / 0.215 }; inputs.push('up')
          me.pos.x += (off.x - me.pos.x) * step / d; me.pos.z += (off.z - me.pos.z) * step / d
        }
        me.pitch = 30
        me.pos.y = Math.max(me.pos.y - 0.15, c.y - 0.3)
      }
    } else if (aim) {
      me.yaw = yawTo(me.pos, aim)
      me.pitch = 0
      move = { x: 0, z: 1 }
      inputs.push('up')
      // in water: keep jump held to stay at the surface; on long straight-ish stretches: sprint
      const feetY = toFeet(me.pos).y
      // our own guess of where we are can be a block or two off (above the water while the server has us under it):
      // the server's word counts too — our head is under water (not breathing), or its last correction put us in water
      const inWater = !!navInfo?.swim || !!state.pf?.isWater(Math.floor(me.pos.x), Math.floor(feetY + 0.05), Math.floor(me.pos.z)) || underWaterByServer()
      const far = navInfo ? navInfo.left >= 2 : dist2d(me.pos, target.pos) > stopDistance + 2 // sprint until the last steps
      const canSprint = data.settings.move.sprint && far && !navInfo?.door && (state.me.hunger == null || state.me.hunger > 6) // (6 or less: the server doesn't let us sprint, we'd run ahead of it and be put back)
      // fast swimming (sprint in water) on long stretches of water; come up when we've been under for 5s
      const wpUp = inWater && navInfo?.point && navInfo.point.y - EYE_HEIGHT > feetY + 0.3
      const outOfAir = state.me.breathing === false && Date.now() - (state.me.airLostAt || 0) > 2000
      const swimFast = inWater && canSprint && !wpUp && !outOfAir
      const sprint = (!inWater && canSprint) || swimFast
      if (sprint) {
        if (!state.sprinting) inputs.push('start_sprinting')
        inputs.push('sprint_down', 'sprinting')
      } else if (state.sprinting) inputs.push('stop_sprinting')
      state.sprinting = sprint
      if (swimFast !== !!state.swimming) inputs.push(swimFast ? 'start_swimming' : 'stop_swimming')
      state.swimming = swimFast
      if (swimFast) {
        me.pitch = -8 // a little upward: stay near the surface instead of diving
      } else if (inWater) {
        jump = true
        // swimming against the bank: say we bumped into it, like a real client does; the server then lifts us out
        if (wpUp || navInfo?.stuck) inputs.push('horizontal_collision', 'auto_jumping_in_water')
      }
      // estimate our own position (server will correct us if wrong); don't overshoot the waypoint
      const rad = -me.yaw * Math.PI / 180
      const rung = !inWater && aim.y > me.pos.y + 0.05 && onLadder() // (off the top of a ladder: the server lifts us 0.2 a tick against its wall, and over the edge only then)
      const stepLen = rung ? 0 : Math.min(swimFast ? 0.2 : inWater ? 0.1 : sprint ? 0.28 : 0.215, dist2d(me.pos, aim))
      me.pos = { x: me.pos.x + Math.sin(rad) * stepLen, y: me.pos.y, z: me.pos.z + Math.cos(rad) * stepLen }
      // our height estimate follows the path: fall toward a lower cell / rise onto a higher one when close
      if (aim.y !== undefined && (rung || dist2d(me.pos, aim) < 0.8)) {
        if (aim.y < me.pos.y - 0.05) me.pos.y = Math.max(aim.y, me.pos.y - 0.5)
        else if (aim.y > me.pos.y + 0.05) me.pos.y = Math.min(aim.y, me.pos.y + (inWater ? 0.1 : rung ? 0.2 : 0.42)) // swimming up is slow
      }
      if (jump) inputs.push('jump_down', 'jumping', 'want_up')
    } else if (target && dist2d(me.pos, target.pos) > stopDistance) {
      // waiting for a path: stand still
    } else {
      // idle: look at the nearest player, otherwise glance around every 30s
      // (not while on a job — going somewhere, exploring, the road, chests, getting our things back: asked for)
      const onJob = brain.any('work')
      const near = config.lookAtPlayers !== false && !onJob && !state.sleepTask && !(state.faceUntil > Date.now()) && nearestPlayer(config.lookRange || 12)
      if (near) {
        me.yaw = yawTo(me.pos, near.pos)
        me.pitch = pitchTo(me.pos, near.pos)
      } else if (config.antiAfk && state.tick % 600n === 0n) {
        me.yaw = (me.yaw + 90) % 360
        me.pitch = 0
      }
    }

    runEvery(TASK_TICKS)
    if (state.tick % 20n === 5n) checkStuck(!!(target && (aim || climb || navInfo)) && !state.eat, !!(gotoTarget || followTarget) && !state.dead) // (not target: it's null for a moment after a pull-back)
    if (!aim) {
      if (state.sprinting && !(state.stepIn?.quick && forward) && !state.strafing?.run) { inputs.push('stop_sprinting'); state.sprinting = false }
      if (state.swimming) { inputs.push('stop_swimming'); state.swimming = false }
      // standing still in deep water, or on the bottom with our head under: keep paddling up so we don't drown
      const fy = Math.floor(toFeet(me.pos).y + 0.05); const bx = Math.floor(me.pos.x); const bz = Math.floor(me.pos.z)
      const deep = state.pf?.isWater(bx, fy, bz) && state.pf.isWater(bx, fy - 1, bz)
      const headUnder = state.pf?.isWater(bx, Math.floor(me.pos.y), bz)
      if (!climb && state.suicide?.phase !== 'drown' && (deep || headUnder || underWaterByServer())) {
        inputs.push('jump_down', 'jumping', 'want_up')
        // and up we go: the server takes the position we send — paddling without rising kept us on the bottom (live
        // 2026-12-25: a pond in a wither crater, 100 s at the same spot, drowned)
        const above = state.pf?.isWater(bx, Math.floor(me.pos.y), bz) && !blockInfo(bx, Math.floor(me.pos.y) + 1, bz)?.solid
        if (above) me.pos = { ...me.pos, y: me.pos.y + 0.1 }
        else if ((headUnder || clipped) && !forward) { // rock over us: along the water to where it's open, one block at a time
          const out = waterWayOut()
          if (out) {
            const to = (a, b) => a + Math.max(-0.1, Math.min(0.1, b - a))
            const c = out.x === bx && out.z === bz ? { x: bx + 0.5, z: bz + 0.5 } : { x: out.x + 0.5, z: out.z + 0.5 }
            const y = out.y + EYE_HEIGHT; const level = Math.abs(me.pos.y - y) < 0.25 // (level with the opening first, or our head is in the rock)
            if (!level && Math.hypot(c.x - me.pos.x, c.z - me.pos.z) > 0.05 && out.x === bx && out.z === bz) me.pos = { x: to(me.pos.x, c.x), y: me.pos.y, z: to(me.pos.z, c.z) }
            else me.pos = level ? { x: to(me.pos.x, c.x), y: me.pos.y, z: to(me.pos.z, c.z) } : { ...me.pos, y: to(me.pos.y, y) }
            me.yaw = yawTo(me.pos, c); move = { x: 0, z: 1 }; inputs.push('up')
          }
        }
      }
    }
    if (placeJump) inputs.push('jump_down', 'jumping', 'want_up', ...(placeJump === 'start' ? ['start_jumping'] : []))
    if (forward) { move = { x: 0, z: 1 }; inputs.push('up') }
    // (drawing the bow or drinking with a wither after us: sideways meanwhile)
    const slide = !owner && !flee && !clipped && !state.dead && !target && !aim && !(state.holdUntil > Date.now()) ? strafeTick(inputs) : (state.strafing = null)
    if (slide?.side) { move = { x: slide.side, z: 0 }; inputs.push(slide.side > 0 ? 'left' : 'right') }
    if (slide?.run) { move = { x: 0, z: 1 }; if (!state.sprinting) inputs.push('start_sprinting'); inputs.push('up', 'sprint_down', 'sprinting'); state.sprinting = true }
    state.sentRot = { yaw: me.yaw, pitch: me.pitch } // (which way the server has us facing: bowStep lets go only once the aim is there)
    client.queue('player_auth_input', {
      pitch: me.pitch,
      yaw: me.yaw,
      position: me.pos,
      move_vector: move,
      head_yaw: me.yaw,
      input_data: [...new Set(inputs)], // (each once: BDS answers a doubled one with packet_violation_warning and drops us 0.5 s later, live 2026-12-24)
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: me.pitch, z: me.yaw },
      tick: state.tick,
      delta: { x: 0, y: 0, z: 0 },
      transaction: useTx,
      item_stack_request: stackReq,
      block_action: blockActions,
      vehicle_rotation: undefined,
      predicted_vehicle: undefined,
      analogue_move_vector: move,
      camera_orientation: { x: 0, y: 0, z: 1 },
      raw_move_vector: move
    })
    state.sentPos.push({ tick: state.tick, pos: { ...me.pos } }); if (state.sentPos.length > 100) state.sentPos.shift()
  }

  // what the web page shows for a slot: also the enchantments and how worn a tool / weapon / armor piece is (asked for:
  // see them by hovering over the item)
  const ENCH_KO = { protection: '보호', fire_protection: '화염으로부터 보호', feather_falling: '가벼운 착지', blast_protection: '폭발로부터 보호', projectile_protection: '발사체로부터 보호', thorns: '가시', respiration: '호흡', depth_strider: '물갈퀴', aqua_affinity: '친수성', sharpness: '날카로움', smite: '강타', bane_of_arthropods: '살충', knockback: '밀치기', fire_aspect: '발화', looting: '약탈', efficiency: '효율', silk_touch: '섬세한 손길', unbreaking: '견고', fortune: '행운', power: '힘', punch: '밀어내기', flame: '화염', infinity: '무한', luck_of_the_sea: '바다의 행운', lure: '미끼', frost_walker: '차가운 걸음', mending: '수선', binding: '귀속 저주', vanishing: '소실 저주', impaling: '찌르기', riptide: '급류', loyalty: '충성', channeling: '집전', multishot: '다중 발사', piercing: '관통', quick_charge: '빠른 장전', soul_speed: '영혼 가속', swift_sneak: '신속한 잠행', wind_burst: '돌풍', density: '밀도', breach: '돌파' }
  const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V']
  function itemDetail (it) {
    const reg = state.world?.registry
    const ench = armorEnchants(it.raw).map(e => { const n = reg?.enchantments?.[e.id]?.name; return `${ENCH_KO[n] || n || `#${e.id}`} ${ROMAN[e.lvl] || e.lvl}` })
    const max = reg?.itemsByName?.[it.name]?.maxDurability
    const used = Number(nbtVal(itemNbt(it.raw).Damage)) || 0
    return { ench, dur: max ? { left: max - used, max, pct: Math.round((max - used) / max * 100) } : null }
  }
  const slotView = it => (it ? { id: it.name, name: itemLabel(it.name), count: it.count, food: FOOD.has(it.name) && !FOOD.get(it.name).risky, ...itemDetail(it) } : null)

  // 몹 한도 세기: one mob → { keep (never despawns), why, cap, tick } (spawncap.js); every mob we see → their unique ids
  // tick: in a ticking chunk (near enough a player for the server's simulation distance) — only those count toward the cap
  const spawnPlayers = () => [state.me.pos, ...[...state.entities.values()].map(e => e.pos)].filter(Boolean)
  const simDistance = () => Number(config.simulationDistance) || SpawnCap.SIM_DEFAULT
  // cap: its kind counts toward the 200 (spawncap.js)
  // keep: never despawns (as far as we can tell)
  const spawnOf = (m, players = spawnPlayers()) => { const c = SpawnCap.classify({ ...m, type: shortName(m.type) }); return { keep: c.persistent, why: c.why, cap: c.capped, tick: SpawnCap.ticking(m.pos, players, simDistance()) } }
  function spawnCount () {
    const gone = []; const kept = []; const outside = []; const players = spawnPlayers()
    for (const m of state.mobs.values()) {
      if (NOT_A_MOB.test(shortName(m.type)) || !m.uid) continue
      const s = spawnOf(m, players)
      if (s.tick) (!s.cap ? outside : s.keep ? kept : gone).push(m.uid)
    }
    return { gone, kept, outside }
  }
  // ---- what the terminal, reminders and web page use ----
  // a mob / our own numbers as the page is told them (the map and the 3D view)
  const mobView = m => { const t = shortName(m.type); const v = mobVariant(m); return { ...horseStats(m), u: m.uid, type: t, ko: v?.ko || MOB_KO.get(t) || OTHER_MOB_KO[t] || t, ...(v?.key != null ? { variant: v.key } : {}), ...(v?.biome ? { biome: v.biome } : {}), kind: HOSTILE_IDS.includes(t) ? 'hostile' : MOB_KO.has(t) ? 'neutral' : 'animal', named: !!m.named, ...(m.nametag ? { nametag: m.nametag } : {}), ...(t === 'wither' && m.health != null ? { hp: Math.round(m.health), maxHp: Math.round(m.maxHealth || 600) } : {}) } }
  // (the map's horse box, tamed ones only — asked for) speed in blocks a second, jump height in blocks — the usual conversions (from Java's horse: Bedrock's may differ a little)
  const horseStats = m => {
    if (!m.tamed || !HORSE_TYPES.test(shortName(m.type)) || (m.moveSpeed == null && m.jumpStrength == null)) return {}
    const j = m.jumpStrength
    return { horse: { ...(m.moveSpeed != null ? { speed: +(m.moveSpeed * 42.16).toFixed(2) } : {}), ...(j != null ? { jump: +(-0.1817584952 * j ** 3 + 3.689713992 * j ** 2 + 2.128599134 * j - 0.343930367).toFixed(2) } : {}), ...(m.health != null ? { hp: Math.round(m.health), maxHp: Math.round(m.maxHealth || m.health) } : {}) } }
  }
  // the world's time and the sky where we stand (rain falls as snow in the cold, not at all in the dry): the maps' clock
  const skyNow = () => {
    if (state.time == null) return {}
    let sky = state.weather.thunder ? 'thunder' : state.weather.rain ? 'rain' : 'clear'
    if (sky !== 'clear') {
      const b = state.world?.registry?.biomesByName?.[biomeOf(state.me.pos)?.name]
      if (b?.has_precipitation === false) sky = 'cloudy'
      else if (b && b.temperature < 0.15) sky = 'snow'
    }
    return { time: Math.floor(state.time), sky }
  }
  const myNumbers = () => ({ ...skyNow(), yaw: state.me.yaw || 0, health: state.me.health ?? null, maxHealth: state.me.maxHealth ?? 20, hunger: state.me.hunger ?? null, air: airBubbles(), effects: [...(state.me.effects || new Map())].filter(([, e]) => e.until > Date.now()).map(([id]) => id), name: myName() })
  const api = {
    nearestChest: () => (state.me.pos ? nearestChest(6) : null),
    nearestPortal: () => nearestPortal(8),
    // leave properly so the server drops our session right away (otherwise the next start gets "server_id_conflict")
    leave: (why = '봇 종료') => { try { client.disconnect(why) } catch {} ; scheduleReconnect(why) },
    say,
    watchSay,
    runCommand,
    handleCommand,
    planStatus, witherReady,
    planWeb,
    name: () => myName(),
    blockAt: (x, y, z) => state.world.blockAt(x, y, z),
    // a top-down map around the bot for the web page (asked for: a way to see what the bots see). Each cell: the first
    // block looking down from a little above us (12 up; in the nether 3, under the roof) and its height relative to our
    // feet; -1 = terrain we don't have. Plus who and what is around, the way we're walking, places, chests, the road.
    worldMapRequest: (url, res) => worldMapRequest(url, res), // (tasks/mapper.js)
    faceOf: name => state.skins?.get(String(name || '').toLowerCase()) || null, // (a player's face from their skin)
    skinOf: name => state.skinsFull?.get(String(name || '').toLowerCase()) || null,
    // terrain false: who and what is around only (the page's map zoomed out — the ground comes from the world map)
    mapView: (radius = 32, terrain = true) => {
      const me = state.me.pos; const w = state.world
      if (!me || !w || !state.spawned) return null
      // (up to 160 for who and what is round — the server sends about 10 chunks round us; with the blocks 64: that's (2r+1)² of them)
      const r = Math.max(8, Math.min(terrain ? 64 : 160, Math.round(Number(radius)) || 32))
      const fy = Math.floor(toFeet(me).y + 0.05)
      const dim = w.dimension || 'overworld'
      const top = fy + (dim === 'nether' ? 3 : 12); const bottom = fy - 24
      const bx = Math.floor(me.x); const bz = Math.floor(me.z); const size = 2 * r + 1
      const palette = []; const byName = new Map(); const bySid = new Map() // state id → palette index (-2: air)
      const cells = new Array(size * size).fill(-1); const heights = new Array(size * size).fill(0)
      for (let dz = -r; dz <= r && terrain; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const x = bx + dx; const z = bz + dz; const i = (dz + r) * size + (dx + r)
          for (let y = top; y >= bottom; y--) {
            const sid = w.stateIdAt(x, y, z)
            if (sid === null) break // not loaded
            let pi = bySid.get(sid)
            if (pi === undefined) {
              const name = shortName(w.registry.blockStates[sid]?.name || 'unknown')
              if (isAirLike(name)) pi = -2
              else { pi = byName.get(name); if (pi === undefined) { pi = palette.length; palette.push(name); byName.set(name, pi) } }
              bySid.set(sid, pi)
            }
            if (pi === -2) continue
            cells[i] = pi; heights[i] = y - fy
            break
          }
        }
      }
      // (the nether: the road under the land — a road block (the !roadblocks list) round y 15 with air on it; the page
      //  paints these on top of the cells, as the world map's tiles do)
      const road = []
      if (terrain && dim === 'nether') {
        const isRoad = new Map()
        const roadSid = sid => { let v = isRoad.get(sid); if (v === undefined) { const n = shortName(w.registry.blockStates[sid]?.name || ''); v = RoadMap.isRoadBlock(n) ? 1 : isAirLike(n) ? 2 : 0; isRoad.set(sid, v) } return v }
        for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            const x = bx + dx; const z = bz + dz
            for (let y = ROAD_Y + 2; y >= ROAD_Y - 3; y--) {
              const sid = w.stateIdAt(x, y, z); if (sid === null) break
              if (roadSid(sid) === 1) { if (roadSid(w.stateIdAt(x, y + 1, z) ?? -1) === 2) road.push((dz + r) * size + (dx + r)); break }
            }
          }
        }
      }
      const near = p => p && Math.abs(p.x - bx) <= r + 1 && Math.abs(p.z - bz) <= r + 1
      const at = p => ({ x: +p.x.toFixed(1), z: +p.z.toFixed(1) })
      const sameDim = p => (p?.dim || 'overworld') === dim
      const D = data.road
      return {
        r, center: { x: bx, z: bz }, dimension: dim, palette, cells: terrain ? cells : [], heights: terrain ? heights : [], roadCells: road,
        me: { ...at(me), y: fy, ...myNumbers() }, // (the map tab's table: every bot's numbers)
        players: [...state.entities.values()].filter(e => near(e.pos)).map(e => ({ name: e.name, ...at(e.pos), y: Math.floor(e.pos.y - EYE_HEIGHT + 0.05), ...(e.yaw ? { yaw: e.yaw } : {}) })),
        mobs: [...state.mobs.values()].filter(m => near(m.pos) && !NOT_A_MOB.test(shortName(m.type))).map(m => ({ ...mobView(m), ...at(m.pos), y: Math.floor(m.pos.y + 1e-6), ...spawnOf(m) })),
        spawn: spawnCount(), // (몹 한도 세기: every mob we see, each by its unique id — the manager adds the bots up)
        items: [...state.droppedItems.values()].filter(it => near(it.pos)).slice(0, 100).map(it => ({ u: it.uid, id: it.name, name: itemLabel(it.name), count: it.count, ...at(it.pos), y: +it.pos.y.toFixed(2) })),
        path: state.nav?.path ? state.nav.path.slice(state.nav.i || 0, (state.nav.i || 0) + 300).map(p => ({ x: p.x + 0.5, z: p.z + 0.5 })) : [],
        goto: gotoTarget ? { x: gotoTarget.x, z: gotoTarget.z } : null,
        stay: sameDim(stayHere()) ? stayHere() : null,
        watchGone: MobWatch.freshGone(watchGoneMarks).filter(g => g.worldKey === (shared.worldKey || '?') && g.dim === dim), // (told mobs' last spots)
        watchTrails: [...watchTrack.entries()].filter(([, t]) => t.trail?.length > 1).map(([u, t]) => ({ u, ko: t.ko, trail: t.trail })), // (told mobs still in sight: their way so far)
        chests: Object.entries(data.chests || {}).filter(([, c]) => sameDim(c) && near(c)).map(([name, c]) => ({ name, x: c.x + 0.5, z: c.z + 0.5 })),
        places: Object.entries(data.bookmarks || {}).filter(([, p]) => p && Number.isFinite(p.x) && sameDim(p) && near(p)).map(([name, p]) => ({ name, ...at(p), ...(p.portal ? { portal: true } : {}) })),
        road: D && roadHere() && dim === 'nether' ? { axis: D.axis, dir: D.dir, sx: D.sx, sz: D.sz, lat: D.lat, len: D.len, done: D.done, dug: D.dug ?? D.done } : null,
        doing: idleText(brain.describe())
      }
    },
    // the 3D view (status.html, the map's 3D side), its slow half: the blocks you could see round us (r ≤ 128 across; up
    // and down half that, 16…48; voxels.js — only the sections the page doesn't have) and the beacons' beams
    voxels: async (radius, have) => {
      const r = Math.max(8, Math.min(128, Math.round(Number(radius)) || 24))
      const me = state.me.pos
      if (!me || !state.world || !state.spawned) return null
      const fy = Math.floor(toFeet(me).y + 0.05)
      const head = { dimension: state.world.dimension || 'overworld', me: { x: +me.x.toFixed(2), y: fy, z: +me.z.toFixed(2) } }
      const blocks = await voxelSections(state.world, Math.floor(me.x), fy, Math.floor(me.z), r, Math.max(16, Math.min(48, Math.round(r / 2))), have)
      if (!state.world || !state.spawned) return null // (that took a while, in slices)
      return `${JSON.stringify({ ...head, beacons: beacons(state.world) }).slice(0, -1)},${blocks}}`
    },
    // … its fast half (asked up to ten times a second): who and what is round us, where exactly, and our numbers
    entities3d: radius => {
      const me = state.me.pos
      if (!me || !state.world || !state.spawned) return null
      const r = Math.max(8, Math.min(160, Math.round(Number(radius)) || 24))
      const near = p => p && Math.abs(p.x - me.x) <= r + 1 && Math.abs(p.z - me.z) <= r + 1
      const at = (p, down = 0) => ({ x: +p.x.toFixed(2), y: +(p.y - down).toFixed(2), z: +p.z.toFixed(2) })
      const all = new Map([...state.mobs.values()].map(m => [m.uid, m]))
      // (a zombie villager's clothes too: the map names only villagers by theirs; a slime's size)
      const extra = m => shortName(m.type) === 'zombie_villager_v2' ? { variant: VARIANT_OF.villager_v2[m.variant], biome: VILLAGER_BIOMES[m.markVariant] } : /slime|magma_cube/.test(m.type) && m.width ? { size: m.width } : {}
      const near3 = [...state.mobs.values()].filter(m => near(m.pos))
      const mobs = near3.filter(m => !NOT_A_MOB.test(shortName(m.type))).map(m => ({ ...mobView(m), ...extra(m), ...at(m.pos), yaw: m.yaw || 0, ...(m.baby ? { baby: true } : {}) }))
      const things = near3.filter(m => NOT_A_MOB.test(shortName(m.type))).slice(0, 200).map(m => ({ u: m.uid, type: shortName(m.type), ...at(m.pos), yaw: m.yaw || 0, ...(/falling_block/.test(m.type) ? { block: stateName(state.world, m.variant) } : {}) }))
      // what we wear and hold (item names), how we hold our head and arms
      const armor = state.windows?.armor || []
      const gear = Object.fromEntries(Object.entries({ head: armor[0], chest: armor[1], legs: armor[2], feet: armor[3], hand: state.inventory[state.selectedSlot ?? 0], off: state.windows?.offhand?.[0] }).filter(([, it]) => it).map(([k, it]) => [k, it.name]))
      const act = Object.entries({ swing: Date.now() - (state.swungAt || 0) < 600, bow: !!state.bow, shield: !!state.shieldUp, eat: !!state.eat }).filter(([, on]) => on).map(([k]) => k)
      const self = { ...at(toFeet(me)), ...myNumbers(), pitch: Math.round(state.me.pitch || 0), gear, act }
      // leads: from the led mob's neck to whoever holds it (a knot on a fence, a player, us, another mob)
      const neck = m => [m.pos.x, m.pos.y + (m.height || 1) * 0.7, m.pos.z]
      const holder = uid => {
        const m = all.get(uid); if (m) return /leash_knot/.test(m.type) ? [m.pos.x, m.pos.y + 0.4, m.pos.z] : neck(m)
        if (uid === String(state.me.uniqueId)) return [self.x, self.y + 1, self.z]
        const e = state.entities.get(state.uniqueToRuntime.get(uid)); return e ? [e.pos.x, e.pos.y - EYE_HEIGHT + 1, e.pos.z] : null
      }
      const leads = [...state.mobs.values()].filter(m => m.leadHolder && m.leadHolder !== '-1' && m.leashed !== false && near(m.pos))
        .map(m => { const h = holder(m.leadHolder); return h && { u: m.uid, p: [...neck(m), ...h].map(n => +n.toFixed(2)) } }).filter(Boolean)
      return {
        dimension: state.world.dimension || 'overworld', me: self, mobs, things, leads,
        // (the boxes of !dig, !fill / !replace and !chop not finished yet, in every dimension: we may be off for supplies)
        areas: ['dig', 'fill', 'chop'].filter(k => digHere(k) && !data[k].finishedAt).map(k => { const { dim, x1, y1, z1, x2, y2, z2 } = data[k]; return { dim, x1, y1, z1, x2, y2, z2 } }),
        players: [...state.entities.values()].filter(e => near(e.pos)).map(e => ({ name: e.name, ...at(e.pos, EYE_HEIGHT), yaw: e.yaw || 0 })),
        items: [...state.droppedItems.values()].filter(it => near(it.pos)).slice(0, 100).map(it => ({ u: it.uid, id: it.name, ...at(it.pos) }))
      }
    },
    dimension: () => state.world.dimension,
    driveOrder,
    dropSlot: (slot, count) => new Promise(resolve => {
      const it = state.inventory[slot]
      if (state.dead) return resolve({ ok: false, message: '죽어 있어서 못 버려요' })
      if (!it) return resolve({ ok: false, message: '빈 칸이에요' })
      const c = count === 'all' ? it.count : Math.min(it.count, Number(count))
      if (!Number.isInteger(c) || c < 1) return resolve({ ok: false, message: '개수가 올바르지 않아요' })
      dropSlots([{ slot, count: c }], itemLabel(it.name), msg => resolve({ ok: /떨어뜨렸어요/.test(msg), message: msg }))
    }),
    findBlocks: (term, radius, around) => {
      const names = state.world.matchNames(BLOCK_ALIASES[term] || term)
      const origin = around || (state.me.pos && toFeet(state.me.pos))
      return { names, origin, results: names.length && origin ? state.world.find(names, origin, radius).filter(b => canSeeBlock(b, radius + 64)).slice(0, 50) : [] }
    },
    itemNames: () => state.items, // (runtime id → item name: the creative inventory's items by name)
    status: () => ({
      name: myName(),
      doing: idleText(brain.describe()),
      pos: state.me.pos && toFeet(state.me.pos),
      health: state.me.health,
      maxHealth: state.me.maxHealth,
      hunger: state.me.hunger,
      air: airBubbles(),
      phase: state.time == null ? null : isNight(state.time) ? 'night' : 'day',
      weather: weatherName(state.weather),
      gameDay: state.time == null ? null : gameDay(state.time),
      gameTime: state.time == null ? null : ((state.time % 24000) + 24000) % 24000,
      online: [...state.online.values()].filter(n => n !== myName()),
      nearby: [...state.entities.values()].map(e => ({ name: e.name, pos: toFeet(e.pos), biome: biomeOf(e.pos)?.ko || null, distance: +dist3d(e.pos, state.me.pos).toFixed(1) })),
      alertMobs: [...state.mobs.values()]
        .filter(m => data.settings.alertMobs.includes(shortName(m.type)) && canSeeMob(m))
        .map(m => ({ type: mobLabel(shortName(m.type)), distance: +dist3d(m.pos, state.me.pos).toFixed(1), ...(m.width ? { size: +m.width.toFixed(2) } : {}) })), // (size: slimes, magma cubes)
      mobCount: state.mobs.size,
      route: state.route ? { stops: state.route.stops.map(s => s.name), i: state.route.i, loop: state.route.loop } : null,
      explore: state.explore ? { chunks: state.explore.visited.size, radius: state.explore.radius, backtracking: state.explore.backtracking, waiting: !!state.explore.waiting } : null,
      escaping: !!state.escape,
      fleeing: !!state.flee,
      boat: state.boat || state.boatTrip ? { riding: !!state.boat?.riding, phase: state.boat?.phase || state.boatTrip?.step, target: state.boat?.target || null, trip: !!state.boatTrip } : null,
      inventory: state.inventory.filter(Boolean).map(({ name, count }) => ({ name, count })),
      // slot-by-slot view for the web page (null = empty)
      slots: {
        received: state.inventory.length > 0,
        hotbar: Array.from({ length: 9 }, (_, i) => slotView(state.inventory[i])),
        backpack: Array.from({ length: 27 }, (_, i) => slotView(state.inventory[i + 9])),
        armor: (state.windows.armor || []).map(slotView),
        armorInfo: [0, 1, 2, 3].map(i => { const it = state.windows.armor?.[i]; return it ? { id: it.name, name: itemLabel(it.name), why: armorScore(it)?.why || '', ...itemDetail(it) } : null }),
        offhand: (state.windows.offhand || []).map(slotView),
        selected: state.selectedSlot ?? null
      },
      invEvents: state.invEvents.slice(-15),
      eating: state.eat ? state.eat.food.ko : null,
      dead: !!state.dead,
      biome: biomeOf(state.me.pos),
      sleeping: !!state.sleeping,
      fish: fishStatus(),
      combat: (() => { const w = bestWeapon(); const h = state.hunt && state.mobs.get(state.hunt.id); const n = id => state.inventory.reduce((a, it) => a + (it?.name === id ? it.count : 0), 0); const B = state.boss; const wm = B && state.mobs.get(B.id); return { milk: n('milk_bucket'), apples: n('golden_apple'), wither: wm ? { health: wm.health ?? null, max: wm.maxHealth ?? null, distance: Math.round(B.d), alone: !!B.alone, supply: !!state.chestTask?.wither } : null, weapon: w ? itemLabel(w.it.name) : null, canFight: !!(w && w.tier >= 4) || hasBow(), bow: bowSlot() >= 0, arrows: arrowCount(), shield: hasShieldOff() ? 'offhand' : state.inventory.some(it => it?.name === 'shield') ? 'inventory' : null, shieldUp: !!state.shieldUp, drawing: !!state.bow, target: h ? { kind: state.hunt.kind, mob: mobLabel(shortName(h.type)), hits: state.hunt.hits } : null, food: foodCount() } })(),
      recovering: state.recover ? { pos: state.recover.pos, items: lootText(state.recover.items), phase: state.recover.phase } : null,
      riding: state.boat?.riding && state.boat.kind ? rideLabel(state.boat) : null,
      bedTask: state.bedTask ? state.bedTask.phase : null,
      chestTask: state.chestTask ? { name: state.chestTask.name, phase: state.chestTask.phase } : null,
      world: state.world.summary(),
      ground: state.me.pos ? (() => { const f = toFeet(state.me.pos); return state.world.groundBelow(f.x, f.y - 0.01, f.z) })() : null,
      food: state.inventory.slice(0, 9).filter(it => it && FOOD.has(it.name) && !FOOD.get(it.name).risky).map(it => `${FOOD.get(it.name).ko} x${it.count}`),
      follow: followTarget || null,
      goto: gotoTarget,
      dimension: state.world.dimension,
      works: { // (the web page's 시킬 일: how each job stands; can: there's one to go on with)
        road: { text: roadStatus(), on: !!(roadHere() && data.road.active), can: !!(roadHere() && !data.road.finishedAt) },
        mine: { text: mineStatus(), on: !!(mineHere() && data.mine.active), can: !!(mineHere() && !data.mine.finishedAt), want: mineHere() ? data.mine.want : null },
        dig: { text: digStatus(), on: !!(digHere() && data.dig.active), can: !!(digHere() && !data.dig.finishedAt) },
        fill: { text: digStatus('fill'), on: !!(digHere('fill') && data.fill.active), can: !!(digHere('fill') && !data.fill.finishedAt) },
        chop: { text: digStatus('chop'), on: !!(digHere('chop') && data.chop.active), can: !!(digHere('chop') && !data.chop.finishedAt) },
        farm: farmStatus(),
        trade: (() => { const t = tradeSettings(); return { text: `${state.tradeRun ? '거래하는 중' : '지금은 거래하고 있지 않아요'} · 자동 거래 ${t.enabled ? `켜짐 (게임 시간 ${t.times.join(', ')})` : '꺼짐'} · 상점 '${t.area}' (반경 ${t.radius}블록)`, on: !!state.tradeRun, can: true, auto: t.enabled, profs: PROFS } })()
      },
      road: data.road && roadHere() ? { done: data.road.done, len: data.road.len, active: !!data.road.active, finished: !!data.road.finishedAt, start: roadCell(data.road, 0, 0, data.road.y), end: roadCell(data.road, data.road.len - 1, 0, data.road.y), cobble: cobbleCount(), debris: data.road.stats?.debrisPicked || 0, waiting: !!(state.road?.waitUntil > Date.now()), doing: state.road?.why || null, chests: data.roadChests || [] } : null
    })
  }

  // ---- disconnect / reconnect ----
  function scheduleReconnect (reason) {
    if (state.ended) return // close() below re-emits 'close'; handle each client once
    state.ended = true
    saveTrail()
    if (state.loop) { clearInterval(state.loop); state.loop = null }
    state.spawned = false
    if (current === api) current = null
    if (shared.client === client) shared.client = null
    if (shared.connected) discordOut('alert', `🔴 월드에서 나왔어요: ${escapeMd(reason)}`)
    shared.connected = false
    if (reconnectTimer) return
    if (shared.offline || shuttingDown) { // disconnected on purpose: stay out
      try { client.close() } catch {}
      shared.status = 'offline'
      log('info', `월드에서 나왔어요 (${reason}). 다시 들어가려면 웹의 접속 버튼이나 터미널 ${PREFIX}connect`)
      return
    }
    if (shared.switchNow) { // switching worlds: go straight to the new one
      shared.switchNow = false
      try { client.close() } catch {}
      reconnectTimer = setTimeout(start, 1000)
      return
    }
    shared.status = 'waiting'
    const { sec, short, hint } = reconnectPlan(reason)
    log('warn', `연결 끊김: ${short}. ${sec}초 후 재접속합니다.`)
    if (hint) log('warn', hint)
    try { client.close() } catch {}
    reconnectTimer = setTimeout(start, sec * 1000)
  }

  client.on('kick', p => scheduleReconnect(`킥 (${p.message || p.reason || '이유 없음'})`))
  client.on('close', () => scheduleReconnect('연결 종료'))
  client.on('error', err => scheduleReconnect(`오류 - ${err.message}`))
}

// How long to wait before the next try. Retrying every 15s on errors that won't fix themselves
// (Minecraft refusing the account, Microsoft rate limiting) only gets the account blocked (429).
function reconnectPlan (reason) {
  const base = config.reconnectDelaySec || 15
  // HTML error pages (e.g. the 429 page) are long: keep only the status line
  const short = /<html|<!DOCTYPE/i.test(reason) ? reason.split('\n')[0].replace(/<!DOCTYPE.*/i, '').trim() : reason
  if (/401 Unauthorized/.test(reason) && /sign-in to Minecraft|multiplayer/.test(reason)) {
    return {
      sec: Math.max(base, config.authFailDelaySec || 300),
      short: '오류 - Minecraft 로그인 거부 (401)',
      hint: '봇 계정이 Minecraft 에 로그인할 수 없어요. 새로 만든 계정이면 그 계정으로 Minecraft(베드록)를 한 번 실행·로그인하거나, Minecraft 를 가진 계정으로 바꿔 주세요 (웹의 Xbox 계정 칸).'
    }
  }
  if (/429 Too Many Requests/.test(reason)) return { sec: Math.max(base, config.rateLimitDelaySec || 120), short, hint: '요청이 너무 많아 잠시 막혔어요. 기다렸다가 다시 시도합니다.' }
  return { sec: base, short, hint: null }
}

// ---------- reminders (survive reconnects and restarts via data.json) ----------
setInterval(() => {
  if (!current) return // fire once the bot is back in the world
  const now = Date.now()
  const due = data.reminders.filter(r => r.due <= now)
  if (!due.length) return
  for (const r of due) {
    current.say(`[알림] ${r.who ? r.who + '님, ' : ''}${r.text}`)
    log('info', `알림: ${r.text}`)
  }
  data.reminders = data.reminders.filter(r => r.due > now)
  saveData()
}, 250)

// ---------- terminal input ----------
// "!명령어" runs a bot command, "/명령어" runs a slash command as the bot, anything else is said in chat.
if (process.stdin.isTTY && config.terminalInput !== false) {
  const rl = readline.createInterface({ input: process.stdin })
  const consoleReply = msg => log('console', msg)
  rl.on('line', line => terminalLine(line, consoleReply))
  log('info', `터미널 입력 사용 가능: ${PREFIX}명령어 / /슬래시명령어 / 그 외는 채팅으로 보내요`)
}

function terminalLine (line, reply) {
  line = line.trim()
  if (!line) return
  if (line.startsWith(PREFIX) && globalCommand(line.slice(PREFIX.length).trim(), reply)) return
  if (!current) { reply(`아직 월드에 접속하지 않았어요 (${PREFIX}connect 로 접속)`); return }
  if (line.startsWith(PREFIX)) current.handleCommand(config.consoleName || '', line.slice(PREFIX.length).trim(), reply)
  else if (line.startsWith('/')) current.runCommand(line, reply)
  else current.say(line)
}

// ---------- terminal-only commands (also while not in a world) ----------
// !worlds, !connect [번호|친구 이름|auto], !disconnect, !webpass <비밀번호>|off, !tunnel on|off, !webapp <GitHub 저장소>|off
function globalCommand (line, reply) {
  const [cmd, ...args] = line.split(/\s+/)
  const arg = args.join(' ')
  switch ((cmd || '').toLowerCase()) {
    case 'worlds':
      listWorlds(true).then(list => {
        if (!list.length) return reply('지금 열려 있는 친구 월드가 없어요')
        list.forEach((w, i) => reply(`[${i + 1}] ${w.host} / ${w.world} / ${w.version} / ${w.members ?? '?'}/${w.max ?? '?'}명`))
        reply(`접속: ${PREFIX}connect <번호|친구 이름>, 지금 고른 친구: ${targetHost() || '(자동: 첫 번째)'}`)
      }).catch(err => reply(`월드 목록을 못 가져왔어요: ${err.message}`))
      return true
    case 'connect': {
      let host
      if (/^(auto|자동)$/i.test(arg)) host = ''
      else if (/^\d+$/.test(arg)) {
        const w = shared.worlds?.list[Number(arg) - 1]
        if (!w) { reply(`먼저 ${PREFIX}worlds 로 목록을 보고 번호를 골라주세요`); return true }
        host = w.host
      } else if (arg) host = arg
      reply(connectBot(host, '터미널'))
      return true
    }
    case 'disconnect':
      disconnectBot('터미널'); reply(`접속을 끊었어요. 다시 들어가려면 ${PREFIX}connect`)
      return true
    case 'discord':
      if (MANAGED) { reply(`디스코드는 모든 봇이 함께 써요: 웹의 지도 탭 "공통 설정"이나 관리자 터미널의 ${PREFIX}discord 로 바꿔요`); return true }
      discordCommand(args, reply)
      return true
    case 'webpass':
    case 'tunnel':
    case 'webapp':
      if (!guard) { reply('웹 페이지가 꺼져 있어요 (config webPort)'); return true }
      try { reply(cmd === 'webpass' ? webpassCommand(arg) : cmd === 'webapp' ? webappCommand(arg) : tunnelCommand(args)) } catch (err) { reply(err.message) }
      return true
  }
  return false
}

// ---------- Discord ----------
// One channel: the bot's own lines (alerts, answers) and the game chat go there; from there, "!명령어" runs a bot
// command (plus !worlds / !connect / !disconnect / !status even when the bot isn't in a world) and anything
// else is said in the game as "[디스코드] 이름: ...". Set up from the terminal: !discord token / channel / on.
data.discord = { enabled: false, token: null, channelId: null, alerts: true, chat: true, commands: true, ...(data.discord || {}) }
const discord = new DiscordLink({ getConfig: () => data.discord, log, onMessage: onDiscordMessage })
function discordOut (kind, text) { // kind: 'alert' (bot's own lines / connection), 'chat' (players), 'reply', 'watch' (모을 몹: @everyone)
  if (kind === 'watch') return MANAGED ? undefined : discord.send(text, { everyone: true }) // (managed: the manager posts it)
  if (MANAGED) return ipcSend({ t: 'discord', kind, text, worldKey: shared.worldKey || null }) // the manager posts it
  if (kind === 'alert' && !data.discord.alerts) return
  if (kind === 'chat' && !data.discord.chat) return
  discord.send(text)
}
function onDiscordMessage ({ author, content }) {
  const reply = msg => { log('discord', `→ ${String(msg).slice(0, 200)}`); discordOut('reply', escapeMd(msg)) }
  const text = content.trim()
  log('discord', `<${author}> ${text}`)
  if (text.startsWith(PREFIX)) {
    if (!data.discord.commands) return reply('디스코드 명령어가 꺼져 있어요')
    const line = text.slice(PREFIX.length).trim()
    const cmd = line.split(/\s+/)[0].toLowerCase()
    if (['worlds', 'connect', 'disconnect'].includes(cmd)) { globalCommand(line, reply); return } // joining / leaving works from Discord too
    if (['web', '웹'].includes(cmd)) { // the web page address, here only (not in the game chat)
      const t = tunnel?.info()
      if (t?.state === 'on' && t.url) return discordOut('reply', `🌐 웹 페이지 주소: ${t.url} (비밀번호로 로그인)`) // unescaped: keep the link clickable
      return reply(`지금은 외부 접속 주소가 없어요 (터널 ${STATE_KO[t?.state] || '꺼짐'})`)
    }
    if (['webpass', 'tunnel', 'webapp', 'discord'].includes(cmd)) return reply('이 명령어는 봇을 켠 PC 의 터미널에서만 돼요')
    if (!current) {
      const st = { connecting: '접속하는 중', waiting: '재접속 기다리는 중', offline: '접속 끊음' }[shared.status] || shared.status
      return reply(`봇이 지금 월드에 없어요 (${st}). ${PREFIX}worlds 로 목록을 보고 ${PREFIX}connect 로 접속할 수 있어요`)
    }
    current.handleCommand(author, line, reply)
    return
  }
  if (!data.discord.chat || !current) return
  current.say(`[디스코드] ${author}: ${text.replace(/\s+/g, ' ')}`.slice(0, 250))
}
function discordCommand (args, reply) { // terminal: !discord ...
  discordSettingsCommand({ args, reply, d: data.discord, save: saveData, link: discord, send: t => discordOut('reply', t), prefix: PREFIX })
}
if (data.discord.enabled && !MANAGED) discord.start()

// ---------- managed mode: one of several bots under manager.js (IPC) ----------
// The manager sends: siblings (the other bots, so their chat is neither relayed nor obeyed), places (the shared
// places of the world we're in), discordIn (a Discord line meant for this bot), console (a terminal line),
// mobWatch (the 모을 몹 list), mobWatchSay (watched mobs that are new: say them in the game).
// The bot sends: state (connection, world, gamertag), web (its internal port), discord (lines to post),
// join (entered a world), placesSet (places changed here), console (answers to terminal lines),
// mobWatchSet (!watch changed the list), mobWatchHits (watched mobs near us; the manager keeps which were told).
let siblings = [] // [{ alias, gamertag }]
if (MANAGED && data.placesSeeded) data.bookmarks = {} // the world's places arrive once we're in it
function ipcSend (msg) { if (MANAGED && process.connected !== false) { try { process.send(msg, () => {}) } catch {} } } // errors (manager gone) are ignored
const ONE_BOT_COMMANDS = /^(help|remind|reminders|watch|몹알림)$/i // with no bot name, only one of our bots in the world takes these
const sameName = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase()
function isSibling (name) { return !!name && siblings.some(s => sameName(s.gamertag, name)) }
// "!봇1 follow" / "!Yee 158 follow" / "!all follow" / "!follow": the command for this bot, or null when it is
// addressed to one of the other bots. Without a name every bot answers.
function commandForMe (line, myGamertag) {
  const names = [
    ...[ALIAS, myGamertag, 'all', '모두'].filter(Boolean).map(n => ({ n, me: true })),
    ...siblings.flatMap(s => [s.alias, s.gamertag]).filter(Boolean).map(n => ({ n, me: false }))
  ].sort((a, b) => b.n.length - a.n.length)
  const low = line.toLowerCase()
  for (const { n, me } of names) {
    const k = n.toLowerCase()
    if (low === k || low.startsWith(k + ' ')) return me ? line.slice(n.length).trim() : null
  }
  return line
}
// several of our bots in this world: the one whose gamertag sorts first speaks for all of them (a "!help" with no
// name, weather, day/night, greetings, deaths)
function speaksForWorld (myGamertag, online) {
  const here = siblings.map(s => s.gamertag).filter(g => g && online.some(n => sameName(n, g)))
  const me = String(myGamertag || '').toLowerCase()
  return here.every(g => me <= g.toLowerCase())
}
// under the manager with other bots: how to talk to just one of them
function multiBotHelp () {
  if (!MANAGED || !siblings.length) return null
  const names = [ALIAS, ...siblings.map(s => s.alias)].filter(Boolean)
  return `봇 ${names.length}개 (${names.join(', ')}): ${PREFIX}<봇 이름> <명령> → 그 봇만, ${PREFIX}all <명령> 또는 이름 없이 ${PREFIX}<명령> → 모든 봇`
}
function joinedWorld () {
  shared.worldKey = worldKeyOf(shared.host, shared.world)
  if ('stay' in data) { // the old single stay spot: it was meant for this world (most likely the one we keep joining)
    if (data.stay && !data.stays[shared.worldKey]) {
      data.stays[shared.worldKey] = data.stay
      log('info', `예전 자리 지키기 위치 ${fmt(data.stay)} 를 이 월드(${shared.host} / ${shared.world})의 자리로 옮겼어요 (자리는 이제 월드마다 따로예요)`)
    }
    delete data.stay; saveData()
  }
  // this world's chests (the manager sends its list in a moment when managed)
  data.chests = data.chestWorlds[shared.worldKey] || {}; data.chestsVersion++
  data.fields = data.fieldWorlds[shared.worldKey] || {}; data.fieldsVersion++
  delete synced.places; delete synced.chests; delete synced.fields // (another world's)
  if (!MANAGED) return moveOldJobChests()
  // the first time, the places this bot saved before (one bot, one data.json) become the world's places
  const seed = !data.placesSeeded && Object.keys(data.bookmarks || {}).length ? data.bookmarks : null
  ipcSend({ t: 'join', worldKey: shared.worldKey, world: shared.world, host: shared.host, seed, chestSeed: Object.keys(data.chests).length ? data.chests : null, fieldSeed: Object.keys(data.fields).length ? data.fields : null })
  if (!data.placesSeeded) { data.placesSeeded = true; saveData() }
}
if (MANAGED) {
  process.on('message', msg => {
    try {
      if (msg?.t === 'siblings') siblings = Array.isArray(msg.list) ? msg.list : []
      else if (msg?.t === 'places' && msg.worldKey === shared.worldKey) {
        data.bookmarks = msg.places || {}; noteSynced('places', data.bookmarks); data.placesVersion++; saveData()
      } else if (msg?.t === 'chests' && msg.worldKey === shared.worldKey) {
        const before = data.chests; data.chests = msg.chests || {}; followChests(before); noteSynced('chests', data.chests)
        data.chestWorlds[shared.worldKey] = data.chests; data.chestsVersion++; moveOldJobChests()
      } else if (msg?.t === 'fields' && msg.worldKey === shared.worldKey) {
        const before = data.fields; data.fields = msg.fields || {}; followFields(before); noteSynced('fields', data.fields)
        data.fieldWorlds[shared.worldKey] = data.fields; data.fieldsVersion++; saveData()
      } else if (msg?.t === 'discordIn') onDiscordMessage({ author: String(msg.author || '?'), content: String(msg.content || '') })
      else if (msg?.t === 'console') terminalLine(String(msg.line || ''), text => ipcSend({ t: 'console', id: msg.id, text: String(text) }))
      else if (msg?.t === 'common') { commonSettings = msg.settings || null; applyCommon() }
      else if (msg?.t === 'learned') takeLearned(msg.values)
      else if (msg?.t === 'mobWatch') { try { watchList = MobWatch.cleanList(msg.list || []) } catch { watchList = [] }; if (msg.reset) watchSent.clear() }
      else if (msg?.t === 'roadBlocks') { try { RoadMap.setRoadBlocks(msg.list || []) } catch {} }
      else if (msg?.t === 'mobWatchSay') { const lines = (Array.isArray(msg.lines) ? msg.lines : []).map(String); if (lines.length) current?.watchSay(lines) }
      else if (msg?.t === 'config') reloadConfig()
    } catch (err) { log('error', `관리자 메시지 처리 실패: ${err.message}`) }
  })
  process.on('disconnect', () => shutdown()) // the manager went away
  shareLearned(true) // (what this bot knows; the manager answers with what all of them know)
  let lastState = ''
  const report = () => {
    const st = {
      t: 'state', alias: ALIAS, connected: shared.connected, status: shared.status, world: shared.world, host: shared.host,
      worldKey: shared.connected ? shared.worldKey || null : null, gamertag: current?.name() || account.info().gamertag || null,
      loggedIn: account.info().loggedIn
    }
    const j = JSON.stringify(st)
    if (j !== lastState) { lastState = j; ipcSend(st) }
  }
  setInterval(report, 1000).unref()
}

if (process.env.BOT_TEST) global.__botGlobal = { globalCommand, connectBot, disconnectBot, shared, discord, account, saveData }

// ---------- web status page ----------
let guard = null; let tunnel = null
let tunnelPost, webpassCommand, tunnelCommand, webappCommand, appLink // (webSetup in webguard.js)
if (config.webPort !== 0 || MANAGED) {
  // managed: an internal port on this PC only; the manager checks the password and forwards with BOT_WEB_KEY
  const port = MANAGED ? Number(process.env.BOT_WEB_PORT || 0) : config.webPort || 8080
  const host = MANAGED ? '127.0.0.1' : config.webHost || '127.0.0.1'
  const web = webSetup({ port, root: ROOT, cloudflaredPath: config.cloudflaredPath, prefix: PREFIX, log, web: () => data.web, setWeb: v => { data.web = v; saveData() }, announce: t => discordOut('web', t) })
  ;({ guard, tunnel, tunnelPost, webpassCommand, tunnelCommand, webappCommand, appLink } = web)
  if (!MANAGED) web.autoStart() // (under the manager this tunnel is never used: the manager has the one tunnel)
  const page = fs.readFileSync(path.join(ROOT, 'status.html'))
  const handler = (req, res) => {
    res.setHeader('x-frame-options', 'DENY')
    res.setHeader('referrer-policy', 'no-referrer')
    const sendJson = (code, obj, headers = {}) => sendJsonTo(res, code, obj, headers)
    if (MANAGED) { // only the manager may talk to us (it did the login check)
      const key = Buffer.from(String(req.headers['x-bot-key'] || ''))
      const want = Buffer.from(String(process.env.BOT_WEB_KEY || ''))
      if (!want.length || key.length !== want.length || !require('crypto').timingSafeEqual(key, want)) return sendJson(403, { error: 'forbidden' })
    } else if (guardRequest(guard, req, res, req.url, p => p.startsWith('/api/'))) return
    // the whole-world map (on our own; under the manager it answers these itself): tasks/mapper.js
    if (req.url.startsWith('/api/worldmap/')) { if (!current) { res.writeHead(503); return res.end() } return current.worldMapRequest(new URL(req.url, 'http://x'), res) }
    // the game's textures (item icons, mob textures for their faces): webassets.js
    if (req.url.startsWith('/mc/')) { WebAssets.serveAsset(req.url.split('?')[0].slice(3), res); return }
    // a player's face, cut out of the skin the server sent us for them (player_list)
    if (req.url.startsWith('/api/face?') || req.url.startsWith('/api/skin?')) {
      const name = new URL(req.url, 'http://x').searchParams.get('name') || ''
      const sk = req.url.startsWith('/api/face?') ? current?.faceOf(name) : current?.skinOf(name)
      if (!sk) { res.writeHead(404, { 'cache-control': 'no-store' }); return res.end() }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=300' }); return res.end(sk)
    }
    // a terminal line (same as typing it in the bot's / manager's terminal): answers that come within a second
    if (req.url === '/api/console' && req.method === 'POST') {
      return readJson(req, res, async b => {
        const replies = []
        terminalLine(String(b.line || ''), t => replies.push(String(t)))
        await new Promise(resolve => setTimeout(resolve, 1000))
        return { ok: true, replies }
      })
    }
    if (req.url === '/api/wither-ready' && req.method === 'POST') return readJson(req, res, () => { if (!current?.witherReady) throw new Error('봇이 월드에 없어요'); return { ok: true, list: current.witherReady() } })
    if (req.url === '/api/worlds') {
      return listWorlds(false).then(list => sendJson(200, { worlds: list, target: targetHost() })).catch(err => sendJson(502, { error: `월드 목록을 못 가져왔어요: ${err.message}` }))
    }
    if (req.url === '/api/connect' && req.method === 'POST') return readJson(req, res, b => ({ ok: true, message: connectBot(b.host === undefined ? undefined : String(b.host ?? ''), '웹') }))
    if (req.url === '/api/disconnect' && req.method === 'POST') return readJson(req, res, () => { disconnectBot('웹'); return { ok: true, message: '접속을 끊었어요' } })
    if (req.url === '/api/account' && req.method === 'POST') {
      // Xbox account: { action: 'login' | 'cancel' | 'logout' }. Answers never contain tokens (see xboxaccount.js).
      return readJson(req, res, async b => {
        switch (b.action) {
          case 'login': {
            const info = await account.startLogin('웹')
            return { ok: true, account: info, message: info.login?.state === 'code' ? '아래 코드를 Microsoft 페이지에 입력하세요' : info.login?.error || '로그인을 시작했어요' }
          }
          case 'cancel': return { ok: true, account: account.info(), message: account.cancel('웹') ? '로그인을 취소했어요' : '진행 중인 로그인이 없어요' }
          case 'logout': account.logout('웹'); return { ok: true, account: account.info(), message: 'Xbox 계정에서 로그아웃했어요. 봇은 새 계정으로 로그인할 때까지 접속하지 않아요' }
          default: throw new Error('알 수 없는 작업이에요')
        }
      })
    }
    if (req.url === '/api/tunnel' && req.method === 'POST') {
      return readJson(req, res, b => tunnelPost(req, b))
    }
    if (req.url === '/api/items') { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ items: itemChoices(), groups: RECOVER_GROUPS })) }
    if (req.url === '/api/status') {
      const body = {
        connected: shared.connected,
        alias: ALIAS || null,
        conn: { status: shared.status, offline: shared.offline, target: targetHost() },
        discord: discord.info(),
        account: account.info(),
        web: { password: guard.hasPassword(), tunnel: tunnel.info(), tunnelAvailable: !!(tunnel.bin || Tunnel.findBin(ROOT, config.cloudflaredPath)), viaTunnel: WebGuard.viaTunnel(req), app: appLink?.() },
        world: shared.world,
        host: shared.host,
        since: shared.since,
        bot: current ? current.status() : null,
        places: data.bookmarks,
        placesVersion: data.placesVersion,
        chests: data.chests,
        chestsVersion: data.chestsVersion,
        fields: data.fields,
        fieldsVersion: data.fieldsVersion,
        stay: stayHere(),
        reminders: data.reminders.map(r => ({ text: r.text, who: r.who, inMs: r.due - Date.now() })),
        plan: current ? current.planStatus() : null, // (blocks of what to do: tasks/plan.js)
        settings: data.settings,
        settingsOwn: data.settingsOwn, commonSettings: !!commonSettings, managed: MANAGED,
        // the shared config.json values this bot uses and the ones it keeps its own (bots/<name>/config.json)
        config: MANAGED ? { kinds: CONFIG_KEYS, values: Object.fromEntries(Object.keys(CONFIG_KEYS).map(k => [k, config[k] ?? null])), own: Object.fromEntries(Object.entries(readOwnConfig()).filter(([k]) => CONFIG_KEYS[k])) } : null,
        mobCatalog: MOB_CATALOG.map(([id, ko, hostile]) => ({ id, ko, hostile })),
        watchCatalog: WATCH_CATALOG, watchSuggest: WATCH_SUGGEST, mobWatch: watchList,
        radiusRange: [RADIUS_MIN, RADIUS_MAX],
        log: recentLog
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    } else if (req.url === '/api/map' || req.url.startsWith('/api/map?')) {
      const q = new URL(req.url, 'http://x').searchParams
      const m = current ? current.mapView(Number(q.get('r')) || 32, q.get('t') !== '0') : null
      res.writeHead(m ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(m || { error: '봇이 월드에 없어요' }))
    } else if (req.url.startsWith('/api/entities3d')) {
      const d = current?.entities3d(new URL(req.url, 'http://x').searchParams.get('r'))
      res.writeHead(d ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(d || { error: '봇이 월드에 없어요' }))
    } else if (req.url.startsWith('/api/voxels')) {
      const q = new URL(req.url, 'http://x').searchParams
      const send = (code, body) => {
        const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
        if (body.length < 2000 || !/gzip/.test(req.headers['accept-encoding'] || '')) { res.writeHead(code, headers); return res.end(body) }
        zlib.gzip(body, (err, packed) => { res.writeHead(code, err ? headers : { ...headers, 'content-encoding': 'gzip' }); res.end(err ? body : packed) })
      }
      Promise.resolve(current?.voxels(q.get('r'), q.get('have'))).then(body => body ? send(200, body) : send(503, JSON.stringify({ error: '봇이 월드에 없어요' })))
        .catch(err => { log('warn', `3D 보기 실패: ${err.message}`); send(500, JSON.stringify({ error: '3D 보기를 만들지 못했어요' })) })
    } else if (req.url.startsWith('/api/block?') || req.url.startsWith('/api/find?')) {
      const q = new URL(req.url, 'http://x').searchParams
      const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)) }
      if (!current) return json(503, { error: '봇이 월드에 없어요' })
      if (req.url.startsWith('/api/block?')) {
        const [x, y, z] = ['x', 'y', 'z'].map(k => Number(q.get(k)))
        if (![x, y, z].every(Number.isFinite)) return json(400, { error: '좌표 x, y, z 를 숫자로 적어주세요' })
        const b = current.blockAt(x, y, z)
        return json(200, b ? { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), ...b } : { error: '그 위치의 땅 정보가 아직 없어요 (봇에게서 너무 멀어요)' })
      }
      const term = (q.get('q') || '').trim()
      if (!term) return json(400, { error: '찾을 블록 이름을 적어주세요' })
      const radius = Math.max(4, Math.min(96, Number(q.get('r')) || 32))
      const r = current.findBlocks(term, radius)
      if (!r.names.length) return json(400, { error: `'${term}' 이름의 블록을 모르겠어요 (영어 ID로 써보세요, 예: iron_ore)` })
      return json(200, { term, radius, names: r.names.slice(0, 20), results: r.results.map(f => ({ ...f, distance: +f.distance.toFixed(1) })) })
    } else if (req.url === '/api/drive' && req.method === 'POST') { // the 3D map's WASD / joystick: tasks/drive.js
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(415, { error: 'JSON 으로 보내주세요' })
      let body = ''
      req.on('data', c => { body += c; if (body.length > 500) req.destroy() })
      req.on('end', () => {
        try {
          if (!current) return sendJson(503, { error: '봇이 월드에 없어요' })
          const r = current.driveOrder(JSON.parse(body || '{}') || {})
          sendJson(r.error ? 409 : 200, r)
        } catch (err) { sendJson(400, { error: err.message }) }
      })
    } else if (req.url === '/api/drop' && req.method === 'POST') {
      const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(415, { error: 'JSON 으로 보내주세요' })
      let body = ''
      req.on('data', c => { body += c; if (body.length > 2000) req.destroy() })
      req.on('end', async () => {
        try {
          const { slot, count } = JSON.parse(body || '{}')
          if (!current) return json(503, { error: '봇이 월드에 없어요' })
          if (!Number.isInteger(slot) || slot < 0 || slot > 35) return json(400, { error: '칸 번호가 올바르지 않아요' })
          const r = await current.dropSlot(slot, count)
          json(r.ok ? 200 : 400, r.ok ? { ok: true, message: r.message } : { error: r.message })
        } catch (err) { json(400, { error: err.message }) }
      })
    } else if (req.url === '/api/chests' && req.method === 'POST') {
      readJson(req, res, body => {
        const { action, name, pos, put, take } = body
        switch (action) {
          case 'copy': { // a new chest with the same rules (what to put in and take out) somewhere else
            const src = findChestName(name)
            if (!src) throw new Error(`'${name}' 상자가 없어요`)
            if (findChestName(body.newName)) throw new Error(`'${String(body.newName).trim()}' 이름의 상자가 벌써 있어요`)
            const p = cleanPos(pos); const c = data.chests[src]
            const there = Object.entries(data.chests).find(([, o]) => o.x === Math.floor(p.x) && o.y === Math.floor(p.y) && o.z === Math.floor(p.z) && (o.dim || 'overworld') === (pos?.dim || c.dim || 'overworld'))
            if (there) throw new Error(`그 자리(${there[1].x}, ${there[1].y}, ${there[1].z})에는 벌써 '${there[0]}' 상자가 있어요`)
            const r = chests.save(body.newName, { ...pos, dim: pos?.dim || c.dim }, '웹')
            chests.rules(r.name, { put: c.put || [], take: c.take || {} }, '웹')
            return { ok: true, message: `'${src}' 규칙을 복사해 '${r.name}' 상자를 만들었어요 (${r.chest.x}, ${r.chest.y}, ${r.chest.z})` }
          }
          case 'save': { const r = chests.save(name, { ...pos, dim: pos?.dim || current?.dimension?.() }, '웹'); return { ok: true, message: `'${r.name}' 상자를 ${r.overwritten ? '옮겼어요' : '정했어요'}` } }
          case 'savenear': { // the nearest chest the bot can see
            if (!current) throw new Error('봇이 월드에 없어요')
            const b = current.nearestChest()
            if (!b) throw new Error('봇 근처(6블록 안)에 보이는 상자가 없어요')
            const r = chests.save(name, { ...b, dim: current.dimension() }, '웹')
            return { ok: true, message: `'${r.name}' 상자를 정했어요: (${r.chest.x}, ${r.chest.y}, ${r.chest.z})` }
          }
          case 'remove': return { ok: true, message: `'${chests.remove(name, '웹')}' 상자를 지웠어요` }
          case 'rename': { const r = chests.rename(name, body.newName, '웹'); return { ok: true, message: `상자 이름: '${r.from}' → '${r.to}'` } }
          case 'job': { // { job, name, on }: a job's supply chest, or no longer
            const real = findChestName(name); if (!real) throw new Error(`'${name}' 상자가 이 월드에 없어요`)
            const rest = jobChests(body.job).filter(n => n !== real)
            setJobChests(body.job, body.on ? [...rest, real] : rest, '웹')
            return { ok: true, message: body.on ? `${withEul(`'${real}' 상자`)} 추가했어요` : `${withEul(`'${real}' 상자`)} 뺐어요` }
          }
          case 'rules': { const r = chests.rules(name, { put, take }, '웹'); return { ok: true, message: `'${r.name}' 규칙을 저장했어요` } }
          case 'go': {
            if (!current) throw new Error('봇이 월드에 없어요')
            const replies = []
            current.handleCommand('', `chest go ${findChestName(name) || name}`, msg => { replies.push(msg); log('web', msg) })
            return { ok: true, message: replies.join(' ') || '출발했어요' }
          }
          default: throw new Error('알 수 없는 작업이에요')
        }
      })
    } else if (req.url === '/api/fields' && req.method === 'POST') { // { action: 'save', name, a, b, dim? } (a, b: two corners) | 'rename' | 'remove'
      readJson(req, res, body => {
        const { action, name } = body
        switch (action) {
          case 'save': { const r = fields.save(name, body.a, body.b, body.dim, '웹'); return { ok: true, message: `'${r.name}' 농경지를 ${r.overwritten ? '바꿨어요' : '저장했어요'} (가로 ${r.w} × 세로 ${r.l})` } }
          case 'rename': { const r = fields.rename(name, body.newName, '웹'); return { ok: true, message: `농경지 이름: '${r.from}' → '${r.to}'` } }
          case 'remove': return { ok: true, message: `'${fields.remove(name, '웹')}' 농경지를 지웠어요` }
          default: throw new Error('알 수 없는 작업이에요')
        }
      })
    } else if (req.url === '/api/plans' && req.method === 'POST') { // { action: 'save', plans } | { action: 'run', id } | { action: 'stop' }
      readJson(req, res, body => {
        if (!current) throw new Error('봇이 월드에 없어요')
        return current.planWeb(body)
      })
    } else if (req.url === '/api/skin' && req.method === 'GET') {
      sendJson(200, { skin: data.skin || null })
    } else if (req.url === '/api/skin' && req.method === 'POST') {
      // the skin goes in the login: in a world, leave and join again at once to show it. (A player_skin packet in game
      // got us dropped a second later — live 2026-12-23, 1.26.70 — while the same skin in the login was taken.)
      const rejoin = why => { if (!current) return false; shared.switchNow = true; current.leave(why); return true }
      readJson(req, res, body => {
        if (body.action === 'reset') {
          delete data.skin; saveData(); log('info', '스킨을 기본으로 되돌렸어요')
          return { ok: true, message: rejoin('기본 스킨으로 다시 접속해요') ? '기본 스킨으로 되돌렸어요. 다시 접속해서 바꿔요' : '기본 스킨으로 되돌렸어요 (다음 접속부터)' }
        }
        const s = Skin.checkSkin(body)
        data.skin = s; saveData(); log('info', `스킨을 바꿨어요 (${s.width}×${s.height}, ${s.slim ? '슬림' : '보통'} 팔)`)
        return { ok: true, message: rejoin('스킨을 바꿔서 다시 접속해요') ? '스킨을 바꿨어요. 다시 접속해서 바꿔요 (몇 초 걸려요)' : '스킨을 저장했어요 (다음 접속부터 이 스킨)' }
      }, 200000)
    } else if (req.url === '/api/places' && req.method === 'POST') {
      readJson(req, res, body => {
        const { action, name, newName, pos } = body
        switch (action) {
          case 'save': {
            const r = places.save(name, pos, '웹')
            return { ok: true, message: `'${r.name}' ${r.overwritten ? '위치를 바꿨어요' : '저장했어요'}` }
          }
          case 'savebot': { // "봇 위치로 저장"
            const p = current?.status().pos
            if (!p) throw new Error('봇이 월드에 없어서 위치를 몰라요')
            const r = places.save(name, { ...p, dim: current.dimension(), portal: !!body.portal }, '웹') // (where the bot is: its dimension)
            return { ok: true, message: `'${r.name}' ${r.pos.portal ? '지옥문을' : '장소를'} 봇 위치로 저장했어요` }
          }
          case 'saveportal': { // "봇 옆 지옥문으로 저장": the portal next to the bot (like !portal save)
            if (!current) throw new Error('봇이 월드에 없어요')
            const b = current.nearestPortal()
            if (!b) throw new Error('봇 근처(8블록 안)에 지옥문이 없어요')
            const r = places.save(name, { ...b, dim: current.dimension(), portal: true }, '웹')
            return { ok: true, message: `'${r.name}' 지옥문을 저장했어요: (${r.pos.x}, ${r.pos.y}, ${r.pos.z})` }
          }
          case 'through': { // walk to that saved portal and go through it (!portal <이름>)
            if (!current) throw new Error('봇이 월드에 없어요')
            const real = findPlaceName(name)
            if (!real || !data.bookmarks[real].portal) throw new Error(`'${name}' 지옥문이 없어요`)
            const replies = []
            current.handleCommand('', `portal ${real}`, msg => { replies.push(msg); log('web', msg) })
            return { ok: true, message: replies.join(' ') || '출발했어요' }
          }
          case 'remove':
            return { ok: true, message: `'${places.remove(name, '웹')}' 지웠어요` }
          case 'rename': {
            const r = places.rename(name, newName, '웹')
            return { ok: true, message: `'${r.from}' → '${r.to}'` }
          }
          case 'go': case 'tp': {
            if (!current) throw new Error('봇이 월드에 없어요')
            if (!findPlaceName(name)) throw new Error(`'${name}' 장소가 없어요`)
            const replies = []
            current.handleCommand('', `${action} ${findPlaceName(name)}`, msg => { replies.push(msg); log('web', msg) })
            return { ok: true, message: replies.join(' ') || (action === 'tp' ? '순간이동을 요청했어요' : '출발했어요') }
          }
          default: throw new Error('알 수 없는 작업이에요')
        }
      })
    } else if (req.url === '/api/settings' && req.method === 'POST') {
      // JSON only: browsers must preflight a cross-site JSON POST, which this server never approves,
      // so other websites can't change the settings through your browser.
      const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(415, { error: 'JSON 으로 보내주세요' })
      let body = ''
      req.on('data', c => { body += c; if (body.length > 20000) req.destroy() })
      req.on('end', () => {
        try {
          const b = JSON.parse(body)
          if (b.useCommon) { useCommonSettings(); return json(200, { ok: true, settings: data.settings }) } // (back to the shared alerts / chat)
          if (b.ownConfig) { const own = setOwnConfig(b.ownConfig); return json(200, { ok: true, own }) } // (this bot's own config values)
          const { alertMobs, alertRadius, weatherAlerts, autoEat, biomeAlerts, move, combat, autoArmor, recover, chat, trade } = b
          updateSettings({ alertMobs, alertRadius, weatherAlerts, autoEat, biomeAlerts, move, combat, autoArmor, recover, chat, trade }, '웹')
          json(200, { ok: true, settings: data.settings })
        } catch (err) { json(400, { error: err.message }) }
      })
    } else if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page)
    } else {
      res.writeHead(404); res.end('not found')
    }
  }
  const server = http.createServer(handler)
  server
    .on('error', err => log('error', `웹 상태 페이지를 열지 못했어요 (${port}번 포트): ${err.message}`))
    .listen(port, host, () => {
      if (MANAGED) { ipcSend({ t: 'web', port: server.address().port }); return }
      if (host === '0.0.0.0') {
        const ips = Object.entries(require('os').networkInterfaces())
          .filter(([name]) => !/^(docker|br-|veth|virbr|lo)/.test(name)) // skip docker/VM bridges
          .flatMap(([, list]) => list)
          .filter(i => i.family === 'IPv4' && !i.internal)
          .map(i => `http://${i.address}:${port}`)
        log('info', `웹 상태 페이지: http://localhost:${port} (다른 기기: ${ips.join(', ') || 'IP 확인 필요'})`)
      } else log('info', `웹 상태 페이지: http://localhost:${port}`)
    })
  // Some browsers try IPv6 (::1) first for "localhost"; answer there too when only this PC is allowed.
  if (host === '127.0.0.1' && !MANAGED) http.createServer(handler).on('error', () => {}).listen(port, '::1')
}

let shuttingDown = false
function shutdown () {
  if (shuttingDown) return // Ctrl+C reaches both npm and node, so this can run twice
  shuttingDown = true
  log('info', '봇 종료')
  if (current) current.leave()
  if (tunnel) tunnel.stop()
  discord.stop()
  setTimeout(() => process.exit(0), 500).unref() // give the goodbye packet a moment to go out
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('uncaughtException', err => log('error', err.stack || err.message))
process.on('unhandledRejection', err => log('error', `처리되지 않은 오류: ${err?.stack || err}`))
if (data.offline) { shared.offline = true; shared.status = 'offline'; log('info', `지난번에 접속을 끊어 둔 상태라 접속하지 않아요. 들어가려면 웹의 접속 버튼이나 ${PREFIX}connect`) } else start()
