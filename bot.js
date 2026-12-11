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
const { Brain, Tracked, Job, Phases } = require('./brain')
const { Pathfinder } = require('./pathfinder')
const { WebGuard, Tunnel, LOGIN_PAGE } = require('./webguard')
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

const ROOT = __dirname
// Several bots (manager.js): each bot runs as its own process with its own folder (BOT_HOME = bots/<name>/) for
// data.json, logs/ and auth-cache/, plus an optional config.json there that overrides the shared one.
// The manager owns the web page, the tunnel and Discord, and talks to the bot over IPC (see "managed mode" below).
const HOME = process.env.BOT_HOME ? path.resolve(process.env.BOT_HOME) : ROOT
const MANAGED = !!(process.env.BOT_MANAGED && process.send)
const ALIAS = process.env.BOT_ALIAS || ''
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))
if (HOME !== ROOT) { try { Object.assign(config, JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'))) } catch {} }
if (MANAGED) config.terminalInput = false // the manager's terminal forwards lines ("!이름 명령")
const PREFIX = config.commandPrefix || '!'
const LOG_DIR = path.join(HOME, 'logs')
const PROFILES = path.resolve(HOME, config.authCacheDir || 'auth-cache') // Microsoft login tokens are cached here
fs.mkdirSync(LOG_DIR, { recursive: true })

// ---------- logging ----------
const recentLog = [] // last lines, shown on the web status page
function log (kind, msg) {
  const now = new Date()
  const line = `[${now.toLocaleString('ko-KR')}] [${kind}] ${msg}`
  console.log(ALIAS ? `[${ALIAS}] ${line}` : line)
  recentLog.push({ at: now.getTime(), kind, msg })
  if (recentLog.length > 200) recentLog.shift()
  const file = path.join(LOG_DIR, `${now.toISOString().slice(0, 10)}.log`)
  try { fs.appendFileSync(file, line + '\n') } catch {}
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
  // neutral: only attack when provoked, off by default
  ['enderman', '엔더맨', false], ['piglin', '피글린', false], ['zombie_pigman', '좀비화 피글린', false],
  ['wolf', '늑대', false], ['polar_bear', '북극곰', false], ['bee', '벌', false], ['llama', '라마', false],
  ['iron_golem', '철 골렘', false], ['panda', '판다', false], ['dolphin', '돌고래', false], ['goat', '염소', false]
]
const MOB_KO = new Map(MOB_CATALOG.map(([id, ko]) => [id, ko]))
const HOSTILE_IDS = MOB_CATALOG.filter(m => m[2]).map(m => m[0])
// entities that aren't creatures (left off the web map's mob markers)
const NOT_A_MOB = /arrow|trident|snowball|egg$|fireball|xp_orb|experience|potion|pearl|firework|wind_charge|^item|tnt|falling_block|boat|minecart|armor_stand|painting|lightning|area_effect|fishing_hook|leash_knot|shulker_bullet|dragon_fireball|eye_of_ender/
// animals and other mobs not in the alert list (for logs and chat)
const OTHER_MOB_KO = { cow: '소', pig: '돼지', sheep: '양', chicken: '닭', rabbit: '토끼', mooshroom: '무시룸', horse: '말', donkey: '당나귀', mule: '노새',
  camel: '낙타', strider: '스트라이더', villager_v2: '주민', villager: '주민', cat: '고양이', parrot: '앵무새', fox: '여우', squid: '오징어', glow_squid: '발광 오징어',
  cod: '대구', salmon: '연어', tropicalfish: '열대어', pufferfish: '복어', turtle: '거북', axolotl: '아홀로틀', frog: '개구리', armadillo: '아르마딜로', sniffer: '스니퍼' }
const mobLabel = id => MOB_KO.get(id) || OTHER_MOB_KO[id] || id
// accepts "크리퍼", "creeper", "minecraft:creeper", "좀비 주민"
function resolveMob (text) {
  const t = String(text || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, ' ')
  if (!t) return null
  const hit = MOB_CATALOG.find(([id, ko]) => id === t || ko === t || ko.replace(/ /g, '') === t.replace(/ /g, ''))
  if (hit) return hit[0]
  return /^[a-z0-9_]+$/.test(t) ? t : null // unknown but valid-looking entity id (e.g. a new mob)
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
function updateSettings ({ alertMobs, alertRadius, weatherAlerts, autoEat, biomeAlerts, move, combat, autoArmor, recover, chat }, by) {
  const s = data.settings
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
  ['golden_apple', '황금 사과', 4, 32, true], ['enchanted_golden_apple', '마법이 부여된 황금 사과', 4, 32, true],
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
const ITEM_KO = { shears: '가위', bow: '활', arrow: '화살', shield: '방패', crossbow: '쇠뇌', carrot_on_a_stick: '당근 낚싯대', warped_fungus_on_a_stick: '뒤틀린 균 낚싯대', saddle: '안장', leather: '가죽', feather: '깃털', wool: '양털', white_wool: '흰색 양털', rabbit_hide: '토끼 가죽', rotten_flesh: '썩은 살점', bone: '뼈', arrow: '화살', gunpowder: '화약', string: '실', spider_eye: '거미 눈', diamond: '다이아몬드', emerald: '에메랄드', iron_ingot: '철 주괴', gold_ingot: '금 주괴', dirt: '흙', cobblestone: '조약돌', egg: '달걀', wheat_seeds: '밀 씨앗', torch: '횃불', stick: '막대기', coal: '석탄', oak_planks: '참나무 판자', oak_log: '참나무 원목' }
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
function placesChanged () {
  if (MANAGED && shared.worldKey) ipcSend({ t: 'placesSet', worldKey: shared.worldKey, places: data.bookmarks })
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
function itemChoices () {
  const names = new Set(knownItems.length ? knownItems : [...Object.keys(ITEM_KO), ...FOOD.keys()])
  const held = new Set((current?.status()?.inventory || []).map(it => it.name))
  for (const n of held) names.add(n)
  return [...names].sort().map(id => ({ id, ko: itemLabel(id) !== id ? itemLabel(id) : '', en: itemEnglish(id), held: held.has(id) }))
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
// '좀비' → '좀비가', '스켈레톤' → '스켈레톤이'
const withI = w => { const c = String(w).charCodeAt(String(w).length - 1) - 0xac00; return `${w}${c >= 0 && c < 11172 && c % 28 ? '이' : '가'}` }
// '소' → '소를', '허스크' → '허스크를', '다이아몬드 검' → '다이아몬드 검을'
const withEul = w => { const c = String(w).charCodeAt(String(w).length - 1) - 0xac00; return `${w}${c >= 0 && c < 11172 && c % 28 ? '을' : '를'}` }
const withRo = w => { const c = String(w).charCodeAt(String(w).length - 1) - 0xac00; return `${w}${c >= 0 && c < 11172 && c % 28 && c % 28 !== 8 ? '으로' : '로'}` }
const cleanItemKey = t => String(t || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_').slice(0, 40)
function chestsChanged () {
  data.chestsVersion++
  if (shared.worldKey) data.chestWorlds[shared.worldKey] = data.chests
  saveData()
  if (MANAGED && shared.worldKey) ipcSend({ t: 'chestsSet', worldKey: shared.worldKey, chests: data.chests })
}
function findChestName (text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase()
  return Object.keys(data.chests).find(n => n.toLowerCase() === t) || null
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
    data.chests[name] = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), ...(dim ? { dim } : {}), put: old?.put || [], take: old?.take || {} }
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
const places = {
  save (name, pos, by) {
    placesReady()
    name = cleanPlaceName(name); pos = cleanPos(pos)
    const existing = findPlaceName(name)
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
function disconnectBot (by) {
  shared.offline = true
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
  const sameWorld = shared.connected && (!target || (shared.host || '').toLowerCase() === target.toLowerCase())
  if (sameWorld) return `이미 ${shared.host} 님의 월드에 있어요`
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
  reconnectTimer = null
  if (shared.offline || shuttingDown) return
  shared.status = 'connecting'
  log('info', '친구 월드에 접속 시도 중...')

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
  const client = bedrock.createClient(clientOptions)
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
      const d = dist3d(e.pos, state.me.pos)
      if (d <= maxDistance && (!best || d < best.d)) best = { ...e, d }
    }
    return best
  }

  function setPos (id, x, y, z) {
    const e = state.entities.get(id) || state.mobs.get(id) || state.droppedItems?.get(id)
    if (!e) return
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
    if (mob) noteMobData(mob, p.metadata)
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

  client.on('item_registry', p => {
    for (const it of p.itemstates || []) state.items.set(it.runtime_id, shortName(it.name))
    knownItems = [...new Set(state.items.values())].filter(n => n && !/^(element_\d|info_update|reserved|unknown|client_request|chemistry|compound|lab_table|material_reducer|element_constructor|camera$|.*_placeholder)/.test(n)).sort()
  })

  client.on('spawn', () => {
    loadingScreen(2) // the world is loaded: let the server lift the loading-screen restrictions
    state.spawned = true
    shared.connected = true
    shared.status = 'connected'
    shared.since = Date.now()
    current = api
    log('info', `스폰 완료! (${myName()})`)
    discordOut('alert', `🟢 ${escapeMd(shared.host || '')} 님의 월드${shared.world ? ` (${escapeMd(shared.world)})` : ''}에 접속했어요`)
    notify(`${myName()} 봇이 접속했어요. ${PREFIX}help 로 명령어를 볼 수 있어요.`)
    state.loop = setInterval(tick, 50) // 20 ticks/s
  })

  client.on('update_attributes', p => {
    if (String(p.runtime_entity_id) !== state.me.runtimeId) return
    for (const a of p.attributes || []) {
      if (a.name === 'minecraft:health') {
        state.me.health = a.current; state.me.maxHealth = a.max
        if (a.current <= 0) onDeath(); else if (state.dead && state.respawnRequestedAt) onAlive()
      }
      if (a.name === 'minecraft:player.hunger') { state.me.hunger = a.current; onHungerChanged() }
    }
  })
  client.on('set_health', p => {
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
    state.droppedItems.set(id, { name: it.name, count: it.count, pos: { ...p.position }, raw: it.raw })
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
    if (it && who === '봇' && it.name === 'ancient_debris' && data.road?.active && data.road.worldKey === shared.worldKey) {
      const D = data.road; D.stats.debrisPicked = (D.stats.debrisPicked || 0) + it.count; saveData()
      say(`고대의 잔해를 주웠어요! (지금까지 ${D.stats.debrisPicked}개)`)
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
    if (!state.dead && state.road && data.road) { // the road carries on after the respawn — unless we keep dying
      const D = data.road
      D.stats.deaths = (D.stats.deaths || 0) + 1
      D.deathTimes = [...(D.deathTimes || []).filter(t => Date.now() - t < 10 * 60000), Date.now()]
      state.road = null
      // (live: 3 deaths in 2 minutes on the way to the start, each one losing a chest's worth of cobblestone)
      if (D.deathTimes.length >= 3) { D.active = false; D.deathTimes = []; notify(`지옥 도로: 10분 안에 3번 죽어서 작업을 멈췄어요 (${D.done}/${D.len}블록). 위험한 곳인지 확인한 뒤 ${PREFIX}road 로 이어서 해요`) }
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
    state.dead = true
    state.deadSince = Date.now()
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
    log('info', `봇이 죽었어요${cause ? ` (${cause})` : ''}. 리스폰을 기다려요`)
  }
  function requestRespawn () {
    if (!state.me.runtimeId) return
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
      const ej = state.explore?.dead ? state.explore.job : null // (exploring, waiting for us to come back)
      // died working on the nether road with nothing left to work or fight with: the supply chests first, then back
      // for our things (asked for) — the road's own loop does the supplying and starts the recovery after it
      if (state.deathLoot && data.road?.active && data.road.worldKey === shared.worldKey && roadNeeds().length) {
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
  client.on('respawn', p => {
    if (p.state === 0) { // searching for a spawn point: we're dead (or logged in while dead)
      onDeath()
    } else if (p.state === 1) { // server ready: press "Respawn"
      state.me.pos = { ...p.position }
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
      if (before === 'cobblestone' && after !== 'cobblestone') log('warn', `[지옥 도로] 조약돌이 사라졌어요: (${p.position.x}, ${p.position.y}, ${p.position.z}) → ${after}, 캐는 중: ${state.dig ? `${state.dig.name} (${state.dig.pos.x}, ${state.dig.pos.y}, ${state.dig.pos.z}) ${state.dig.phase}` : '없음'}, 내 위치 ${fmt(toFeet(state.me.pos))}`)
      return
    }
    world.handleUpdateBlock(p)
  })
  client.on('update_subchunk_blocks', p => world.handleUpdateSubchunkBlocks(p))
  client.on('network_chunk_publisher_update', p => world.handlePublisherUpdate(p))
  client.on('biome_definition_list', p => { try { world.handleBiomeDefinitions(p) } catch (err) { log('warn', `바이옴 목록 해석 실패: ${err.message}`) } })

  // ---- packets: players & mobs ----
  client.on('add_player', p => {
    const id = String(p.runtime_id)
    state.entities.set(id, { name: p.username, pos: { ...p.position } })
    state.names.set(p.username.toLowerCase(), id)
    if (p.unique_id !== undefined) state.uniqueToRuntime.set(String(p.unique_id), id)
  })

  client.on('add_entity', p => {
    const id = String(p.runtime_id)
    state.mobs.set(id, { type: p.entity_type, pos: { ...p.position }, uid: String(p.unique_id), seenAddAt: Date.now() })
    noteMobData(state.mobs.get(id), p.metadata)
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
    if (p.event_id === 'hurt_animation' && state.mobs.has(id)) onMobHurt(id)
    if (isBoatType(state.mobs.get(id)?.type) && state.me.pos && dist3d(state.mobs.get(id).pos, state.me.pos) < 8) log('boat', `보트 반응: ${p.event_id}`)
  })

  client.on('move_player', p => {
    const id = String(p.runtime_id)
    if (id === state.me.runtimeId) { serverSetPos(p.position, 'move'); return } // server teleported / corrected us
    setPos(id, p.position.x, p.position.y, p.position.z)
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
  function serverSetPos (pos, kind) {
    const before = state.me.pos
    const off = before ? dist3d(before, pos) : 0
    state.me.pos = { ...pos }
    state.moveDiag.lastServer = { pos: { ...pos }, at: Date.now(), off }
    if (kind === 'correction') state.moveDiag.corrections++; else state.moveDiag.serverMoves++
    // a big correction while walking: we weren't where we thought (that's how we slip off edges). Stand still a
    // moment and plan again from where the server says we are
    if (kind === 'correction' && off >= 1.5 && (gotoTarget || followTarget) && !state.place) {
      state.nav = null; state.holdUntil = Date.now() + 500
    }
    // small corrections are normal while walking (server physics vs our estimate); only log big jumps
    if (off >= 2 && Date.now() - state.moveDiag.lastLogAt > 3000) {
      state.moveDiag.lastLogAt = Date.now()
      log('move', `서버 ${kind === 'correction' ? '위치 보정' : '위치 지정'}: ${fmt(toFeet(pos))} (예측과 ${off.toFixed(1)}블록 차이, 보정 누적 ${state.moveDiag.corrections}회)`)
    }
  }
  client.on('correct_player_move_prediction', p => {
    if (p.prediction_type === 'player') serverSetPos(p.position, 'correction')
  })

  client.on('remove_entity', p => {
    const uid = String(p.entity_id_self)
    const id = state.uniqueToRuntime.get(uid) || uid
    state.uniqueToRuntime.delete(uid)
    const e = state.entities.get(id)
    if (e) { state.names.delete(e.name.toLowerCase()); state.entities.delete(id) }
    const goneMob = state.mobs.get(id)
    state.mobs.delete(id)
    if (goneMob) onMobGone(id, goneMob)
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

  // ---- eating ----
  // Start: hold the food and "use the item in the air" (click_air) with the start_using_item input flag.
  // Methods, tried in this order until one works (the working one is remembered in data.json):
  //   'vanilla' – separate inventory_transaction, trigger 'unknown', client prediction 'failure', and nothing sent
  //               at the end: the server finishes eating on its own tick (how the vanilla client does it)
  //   'auth'    – same use, but carried inside player_auth_input (item_interact flag)
  //   'legacy'  – older style: prediction 'success', then an item_release "consume" and a second use at the end
  // A full inventory resend right after our signal means the server rejected it; it's counted for the logs.
  const EAT_METHODS = ['vanilla', 'auth', 'legacy']
  state.eat = null
  state.eatCooldownUntil = 0
  state.noFoodToldAt = 0
  state.eatTry = 0

  function pickFood () {
    let best = null
    for (let slot = 0; slot < 9; slot++) { // hotbar only
      const it = state.inventory[slot]
      const f = it && FOOD.get(it.name)
      if (!f || f.risky) continue
      const rank = FOODS.findIndex(x => x[0] === f.id)
      if (!best || rank < best.rank) best = { slot, item: it, food: f, rank }
    }
    // nothing safe and nearly starving (hard: starving kills): rotten flesh / raw chicken only make us hungry for a while
    if (!best && state.me.hunger != null && state.me.hunger <= 4) {
      for (let slot = 0; slot < 9; slot++) {
        const it = state.inventory[slot]
        if (it && LAST_RESORT_FOOD.has(it.name)) return { slot, item: it, food: FOOD.get(it.name), rank: 999 }
      }
    }
    return best
  }
  const LAST_RESORT_FOOD = new Set(['rotten_flesh', 'chicken'])
  const foodInBackpack = () => state.inventory.slice(9).some(it => it && FOOD.has(it.name) && !FOOD.get(it.name).risky)

  const useItemData = (slot, raw, legacy) => ({
    action_type: 'click_air',
    trigger_type: legacy ? 'player_input' : 'unknown',
    block_position: { x: 0, y: 0, z: 0 },
    face: 255, // -1: no block face
    hotbar_slot: slot,
    hand: 'main_hand',
    held_item: raw,
    player_pos: state.me.pos,
    click_pos: { x: 0, y: 0, z: 0 },
    block_runtime_id: 0,
    client_prediction: legacy ? 'success' : 'failure',
    client_cooldown_state: 'off'
  })

  // send one "use item" with the attempt's method
  function sendUse (e) {
    const legacy = e.method === 'legacy'
    if (e.method === 'auth') {
      e.authUse = { legacy: { legacy_request_id: 0 }, actions: [], data: useItemData(e.slot, e.raw) } // picked up by tick()
    } else {
      client.queue('inventory_transaction', {
        transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: useItemData(e.slot, e.raw, legacy) }
      })
    }
  }

  // reason: 'auto' | 'manual'; reply: where to report (manual only)
  function startEat (reason, reply) {
    if (state.eat) { reply?.('지금 먹는 중이에요'); return false }
    if (state.me.hunger != null && state.me.hunger >= 20) { reply?.('배가 불러서 못 먹어요 (배고픔 20/20)'); return false }
    const pick = pickFood()
    state.waitingForFood = !pick
    if (!pick && foodInBackpack()) {
      // food only in the backpack: bring the best one into the hotbar (asked for) and eat on the next try
      let best = null
      state.inventory.forEach((it, i) => { if (i >= 9 && i < 36 && it && FOOD.has(it.name) && !FOOD.get(it.name).risky && (!best || FOOD.get(it.name).points > FOOD.get(best.it.name).points)) best = { slot: i, it } })
      if (best && !state.weaponMove) {
        log('info', `음식이 가방에만 있어서 단축바로 옮겨요: ${itemLabel(best.it.name)}`)
        holdWeapon(best)
        if (reply) reply(`${withEul(itemLabel(best.it.name))} 단축바로 옮겼어요. 곧 먹을게요`)
        setTimeout(() => { if (!state.eat) startEat(reason) }, 1500)
        return false
      }
    }
    if (!pick) {
      const msg = foodInBackpack()
        ? '음식이 가방에만 있고 단축바(1~9칸)에 없어서 못 먹어요'
        : '먹을 음식이 없어요. 음식을 봇 근처에 던져 주세요 (주우면 단축바에 들어가요)'
      if (reply) { reply(msg); log('warn', `먹기 실패: ${msg}`) } else if (Date.now() - state.noFoodToldAt > 10 * 60 * 1000) {
        // auto-eat retries every 10s; only speak/log about missing food once every 10 minutes
        state.noFoodToldAt = Date.now()
        say(`배고파요! ${msg}`)
        log('warn', `먹기 실패: ${msg}`)
      }
      return false
    }
    const { slot, item, food } = pick
    const method = EAT_METHODS.includes(data.eatMethod) ? data.eatMethod : EAT_METHODS[state.eatTry % EAT_METHODS.length]
    if (state.selectedSlot !== slot) { // switching slots mid-use could cancel it, so only switch when needed
      client.queue('mob_equipment', {
        runtime_entity_id: BigInt(state.me.runtimeId), item: item.raw, slot, selected_slot: slot, window_id: 'inventory'
      })
      state.selectedSlot = slot
    }
    state.eat = {
      reason, reply, slot, food, method, raw: item.raw, startTick: state.tick, flagSent: false, step: 'wait',
      startCount: item.count, startHunger: state.me.hunger, resyncs: 0
    }
    sendUse(state.eat)
    log('info', `${food.ko} 먹기 시작 (${reason === 'auto' ? '자동' : '명령'}, 배고픔 ${state.me.hunger ?? '?'}/20, 단축바 ${slot + 1}칸, 방식 ${method})`)
    return true
  }

  function finishEat (ok, why) {
    const e = state.eat
    if (!e) return
    state.eat = null
    if (ok) {
      const how = { wait: '서버가 자동 완료', consume: 'consume 신호', click: '두 번째 사용 신호' }[e.step]
      state.eatCooldownUntil = Date.now() + 1500
      state.eatFails = 0
      if (data.eatMethod !== e.method) { data.eatMethod = e.method; saveData() } // remember what works on this server
      // once we start eating we keep going until hunger is full (or the food runs out): one report at the end
      const chain = state.eatChain = { reason: state.eatChain?.reason ?? e.reason, reply: state.eatChain ? state.eatChain.reply : e.reply, bites: (state.eatChain?.bites || 0) + 1, foods: [...(state.eatChain?.foods || []), e.food.ko], next: false }
      // the food count usually changes a moment before the new hunger value arrives; decide after it
      setTimeout(() => {
        log('info', `${e.food.ko} 먹기 성공 (방식 ${e.method}, ${how}) → 배고픔 ${state.me.hunger ?? '?'}/20`)
        if (state.eatChain !== chain) return
        if (state.me.hunger != null && state.me.hunger < 20 && pickFood() && chain.bites < 20) { chain.next = true; return } // another bite
        state.eatChain = null
        const what = chain.bites > 1 ? `${chain.bites}번 먹었어요` : `${e.food.ko} 먹었어요`
        chain.reply?.(`${what} (배고픔 ${state.me.hunger ?? '?'}/20${state.me.hunger != null && state.me.hunger < 20 ? ', 음식이 떨어졌어요' : ''})`)
        if (chain.bites > 1) log('info', `배고픔이 찰 때까지 ${chain.bites}번 먹었어요 → ${state.me.hunger ?? '?'}/20`)
      }, 400)
      return
    }
    state.eatChain = null
    const detail = `${why}${e.resyncs ? `, 서버가 인벤토리를 ${e.resyncs}번 되돌림` : ''}`
    log('warn', `${e.food.ko} 먹기 실패 (방식 ${e.method}): ${detail}`)
    e.reply?.(`${e.food.ko} 먹기에 실패했어요 (${why})`)
    if (data.eatMethod === e.method) { delete data.eatMethod; saveData() } // stopped working: probe again
    state.eatTry++ // next attempt tries the other method
    state.eatFails = (state.eatFails || 0) + 1
    if (state.eatFails >= 3) {
      // the server keeps refusing: stop freezing the bot every few seconds, try again in 10 minutes
      state.eatCooldownUntil = Date.now() + 10 * 60 * 1000
      if (state.eatFails === 3) notify('먹기가 계속 실패해요. 10분 뒤에 다시 시도할게요')
      log('warn', `먹기 ${state.eatFails}번 연속 실패 → 10분 뒤 재시도`)
    } else state.eatCooldownUntil = Date.now() + 5000
  }

  function onInventoryChanged (slot) {
    // hungry and just got food: try right away instead of waiting out the retry delay
    if (!state.eat && state.waitingForFood && pickFood()) { state.waitingForFood = false; state.eatCooldownUntil = 0 }
    const e = state.eat
    if (!e) return
    if (slot === undefined) e.resyncs++ // full resend while eating = server put the inventory back
    if (slot !== undefined && slot !== e.slot) return
    const now = state.inventory[e.slot]
    if (!now || now.name !== e.food.id || now.count < e.startCount) finishEat(true)
  }
  function onHungerChanged () {
    const e = state.eat
    if (e && e.startHunger != null && state.me.hunger > e.startHunger) finishEat(true)
  }

  // called every tick
  function checkEat () {
    const e = state.eat
    if (!e) {
      const c = state.eatChain
      if (c?.next && Date.now() >= state.eatCooldownUntil) { // keep eating until full
        c.next = false
        if (!startEat(c.reason, null)) { state.eatChain = null; c.reply?.(`${c.bites}번 먹었어요 (배고픔 ${state.me.hunger ?? '?'}/20)`) }
        return
      }
      const ae = data.settings.autoEat
      if (ae.enabled && state.me.hunger != null && state.me.hunger <= ae.below && Date.now() >= state.eatCooldownUntil) {
        if (!startEat('auto')) state.eatCooldownUntil = Date.now() + 10000
      }
      return
    }
    const t = Number(state.tick - e.startTick)
    const done = e.food.ticks + 3
    if (e.method !== 'legacy') {
      // vanilla/auth: the server finishes eating by itself; just wait a little longer than the eating time
      if (t >= done + 20) finishEat(false, '서버가 먹기를 끝내주지 않았어요')
      return
    }
    if (t === done && e.step === 'wait') {
      e.step = 'consume'
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_release',
          actions: [],
          transaction_data: { action_type: 'consume', hotbar_slot: e.slot, held_item: e.raw, head_pos: state.me.pos, hand: 'main_hand' }
        }
      })
    } else if (t === done + 12 && e.step === 'consume') {
      e.step = 'click'
      sendUse(e)
    } else if (t >= done + 30) {
      finishEat(false, '서버가 받아주지 않았어요')
    }
  }

  // ---- dropping items ----
  // The server owns the inventory, so a drop is an item_stack_request: one 'drop' action naming the slot (container
  // 'hotbar' for slots 0-8, 'inventory' for 9-35) and the slot's stack id. The server answers with item_stack_response
  // (ok + the new slot contents, or error). Sent as its own packet first; if a server refuses that, inside
  // player_auth_input (item_stack_request flag). The method that works is remembered in data.json.
  state.nextRequestId = -1
  state.pendingStacks = new Map() // request id -> { batch, slot, count, method, request }
  state.authStackQueue = []

  function dropRequest (slot, count) {
    const it = state.inventory[slot]
    const id = state.nextRequestId; state.nextRequestId -= 2 // vanilla uses negative odd ids
    return {
      request_id: id,
      actions: [{
        type_id: 'drop',
        legacy_type_id: 3,
        count,
        source: { slot_type: { container_id: slot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined }, slot, stack_id: it.raw.stack_id ?? 0 },
        randomly: false
      }],
      custom_names: [],
      cause: 'chat_public'
    }
  }

  function sendStackRequest (entry) {
    if (entry.method === 'auth') state.authStackQueue.push(entry.request) // tick() puts it in player_auth_input
    else client.queue('item_stack_request', { requests: [entry.request] })
  }

  // drops `count` items from each of the given slots; reply once when the server has answered all of them
  function dropSlots (plan, label, reply) {
    // with our inventory screen open, like a player (live: requests inside our own inventory were refused without it)
    if (state.invScreen == null && state.me.runtimeId && !plan.screenOpened) {
      client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(state.me.runtimeId), has_position: false })
      plan.screenOpened = true
      return setTimeout(() => dropSlots(plan, label, msg => { closeInvScreen(); reply(msg) }), 300)
    }
    const batch = { label, reply, remaining: plan.length, dropped: 0, failed: 0 }
    for (const { slot, count } of plan) {
      const method = data.dropMethod === 'auth' ? 'auth' : 'packet'
      const request = dropRequest(slot, count)
      const entry = { batch, slot, count, method, request }
      state.pendingStacks.set(request.request_id, entry)
      sendStackRequest(entry)
      setTimeout(() => { // no answer at all: give up on this one
        if (!state.pendingStacks.has(request.request_id)) return
        state.pendingStacks.delete(request.request_id)
        finishDrop(entry, false)
      }, 4000)
    }
  }

  function finishDrop (entry, ok) {
    const b = entry.batch
    if (ok) b.dropped += entry.count; else b.failed++
    if (--b.remaining > 0) return
    if (b.dropped) {
      log('info', `아이템 버림: ${b.label} ${b.dropped}개${b.failed ? ` (일부 실패 ${b.failed}칸)` : ''}`)
      b.reply(`${b.label} ${b.dropped}개 떨어뜨렸어요${b.failed ? ` (일부는 실패)` : ''}`)
    } else {
      log('warn', `아이템 버리기 실패: ${b.label}`)
      b.reply(`${withEul(b.label)} 떨어뜨리지 못했어요 (서버가 거절했어요)`)
    }
  }

  client.on('item_stack_response', p => {
    for (const r of p.responses || []) {
      const entry = state.pendingStacks.get(r.request_id)
      if (!entry) continue
      state.pendingStacks.delete(r.request_id)
      if (entry.weapon) { if (r.status !== 'ok') log('inv', `단축바 옮기기 응답: ${r.status} / 보낸 것 ${JSON.stringify(entry.request.actions, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`); finishWeaponMove(entry, r.status === 'ok'); continue }
      if (entry.chest) { finishChestMove(entry, r); continue }
      if (entry.offhand) { finishOffhand(entry, r); continue }
      if (entry.equip) {
        if (r.status === 'ok') { if (data.dropMethod !== entry.method) { data.dropMethod = entry.method; saveData() } finishEquip(entry, true) } else if (entry.method === 'packet' && !entry.retried) {
          entry.retried = true; entry.method = 'auth'; entry.request = equipRequest(entry.invSlot, entry.armorSlot)
          state.pendingStacks.set(entry.request.request_id, entry); sendStackRequest(entry)
        } else finishEquip(entry, false, `서버가 거절 (${r.status})`)
        continue
      }
      if (r.status === 'ok') {
        // apply the slot contents the server reports back
        for (const c of r.containers || []) {
          for (const sl of c.slots || []) {
            const idx = sl.slot
            const cur = state.inventory[idx]
            if (!cur) continue
            if (!sl.count) state.inventory[idx] = null
            else { cur.count = sl.count; if (sl.item_stack_id !== undefined) cur.raw = { ...cur.raw, count: sl.count, stack_id: sl.item_stack_id } }
          }
        }
        if (data.dropMethod !== entry.method) { data.dropMethod = entry.method; saveData() }
        finishDrop(entry, true)
      } else if (entry.method === 'packet' && !entry.retried) {
        // refused as a separate packet: try once more inside player_auth_input
        entry.retried = true; entry.method = 'auth'
        entry.request = dropRequest(entry.slot, entry.count)
        state.pendingStacks.set(entry.request.request_id, entry)
        sendStackRequest(entry)
        log('info', `버리기 요청이 거절돼서 다른 방식(auth)으로 다시 보내요`)
      } else {
        if (data.dropMethod === entry.method) { delete data.dropMethod; saveData() }
        finishDrop(entry, false)
      }
    }
  })

  // ---- wearing armor ----
  // Armor given to the bot (picked up into the inventory) goes on by itself when it beats what we're wearing in that
  // slot: material first (armor points + toughness), then enchantments (protection kinds count most), and a worn-out
  // piece is worth less. Never anything with the curse of binding (it could never come off again).
  // Equipping is an item_stack_request moving the piece into the armor container (slot 0 head .. 3 feet): 'place'
  // into an empty slot, 'swap' with what's there (the old piece goes back to the inventory).
  const ARMOR_SLOTS = ['머리', '몸통', '다리', '발']
  const ARMOR_KIND = [/(_helmet|^turtle_helmet)$/, /_chestplate$/, /_leggings$/, /_boots$/]
  const ARMOR_POINTS = { // [helmet, chestplate, leggings, boots], toughness
    leather: [[1, 3, 2, 1], 0], golden: [[2, 5, 3, 1], 0], chainmail: [[2, 5, 4, 1], 0], copper: [[2, 4, 3, 1], 0],
    iron: [[2, 6, 5, 2], 0], diamond: [[3, 8, 6, 3], 2], netherite: [[3, 8, 6, 3], 3], turtle: [[2, 0, 0, 0], 0]
  }
  const ENCH = { 0: '보호', 1: '화염 보호', 2: '가벼운 착지', 3: '폭발 보호', 4: '발사체 보호', 5: '가시', 6: '호흡', 7: '물갈퀴', 8: '친수성', 17: '내구성', 26: '수선', 27: '귀속 저주', 28: '소실 저주' }
  const armorSlotOf = name => ARMOR_KIND.findIndex(re => re.test(name || ''))
  // the item's NBT (Damage, ench list) in whichever shape the protocol library hands it to us
  function itemNbt (raw) {
    const n = raw?.extra?.nbt?.nbt ?? raw?.extra?.nbt
    return n?.value || {}
  }
  const nbtVal = v => (v && typeof v === 'object' && 'value' in v ? v.value : v)
  function armorEnchants (raw) {
    const list = nbtVal(itemNbt(raw).ench)
    const arr = Array.isArray(list) ? list : Array.isArray(list?.value) ? list.value : []
    return arr.map(e => ({ id: Number(nbtVal(e.id ?? e.value?.id)), lvl: Number(nbtVal(e.lvl ?? e.value?.lvl)) || 1 })).filter(e => Number.isFinite(e.id))
  }
  // how good a piece is for its slot (higher is better), with the parts for the log; null = not armor / never wear
  function armorScore (it) {
    if (!it) return null
    const slot = armorSlotOf(it.name)
    if (slot < 0) return null
    const mat = it.name.replace(/_(helmet|chestplate|leggings|boots)$/, '')
    const [pts, tough] = ARMOR_POINTS[mat] || [[1, 1, 1, 1], 0]
    const ench = armorEnchants(it.raw)
    if (ench.some(e => e.id === 27)) return { slot, score: -Infinity, why: '귀속 저주' }
    let bonus = 0
    for (const e of ench) bonus += e.id === 0 ? e.lvl * 0.75 : [1, 3, 4].includes(e.id) ? e.lvl * 0.4 : e.id === 28 ? 0 : e.lvl * 0.2
    const max = state.world?.registry?.itemsByName?.[it.name]?.maxDurability || 0
    const damage = Number(nbtVal(itemNbt(it.raw).Damage)) || 0
    const left = max ? Math.max(0, (max - damage) / max) : 1
    const wear = left < 0.1 ? 0.4 : 0.85 + 0.15 * left // nearly broken: much less worth it
    const score = (pts[slot] + tough * 0.5 + bonus) * wear
    return { slot, score, left, ench, why: `${ARMOR_KO_MAT[mat] || mat} 방어 ${pts[slot]}${tough ? `+강도${tough}` : ''}${ench.length ? `, 인챈트 ${ench.map(e => `${ENCH[e.id] || e.id} ${e.lvl}`).join('/')}` : ''}, 내구도 ${Math.round(left * 100)}%` }
  }
  state.armorPending = null
  function checkArmor () {
    if (data.settings.autoArmor === false || state.dead || !state.windows?.armor || state.armorPending) return
    for (let slot = 0; slot < 4; slot++) {
      const worn = state.windows.armor[slot]
      const cur = worn ? armorScore(worn)?.score ?? 0 : 0
      if (worn && armorScore(worn)?.why === '귀속 저주') continue // can't take that one off
      let best = null
      state.inventory.forEach((it, i) => {
        // picked up but not confirmed by the server yet (this server often never confirms): fine in the hotbar (we hold it and
        // use it; a wrong guess makes the server resend the inventory), the backpack waits for the real slot
        if (!it || (it.guessed && i >= 9)) return
        const sc = armorScore(it)
        if (!sc || sc.slot !== slot || !(sc.score > cur + 0.01)) return
        if (!best || sc.score > best.sc.score) best = { i, it, sc }
      })
      if (best) return equipArmor(best.i, slot, best.sc, worn)
    }
  }
  function equipRequest (invSlot, armorSlot) {
    const it = state.inventory[invSlot]; const worn = state.windows.armor[armorSlot]
    const id = state.nextRequestId; state.nextRequestId -= 2
    const source = { slot_type: { container_id: invSlot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined }, slot: invSlot, stack_id: it.raw.stack_id ?? 0 }
    const destination = { slot_type: { container_id: 'armor', dynamic_container_id: undefined }, slot: armorSlot, stack_id: worn?.raw?.stack_id ?? 0 }
    const action = worn ? { type_id: 'swap', legacy_type_id: 2, source, destination } : { type_id: 'place', legacy_type_id: 1, count: 1, source, destination }
    return { request_id: id, actions: [action], custom_names: [], cause: 'chat_public' }
  }
  function equipArmor (invSlot, armorSlot, sc, worn) {
    // in the hotbar: hold it and "use" it, like a player right-clicking armor (live: the server refused moving it
    // into the armor slot with an inventory request, status 50); in the backpack: the inventory request
    // in the backpack: bring it into the hotbar first, then put it on by using it (live: the inventory request into
    // the armor slot was refused (49) every time, and the bot fought with its armor in the bag)
    const useFailedAt = state.armorUseFailed?.[state.inventory[invSlot]?.name]
    const useOk = !useFailedAt || Date.now() - useFailedAt > 120000
    if (invSlot >= 9 && useOk && Date.now() - (state.armorReqFailedAt || 0) < 30 * 60000) { holdWeapon({ slot: invSlot, it: state.inventory[invSlot] }); return } // (once the request way was refused)
    if (invSlot < 9 && useOk) {
      const it = state.inventory[invSlot]
      const entry = { equip: true, use: true, invSlot, armorSlot, name: it.name, worn, at: Date.now() }
      state.armorPending = entry
      selectSlot(invSlot)
      log('info', `방어구 입기 (사용): ${itemLabel(it.name)} → ${ARMOR_SLOTS[armorSlot]} (${sc.why})${worn ? `, 벗는 것: ${itemLabel(worn.name)}` : ''}`)
      setTimeout(() => {
        if (state.armorPending !== entry) return
        client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: useItemData(invSlot, it.raw, true) } })
      }, 150) // the server needs to see us holding it first
      setTimeout(() => {
        if (state.armorPending !== entry) return
        state.armorUseFailed = { ...(state.armorUseFailed || {}), [it.name]: Date.now() } // for 2 minutes: the inventory request
        finishEquip(entry, false, '사용해도 안 입혀져요')
      }, 3000)
      return
    }
    const method = data.dropMethod === 'auth' ? 'auth' : 'packet'
    const request = equipRequest(invSlot, armorSlot)
    const it = state.inventory[invSlot]
    const entry = { equip: true, invSlot, armorSlot, method, request, name: it.name, worn }
    state.armorPending = entry
    state.pendingStacks.set(request.request_id, entry)
    log('info', `방어구 입기: ${itemLabel(it.name)} → ${ARMOR_SLOTS[armorSlot]} (${sc.why})${worn ? `, 벗는 것: ${itemLabel(worn.name)}` : ''}`)
    sendStackRequest(entry)
    setTimeout(() => {
      if (!state.pendingStacks.has(request.request_id)) return
      state.pendingStacks.delete(request.request_id)
      finishEquip(entry, false, '서버 응답 없음')
    }, 4000)
  }
  // the server put something in an armor slot: did our "use" work?
  function onArmorChanged () {
    const e = state.armorPending
    if (!e?.use) return
    if (state.windows.armor?.[e.armorSlot]?.name === e.name) {
      state.armorPending = null
      const sayWorn = e.worn ? ` (${itemLabel(e.worn.name)} 벗음)` : ''
      log('info', `방어구 입었어요 (사용): ${itemLabel(e.name)}`)
      notify(`${withEul(itemLabel(e.name))} 입었어요${sayWorn}`)
      setTimeout(checkArmor, 800)
    }
  }
  function finishEquip (entry, ok, why) {
    if (state.armorPending === entry) state.armorPending = null
    if (ok) {
      // the server's answer may not list both sides: swap them ourselves (the next full inventory corrects us)
      const it = state.inventory[entry.invSlot]
      state.windows.armor[entry.armorSlot] = it || state.windows.armor[entry.armorSlot]
      state.inventory[entry.invSlot] = entry.worn || null
      notify(`${withEul(itemLabel(entry.name))} 입었어요${entry.worn ? ` (${itemLabel(entry.worn.name)} 벗음)` : ''}`)
      setTimeout(checkArmor, 500) // maybe another piece to put on
    } else {
      log('warn', `방어구 입기 실패: ${itemLabel(entry.name)} (${why})`)
      if (!entry.use) state.armorReqFailedAt = Date.now()
      // 49: the stack id we sent was only our guess (taken from a chest, picked up): get the real inventory and try
      // again in a few seconds instead of waiting a minute (live: a bot fought unarmored with diamond armor in its bag)
      if (/49/.test(why || '')) { askInventory(); state.armorFailed = { name: entry.name, at: Date.now() - 55000 } } else state.armorFailed = { name: entry.name, at: Date.now() }
    }
  }
  function armorTick () { // every 3s from tick(): a refused piece waits a minute before we try again
    if (state.armorFailed && Date.now() - state.armorFailed.at < 60000) return
    checkArmor()
  }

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
    'evocation_illager', 'vex', 'hoglin', 'zoglin', 'piglin_brute', 'zombie_pigman'])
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
      const rank = w.tier * 2 + (w.kind === 'sword' ? 1 : 0)
      if (!best || rank > best.rank) best = { slot: i, it, ...w, rank }
    })
    return best
  }
  function noteMobData (mob, metadata) {
    for (const m of metadata || []) {
      if (m.key === 'flags' && m.value && typeof m.value === 'object') {
        for (const k of ['baby', 'tamed', 'leashed', 'saddled', 'chested', 'inlove', 'sitting', 'no_ai']) if (m.value[k] !== undefined) mob[k] = !!m.value[k]
      }
      if (m.key === 'nametag') mob.named = !!String(m.value || '').trim()
      if (m.key === 'boundingbox_width' && Number(m.value) > 0) mob.width = Number(m.value) // (slimes, magma cubes: their size)
      if (m.key === 'boundingbox_height' && Number(m.value) > 0) mob.height = Number(m.value)
      if (m.key === 'owner_eid') mob.owned = m.value !== undefined && String(m.value) !== '-1' && String(m.value) !== '0'
    }
    // seen once as someone's (tamed, leashed, named, bred / fed into love mode, born as a baby, saddled...): it stays
    // someone's for good, even after the leash comes off or the baby grows up (remembered across restarts)
    if (mob.uid && !HOSTILE_IDS.includes(shortName(mob.type)) && (mob.baby || mob.tamed || mob.leashed || mob.saddled || mob.chested || mob.inlove || mob.named || mob.owned || mob.sitting) && !keptMob(mob)) {
      data.keptMobs = [...(data.keptMobs || []), mob.uid].slice(-5000)
      state.keptDirty = true
    }
  }
  const keptMob = mob => !!mob.uid && (data.keptMobs || []).includes(mob.uid)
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
    for (const pl of Object.values(data.bookmarks || {})) if (pl && Number.isFinite(pl.x) && dist2d(pl, p) < 100) return false // near a saved place (someone's home / farm)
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
  //   holdsShield  – the shield stays down (shieldTick)
  //   roadStallOk  – the road isn't stuck, it's waiting on this (the 20s "stuck step" check)
  //   roadWaits    – the road work loop waits until this is over
  //   work         – on a job: no looking at players / glancing about when standing still
  // A new task gets one row here. cancel: what !stop / a new order does to it (rows in the old cancelTasks order).
  // (The tags copy the old lists exactly — e.g. a portal trip doesn't hold hunting — so nothing changes in step 2.)
  const brain = new Brain({ log: msg => log('brain', msg) })
  const idleText = d => (d === '쉬는 중' ? '대기 중' : d) // (nothing going on)
  const roadHereActive = () => !!(state.road || (data.road?.active && data.road.worldKey === shared.worldKey))
  for (const [name, o] of [
    ['탐험', { show: 'hidden', active: () => state.explore, tags: ['holdsShield', 'work'] }], // (shown by the ExploreJob)
    ['경로 이동', { show: 'hidden', active: () => state.route, tags: ['holdsShield', 'work'] }], // (shown by the RouteJob)
    ['아이템 찾으러 가기', { show: 'hidden', order: 3, text: () => `죽은 자리로 아이템 찾으러 가는 중 (${lootText(state.recover.items || [])})`, active: () => state.recover, cancel: () => { log('info', '아이템 찾으러 가기 중지'); state.recover = null }, tags: ['holdsHunt', 'holdsShield', 'roadWaits', 'work'] }],
    ['침대 놓기', { show: 'hidden', active: () => state.bedTask, tags: ['holdsHunt', 'holdsShield'] }], // (shown by the SleepJob)
    ['상자 정리', {
      show: 'hidden', // (shown by the ChestJob itself)
      order: 4,
      text: () => { const T = state.chestTask; return `'${T.name}' 상자 정리하는 중 (${({ walk: '가는 중', opening: '여는 중', loading: '여는 중', moving: '옮기는 중' })[T.phase] || T.phase})` },
      active: () => state.chestTask,
      cancel: () => { const T = state.chestTask; state.chestTask = null; if (T.windowId !== undefined) client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'container', server: false }); log('info', '상자 정리 중지') },
      tags: ['holdsHunt', 'holdsShield', 'roadStallOk', 'roadWaits', 'work']
    }],
    ['구덩이 탈출', { show: 'hidden', active: () => state.escape, tags: ['holdsHunt', 'holdsShield', 'roadWaits', 'work'] }], // (shown by the EscapeJob)
    ['스스로 죽기', { show: 'hidden', active: () => state.suicide, tags: ['holdsHunt', 'holdsShield'] }], // (shown by the SuicideJob)
    ['지옥문 이동', { show: 'hidden', order: 2, text: () => `지옥문으로 ${state.portalTrip.want === 'nether' ? '지옥에' : '지상으로'} 가는 중`, active: () => state.portalTrip, cancel: () => { log('info', '지옥문 이동 중지'); state.portalTrip = null; state.stepIn = null }, tags: ['roadStallOk', 'roadWaits', 'work'] }],
    ['좌표로 이동', { order: 13, text: () => (gotoTarget.hunt ? '몹에게 가는 중' : `(${Math.round(gotoTarget.x)}, ${Math.round(gotoTarget.z)}) 로 이동 중`), active: () => gotoTarget, tags: ['roadStallOk', 'roadWaits', 'work'] }],
    ['걸어서 이동', { show: 'hidden', active: () => gotoTarget && !gotoTarget.hunt, tags: ['holdsShield'] }], // (walking after a mob doesn't lower the shield)
    ['따라가기', { order: 11, text: () => `${followTarget} 님 따라가는 중`, active: () => followTarget, tags: ['holdsShield'] }],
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
    ['자리 지키기', { order: 99, alone: true, text: () => '자리 지키는 중', active: () => stayHere() && !state.road, tags: ['holdsHunt'], priority: 10 }]
  ]) brain.track(new Tracked(name, o))
  if (process.env.BOT_TEST) global.__botBrain = brain
  const busyOtherwise = () => brain.any('holdsHunt')

  state.hunt = null // { id, kind: 'combat' | 'food', since, hits, lastHit }
  state.loot = null // { pos, until }: pick up what dropped where something we killed died
  state.roam = null // { anchor, nextAt }
  function combatOn () { return !!data.settings.combat?.enabled }
  // ---- bow ----
  // Hold the bow and "use" it (the way eating works on this server: click_air + start_using_item), keep aiming at
  // the target for a full draw (1s), then let go (item_release 'release'). The arrow's drop is aimed for.
  const ARROW_SPEED = 3 // blocks per tick at a full draw
  const ARROW_GRAVITY = 0.05
  const bowSlot = () => state.inventory.findIndex(it => it?.name === 'bow')
  const arrowCount = () => state.inventory.reduce((n, it) => n + (it && /^arrow$|_arrow$/.test(it.name) ? it.count : 0), 0)
  const hasBow = () => bowSlot() >= 0 && arrowCount() > 0
  // pitch (Bedrock: negative = up) to hit a point dx away horizontally and dy higher, or null when out of range
  function arrowPitch (dx, dy) {
    const v = ARROW_SPEED; const g = ARROW_GRAVITY
    const root = v ** 4 - g * (g * dx * dx + 2 * dy * v * v)
    if (root < 0) return null
    return -Math.atan((v * v - Math.sqrt(root)) / (g * dx)) * 180 / Math.PI
  }
  state.bow = null // { slot, startedAt, flagSent, targetId }
  // one step of shooting at mob `id` (call every few ticks while it's the target); true while busy with the bow
  // a player (or one of our bots) near the line from us to the target, closer than it: don't shoot
  function someoneInTheWay (target) {
    const a = state.me.pos; const d = dist3d(a, target)
    for (const [, e] of state.entities) {
      if (!e.pos || !e.name || e.name === myName()) continue
      const p = { x: e.pos.x, y: e.pos.y - 0.8, z: e.pos.z } // their middle (entity pos is at the eyes for players)
      const t = ((p.x - a.x) * (target.x - a.x) + (p.y - a.y) * (target.y - a.y) + (p.z - a.z) * (target.z - a.z)) / (d * d)
      if (t < -0.05 || t > 1.05) continue
      const q = { x: a.x + (target.x - a.x) * t, y: a.y + (target.y - a.y) * t, z: a.z + (target.z - a.z) * t }
      if (dist3d(p, q) < 1.5) return e.name
    }
    return null
  }
  function bowStep (id, mob) {
    const now = Date.now()
    const center = { x: mob.pos.x, y: mob.pos.y + 1.0, z: mob.pos.z }
    const blocker = someoneInTheWay(center)
    if (blocker) { // hold the shot (keep drawing if we are) until they're out of the way
      if (now - (state.bowBlockedSaidAt || 0) > 5000) { state.bowBlockedSaidAt = now; log('info', `${blocker} 님이 앞에 있어서 활을 안 쏴요`) }
      if (!state.bow) return true
      state.bow.startedAt = Math.min(state.bow.startedAt, now - 1100) // fully drawn: shoot as soon as it's clear
      return true
    }
    const dx = dist2d(state.me.pos, center); const dy = center.y - state.me.pos.y
    const pitch = arrowPitch(Math.max(0.5, dx), dy)
    if (pitch == null) { cancelBow(); return false }
    state.me.yaw = yawTo(state.me.pos, center); state.me.pitch = pitch; state.faceUntil = now + 800
    const B = state.bow
    if (!B) {
      if (now - (state.bowLastAt || 0) < 400) return true
      const slot = bowSlot()
      if (slot < 0 || !arrowCount()) return false
      if (!holdWeapon({ slot, it: state.inventory[slot] })) return true // into the hotbar first
      state.bow = { slot: state.selectedSlot, startedAt: now, flagSent: false, targetId: id }
      client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: useItemData(state.selectedSlot, state.inventory[state.selectedSlot].raw, false) } })
      return true
    }
    if (now - B.startedAt < 1100) return true // still drawing
    client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_release', actions: [], transaction_data: { action_type: 'release', hotbar_slot: B.slot, held_item: state.inventory[B.slot]?.raw || { network_id: 0 }, head_pos: state.me.pos, hand: 'main_hand' } } })
    log('info', `활을 쐈어요: ${mobLabel(shortName(mob.type))} (${dx.toFixed(1)}블록, 각도 ${(-pitch).toFixed(1)}°)`)
    state.bow = null; state.bowLastAt = now
    if (state.hunt) state.hunt.shots = (state.hunt.shots || 0) + 1
    return true
  }
  function cancelBow () {
    const B = state.bow
    if (!B) return
    state.bow = null
    client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_release', actions: [], transaction_data: { action_type: 'release', hotbar_slot: B.slot, held_item: state.inventory[B.slot]?.raw || { network_id: 0 }, head_pos: state.me.pos, hand: 'main_hand' } } })
  }
  // ---- shield ----
  // A shield goes in the left hand (offhand). Like a player we open our inventory screen first and move it there with
  // an inventory request (the server refused moving armor without the screen open). It's raised by sneaking when a
  // hostile mob is close (and between our own hits) or a skeleton-type mob has us in sight.
  const hasShieldOff = () => state.windows?.offhand?.[0]?.name === 'shield'
  function shieldTick () {
    if (data.settings.combat?.shield === false || state.dead || !state.spawned) { state.shieldUp = false; return }
    if (!hasShieldOff()) {
      state.shieldUp = false
      const i = state.inventory.findIndex(it => it?.name === 'shield')
      if (i >= 0 && !state.offhandMove && Date.now() - (state.offhandFailAt || 0) > 60000) moveToOffhand(i)
      return
    }
    // only when standing about: not while using something (sneaking + a chest / bed doesn't open it), and not while
    // walking anywhere (sneaking slows us to a crawl) — the shield never holds up anything else we're doing
    if (brain.any('holdsShield')) { state.shieldUp = false; return }
    const feet = toFeet(state.me.pos)
    let threat = null
    for (const mob of state.mobs.values()) {
      const t = shortName(mob.type)
      if (!HOSTILE_IDS.includes(t) || !canSeeMob(mob)) continue
      const d = dist3d(mob.pos, feet)
      if ((d < 4 || (/skeleton|stray|bogged|parched|pillager/.test(t) && d < 16)) && (!threat || d < threat.d)) threat = { mob, d }
    }
    let up = !!threat
    // attacking comes first: something to hit within reach (or being walked up to) → shield down, hit it
    const h = state.hunt
    if (up && h) {
      const tm = state.mobs.get(h.id)
      if (tm && (gotoTarget?.hunt || dist3d(state.me.pos, { x: tm.pos.x, y: tm.pos.y + 0.8, z: tm.pos.z }) <= REACH + 0.5)) up = false
    }
    // a shield only stops what comes from the front: face the closest threat while it's up
    if (up && !gotoTarget && !followTarget) { state.me.yaw = yawTo(state.me.pos, threat.mob.pos); state.me.pitch = 0; state.faceUntil = Date.now() + 500 }
    state.shieldUp = up
  }
  // ways to name our own slots in an inventory request; which one this server takes is learned (data.invSlotStyle)
  // live (1.26.65): 'combined' → 49 (bad source slot), 'split' with offhand slot 0 → 50 (bad destination slot)
  const INV_STYLES = ['split1', 'split1_screen', 'split', 'split_screen']
  function invSlotRef (slot, stackId, style) {
    const cid = style.startsWith('split') ? (slot < 9 ? 'hotbar' : 'inventory') : 'hotbar_and_inventory'
    return { slot_type: { container_id: cid, dynamic_container_id: undefined }, slot, stack_id: stackId ?? 0 }
  }
  function moveToOffhand (slot, tryNo = 0) {
    const it = state.inventory[slot]
    if (!it) { state.offhandMove = null; return }
    // just picked up (the server didn't tell us the slot / stack id): ask for the real inventory first
    if (it.guessed) {
      askInventory()
      state.offhandFailAt = Date.now() - 59000 // look again in ~1s (the inventory comes right back)
      log('inv', '방패를 방금 주워서 서버 확인을 기다려요')
      return
    }
    const styles = data.invSlotStyle ? [data.invSlotStyle, ...INV_STYLES.filter(x => x !== data.invSlotStyle)] : INV_STYLES
    const style = styles[tryNo]
    if (!style) { state.offhandMove = null; state.offhandFailAt = Date.now(); log('warn', '방패를 왼손에 들지 못했어요 (어떤 방식도 서버가 받아주지 않았어요)'); closeInvScreen(); return }
    state.offhandMove = { slot, at: Date.now(), tryNo }
    if (tryNo === 0) log('info', `방패를 왼손에 들게요 (${slot + 1}번 칸)`)
    const go = () => {
      const id = state.nextRequestId; state.nextRequestId -= 2
      const source = invSlotRef(slot, it.raw.stack_id, style)
      const destination = { slot_type: { container_id: 'offhand', dynamic_container_id: undefined }, slot: style.startsWith('split1') ? 1 : 0, stack_id: 0 }
      const request = { request_id: id, actions: [{ type_id: 'place', legacy_type_id: 1, count: 1, source, destination }], custom_names: [], cause: 'chat_public' }
      const entry = { offhand: true, slot, style, tryNo, method: data.dropMethod === 'auth' ? 'auth' : 'packet', request }
      state.pendingStacks.set(id, entry)
      log('inv', `왼손 옮기기 시도 ${tryNo + 1}: 방식 ${style}`)
      sendStackRequest(entry)
    }
    // some styles with our inventory screen open (like a player does it)
    if (style.endsWith('_screen') && state.invScreen == null) {
      client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(state.me.runtimeId), has_position: false })
      setTimeout(go, 300)
    } else go()
    setTimeout(() => { if (state.offhandMove?.tryNo === tryNo && state.offhandMove?.slot === slot) moveToOffhand(slot, tryNo + 1) }, 3000)
  }
  function closeInvScreen () {
    if (state.invScreen == null) return
    client.queue('container_close', { window_id: state.invScreen, window_type: 'inventory', server: false })
    state.invScreen = null
  }
  function finishOffhand (entry, r) {
    if (r.status !== 'ok') { log('inv', `왼손 옮기기 거절 (${entry.style}, ${r.status})`); state.offhandMove = null; moveToOffhand(entry.slot, entry.tryNo + 1); return }
    state.offhandMove = null
    if (data.invSlotStyle !== entry.style) { data.invSlotStyle = entry.style; saveData(); log('info', `인벤토리 요청 방식: ${entry.style} (서버가 받아줬어요)`) }
    if (r.status === 'ok') {
      const it = state.inventory[entry.slot]
      state.windows.offhand = [it ? { ...it, count: 1 } : null]
      state.inventory[entry.slot] = it && it.count > 1 ? { ...it, count: it.count - 1 } : null
      log('info', '방패를 왼손에 들었어요'); notify('방패를 왼손에 들었어요')
    } else { state.offhandFailAt = Date.now(); log('warn', `방패를 왼손에 들지 못했어요 (서버가 거절, ${r.status})`) }
    closeInvScreen()
  }
  // move the weapon into the hotbar (it may be in the backpack) and hold it; true when it's in hand
  // bring w (a backpack slot) into the hotbar. A full hotbar: the hotbar item we need least goes to an empty
  // backpack slot first, then w takes its place — both as plain moves in one request (live: the server refused
  // 'swap' with 49 every time, the bot stood still for minutes trying to get cobblestone into its hand)
  function holdWeapon (w) {
    if (w.slot < 9) { selectSlot(w.slot); return true }
    if (state.weaponMove) return false
    const inv = state.inventory
    const keep = it => it && (/_(sword|axe|pickaxe|shovel)$|^(bow|shield|cobblestone|torch)$/.test(it.name) || FOOD.has(it.name))
    let to = inv.slice(0, 9).findIndex(x => !x)
    if (to < 0) { to = 8; for (let k = 8; k >= 0; k--) if (!keep(inv[k])) { to = k; break } }
    const dst = inv[to]
    const spare = dst ? inv.findIndex((x, k) => k >= 9 && k < 36 && !x) : -1
    const id = state.nextRequestId; state.nextRequestId -= 2
    const slotOf = k => ({ container_id: k < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined })
    const place = (from, it, dest, n) => ({ type_id: 'place', legacy_type_id: 1, count: n, source: { slot_type: slotOf(from), slot: from, stack_id: it.raw.stack_id ?? 0 }, destination: { slot_type: slotOf(dest), slot: dest, stack_id: 0 } })
    let actions
    if (!dst) actions = [place(w.slot, w.it, to, w.it.count || 1)]
    else if (spare >= 0) actions = [place(to, dst, spare, dst.count || 1), place(w.slot, w.it, to, w.it.count || 1)]
    else actions = [{ type_id: 'swap', legacy_type_id: 2, source: { slot_type: slotOf(w.slot), slot: w.slot, stack_id: w.it.raw.stack_id ?? 0 }, destination: { slot_type: slotOf(to), slot: to, stack_id: dst.raw?.stack_id ?? 0 } }]
    const request = { request_id: id, actions, custom_names: [], cause: 'chat_public' }
    const entry = { weapon: true, from: w.slot, to, spare: dst && spare >= 0 ? spare : null, method: data.dropMethod === 'auth' ? 'auth' : 'packet', request }
    state.weaponMove = entry
    state.pendingStacks.set(id, entry)
    log('info', `단축바로 옮겨요: ${itemLabel(w.it.name)} (${w.slot + 1}번 칸 → ${to + 1}번 칸${dst ? `, ${itemLabel(dst.name)}은(는) ${spare >= 0 ? `${spare + 1}번 칸으로` : '맞바꿔요'}` : ''})`)
    // moves inside our own inventory: with our inventory screen open, like a player (live: without it → 50)
    if (state.invScreen == null) {
      client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(state.me.runtimeId), has_position: false })
      setTimeout(() => sendStackRequest(entry), 300)
    } else sendStackRequest(entry)
    setTimeout(() => { if (state.weaponMove === entry) { state.weaponMove = null; state.pendingStacks.delete(id) } }, 4000)
    return false
  }
  function finishWeaponMove (entry, ok) {
    if (state.weaponMove === entry) state.weaponMove = null
    if (!state.offhandMove) closeInvScreen()
    if (!ok) { log('warn', '아이템을 단축바로 옮기지 못했어요'); askInventory(); return } // (usually stack ids we only guessed: get the real ones)
    const inv = state.inventory
    if (entry.spare != null) { inv[entry.spare] = inv[entry.to]; inv[entry.to] = inv[entry.from]; inv[entry.from] = null; return }
    const a = inv[entry.from]; inv[entry.from] = inv[entry.to]; inv[entry.to] = a
  }
  // the target we'd go for now, or null: { id, mob, kind }
  // a mob got hurt: if the player we follow swung just now and it's within their reach, they hit it — we go for it too
  function onMobHurt (id) {
    if (!followTarget || Date.now() - (state.followSwingAt || 0) > 700) return
    const mob = state.mobs.get(id); const pl = findPlayer(followTarget)
    if (!mob || !pl?.pos || mob.named) return // a name tag: never attacked, whoever hits it
    if (dist3d(pl.pos, { x: mob.pos.x, y: mob.pos.y + 0.8, z: mob.pos.z }) > 6) return
    if (state.assist?.id !== id) log('info', `${followTarget} 님이 때린 ${withEul(mobLabel(shortName(mob.type)))} 같이 공격해요`)
    state.assist = { id, at: Date.now() }
  }
  function pickTarget (maxDist, kinds) {
    const feet = toFeet(state.me.pos)
    let best = null
    for (const [id, mob] of state.mobs) {
      const t = shortName(mob.type)
      const kind = MELEE_TARGETS.has(t) ? 'combat' : FOOD_ANIMALS.has(t) ? 'food' : null
      if (!kind || !kinds.includes(kind)) continue
      if (mob.named) continue // a name tag: someone's, never attacked (hostile or not)
      if (Math.abs(mob.pos.y - feet.y) > 4) continue
      const d = dist3d(mob.pos, feet)
      if (d > maxDist || !canSeeMob(mob)) continue
      if (kind === 'food' && !wildAnimal(mob)) continue
      if ((state.huntGaveUp?.get(id) || 0) > Date.now()) continue
      if (!best || d < best.d) best = { id, mob, kind, d }
    }
    return best
  }
  function onMobGone (id, mob) {
    const h = state.hunt
    if (!h || h.id !== id) return
    if (h.hits > 0 || h.shots > 0) {
      log('info', `${withEul(mobLabel(shortName(mob.type)))} 잡았어요 (${h.hits}번 때림${h.shots ? `, 화살 ${h.shots}발` : ''})`)
      state.loot = { pos: { ...mob.pos }, until: Date.now() + 8000 }
    }
    state.hunt = null
    if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }
  }
  // every 5 ticks
  function huntTick () {
    if (state.keptDirty && Date.now() - (state.keptSavedAt || 0) > 10000) { state.keptDirty = false; state.keptSavedAt = Date.now(); saveData() }
    if (!state.me.pos || !state.spawned || busyOtherwise()) return
    const now = Date.now()
    const combat = combatOn()
    const strong = bestWeapon()
    const meleeOk = !!(strong && strong.tier >= 4)
    const bowOk = hasBow()
    const ranged = data.settings.combat?.style === 'ranged'
    // combat mode with nothing to fight with: ask for it now and then (what fits the preferred style)
    if (combat && !meleeOk && !bowOk) {
      if (now - (state.combatAskAt || 0) > 30 * 60000) {
        state.combatAskAt = now
        say(ranged ? '전투 모드(원거리)예요. 활과 화살을 주세요 (다이아몬드 이상 검·도끼도 돼요)' : '전투 모드예요. 다이아몬드 이상 검이나 도끼를 주세요 (활과 화살도 돼요)')
      }
    }
    const canFight = combat && (meleeOk || bowOk)
    if (state.bow && (!state.hunt || state.hunt.id !== state.bow.targetId)) cancelBow()
    const sword = bestWeapon(['sword'])
    // starving with nothing to eat: hunt even without a stone sword (by hand, or whatever we hold) — live: walked a long
    // way hungry with no food and starved
    const starving = state.me.hunger != null && state.me.hunger <= 6 && foodCount() === 0
    const canHunt = data.settings.combat?.hunt !== false && ((sword && sword.tier >= 2 && foodCount() <= (data.settings.combat?.huntBelow ?? 8)) || starving)
    if (starving && canHunt && !state.huntStarvingSaid) { state.huntStarvingSaid = true; log('info', '배고픈데 먹을 게 없어서 근처 동물을 잡아 볼게요') }
    if (!starving) state.huntStarvingSaid = false
    // hurt: no chasing or hunting until we heal — but a hostile mob right on us still gets hit back (just blocking
    // it with the shield would go on forever)
    const hurt = state.me.health != null && state.me.health <= COMBAT_MIN_HEALTH
    if (hurt) {
      if (state.hunt && !state.hunt.defend) { log('info', '체력이 낮아서 쫓아가며 싸우는 건 멈춰요 (가까이 온 몹에게는 반격해요)'); state.hunt = null; if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null } }
      if (!state.hunt && (meleeOk || bowOk)) {
        const t = pickTarget(REACH, ['combat'])
        if (t) { state.hunt = { id: t.id, kind: 'combat', since: now, hits: 0, lastHit: 0, defend: true }; log('info', `체력이 낮지만 바로 옆의 ${mobLabel(shortName(t.mob.type))}에게 반격해요`) }
      }
      if (!state.hunt) return
      const dm = state.mobs.get(state.hunt.id)
      if (!dm || dist3d(state.me.pos, { x: dm.pos.x, y: dm.pos.y + 0.8, z: dm.pos.z }) > REACH + 1) { state.hunt = null; return } // backed off: let it go
    }
    const moving = onTheMove()
    // the player we follow hit a mob: go for it (combat mode or not, with whatever we have), then follow on
    const A = state.assist
    if (A) {
      const am = state.mobs.get(A.id); const pl = followTarget ? findPlayer(followTarget) : null
      if (!am || !pl?.pos || am.named || now - A.at > 20000 || dist2d(am.pos, pl.pos) > 16) {
        state.assist = null
        if (state.hunt?.kind === 'assist') { state.hunt = null; if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null } }
      } else if (state.hunt?.id !== A.id) {
        if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }
        state.hunt = { id: A.id, kind: 'assist', since: now, hits: 0, lastHit: 0 }
      }
    }
    // the current target: still there and worth it?
    let h = state.hunt
    if (h) {
      const mob = state.mobs.get(h.id)
      const tooLong = now - h.since > (h.kind === 'food' ? 30000 : 60000)
      if (!mob || tooLong || (h.kind === 'combat' && !canFight) || (h.kind === 'food' && !canHunt && h.hits === 0)) {
        if (mob && tooLong) { state.huntGaveUp = state.huntGaveUp || new Map(); state.huntGaveUp.set(h.id, now + 120000); log('info', `${withEul(mobLabel(shortName(mob.type)))} 못 잡아서 그만둬요`) }
        state.hunt = h = null
        if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }
      }
    }
    if (!h) {
      const kinds = [...(canFight ? ['combat'] : []), ...(canHunt && !moving ? ['food'] : [])]
      if (!kinds.length) return idleRoam(canFight, moving)
      // (the road: hostile mobs within 10 blocks are fought first, then the work goes on — asked for: the bots died to
      //  mobs hitting them while they worked)
      const t = pickTarget(moving ? REACH + 1.5 : state.road ? 10 : canFight ? 16 : 12, state.road ? kinds.filter(k => k === 'combat') : kinds)
      if (!t) return lootOrRoam(canFight, moving)
      h = state.hunt = { id: t.id, kind: t.kind, since: now, hits: 0, lastHit: 0 }
      log('info', `${t.kind === 'combat' ? '싸울' : '사냥할'} 상대: ${mobLabel(shortName(t.mob.type))} (${t.d.toFixed(1)}블록)`)
    }
    const mob = state.mobs.get(h.id)
    if (mob.named) { log('info', `${mobLabel(shortName(mob.type))}에 이름표가 있어서 그만둬요`); state.hunt = null; if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }; return }
    const w = h.kind === 'combat' || h.kind === 'assist' ? strong : (sword || bestWeapon())
    const chase = h.kind === 'assist' // following, but going after what the player hit
    const center = { x: mob.pos.x, y: mob.pos.y + Math.min(0.8, (mob.height || 1.6) / 2), z: mob.pos.z }
    // big ones (magma cubes, slimes) are hit from further away: their body is wider (live: a big magma cube in range
    // wasn't hit — the middle was over 3 away)
    const reach = dist3d(state.me.pos, center) - Math.max(0, ((mob.width || 0.6) - 0.6) / 2)
    // the bow: preferred (ranged style) and the mob isn't right on us with a sword in hand, or the only weapon we have
    const useBow = (h.kind === 'combat' || chase) && bowOk && (!moving || chase) && ((ranged && !(reach <= REACH && meleeOk)) || !meleeOk)
    if (useBow && reach <= 22 && canSeeMob(mob)) {
      if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }
      if (bowStep(h.id, mob)) return
    }
    if (state.bow) cancelBow()
    if (useBow && reach > 22) { // too far for a good shot: walk closer
      if (!gotoTarget) { startGoto({ x: mob.pos.x, z: mob.pos.z }, { silent: true, task: true, timeoutSec: 30, keepFollow: chase }); if (gotoTarget) gotoTarget.hunt = true }
      return
    }
    if (h.kind === 'combat' && !meleeOk) return // bow only, and no shot right now
    if (reach <= REACH) {
      if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }
      if (w && !holdWeapon(w)) return
      if (now - h.lastHit >= HIT_EVERY_MS) { h.lastHit = now; h.hits++; hitEntity(h.id, center) }
      return
    }
    // out of reach: on the move we don't chase (it was in reach a moment ago); else walk up to it
    if (moving && !chase) { state.hunt = null; return }
    if (h.defend) { if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }; return } // hurt: hit back what's in reach, never walk after it (live: followed a knocked-back husk into another one and died)
    // right next to it (above or below: in deep water, down a hole) and still out of reach: give up on it for now
    if (dist2d(state.me.pos, mob.pos) < 1.8) {
      h.closeSince = h.closeSince || now
      if (now - h.closeSince > 3000) {
        state.huntGaveUp = state.huntGaveUp || new Map(); state.huntGaveUp.set(h.id, now + 120000)
        log('info', `${withI(mobLabel(shortName(mob.type)))} 손에 안 닿아요 (높이 차이 ${(mob.pos.y - toFeet(state.me.pos).y).toFixed(1)}블록). 그만둬요`)
        state.hunt = null; if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null }
      }
      return
    }
    h.closeSince = 0
    if (!gotoTarget || gotoTarget.hunt) {
      if (!gotoTarget) startGoto({ x: mob.pos.x, z: mob.pos.z }, { silent: true, task: true, timeoutSec: 30, keepFollow: chase })
      if (gotoTarget) { gotoTarget.hunt = true; gotoTarget.x = mob.pos.x; gotoTarget.z = mob.pos.z }
    }
  }
  // hunting / fighting and the shield as Brain jobs running alongside the others (docs/statemachine-plan.md, step
  // 5): they never end, hold themselves back (huntTick: 'holdsHunt', shieldTick: 'holdsShield') and keep their old
  // cadences — hunting before the main job, the shield after it. Fighting shows (and counts for the road's
  // questions) while there's a target.
  class HuntJob extends Job {
    constructor () {
      super('사냥', { priority: 10, everyTicks: 5, offset: 3 })
      this.order = 14
      this.tags = new Set(['roadStallOk', 'roadWaits'])
    }

    on () { return !!state.hunt }
    tick () { huntTick() }
    text () { const h = state.hunt; if (!h) return this.name; const m = state.mobs.get(h.id); const who = m ? mobLabel(shortName(m.type)) : '몹'; return h.kind === 'food' ? `${who} 사냥하는 중` : h.kind === 'assist' ? `같이 싸우는 중: ${who}` : `싸우는 중: ${who}` }
  }
  class ShieldJob extends Job {
    constructor () { super('방패', { everyTicks: 4, offset: 0 }); this.show = 'hidden' }
    on () { return !!state.shieldUp }
    tick () { shieldTick() }
  }
  brain.alongside(new HuntJob())
  brain.alongside(new ShieldJob(), { after: true })

  // after a kill: walk over what dropped (the server gives it to us when we're on it)
  function lootOrRoam (canFight, moving) {
    const L = state.loot
    if (L && Date.now() < L.until && !moving) {
      let best = null
      for (const it of state.droppedItems.values()) {
        const d = dist2d(it.pos, L.pos)
        if (d < 6 && (!best || dist2d(it.pos, state.me.pos) < dist2d(best.pos, state.me.pos))) best = it
      }
      if (best) {
        if (!gotoTarget) { startGoto({ x: best.pos.x, z: best.pos.z }, { silent: true, task: true, timeoutSec: 8 }); if (gotoTarget) gotoTarget.hunt = true }
        return
      }
      state.loot = null
    }
    return idleRoam(canFight, moving)
  }
  // combat mode, nothing in sight, nothing else to do: wander about within 16 blocks of where we started
  function idleRoam (canFight, moving) {
    // never in the nether (live: wandering about with nothing to do it walked into the lava sea and burned)
    if (state.road || state.world.dimension === 'nether') { state.roam = null; return }
    if (!canFight || moving || gotoTarget) { if (!canFight || moving) state.roam = null; return }
    const now = Date.now()
    // (re)start around where we are: first time, or after being moved far off (teleported, carried along by a walk)
    if (!state.roam || dist2d(state.roam.anchor, state.me.pos) > 32) state.roam = { anchor: toFeet(state.me.pos), nextAt: now + 3000 }
    if (now < state.roam.nextAt) return
    state.roam.nextAt = now + 15000 + Math.random() * 10000
    const a = state.roam.anchor; const ang = Math.random() * Math.PI * 2; const r = 6 + Math.random() * 10
    const x = Math.floor(a.x + Math.cos(ang) * r); const z = Math.floor(a.z + Math.sin(ang) * r)
    startGoto({ x: x + 0.5, z: z + 0.5 }, { silent: true, task: true, timeoutSec: 25 })
    if (gotoTarget) gotoTarget.hunt = true
  }

  // ---- going back for our things after dying ----
  // When we die holding something on the valuable list (settings.recover.items, parts of item ids, '인챈트' =
  // anything enchanted), we note what and where. After the respawn we walk back to that spot first (items stay on
  // the ground for 5 minutes), walk over everything lying around it, then say what we got back and carry on (an
  // exploration that died with us goes on afterwards). Not when the items are gone anyway (lava, fire, the void),
  // when the world keeps inventories, or when it's been too long. !recover on|off|add|remove|list|reset.
  const isEnchanted = it => armorEnchants(it.raw).length > 0
  const valuableMatch = (it, list = data.settings.recover.items) => it && list.some(k => (k === '인챈트' ? isEnchanted(it) : it.name.includes(k)))
  // (during the nether road everything we carry counts — cobblestone, pickaxes, armor, food — except the nether junk:
  //  asked for, the bots lost a chest's worth of supplies at every death)
  const valuablesNow = () => [...(state.inventory || []), ...(state.windows?.armor || []), ...(state.windows?.offhand || [])]
    .filter(it => it && (valuableMatch(it) || (data.road?.active && data.road.worldKey === shared.worldKey && !ROAD_JUNK.test(it.name)))).map(it => ({ name: it.name, count: it.count, ench: isEnchanted(it) }))
  // the server empties our inventory (and drops it) just BEFORE it says we died: keep what we had over the last few
  // seconds, before each inventory update, so the death can use the fullest one
  function noteValuables () {
    if (!state.spawned || state.dead || !data.settings?.recover) return
    const now = Date.now()
    state.valHist = [...(state.valHist || []).filter(h => now - h.at < 6000), { at: now, items: valuablesNow() }].slice(-40)
  }
  function noteDeathLoot (cause) {
    let items = valuablesNow()
    const total = l => l.reduce((n, i) => n + i.count, 0)
    // everything already gone (the server emptied it first): use the fullest of the last few seconds
    const empty = ![...(state.inventory || []), ...(state.windows?.armor || []), ...(state.windows?.offhand || [])].some(Boolean)
    if (empty) for (const h of state.valHist || []) if (Date.now() - h.at < 4000 && total(h.items) > total(items)) items = h.items
    state.valHist = []
    state.deathLoot = items.length ? { pos: toFeet(state.me.pos), dim: state.world.dimension, items, at: Date.now(), cause: cause || null } : null
    if (items.length) log('info', `죽을 때 가진 귀한 아이템: ${items.map(i => `${itemLabel(i.name)} x${i.count}${i.ench ? '(인챈트)' : ''}`).join(', ')} / 위치 ${fmt(state.deathLoot.pos)}`)
  }
  const lootText = items => items.map(i => `${itemLabel(i.name)}${i.count > 1 ? ` x${i.count}` : ''}`).join(', ')
  const countOf = name => [...state.inventory, ...(state.windows?.armor || []), ...(state.windows?.offhand || [])].reduce((n, it) => n + (it?.name === name ? it.count : 0), 0)
  state.recover = null // { pos, items, phase: 'portal' | 'walk' | 'pick', startedAt }
  // returns true when we're going back: on top of `parent` (it hears how it went in resume(), e.g. exploring carries
  // on), or on its own
  function startRecover ({ parent = null } = {}) {
    const L = state.deathLoot
    state.deathLoot = null
    if (!L || data.settings.recover.enabled === false) return false
    if (/lava|fire|onFire|inFire|outOfWorld|void/i.test(L.cause || '')) { notify(`죽은 곳의 아이템은 ${/outOfWorld|void/i.test(L.cause) ? '세상 밖으로 떨어져서' : '불에 타서'} 못 찾아요: ${lootText(L.items)}`); return false }
    const missing = L.items.filter(i => countOf(i.name) < i.count)
    if (!missing.length) { log('info', '죽었는데 귀한 아이템이 그대로 있어요 (인벤토리 유지)'); return false }
    const leftMs = 5 * 60000 - (Date.now() - L.at)
    if (leftMs < 30000) { notify(`죽은 지 너무 오래돼서 아이템이 사라졌을 거예요: ${lootText(missing)}`); return false }
    const before = Object.fromEntries(missing.map(i => [i.name, countOf(i.name)]))
    const R = state.recover = { pos: L.pos, dim: L.dim, items: missing, before, phase: 'walk', startedAt: Date.now(), until: Date.now() + leftMs }
    notify(`죽은 자리 (${fmt(L.pos)}) 로 먼저 가서 아이템을 찾아올게요: ${lootText(missing)} (${Math.floor(leftMs / 60000)}분 안에 가야 해요)`)
    log('info', `아이템 찾으러 죽은 자리로: ${fmt(L.pos)}, ${dist2d(L.pos, toFeet(state.me.pos)).toFixed(0)}블록`)
    brain.start(new RecoverJob(R), { parent: parent && brain.isRunning(parent) ? parent : null })
    // died in the other dimension (e.g. the nether, respawned in the overworld): back through the portal first
    R.job.ph.start()
    return true
  }
  // going back for our things as a Brain job (docs/statemachine-plan.md, step 5): portal (in the other dimension: the
  // trip there on top of this job; resume() moves on) → walk (to the spot) → pick (walk over what lies around it,
  // 40s) → finishRecover.
  class RecoverJob extends Job {
    constructor (R) {
      super('아이템 찾으러 가기', { everyTicks: 10, offset: 4 }) // (the old recoverTick's cadence)
      this.R = R; R.job = this
      this.order = 3
      this.ph = new Phases({
        portal: {
          enter: () => {
            R.phase = 'portal'
            const r = travelDim(R.dim, null, { parent: this }) // (null: on its way, we hear in resume())
            if (r) this.travelled(r)
          }
        },
        walk: { enter: () => recoverWalk(R) },
        pick: { enter: () => { R.phase = 'pick'; R.pickUntil = Date.now() + 40000; log('info', '죽은 자리에 왔어요. 떨어진 아이템을 주워요') }, tick: () => recoverPick(R) }
      }, R.dim && R.dim !== state.world.dimension ? 'portal' : 'walk', { log: msg => log('brain', `아이템 찾으러 가기 단계: ${msg}`) })
    }

    tick () {
      const R = this.R
      if (state.recover !== R) return R.result || 'done'
      if (state.dead) return 'running'
      this.ph.tick()
      return state.recover === R ? 'running' : R.result
    }

    resume (ctx, child) { if (child?.job instanceof TravelJob) this.travelled(child.result === 'done' ? 'ok' : child.why || child.result) }
    travelled (r) {
      if (state.recover !== this.R || this.R.phase !== 'portal') return
      if (r === 'ok') this.ph.go('walk'); else finishRecover(`${DIM_KO[this.R.dim]}에 못 가요 (${r})`)
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || state.recover !== this.R) return
      log('info', '아이템 찾으러 가기 중지'); state.recover = null
    }

    status () { return `죽은 자리로 아이템 찾으러 가는 중 (${lootText(this.R.items || [])})` }
  }
  function recoverWalk (R) {
    R.phase = 'walk'
    const L = R
    // died working on the nether road: the way there may be our own stairs and tunnels the path search can't find
    // a way through — dig our way like the road does (live: "no way" and a whole load of supplies lost)
    if (data.road?.active && data.road.worldKey === shared.worldKey && state.world.dimension === 'nether') {
      const t = { x: Math.floor(L.pos.x), y: Math.round(L.pos.y), z: Math.floor(L.pos.z) }
      return digWalkTo(t, r => recoverWalked(r === 'ok' ? 'arrived' : 'noway'), { maxSteps: 600 })
    }
    startGoto({ x: L.pos.x, y: L.pos.y, z: L.pos.z }, { silent: true, task: true, timeoutSec: Math.ceil((R.until - Date.now()) / 1000), onDone: r => recoverWalked(r) })
    if (gotoTarget) gotoTarget.yTol = 3
  }
  function recoverWalked (result) {
    const R = state.recover
    if (!R || R.phase !== 'walk') return
    if (result === 'arrived' || (state.me.pos && dist2d(R.pos, state.me.pos) < 8)) return R.job.ph.go('pick')
    finishRecover(`죽은 자리까지 못 갔어요 (${result === 'noway' ? '길이 없어요' : result === 'timeout' ? '시간이 다 됐어요' : '멈췄어요'})`)
  }
  // every 10 ticks: at the spot, walk over the nearest item lying around it
  function recoverPick (R) {
    const now = Date.now()
    if (now > R.pickUntil || now > R.until) return finishRecover()
    if (gotoTarget) return
    let best = null
    for (const it of state.droppedItems.values()) {
      if (dist2d(it.pos, R.pos) > 10 || Math.abs(it.pos.y - R.pos.y) > 6) continue
      if ((R.tried?.get(it) || 0) >= 2) continue
      if (!best || dist3d(it.pos, toFeet(state.me.pos)) < dist3d(best.pos, toFeet(state.me.pos))) best = it
    }
    if (!best) return finishRecover()
    R.tried = R.tried || new Map(); R.tried.set(best, (R.tried.get(best) || 0) + 1)
    startGoto({ x: best.pos.x, y: Math.floor(best.pos.y), z: best.pos.z }, { silent: true, task: true, timeoutSec: 12 })
    if (gotoTarget) gotoTarget.yTol = 2
  }
  function finishRecover (why) {
    const R = state.recover
    if (!R) return
    state.recover = null
    R.result = why ? 'failed' : 'done'
    if (R.job) brain.end(R.job, R.result, why) // (the job below, if any, carries on next tick: exploring)
    if (gotoTarget) { gotoTarget = null; state.nav = null }
    const got = R.items.filter(i => countOf(i.name) > (R.before[i.name] || 0))
    const lost = R.items.filter(i => countOf(i.name) <= (R.before[i.name] || 0))
    const text = why ? `${why}. 못 찾은 것: ${lootText(R.items)}` : got.length ? `죽은 자리에서 아이템을 되찾았어요: ${lootText(got)}${lost.length ? ` / 못 찾은 것: ${lootText(lost)}` : ''}` : `죽은 자리에 갔는데 아이템이 없어요 (누가 주웠거나 사라졌어요): ${lootText(R.items)}`
    notify(text); log('info', text)
  }

  // ---- chests: put things in / take things out (!chest go <이름>) ----
  // Walk next to it → use it (like a right-click) → the server opens a container window and sends its slots → move
  // items one inventory request at a time ('place' between our inventory and the chest, whose side is "container")
  // → close it. Puts in every stack matching the chest's put list; takes out until we hold the take count of each.
  const CHEST_REACH = 3.5
  const CHEST_BLOCKS = ['chest', 'trapped_chest', 'barrel', 'copper_chest']
  // shulker boxes too (any colour; live: a real world's supply boxes were 'undyed_shulker_box' and were refused)
  const isChestBlock = n => CHEST_BLOCKS.includes(n) || /shulker_box$/.test(n || '')
  // does item id `name` match a rule word (part of an id, or a Korean word: "다이아", "흙"...)?
  function itemMatches (name, key) {
    if (!name || !key) return false
    const k = RECOVER_ALIAS[key.replace(/_/g, '')] || key
    if (k === '인챈트') return false
    return name === k || name.includes(k) || itemLabel(name).replace(/\s+/g, '').includes(key.replace(/_/g, ''))
  }
  state.chestTask = null
  client.on('container_open', p => {
    if (p.window_type === 'inventory') { state.invScreen = p.window_id; log('inv', `인벤토리 화면 열림 (창 ${p.window_id})`); return }
    const T = state.chestTask
    log('inv', `창 열림: ${p.window_type} 창 ${p.window_id} (${p.coordinates?.x}, ${p.coordinates?.y}, ${p.coordinates?.z})`)
    if (T && T.phase === 'opening') { T.windowId = p.window_id; T.windowType = p.window_type; T.job.ph.go('loading') }
  })
  client.on('container_close', p => {
    const T = state.chestTask
    if (T && T.windowId !== undefined && String(p.window_id) === String(T.windowId) && T.phase !== 'closing') finishChest('서버가 상자를 닫았어요')
  })
  // the nearest chest block we can see within r blocks of us, or null
  function nearestChest (r = 6) {
    const names = state.world.matchNames('chest').concat(state.world.matchNames('barrel'), state.world.matchNames('shulker_box')).filter(isChestBlock)
    return findVisible(names, r, 5)[0] || null
  }
  function startChest (name, reply) {
    const real = findChestName(name)
    if (!real) { reply(`'${name}' 상자가 없어요 (${PREFIX}chest list)`); return }
    const c = data.chests[real]
    if (!c.put.length && !Object.keys(c.take).length) { reply(`'${real}' 상자에 넣을 것도 뺄 것도 정해져 있지 않아요 (${PREFIX}chest put / take)`); return }
    if (state.chestTask) { reply('이미 상자를 정리하는 중이에요'); return }
    gotoTarget = null; followTarget = ''; cancelTasks(); state.nav = null
    startChestJob({ name: real, pos: { x: c.x, y: c.y, z: c.z }, c, reply })
    reply(`'${real}' 상자 (${c.x}, ${c.y}, ${c.z}) 로 가서 정리할게요`)
  }
  // a cell next to the chest we can stand in (feet), nearest to us
  function chestStandCell (pos) {
    state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
    const me = toFeet(state.me.pos); const out = []
    for (const [dx, dz] of DIRS4) for (const dy of [0, -1, 1]) {
      const F = state.pf.floorAt(pos.x + dx, pos.y + dy, pos.z + dz)
      // never on top of a shulker box: its lid can't open with us on it (live: a row of supply shulkers, the bot
      // stood on the one next door and none of them opened)
      if (F != null && /shulker_box$/.test(blockInfo(pos.x + dx, Math.floor(F - 0.01), pos.z + dz)?.name || '')) continue
      if (F != null) out.push({ x: pos.x + dx + 0.5, y: F, z: pos.z + dz + 0.5 })
    }
    return out.sort((a, b) => dist3d(a, me) - dist3d(b, me))[0] || null
  }
  const chestCenter = T => ({ x: T.pos.x + 0.5, y: T.pos.y + 0.5, z: T.pos.z + 0.5 })
  // ---- the chest job: the first task the Brain runs itself (docs/statemachine-plan.md, step 5) ----
  // Steps: walk (to a cell next to it) → opening (use it, up to 3 tries) → loading (the server opened it — the
  // container_open event moves us here — waiting for its slots) → moving (one stack at a time) → finishChest().
  // state.chestTask stays the job's data (T): the task table, the web page and the road read it.
  function startChestJob (t, { parent = null } = {}) {
    const T = { ...t, phase: 'walk', startedAt: Date.now(), at: Date.now(), walks: 0, opens: 0, fails: 0, put: {}, took: {}, skip: new Set() }
    state.chestTask = T
    brain.start(new ChestJob(T), { parent: parent && brain.isRunning(parent) ? parent : null })
    return T
  }
  const CHEST_PHASE_KO = { walk: '가는 중', opening: '여는 중', loading: '여는 중', moving: '옮기는 중' }
  class ChestJob extends Job {
    constructor (T) {
      super('상자 정리', { everyTicks: 5, offset: 1 }) // (the old chestTick's cadence)
      this.T = T; T.job = this
      this.order = 4 // (in "지금 하는 일": after the road, the portal, getting our things back)
      this.ph = new Phases({
        walk: { enter: () => { T.phase = 'walk' }, tick: () => chestWalk(T) },
        opening: { enter: () => { T.phase = 'opening'; T.at = 0 }, tick: () => chestOpening(T) },
        loading: { enter: () => { T.phase = 'loading'; T.at = Date.now() }, tick: () => chestLoading(T) },
        moving: { enter: () => { T.phase = 'moving' }, tick: () => chestMoving(T) }
      }, 'walk', { log: msg => log('brain', `상자 정리 단계: ${msg}`) })
    }

    tick () {
      const T = this.T
      if (state.chestTask !== T) return T.result || 'done' // finished (finishChest)
      if (state.dead) return 'running'
      if (Date.now() - T.startedAt > 120000) finishChest('시간이 너무 걸려요')
      else this.ph.tick()
      return state.chestTask === T ? 'running' : T.result
    }

    // !stop / a new order: close the window if it's open
    exit (result) {
      const T = this.T
      if (result !== 'cancelled' || state.chestTask !== T) return
      state.chestTask = null
      if (T.windowId !== undefined) client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'container', server: false })
      log('info', '상자 정리 중지')
    }

    status () { return `'${this.T.name}' 상자 정리하는 중 (${CHEST_PHASE_KO[this.T.phase] || this.T.phase})` }
  }
  // the steps: each returns the next step's name, or nothing to stay (finishChest ends the job)
  function chestWalk (T) {
    const fe = toFeet(state.me.pos); const onShulker = /shulker_box$/.test(blockInfo(Math.floor(fe.x), Math.floor(fe.y + 0.05) - 1, Math.floor(fe.z))?.name || '')
    if (dist3d(state.me.pos, chestCenter(T)) <= CHEST_REACH && !onShulker) { if (gotoTarget) { gotoTarget = null; state.nav = null } return 'opening' }
    if (gotoTarget) return
    if (T.walks++ >= 4) return finishChest('상자까지 가지 못했어요')
    const cell = chestStandCell(T.pos)
    startGoto(cell ? { x: cell.x, y: cell.y, z: cell.z } : { x: T.pos.x + 0.5, z: T.pos.z + 0.5 }, { silent: true, task: true, timeoutSec: 60 })
  }
  function chestOpening (T) {
    const b = blockInfo(T.pos.x, T.pos.y, T.pos.z)
    if (b && !isChestBlock(b.name)) return finishChest(`그 자리에 상자가 없어요 (${b.name})`)
    aimAt(chestCenter(T))
    const now = Date.now()
    if (now - T.at < 2500) return
    if (T.opens++ >= 3) return finishChest('상자가 안 열려요 (서버가 반응하지 않아요)')
    T.at = now
    clickBlock(T.pos, digFace(T.pos), { x: 0.5, y: 0.5, z: 0.5 })
    log('inv', `상자 열기 시도 ${T.opens}: (${T.pos.x}, ${T.pos.y}, ${T.pos.z})`)
  }
  function chestLoading (T) {
    if (Array.isArray(state.windows[String(T.windowId)])) return 'moving'
    if (Date.now() - T.at > 3000) return finishChest('상자 안 내용을 받지 못했어요')
  }
  function chestMoving (T) {
    if (T.pending) { if (Date.now() - T.pending.at > 4000) { state.pendingStacks.delete(T.pending.id); T.pending = null; T.fails++ } return }
    if (T.fails >= 3) return finishChest('서버가 옮기기를 계속 거절해요')
    const mv = nextChestMove(T)
    if (!mv) return finishChest()
    sendChestMove(T, mv)
  }
  const stackMax = name => state.world?.registry?.itemsByName?.[name]?.stackSize ?? 64
  const sameItem = (a, b) => a && b && a.name === b.name && (a.raw?.metadata ?? 0) === (b.raw?.metadata ?? 0) && !a.raw?.extra?.has_nbt && !b.raw?.extra?.has_nbt
  // the next stack to move: { from: 'inv' | 'chest', slot, to, n, name } or null (all done / nothing fits)
  const goodEnough = (key, name) => (/_(sword|pickaxe)$/.test(key) ? /^(diamond|netherite)_/ : /^(iron|diamond|netherite)_/).test(name)
  function nextChestMove (T) {
    const box = state.windows[String(T.windowId)] || []
    const inv = state.inventory
    const room = (arr, it, range) => { // a slot in arr to put (some of) it: same stack with space, else empty
      for (const i of range) if (arr[i] && sameItem(arr[i], it) && arr[i].count < stackMax(it.name)) return { i, space: stackMax(it.name) - arr[i].count }
      for (const i of range) if (!arr[i]) return { i, space: stackMax(it.name) }
      return null
    }
    const boxRange = [...Array(box.length).keys()]; const invRange = [...Array(36).keys()]
    // put in
    for (let i = 0; i < 36; i++) {
      const it = inv[i]
      if (!it || T.skip.has(`inv:${i}`) || !(T.c.put.some(k => itemMatches(it.name, k)) || T.c.putSlots?.includes(i))) continue
      const r = room(box, it, boxRange)
      if (!r) { T.full = true; break }
      return { from: 'inv', slot: i, to: r.i, n: Math.min(it.count, r.space), name: it.name }
    }
    // take out, up to the wanted count
    // what we have counts what we wear too (live: armor taken out got put on at once, and then more was taken)
    const worn = [...(state.windows.armor || []), ...(state.windows.offhand || [])]
    for (const [k, want] of Object.entries(T.c.take)) {
      const tired = it => toolLeft(it) != null && toolLeft(it) <= 0.10 // nearly broken tools don't count, and aren't taken
      const have = [...inv, ...worn].reduce((n, it) => n + (it && itemMatches(it.name, k) && !tired(it) && (!k.startsWith('_') || goodEnough(k, it.name)) ? it.count : 0), 0)
      if (have >= want) continue
      for (let j = 0; j < box.length; j++) {
        const it = box[j]
        if (!it || T.skip.has(`chest:${j}`) || !itemMatches(it.name, k) || tired(it)) continue
        if (k.startsWith('_') && !goodEnough(k, it.name)) continue // '_helmet': iron or better; '_sword'/'_pickaxe': diamond or better
        const r = room(inv, it, invRange)
        if (!r) { T.invFull = true; break }
        return { from: 'chest', slot: j, to: r.i, n: Math.min(want - have, it.count, r.space), name: it.name }
      }
    }
    return null
  }
  function sendChestMove (T, mv) {
    const box = state.windows[String(T.windowId)]
    const srcArr = mv.from === 'inv' ? state.inventory : box; const dstArr = mv.from === 'inv' ? box : state.inventory
    const invSide = slot => ({ container_id: slot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined })
    // the server names a barrel's slots 'barrel' (chests: 'container'); live: 'container' on a barrel → 50 / 49
    const blockName = blockInfo(T.c.x, T.c.y, T.c.z)?.name || ''
    const boxSide = { container_id: /barrel/.test(blockName) ? 'barrel' : /shulker_box$/.test(blockName) ? 'shulker' : 'container', dynamic_container_id: undefined }
    const id = state.nextRequestId; state.nextRequestId -= 2
    const source = { slot_type: mv.from === 'inv' ? invSide(mv.slot) : boxSide, slot: mv.slot, stack_id: srcArr[mv.slot]?.raw?.stack_id ?? 0 }
    const destination = { slot_type: mv.from === 'inv' ? boxSide : invSide(mv.to), slot: mv.to, stack_id: dstArr[mv.to]?.raw?.stack_id ?? 0 }
    const request = { request_id: id, actions: [{ type_id: 'place', legacy_type_id: 1, count: mv.n, source, destination }], custom_names: [], cause: 'chat_public' }
    mv.item = srcArr[mv.slot] ? { ...srcArr[mv.slot] } : null // (the server may empty the source slot before it answers)
    const entry = { chest: true, mv, method: data.dropMethod === 'auth' ? 'auth' : 'packet', request }
    T.pending = { id, at: Date.now(), mv }
    state.pendingStacks.set(id, entry)
    log('inv', `상자 ${mv.from === 'inv' ? '넣기' : '빼기'}: ${itemLabel(mv.name)} x${mv.n} (${mv.from === 'inv' ? `인벤토리 ${mv.slot + 1} → 상자 ${mv.to + 1}` : `상자 ${mv.slot + 1} → 인벤토리 ${mv.to + 1}`})`)
    sendStackRequest(entry)
  }
  // the server's answer to one move
  function finishChestMove (entry, r) {
    const T = state.chestTask
    if (!T || T.pending?.id !== r.request_id) return
    T.pending = null
    const mv = entry.mv
    const box = state.windows[String(T.windowId)] || []
    if (r.status !== 'ok') {
      T.fails++; T.refused = (T.refused || 0) + 1; T.skip.add(`${mv.from}:${mv.slot}`)
      log('warn', `상자 옮기기 거절 (${r.status}): ${itemLabel(mv.name)}`)
      return
    }
    T.fails = 0
    const srcArr = mv.from === 'inv' ? state.inventory : box; const dstArr = mv.from === 'inv' ? box : state.inventory
    // live: the chest's slot update ("now empty") came before this answer, so the item is taken from what we sent
    const src = srcArr[mv.slot] || mv.item
    if (dstArr[mv.to]) dstArr[mv.to] = { ...dstArr[mv.to], count: dstArr[mv.to].count + mv.n }
    else if (src) dstArr[mv.to] = { ...src, count: mv.n, raw: { ...src.raw, count: mv.n } }
    if (srcArr[mv.slot]) srcArr[mv.slot] = src.count - mv.n > 0 ? { ...src, count: src.count - mv.n, raw: { ...src.raw, count: src.count - mv.n } } : null
    // the stack ids the server gave the changed slots (needed for the next request on them)
    for (const c of r.containers || []) {
      const arr = ['container', 'barrel', 'shulker'].includes(c.slot_type?.container_id) ? box : state.inventory
      for (const sl of c.slots || []) {
        const it = arr[sl.slot]
        if (!sl.count) arr[sl.slot] = null
        else if (it) arr[sl.slot] = { ...it, count: sl.count, raw: { ...it.raw, count: sl.count, stack_id: sl.item_stack_id ?? it.raw?.stack_id } }
      }
    }
    const tally = mv.from === 'inv' ? T.put : T.took
    tally[mv.name] = (tally[mv.name] || 0) + mv.n
  }
  function finishChest (why) {
    const T = state.chestTask
    if (!T) return
    state.chestTask = null
    T.result = why ? 'failed' : 'done'
    if (T.job) brain.end(T.job, T.result, why) // (the job that wanted it, if any, carries on next tick)
    if (gotoTarget) { gotoTarget = null; state.nav = null }
    if (T.windowId !== undefined) {
      T.phase = 'closing'
      client.queue('container_close', { window_id: T.windowId, window_type: T.windowType ?? 'container', server: false })
    }
    const list = o => Object.entries(o).map(([n, c]) => `${itemLabel(n)} ${c}개`).join(', ')
    if (!why && T.refused && !Object.keys(T.put).length && !Object.keys(T.took).length) why = `서버가 옮기기를 거절했어요 (${T.refused}번)`
    const parts = []
    if (Object.keys(T.put).length) parts.push(`넣은 것: ${list(T.put)}`)
    if (Object.keys(T.took).length) parts.push(`꺼낸 것: ${list(T.took)}`)
    if (T.full) parts.push('상자가 꽉 찼어요')
    if (T.invFull) parts.push('봇 인벤토리가 꽉 찼어요')
    if (T.refused && (Object.keys(T.put).length || Object.keys(T.took).length)) parts.push(`서버가 거절한 옮기기 ${T.refused}번`)
    const missing = Object.entries(T.c.take).filter(([k, want]) => [...state.inventory, ...(state.windows.armor || []), ...(state.windows.offhand || [])].reduce((n, it) => n + (it && itemMatches(it.name, k) ? it.count : 0), 0) < want).map(([k]) => k)
    if (!why && missing.length) parts.push(`상자에 모자란 것: ${missing.join(', ')}`)
    const text = `'${T.name}' 상자 ${why ? `정리 실패: ${why}` : '정리 끝'}${parts.length ? ` / ${parts.join(' / ')}` : (why ? '' : ' (옮길 게 없었어요)')}`
    log(why ? 'warn' : 'info', text)
    T.reply(text)
  }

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

  // ---- sleeping ----
  // !sleep: find the nearest bed, walk within reach, then "right-click" it (an item_use click_block transaction on the
  // bed). The server answers with the 'sleeping' flag (success) or a tile.bed.* message (why not).
  const BED_MESSAGES = {
    'tile.bed.noSleep': '밤이나 뇌우가 칠 때만 잘 수 있어요',
    'tile.bed.notSafe': '근처에 몬스터가 있어서 잘 수 없어요',
    'tile.bed.tooFar': '침대가 너무 멀어요',
    'tile.bed.occupied': '이 침대는 다른 사람이 쓰고 있어요',
    'tile.bed.obstructed': '침대 위가 막혀 있어요',
    'tile.bed.notValid': '이 침대는 쓸 수 없어요',
    'tile.bed.respawnSet': '리스폰 위치를 이 침대로 정했어요'
  }
  state.sleeping = false
  state.sleepTask = null
  const BED_REACH = 1.6 // horizontal distance (feet to bed centre) before we use it; the server says "too far" beyond ~3

  function bedCenter (b) { return { x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 } }

  function clickBlock (b, face = 1, clickPos = { x: 0.5, y: 0.5625, z: 0.5 }) {
    const slot = state.selectedSlot ?? 0
    const held = state.inventory[slot]?.raw || { network_id: 0 }
    client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use',
        actions: [],
        transaction_data: {
          action_type: 'click_block',
          trigger_type: 'player_input',
          block_position: { x: b.x, y: b.y, z: b.z },
          face, // 0 down, 1 up, 2 north(-z), 3 south(+z), 4 west(-x), 5 east(+x)
          hotbar_slot: slot,
          hand: 'main_hand',
          held_item: held,
          player_pos: state.me.pos,
          click_pos: clickPos, // where on the block, relative to its corner
          block_runtime_id: state.world.runtimeIdAt(b.x, b.y, b.z) ?? 0,
          client_prediction: 'success',
          client_cooldown_state: 'off'
        }
      }
    })
  }

  // No x-ray: we only go for things next to ground we can actually walk to from here (not a lake inside the rock, a bed
  // behind a wall). The walkable cells around us (worked out when asked: it's only for one-off choices).
  function walkableArea (maxNodes = 8000) {
    state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
    const r = state.pf.reach(toFeet(state.me.pos), maxNodes, { full: true })
    return new Set((r?.nodes || []).map(n => `${n.x},${n.y},${n.z}`))
  }
  // block b touches a walkable cell (beside it or in it, at its level or one up/down): we could walk up to it
  function nextToWalkable (b, set) {
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [-1, 0, 1]) if (set.has(`${b.x + dx},${b.y + dy},${b.z + dz}`)) return true
    }
    return false
  }

  // going to bed as a Brain job (docs/statemachine-plan.md, step 5): put our own bed down first when there's none
  // around (bedTick: place → placing, or break → pickup → move → place when monsters keep us awake), then walk to
  // the bed and use it (checkSleep). state.bedTask / state.sleepTask stay the job's data and hand over to each other
  // inside it; the job ends once we're asleep, or failed when they gave up (their last reply says why).
  class SleepJob extends Job {
    constructor () {
      super('잠자기')
      this.order = 7
      this.last = ''
    }

    tick () {
      if (state.sleeping) return 'done'
      if (!state.sleepTask && !state.bedTask) return { result: 'failed', why: this.last || '그만둠' }
      if (state.dead) return 'running'
      if (state.sleepTask) checkSleep() // (every tick)
      if (state.bedTask && this.brain.tickNo % 5 === 2) bedTick() // (the old bedTick's cadence)
      return 'running'
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || (!state.sleepTask && !state.bedTask)) return
      log('info', state.bedTask ? '침대 놓기 중지' : '침대로 가기 중지')
      state.sleepTask = null; state.bedTask = null
    }

    status () { return state.bedTask ? '침대 놓는/옮기는 중' : '자러 침대로 가는 중' }
  }

  function startSleep (radius, reply0) {
    if (state.sleeping) { reply0('이미 자고 있어요'); return }
    if (!state.me.pos) { reply0('아직 위치를 몰라요'); return }
    cancelTasks() // a new order: whatever else was going on stops (walking to the bed used to do this)
    const job = new SleepJob()
    const reply = msg => { job.last = msg; reply0(msg) }
    brain.start(job)
    const area = walkableArea()
    const beds = state.world.find(state.world.matchNames('bed').filter(n => n === 'bed' || n.endsWith('_bed')), toFeet(state.me.pos), radius).filter(b => nextToWalkable(b, area) && canSeeBlock(b))
    if (!beds.length) {
      if (bedItemSlot() >= 0) { startBedPlace(reply); return } // no bed around: put down our own
      reply(`주변 ${radius}블록 안에 보이고 걸어갈 수 있는 침대가 없어요 (침대를 주면 직접 놓고 잘게요)`); brain.end(job, 'failed', '침대 없음'); return
    }
    useBed(beds[0], reply)
  }
  function useBed (bed, reply, extra = {}) {
    // a bed we put down earlier counts as ours (we may pick it up again)
    if (!extra.placed) {
      const mine = (data.ownBeds || []).find(o => o.cells.some(c => c.x === bed.x && c.y === bed.y && c.z === bed.z))
      if (mine) extra = { ...extra, placed: mine }
    }
    followTarget = ''
    state.sleepTask = { bed, reply, startedAt: Date.now(), clickedAt: 0, ...extra }
    const d = dist2d(bedCenter(bed), state.me.pos)
    if (d > BED_REACH) {
      startGoto({ x: bed.x + 0.5, z: bed.z + 0.5 }, { silent: true, task: true }) // (task: part of the sleep job, doesn't cancel it)
      reply(`침대(${bed.x}, ${bed.y}, ${bed.z})까지 ${d.toFixed(0)}블록, 가서 잘게요`)
    }
    log('info', `잠자기: 침대 (${bed.x}, ${bed.y}, ${bed.z}), ${d.toFixed(1)}블록`)
  }

  function wake (reply) {
    state.sleepTask = null
    if (!state.sleeping) { reply?.('자고 있지 않아요'); return }
    const zero = { x: 0, y: 0, z: 0 }
    client.queue('player_action', { runtime_entity_id: BigInt(state.me.runtimeId), action: 'stop_sleeping', position: zero, result_position: zero, face: 0 })
    reply?.('일어날게요')
  }

  function onSleepingFlag (on) {
    if (on === state.sleeping) return
    state.sleeping = on
    if (on) {
      const t = state.sleepTask
      state.sleepTask = null; state.bedTask = null
      const job = brain.stack.find(j => j instanceof SleepJob)
      if (job) brain.end(job, 'done')
      gotoTarget = null
      log('info', '침대에서 잠들었어요')
      if (t) t.reply('잘 자요... (일어나려면 ' + PREFIX + 'wake)') // only when we went to bed ourselves
    } else {
      log('info', '잠에서 깼어요')
    }
  }

  function onBedMessage (key) {
    const t = state.sleepTask
    const msg = BED_MESSAGES[key] || key
    log('info', `침대: ${msg}`)
    if (key === 'tile.bed.respawnSet') return // also sent on success; not a failure
    if (!t) return
    // monsters about: pick up our own bed, move away from them and put it down there (a while, then give up)
    if (key === 'tile.bed.notSafe' && (t.placed || bedItemSlot() >= 0) && (t.moves || 0) < 3) {
      state.sleepTask = null; gotoTarget = null
      notify(`근처에 몬스터가 있어서 못 자요. ${t.placed ? '침대를 챙겨서 ' : ''}다른 곳으로 옮겨서 잘게요`)
      relocateBed(t)
      return
    }
    if (key === 'tile.bed.tooFar' && (t.retries || 0) < 2) { // our position guess was off: walk closer and try again
      t.retries = (t.retries || 0) + 1
      t.clickedAt = 0; t.arrivedAt = 0
      startGoto({ x: t.bed.x + 0.5, z: t.bed.z + 0.5 }, { silent: true, task: true })
      log('info', `침대가 멀다고 해서 더 가까이 가요 (${t.retries}번째)`)
      return
    }
    state.sleepTask = null; gotoTarget = null; t.reply(`못 자요: ${msg}`)
  }

  // ---- our own bed: put it down when there's none around, take it along when monsters keep us awake ----
  const isBedItem = name => /(^|_)bed$/.test(name || '')
  const bedItemSlot = () => state.inventory.findIndex(it => it && isBedItem(it.name))
  state.bedTask = null // { phase: 'place' | 'break' | 'pickup' | 'move', reply, moves, ... }
  // a spot for a bed next to us: foot cell A (beside us) and head cell B one further the same way; both open (2
  // high) on full solid ground. Returns { foot, head, dir: [dx, dz], yaw } or null
  // blocks a bed can be put over (anything else not solid, like a bush or a flower, makes the server refuse it)
  const BED_REPLACEABLE = /^(air|short_grass|tall_grass|grass|fern|large_fern|snow_layer|dead_bush|seagrass|vine)$/
  function bedSpot (avoid = new Set()) {
    const f = feetCell()
    const open = (x, y, z) => { const b = blockInfo(x, y, z); return b && (b.air || BED_REPLACEABLE.test(b.name)) }
    const out = []
    for (const [dx, dz] of DIRS4) {
      for (const k of [1, 2]) {
        for (const dy of [0, -1, 1]) {
          const foot = { x: f.x + dx * k, y: f.y + dy, z: f.z + dz * k }; const head = { x: foot.x + dx, y: foot.y, z: foot.z + dz }
          if (avoid.has(`${foot.x},${foot.z}`)) continue
          if (![foot, head].every(c => open(c.x, c.y, c.z) && open(c.x, c.y + 1, c.z) && blockInfo(c.x, c.y - 1, c.z)?.solid)) continue
          if (!canSeeBlock({ x: foot.x, y: foot.y - 1, z: foot.z })) continue
          out.push({ foot, head, dir: [dx, dz], yaw: yawTo({ x: 0, z: 0 }, { x: dx, z: dz }), d: k + Math.abs(dy) })
        }
      }
    }
    return out.sort((a, b) => a.d - b.d)[0] || null
  }
  function startBedPlace (reply, prev = {}) {
    const night = isNight(state.time) || state.weather?.thunder
    if (!night) { reply('밤이나 뇌우가 칠 때만 잘 수 있어요 (침대는 안 놓았어요)'); return } // (the job ends next tick)
    followTarget = ''; gotoTarget = null; state.nav = null
    state.bedTask = { phase: 'place', reply, startedAt: Date.now(), tries: 0, moves: prev.moves || 0, avoid: prev.avoid || new Set() }
    log('info', '근처에 침대가 없어서 가진 침대를 놓고 잘게요')
  }
  // every 5 ticks
  function bedTick () {
    const T = state.bedTask
    if (!T || state.dead) return
    const now = Date.now()
    if (now - T.startedAt > 60000) { state.bedTask = null; T.reply('침대를 놓지 못했어요 (시간이 너무 걸려요)'); return }
    if (T.phase === 'place') {
      if (state.dig || state.place) return
      const slot = bedItemSlot()
      if (slot < 0) { state.bedTask = null; T.reply('가진 침대가 없어요'); return }
      if (!holdWeapon({ slot, it: state.inventory[slot] })) return // into the hotbar and in hand first
      const spot = bedSpot(T.avoid)
      if (!spot) {
        if ((T.walks = (T.walks || 0) + 1) > 3) { state.bedTask = null; T.reply('침대를 놓을 평평한 자리(2칸)가 근처에 없어요'); return }
        const ang = Math.random() * Math.PI * 2 // look a few blocks off for flatter ground
        startGoto({ x: state.me.pos.x + Math.cos(ang) * 5, z: state.me.pos.z + Math.sin(ang) * 5 }, { silent: true, task: true, timeoutSec: 10 })
        T.phase = 'walk'; return
      }
      if (now - (T.clickedAt || 0) < 1500) return
      if (T.tries >= 6) { state.bedTask = null; T.reply('침대를 놓지 못했어요 (서버가 받아주지 않았어요)'); return }
      T.tries++; T.clickedAt = now; T.spot = spot
      const ground = { x: spot.foot.x, y: spot.foot.y - 1, z: spot.foot.z }
      state.me.yaw = spot.yaw; state.me.pitch = pitchTo(state.me.pos, { x: ground.x + 0.5, y: ground.y + 1, z: ground.z + 0.5 }); state.faceUntil = now + 1500
      clickBlock(ground, 1, { x: 0.5, y: 1, z: 0.5 })
      log('info', `침대 놓기 시도 ${T.tries}: (${spot.foot.x}, ${spot.foot.y}, ${spot.foot.z}) → (${spot.head.x}, ${spot.head.z}) 쪽`)
      T.phase = 'placing'
      return
    }
    if (T.phase === 'walk') { if (!gotoTarget) T.phase = 'place'; return }
    if (T.phase === 'placing') {
      const sp = T.spot
      const at = [sp.foot, sp.head].find(c => /bed$/.test(blockInfo(c.x, c.y, c.z)?.name || ''))
      if (at) {
        state.bedTask = null
        const pos = { x: at.x, y: at.y, z: at.z }
        log('info', `침대를 놓았어요: (${pos.x}, ${pos.y}, ${pos.z})`)
        const own = { cells: [sp.foot, sp.head] }
        data.ownBeds = [...(data.ownBeds || []), own].slice(-5); saveData() // remembered across restarts
        useBed(pos, T.reply, { placed: own, moves: T.moves, avoid: T.avoid })
        return
      }
      if (now - T.clickedAt > 1500) { // not there: try another spot next time
        T.avoid.add(`${sp.foot.x},${sp.foot.z}`)
        log('info', `침대가 안 놓였어요 (${sp.foot.x}, ${sp.foot.y}, ${sp.foot.z}: ${blockInfo(sp.foot.x, sp.foot.y, sp.foot.z)?.name}), 다른 자리로 해요`)
        T.phase = 'place'
      }
      return
    }
    if (T.phase === 'break') { // dig our bed up (it drops as an item)
      if (state.dig) return
      const cell = T.cells.find(c => /bed$/.test(blockInfo(c.x, c.y, c.z)?.name || ''))
      if (!cell) { T.phase = 'pickup'; T.pickupUntil = now + 6000; return }
      if ((T.digs = (T.digs || 0) + 1) > 4) { state.bedTask = null; T.reply('침대를 못 부쉈어요'); return }
      digBlock(cell, () => {})
      return
    }
    if (T.phase === 'pickup') { // walk onto the dropped bed
      if (bedItemSlot() >= 0 && !state.droppedItems.size) { T.phase = 'move'; return }
      const drop = [...state.droppedItems.values()].find(it => isBedItem(it.name) && dist2d(it.pos, T.cells[0]) < 4)
      if (!drop || now > T.pickupUntil) { if (bedItemSlot() < 0) { state.bedTask = null; T.reply('부순 침대를 못 주웠어요'); return } T.phase = 'move'; return }
      if (!gotoTarget) startGoto({ x: drop.pos.x, z: drop.pos.z }, { silent: true, task: true, timeoutSec: 6 })
      return
    }
    if (T.phase === 'move') { // away from the monsters we can see (or anywhere ~20 blocks off), then put it down again
      if (gotoTarget) return
      if (T.movedAt) { startBedPlace(T.reply, { moves: T.moves, avoid: T.avoid }); return }
      const me = toFeet(state.me.pos)
      const mobs = [...state.mobs.values()].filter(m => HOSTILE_IDS.includes(shortName(m.type)) && dist3d(m.pos, me) < 24 && canSeeMob(m))
      let ang
      if (mobs.length) {
        const c = mobs.reduce((a, m) => ({ x: a.x + m.pos.x / mobs.length, z: a.z + m.pos.z / mobs.length }), { x: 0, z: 0 })
        ang = Math.atan2(me.z - c.z, me.x - c.x)
      } else ang = Math.random() * Math.PI * 2
      const to = { x: me.x + Math.cos(ang) * 20, z: me.z + Math.sin(ang) * 20 }
      log('info', `몬스터를 피해 침대 놓을 곳으로 이동: (${to.x.toFixed(0)}, ${to.z.toFixed(0)})${mobs.length ? `, 보이는 몬스터 ${mobs.length}마리 반대쪽` : ''}`)
      startGoto(to, { silent: true, task: true, timeoutSec: 30 })
      T.movedAt = now
    }
  }
  // the server said monsters are near: take our bed (if it's ours) and move on
  function relocateBed (t) {
    const moves = (t.moves || 0) + 1
    const avoid = t.avoid || new Set()
    if (t.placed) {
      data.ownBeds = (data.ownBeds || []).filter(o => JSON.stringify(o.cells) !== JSON.stringify(t.placed.cells)); saveData()
      for (const c of t.placed.cells) avoid.add(`${c.x},${c.z}`)
      state.bedTask = { phase: 'break', cells: t.placed.cells, reply: t.reply, startedAt: Date.now(), moves, avoid }
    } else state.bedTask = { phase: 'move', reply: t.reply, startedAt: Date.now(), moves, avoid } // someone else's bed: leave it, use ours elsewhere
  }

  // called every tick while a sleep task is pending
  function checkSleep () {
    const t = state.sleepTask
    if (!t) return
    const now = Date.now()
    if (now - t.startedAt > 45000) { state.sleepTask = null; gotoTarget = null; t.reply('침대까지 가지 못했어요 (길이 막혔을 수 있어요)'); return }
    if (t.clickedAt) {
      if (now - t.clickedAt > 3000) { state.sleepTask = null; t.reply('침대를 눌렀는데 반응이 없어요') }
      return
    }
    if (gotoTarget) return // still walking
    const c = bedCenter(t.bed)
    if (dist2d(c, state.me.pos) > BED_REACH) { // not close enough yet (or the walk stopped short): walk again
      if ((t.walks = (t.walks || 0) + 1) > 4) { state.sleepTask = null; t.reply('침대 가까이 가지 못했어요 (길이 막혔을 수 있어요)'); return }
      startGoto({ x: c.x, z: c.z }, { silent: true, task: true })
      return
    }
    // close: face the bed, give server corrections a moment to settle, then use it
    state.me.yaw = yawTo(state.me.pos, c); state.me.pitch = pitchTo(state.me.pos, c)
    if (!t.arrivedAt) { t.arrivedAt = now; return }
    if (now - t.arrivedAt < 600) return
    t.clickedAt = now
    clickBlock(t.bed)
    log('info', `침대 사용 (${t.bed.x}, ${t.bed.y}, ${t.bed.z}), 거리 ${dist2d(c, state.me.pos).toFixed(1)}블록`)
  }

  // ---- navigation (pathfinder.js) ----
  // Plans a path over the known blocks and returns the next point to walk to. Re-plans when the goal moves, when
  // we're stuck, at the end of a partial path, and every few seconds. Returns null when there's no terrain data
  // (then the caller walks straight, like before), or { blocked } when no way was found.
  state.nav = null
  // the furthest waypoint (up to 8 ahead) we can walk straight to: same floor all the way, nothing special (ladder,
  // door, water) in between, and every cell our body (0.3 each side) crosses is open with solid ground under it
  function straightAhead (nav, feet) {
    const pf = state.pf; let best = nav.i
    const F = nav.path[nav.i]?.F
    if (F == null || Math.abs(F - feet.y) > 0.05 || !pf) return best
    const fy = Math.floor(F + 0.01)
    const walkable = (x, z) => {
      const bx = Math.floor(x); const bz = Math.floor(z)
      const c = pf.cell(bx, fy, bz); const hd = pf.cell(bx, fy + 1, bz); const g = pf.cell(bx, fy - 1, bz)
      if (pf.avoid.size && pf.avoid.has(`${bx},${fy},${bz}`)) return false // we got stuck there before (something the map doesn't show)
      return c && hd && g && !c.collide && !c.bad && !c.water && !c.climb && !c.door && !hd.collide && !hd.bad && g.collide && !g.bad && Math.abs((pf.floorAt(bx, fy, bz) ?? -999) - F) < 0.05 &&
        !pf.nearCliff(bx, F, bz) // never cut a corner along a drop (that's how we'd slip into a pit)
    }
    for (let k = nav.i + 1; k < Math.min(nav.path.length, nav.i + 9); k++) {
      const w = nav.path[k]; const prev = nav.path[k - 1]
      if (w.climb || w.door || w.swim || prev.door || Math.abs(w.F - F) > 0.05) break
      const tx = w.x + 0.5; const tz = w.z + 0.5
      const len = Math.hypot(tx - feet.x, tz - feet.z)
      const nx = -(tz - feet.z) / (len || 1) * 0.3; const nz = (tx - feet.x) / (len || 1) * 0.3
      let ok = true
      for (let t = 0; t <= len && ok; t += 0.25) {
        const x = feet.x + (tx - feet.x) * t / (len || 1); const z = feet.z + (tz - feet.z) * t / (len || 1)
        ok = walkable(x, z) && walkable(x + nx, z + nz) && walkable(x - nx, z - nz)
      }
      if (!ok) break
      best = k
    }
    return best
  }
  const NAV_MAX_NODES = 80000 // ~0.8s of searching in all
  const NAV_SLICE = 2500 // nodes per tick (~25ms)
  function navigate (goal, radius, me) {
    const now = Date.now()
    const feet = toFeet(me.pos)
    let nav = state.nav
    const goalMoved = nav && Math.hypot(nav.goal.x - goal.x, nav.goal.z - goal.z) > 1.5
    const stuck = nav && nav.stuckSince && now - nav.stuckSince > 1500
    const ended = nav && nav.path.length && nav.i >= nav.path.length
    // mobs move: re-plan often near them; a whole path to the goal stays good for a while, a partial one less so
    const stale = nav && now - nav.plannedAt > (nearbyDanger(12) ? 1500 : nav.complete ? 15000 : 5000)
    // re-plan at most every 0.3s; when nothing was found, wait 1s between tries (terrain may still be loading)
    const wantPlan = (!nav || goalMoved || stuck || ended || stale || !nav.path.length) && (!nav || now - nav.plannedAt > (nav.path.length ? 300 : 1000))
    let job = state.navJob
    if (job && Math.hypot(job.goal.x - goal.x, job.goal.z - goal.z) > 1.5) job = state.navJob = null // the goal changed: start over
    if (wantPlan && !job) {
      state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
      state.pf.swim = data.settings.move.swim || (data.settings.move.boat && boatSlot() >= 0) // a boat crosses water too
      // the map is known: search far (up to NAV_MAX_NODES), a slice per tick so walking doesn't freeze
      // no going down into caves unless the goal itself is in one (someone sent us there: !goto to a spot underground,
      // following a player down a cave); already in a cave, the path heads for the way out
      const caves = goal.y != null && state.pf.underground(Math.floor(goal.x), goal.y, Math.floor(goal.z))
      job = state.navJob = { it: state.pf.search(feet, goal, { radius, danger: dangerZones(), maxNodes: NAV_MAX_NODES, slice: NAV_SLICE, caves }), goal: { ...goal }, startedAt: now }
    }
    if (job) {
      const step = job.it.next()
      if (step.done) {
        state.navJob = null
        const r = step.value
        if (!r) { state.nav = null; return null }
        const failed = r.path.length || r.complete ? 0 : (nav?.failed || 0) + 1 // "already there" isn't a failure
        // we kept walking while it searched: start from the waypoint nearest to where we are now
        let i0 = 0
        for (let i = 1; i < Math.min(r.path.length, 16); i++) if (Math.hypot(r.path[i].x + 0.5 - feet.x, r.path[i].z + 0.5 - feet.z) < Math.hypot(r.path[i0].x + 0.5 - feet.x, r.path[i0].z + 0.5 - feet.z)) i0 = i
        nav = state.nav = { goal: { ...goal }, path: r.path, i: i0, plannedAt: now, complete: r.complete, failed, bestDist: Infinity, progressAt: now, stuckSince: 0 }
        if (r.path.length) log('move', `경로: ${r.path.length}칸${r.complete ? '' : ' (일부만, 가서 다시 찾아요)'} (탐색 ${r.expanded}칸${now - job.startedAt > 60 ? `, ${((now - job.startedAt) / 1000).toFixed(1)}초` : ''})`)
      } else if (!nav || goalMoved || !nav.path.length) return { searching: true } // nothing to follow meanwhile: wait
    }
    if (!nav) return { searching: true }
    if (!nav.path.length) return nav.complete ? { pathEnd: true, complete: true } : { blocked: true, failed: nav.failed }
    // move on to the next waypoint once we're on this one
    let wp = nav.path[nav.i]
    while (wp) {
      const d = Math.hypot(wp.x + 0.5 - feet.x, wp.z + 0.5 - feet.z)
      const last = nav.i === nav.path.length - 1
      const dy = Math.abs(wp.F - feet.y)
      if (d < (last ? 0.3 : 0.5) && dy < (wp.climb ? 0.35 : 0.9)) {
        nav.i++; me.pos.y = wp.F + EYE_HEIGHT // our height estimate follows the path
        wp = nav.path[nav.i]; nav.bestDist = Infinity; nav.progressAt = now; nav.stuckSince = 0
      } else break
    }
    if (!wp) return { pathEnd: true, complete: nav.complete }
    // cut corners: on flat ground, head straight for a waypoint further on when the straight line there is clear
    const far = straightAhead(nav, feet)
    if (far > nav.i) { nav.i = far; wp = nav.path[far]; nav.bestDist = Infinity; nav.progressAt = now; nav.stuckSince = 0 }
    const d = Math.hypot(wp.x + 0.5 - feet.x, wp.z + 0.5 - feet.z, wp.F - feet.y) // 3D: climbing counts as progress
    if (d < nav.bestDist - 0.05) { nav.bestDist = d; nav.progressAt = now; nav.stuckSince = 0 } else if (now - nav.progressAt > 1000 && !nav.stuckSince) nav.stuckSince = now
    // leaves in the way to this waypoint: break them first (still there, and in reach)
    if (wp.leaves) {
      const lf = wp.leaves.find(c => /leaves\d?$/.test(blockInfo(c.x, c.y, c.z)?.name || ''))
      if (lf && dist3d(me.pos, { x: lf.x + 0.5, y: lf.y + 0.5, z: lf.z + 0.5 }) <= 4.5) return { dig: lf, wp }
    }
    const door = wp.door || state.pf.doorIn(wp.x, wp.F, wp.z) // a closed door/hatch on the way: open it first
    // ladder in our column (to know which wall to push against while climbing)
    const ladder = state.pf.cell(wp.x, Math.floor(feet.y + 0.01), wp.z)?.climb ? state.pf.cell(wp.x, Math.floor(feet.y + 0.01), wp.z) : state.pf.cell(wp.x, wp.y, wp.z)
    return {
      point: { x: wp.x + 0.5, y: wp.F + EYE_HEIGHT, z: wp.z + 0.5 },
      jump: wp.F - feet.y > 0.55 && d < 1.8,
      stuck: !door && !!nav.stuckSince,
      door,
      climb: wp.climb,
      push: ladder?.push || null,
      swim: wp.swim,
      left: nav.path.length - nav.i // waypoints still ahead (to know when to stop sprinting)
    }
  }

  // ---- boats ----
  // !boat ride: board a boat next to us, or put one from the hotbar on nearby water and board it.
  // !boat go x z: paddle straight there over water (stops at the shore). !boat leave: get out. !boat take: break it
  // (it drops as an item and we pick it up). Boats are steered by the rider in Bedrock: every tick we send our
  // inputs and where we think the boat is; everything is logged ('boat') so we can see what the server accepts.
  state.boat = null // { phase, boatId, reply, ... }
  const isBoatType = t => /(boat|raft)$/.test(String(t || '')) // minecraft:boat, minecraft:chest_boat (wood type is in its data)
  const isBoatItem = name => /(_boat|_raft|^boat)$/.test(String(name || ''))
  const BOAT_SPEED = 0.25 // blocks per tick we predict while paddling (a real boat on water tops out ~0.4)
  function nearestBoat (r = 5) {
    let best = null
    for (const [id, m] of state.mobs) {
      if (!isBoatType(m.type)) continue
      const d = dist3d(m.pos, toFeet(state.me.pos))
      if (d <= r && (!best || d < best.d)) best = { id, m, d }
    }
    return best
  }
  function waterSpotNear () { return waterSpots()[0] || null }
  // open water cells (air right above) around us, best first: not right under our feet, close, at about our level
  function waterSpots (max = 4) {
    const f = toFeet(state.me.pos); const all = []
    const w = state.world; const reg = w.registry
    const isWater = (x, y, z) => /water/.test(reg.blocksByStateId[w.stateIdAt(x, y, z)]?.name || '')
    for (let dx = -12; dx <= 12; dx++) {
      for (let dz = -12; dz <= 12; dz++) {
        for (let dy = -3; dy <= 1; dy++) {
          const x = Math.floor(f.x) + dx; const y = Math.floor(f.y) + dy; const z = Math.floor(f.z) + dz
          // open water only: air right above (water under grass / ice / a floor can't be reached)
          if (!isWater(x, y, z) || !/air/.test(reg.blocksByStateId[w.stateIdAt(x, y + 1, z)]?.name || '')) continue
          const d = Math.hypot(x + 0.5 - f.x, y + 1 - (f.y + EYE_HEIGHT), z + 0.5 - f.z)
          const flat = Math.hypot(x + 0.5 - f.x, z + 0.5 - f.z)
          if (d > 13 || flat < 1.5) continue // not straight down: the boat would land on us
          all.push({ x, y, z, d: d + Math.max(0, f.y - (y + 1) - 1) * 2 }) // a long way down counts extra
        }
      }
    }
    return all.sort((a, b) => a.d - b.d).slice(0, max)
  }
  const isOpenWater = (x, y, z) => {
    const reg = state.world.registry
    return /water/.test(reg.blocksByStateId[state.world.stateIdAt(x, y, z)]?.name || '') && /air/.test(reg.blocksByStateId[state.world.stateIdAt(x, y + 1, z)]?.name || '')
  }
  // things the bot can ride besides boats: !ride <이름>. [entity types, Korean name, needs a saddle?]
  const RIDEABLES = [
    [['minecart'], '마인카트'], [['horse'], '말'], [['donkey'], '당나귀'], [['mule'], '노새'], [['pig'], '돼지', true],
    [['strider'], '스트라이더', true], [['camel'], '낙타'], [['llama', 'trader_llama'], '라마'], [['skeleton_horse'], '해골 말'],
    [['zombie_horse'], '좀비 말'], [['happy_ghast'], '행복한 가스트']
  ]
  const RIDE_ALIAS = { 카트: 'minecart', 광산수레: 'minecart', 마인카트: 'minecart', 해골말: 'skeleton_horse', 좀비말: 'zombie_horse', 가스트: 'happy_ghast' }
  // "말" / "horse" / "마인카트" → that RIDEABLES entry, or 'boat', or null
  function resolveRide (text) {
    const t = String(text || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '')
    if (!t || ['boat', '보트', '배'].includes(t)) return 'boat'
    const id = RIDE_ALIAS[t] || t
    return RIDEABLES.find(([ids, ko]) => ids.includes(id) || ko.replace(/\s+/g, '') === t) || null
  }
  const rideLabel = b => (b?.label || '보트')
  // !ride <이름>: walk up to the nearest one of those we can see (24 blocks) and get on (boats: !boat ride)
  function startRide (what, reply) {
    const r = resolveRide(what)
    if (r === 'boat') return startBoatRide(reply)
    if (!r) { reply(`'${what}'은(는) 탈 수 없어요. 탈 수 있는 것: 보트, ${RIDEABLES.map(x => x[1]).join(', ')}`); return }
    const [ids, ko, needSaddle] = r
    if (state.boat?.riding) { reply(`이미 ${rideLabel(state.boat)}에 타 있어요 (${PREFIX}ride leave 로 내려요)`); return }
    const feet = toFeet(state.me.pos)
    let best = null
    for (const [id, m] of state.mobs) {
      if (!ids.includes(shortName(m.type))) continue
      const d = dist3d(m.pos, feet)
      if (d > 24 || !canSeeMob(m) || (needSaddle && !m.saddled)) continue
      if (!best || d < best.d) best = { id, m, d }
    }
    if (!best) {
      const any = [...state.mobs.values()].some(m => ids.includes(shortName(m.type)) && dist3d(m.pos, feet) <= 24)
      reply(any && needSaddle ? `근처 ${ko}에 안장이 없어요. 안장을 얹어 주세요` : `근처(24블록 안)에 보이는 ${withI(ko)} 없어요`)
      return
    }
    gotoTarget = null; followTarget = ''; cancelTasks(); state.nav = null
    state.boat = { phase: 'mount', boatId: best.id, kind: shortName(best.m.type), label: ko, reply, since: Date.now(), tries: 0 }
    brain.start(new BoardJob(state.boat))
    reply(`${best.d.toFixed(0)}블록 떨어진 ${ko}에 탈게요${/horse|donkey|mule|camel|llama/.test(shortName(best.m.type)) && !best.m.tamed ? ' (길들이지 않았으면 떨어뜨릴 수 있어요)' : ''}`)
  }
  // ---- steering what we ride (not boats: those have their own code) ----
  // A saddled (and tamed) horse, donkey, mule, camel, skeleton/zombie horse; a saddled pig with a carrot on a stick
  // in the hotbar; a saddled strider with a warped fungus on a stick. Asked to go somewhere (!goto, !go, !follow,
  // a route...) while riding one, we ride there instead of getting off: along the bot's own path, the way the
  // boat works on this server (live test: inputs plus our own positions): we send forward + look direction, and
  // move the animal ourselves (our guess, corrected by the server's positions of it).
  const MOUNT_SPEED = { horse: 0.3, donkey: 0.22, mule: 0.22, camel: 0.2, skeleton_horse: 0.3, zombie_horse: 0.25, pig: 0.12, strider: 0.1 }
  const STICK = { pig: 'carrot_on_a_stick', strider: 'warped_fungus_on_a_stick' }
  // can we steer what we're on? null = yes, else why not
  function cantSteer (b) {
    const v = state.mobs.get(b.boatId)
    if (!v || !MOUNT_SPEED[b.kind]) return `${rideLabel(b)}은(는) 조종할 수 없어요`
    if (/horse|donkey|mule|camel/.test(b.kind) && b.kind !== 'zombie_horse' && !v.saddled) return `${rideLabel(b)}에 안장이 없어요`
    if (/^(horse|donkey|mule|skeleton_horse)$/.test(b.kind) && v.tamed === false) return `길들이지 않은 ${rideLabel(b)}이에요`
    if (STICK[b.kind] && state.inventory.slice(0, 9).findIndex(it => it?.name === STICK[b.kind]) < 0) return `${withI(itemLabel(STICK[b.kind]))} 단축바에 없어요`
    return null
  }
  function mountTick () {
    const b = state.boat; const me = state.me; const now = Date.now()
    const v = state.mobs.get(b.boatId)
    if (!v) return rideTick()
    if (STICK[b.kind]) selectSlot(state.inventory.slice(0, 9).findIndex(it => it?.name === STICK[b.kind])) // hold the stick
    // where the animal is: our guess, pulled back to the server's word when they drift apart
    if (!b.pred || dist3d(b.pred, v.pos) > 2.5) b.pred = { ...v.pos }
    const follow = !gotoTarget && followTarget ? findPlayer(followTarget) : null
    const goal = gotoTarget ? { x: gotoTarget.x, y: gotoTarget.y ?? undefined, z: gotoTarget.z } : follow ? { x: follow.pos.x, y: follow.pos.y - EYE_HEIGHT, z: follow.pos.z } : null
    const stopAt = gotoTarget ? 1.5 : (config.followDistance || 3)
    let move = { x: 0, z: 0 }; const inputs = ['client_predicted_vehicle']
    if (goal && dist2d(b.pred, goal) > stopAt) {
      // plan from where the animal stands (the pathfinder doesn't know it's wider; good enough in the open)
      const proxy = { pos: { x: b.pred.x, y: b.pred.y + EYE_HEIGHT, z: b.pred.z } }
      const nav = navigate({ x: goal.x, y: goal.y, z: goal.z, yTolerance: gotoTarget ? (gotoTarget.yTol ?? 1) : 1.6 }, gotoTarget ? 1 : stopAt - 1, proxy)
      const aim = nav?.point || (!nav ? { x: goal.x, z: goal.z } : null)
      if (nav?.blocked) { b.stuckWhy = '길이 없어요' } else if (aim) {
        me.yaw = yawTo(b.pred, aim); me.pitch = 0
        move = { x: 0, z: 1 }; inputs.push('up')
        const step = Math.min(MOUNT_SPEED[b.kind] || 0.2, dist2d(b.pred, aim))
        const rad = -me.yaw * Math.PI / 180
        b.pred = { x: b.pred.x + Math.sin(rad) * step, y: b.pred.y, z: b.pred.z + Math.cos(rad) * step }
        if (aim.y !== undefined) { // follow the ground: up a step with a jump, down as it drops
          const want = aim.y - EYE_HEIGHT
          if (want > b.pred.y + 0.5 && dist2d(b.pred, aim) < 1.5) { inputs.push('jump_down', 'jumping', 'want_up'); b.pred.y = Math.min(want, b.pred.y + 0.5) } else if (want < b.pred.y - 0.05) b.pred.y = Math.max(want, b.pred.y - 0.5)
        }
      }
      // progress check: no closer for 6s → get off and walk the rest
      const d = dist2d(v.pos, goal)
      if (b.bestD == null || d < b.bestD - 0.5) { b.bestD = d; b.closerAt = now }
      if (now - (b.closerAt || now) > 6000 || b.stuckWhy) {
        log('boat', `${rideLabel(b)}로는 더 못 가요 (${b.stuckWhy || '6초 동안 가까워지지 않음'}): 내려서 걸어가요`)
        b.leaving = true; b.stuckWhy = null
        leaveBoat(msg => log('boat', msg))
        return
      }
      if (now - (b.diagAt || 0) > 3000) { b.diagAt = now; log('boat', `${rideLabel(b)} 타고 가는 중: 서버 위치 ${fmt(v.pos)} / 예측 ${fmt(b.pred)}, 목표까지 ${d.toFixed(1)}블록`) }
    } else if (goal && gotoTarget) { // there
      if (!gotoTarget.silent) say(`${rideLabel(b)} 타고 도착했어요: ${fmt(v.pos)}`)
      log('info', `${rideLabel(b)} 타고 좌표 도착: ${fmt(v.pos)}`)
      b.bestD = null; endGoto('arrived')
    } else { b.bestD = null; b.pred = { ...v.pos } }
    me.pos = { x: b.pred.x, y: b.pred.y + 1 + EYE_HEIGHT, z: b.pred.z }
    client.queue('player_auth_input', {
      pitch: me.pitch, yaw: me.yaw, position: me.pos, move_vector: move, head_yaw: me.yaw, input_data: inputs,
      input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: me.pitch, z: me.yaw },
      tick: state.tick, delta: { x: 0, y: 0, z: 0 }, transaction: undefined, item_stack_request: undefined, block_action: undefined,
      vehicle_rotation: { x: 0, z: me.yaw }, predicted_vehicle: BigInt(b.boatUid || 0),
      analogue_move_vector: move, camera_orientation: { x: 0, y: 0, z: 1 }, raw_move_vector: move
    })
    if (move.z) {
      const rot = (Math.round((((me.yaw % 360) + 360) % 360) / 1.40625) % 256) * 1.40625
      client.queue('move_entity', { runtime_entity_id: BigInt(b.boatId), flags: 1, position: b.pred, rotation: { yaw: rot, pitch: 0, head_yaw: rot } })
    }
  }
  // riding something that isn't a boat: we're a passenger (no steering); keep telling the server where we sit
  function rideTick () {
    const b = state.boat; const me = state.me
    const v = state.mobs.get(b.boatId)
    if (v) me.pos = { x: v.pos.x, y: v.pos.y + 1 + EYE_HEIGHT, z: v.pos.z } // roughly where we sit (the server places us)
    client.queue('player_auth_input', {
      pitch: me.pitch, yaw: me.yaw, position: me.pos, move_vector: { x: 0, z: 0 }, head_yaw: me.yaw, input_data: [],
      input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: me.pitch, z: me.yaw },
      tick: state.tick, delta: { x: 0, y: 0, z: 0 }, transaction: undefined, item_stack_request: undefined, block_action: undefined,
      vehicle_rotation: { x: 0, z: v?.yaw ?? me.yaw }, predicted_vehicle: BigInt(b.boatUid || 0),
      analogue_move_vector: { x: 0, z: 0 }, camera_orientation: { x: 0, y: 0, z: 1 }, raw_move_vector: { x: 0, z: 0 }
    })
  }
  function boatReply (msg) { log('boat', msg); state.boat?.reply?.(msg) }
  function boatFail (msg) { if (!tripFailed(msg)) { boatReply(msg); state.boat = null } }
  function startBoatRide (reply) {
    if (state.boat?.riding) { reply('이미 보트에 타 있어요'); return }
    gotoTarget = null; followTarget = ''; cancelTasks(); state.nav = null
    const near = nearestBoat(4)
    if (near) { state.boat = { phase: 'mount', boatId: near.id, reply, since: Date.now(), tries: 0 }; brain.start(new BoardJob(state.boat)); reply('옆에 있는 보트에 탈게요'); return }
    const slot = state.inventory.slice(0, 9).findIndex(it => it && isBoatItem(it.name))
    if (slot < 0) { reply(state.inventory.some(it => it && isBoatItem(it.name)) ? '보트가 가방에만 있어요. 단축바(1~9칸)로 옮겨 주세요' : '근처에 보트가 없고, 가진 보트도 없어요'); return }
    const spots = waterSpots()
    const spot = spots[0]
    if (!spot) { reply('보트를 놓을 물이 가까이(12칸 안) 없어요. 물가로 데려가 주세요'); return }
    state.boat = { phase: 'place', slot, spot, spots, reply, since: Date.now(), tries: 0, method: null, at: 0 }
    brain.start(new BoardJob(state.boat))
    reply(`단축바 ${slot + 1}칸의 ${state.inventory[slot].name} 을(를) (${spot.x}, ${spot.y}, ${spot.z}) 물에 놓고 탈게요`)
  }
  // getting on a boat / something to ride as a Brain job (docs/statemachine-plan.md, step 5): put the boat on the
  // water (place) → walk up and board it (mount); checkBoat every tick. Done once we sit in it (sitting in it is then
  // a state of the body, the '타고 있음' row), failed when boatFail gave up. A crossing has its own job (BoatTripJob).
  class BoardJob extends Job {
    constructor (b) { super('탈것 타기'); this.b = b; b.job = this; this.order = 12 }
    tick () {
      if (state.boat?.riding) return 'done'
      if (state.boat !== this.b) return { result: 'failed', why: '그만둠' }
      if (state.dead) return 'running'
      checkBoat()
      return state.boat?.riding ? 'done' : state.boat === this.b ? 'running' : 'failed'
    }

    exit (result) { // !stop / a new order: not getting on after all
      if (result !== 'cancelled' || state.boat !== this.b || this.b.riding) return
      log('boat', `${rideLabel(this.b)} 타기 중지`); state.boat = null
    }

    status () { return this.b.phase === 'place' ? '보트를 물에 놓는 중' : `${rideLabel(this.b)}에 타러 가는 중` }
  }
  function onBoatAdded (id, p) {
    const b = state.boat
    log('boat', `보트 등장: id ${id} (${p.entity_type}) ${fmt(p.position)}`)
    if (b?.phase === 'place' && state.me.pos && dist3d(p.position, toFeet(state.me.pos)) < 7) {
      log('boat', `보트 놓기 성공 (방식 ${b.method})`)
      if (data.boatPlaceMethod !== b.method) { data.boatPlaceMethod = b.method; saveData() }
      Object.assign(b, { phase: 'mount', boatId: id, since: Date.now(), tries: 0, at: 0 })
    }
  }
  function onEntityLink (link) {
    const me = String(state.me.uniqueId)
    log('boat', `탑승 링크: 탈것 ${link.ridden_entity_id} / 탄 것 ${link.rider_entity_id} / 종류 ${link.type}`)
    if (String(link.rider_entity_id) !== me) return
    const rid = state.uniqueToRuntime.get(String(link.ridden_entity_id)) || null
    const b = state.boat
    if (link.type === 0) { // got off
      if (b?.riding && !b.trip) boatReply(`${rideLabel(b)}에서 내렸어요: ${fmt(toFeet(state.me.pos))}`)
      const t = state.boatTrip
      if (t && b?.riding && t.step !== 'leaving') { // thrown out mid-crossing: carry on from here
        log('boat', `건너는 중에 보트에서 내려졌어요: ${fmt(toFeet(state.me.pos))}`)
        Object.assign(t, { step: 'breaking', boatId: b.boatId, at: Date.now(), hits: 0 })
      }
      state.boat = null
      return
    }
    const boat = rid && state.mobs.get(rid)
    // got on: the BoardJob is done now (while we ride, tick() steers and returns before the Brain's tick)
    if (b?.job instanceof BoardJob) brain.end(b.job, 'done')
    state.boat = { ...(b || {}), phase: 'ride', riding: true, boatId: rid, boatUid: String(link.ridden_entity_id), pos: boat ? { ...boat.pos } : null, target: null, since: Date.now(), diagAt: 0 }
    gotoTarget = null; state.nav = null // the walk to the boat is over
    if (b?.kind) {
      const why = cantSteer(state.boat)
      boatReply(`${rideLabel(b)}에 탔어요${boat ? ': ' + fmt(boat.pos) : ''}. ${why ? `조종은 못 해요 (${why}), ${PREFIX}goto 등을 시키면 내려서 걸어가요` : `${PREFIX}goto·${PREFIX}follow 등을 시키면 타고 가요`}. 내리려면 ${PREFIX}ride leave`)
      return
    }
    if (state.boat.trip) { tripBoarded(state.boat); log('boat', `보트에 탔어요. 물 건너편까지 ${state.boat.waypoints.length}칸 노를 저어요`); return }
    boatReply(`보트에 탔어요${boat ? ': ' + fmt(boat.pos) : ''}. ${PREFIX}boat go <x> <z> 로 노를 저어요`)
  }
  // called every tick while placing / boarding (from tick() housekeeping)
  function checkBoat () {
    const b = state.boat
    if (!b || b.riding) return
    const now = Date.now()
    if (now - b.since > 16000) { boatFail(b.phase === 'place' ? '보트를 놓지 못했어요 (서버가 받아주지 않았어요)' : `${rideLabel(b)}에 타지 못했어요`); return }
    if (b.phase === 'place') {
      const c = { x: b.spot.x + 0.5, y: b.spot.y + 0.9, z: b.spot.z + 0.5 }
      if (dist3d(c, state.me.pos) > 4) { // walk to the shore first (the clock starts once we're there)
        b.since = now
        if (!gotoTarget) {
          if ((b.walks = (b.walks || 0) + 1) > 3) { boatFail('물가까지 가지 못했어요'); return }
          startGoto({ x: c.x, z: c.z }, { silent: true, task: true, timeoutSec: 20 })
        }
        return
      }
      if (gotoTarget) { gotoTarget = null; state.nav = null } // close enough: stop here
      state.me.yaw = yawTo(state.me.pos, c); state.me.pitch = pitchTo(state.me.pos, c) // look at the water first
      if (now - b.since < 300 || now - b.at < 1500) return
      if (b.tries >= 8) return // wait for the timeout message
      // try each spot with both ways of placing (the one that worked before first)
      const methods = data.boatPlaceMethod === 'air' ? ['air', 'block'] : ['block', 'air']
      const spots = b.spots?.length ? b.spots : [b.spot]
      const spot = spots[Math.floor(b.tries / 2) % spots.length]
      if (spot !== b.spot) { b.spot = spot; b.at = now; return } // look at the new spot first (walk over if needed)
      b.method = methods[b.tries % 2]; b.tries++; b.at = now
      const it = state.inventory[b.slot]
      if (!it || !isBoatItem(it.name)) { boatFail('단축바에서 보트가 없어졌어요'); return }
      if (state.selectedSlot !== b.slot) {
        client.queue('mob_equipment', { runtime_entity_id: BigInt(state.me.runtimeId), item: it.raw, slot: b.slot, selected_slot: b.slot, window_id: 'inventory' })
        state.selectedSlot = b.slot
      }
      const base = useItemData(b.slot, it.raw, true)
      const tx = b.method === 'air'
        ? base
        : { ...base, action_type: 'click_block', block_position: { x: b.spot.x, y: b.spot.y, z: b.spot.z }, face: 1, click_pos: { x: 0.5, y: 0.9, z: 0.5 }, block_runtime_id: state.world.runtimeIdAt(b.spot.x, b.spot.y, b.spot.z) ?? 0 }
      client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: tx } })
      log('boat', `보트 놓기 시도 ${b.tries} (방식 ${b.method}, 물 ${b.spot.x} ${b.spot.y} ${b.spot.z})`)
      return
    }
    if (b.phase === 'mount') {
      const boat = state.mobs.get(b.boatId)
      if (!boat) { boatFail(`${withI(rideLabel(b))} 사라졌어요`); return }
      state.me.yaw = yawTo(state.me.pos, boat.pos); state.me.pitch = pitchTo(state.me.pos, { ...boat.pos, y: boat.pos.y + 0.3 })
      if (dist2d(boat.pos, state.me.pos) > 3.5) { // a bit far: step closer (animals walk about: follow it)
        b.since = Math.max(b.since, now - 8000) // walking there doesn't use up the boarding time
        if (!gotoTarget) startGoto({ x: boat.pos.x, z: boat.pos.z }, { silent: true, task: true, timeoutSec: b.kind ? 30 : 10 })
        else if (b.kind) { gotoTarget.x = boat.pos.x; gotoTarget.z = boat.pos.z }
        return
      }
      if (gotoTarget) { gotoTarget = null; state.nav = null }
      if (now - b.at < 1000 || b.tries >= 5) return
      b.tries++; b.at = now
      const slot = state.selectedSlot ?? 0
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use_on_entity',
          actions: [],
          transaction_data: { entity_runtime_id: BigInt(b.boatId), action_type: 'interact', hotbar_slot: slot, hand: 'main_hand', held_item: state.inventory[slot]?.raw || { network_id: 0 }, player_pos: state.me.pos, click_pos: { x: 0, y: 0.3, z: 0 } }
        }
      })
      log('boat', `보트 타기 시도 ${b.tries} (id ${b.boatId}, 거리 ${dist2d(boat.pos, state.me.pos).toFixed(1)})`)
    }
  }
  function leaveBoat (reply) {
    const b = state.boat
    if (!b?.riding) { state.boat = null; if (gotoTarget) { gotoTarget = null; state.nav = null } reply(b ? `${rideLabel(b)}에 타려던 걸 그만뒀어요` : '아무것도 안 타 있어요'); return }
    b.reply = reply; b.target = null
    client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(b.boatId), has_position: false })
    log('boat', `${rideLabel(b)}에서 내리기 요청`)
    setTimeout(() => { // no unlink from the server: assume we're off anyway
      if (state.boat === b) { state.boat = null; boatReply(`내렸어요 (서버 확인 없음): ${fmt(toFeet(state.me.pos))}`) }
    }, 3000)
  }
  // look at it first (the server checks the hit against where we look); keep looking for a moment so the
  // idle "look at players" doesn't turn us away
  function aimAt (pos, ms = 1500) {
    state.me.yaw = yawTo(state.me.pos, pos); state.me.pitch = pitchTo(state.me.pos, pos)
    state.faceUntil = Date.now() + ms
  }
  // a ghast's fireball coming at us: hit it back (bare hands do; it flies back at the ghast) — before anything else,
  // weapon or not (asked for: the bots kept dying to ghasts). Checked every tick; each fireball hit every 250ms.
  function fireballTick () {
    if (state.dead || !state.me.pos) return
    const now = Date.now()
    for (const [id, m] of state.mobs) {
      if (!/^(minecraft:)?fireball$/.test(m.type || '')) continue
      const d = dist3d(state.me.pos, m.pos)
      if (d > 4.2 || now - (m.hitAt || 0) < 250) continue
      m.hitAt = now
      if (!m.toldHit) { m.toldHit = true; log('info', `가스트 화염구를 쳐서 돌려보내요 (${d.toFixed(1)}블록)`) }
      state.faceUntil = now + 500
      hitEntity(id, m.pos)
    }
  }
  function hitEntity (runtimeId, pos) {
    aimAt(pos)
    client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: BigInt(state.me.runtimeId), data: 0, has_swing_source: false, hand: 'main_hand' })
    const slot = state.selectedSlot ?? 0
    client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use_on_entity',
        actions: [],
        transaction_data: { entity_runtime_id: BigInt(runtimeId), action_type: 'attack', hotbar_slot: slot, hand: 'main_hand', held_item: state.inventory[slot]?.raw || { network_id: 0 }, player_pos: state.me.pos, click_pos: { x: 0, y: 0, z: 0 } }
      }
    })
  }
  function takeBoat (reply) {
    if (state.boat?.riding) { reply(`먼저 내려야 해요 (${PREFIX}boat leave)`); return }
    const near = nearestBoat(4.5)
    if (!near) { reply('가까이(4칸 안)에 보트가 없어요'); return }
    reply('보트를 부숴서 주울게요')
    let n = 0
    const hit = () => {
      if (!state.mobs.has(near.id) || n++ >= 24) { log('boat', `보트 부수기: ${state.mobs.has(near.id) ? '안 부서져요' : '부서졌어요'}`); return }
      hitEntity(near.id, { ...near.m.pos, y: near.m.pos.y + 0.3 })
      setTimeout(hit, n === 1 ? 300 : 150) // fast, like clicking (a boat heals between slow hits)
    }
    hit()
  }
  // ---- steering ----
  // How this server wants a rider to drive a boat isn't known for sure (live tests: inputs alone didn't move it;
  // inputs + our own boat positions moved it, but the wrong way). So when we get in, we try a few ways for ~1.5s
  // each, watch where the server says the boat went, and keep the way that moved it the most (remembered in
  // data.json). Ways: 'input' = paddle inputs only; 'entity' = + move_entity with where we think the boat is;
  // 'pos' = inputs with our predicted boat position in player_auth_input; 'both' = pos + entity.
  // On top of that, heading = s × (yaw we send) + off is learned from where the boat actually goes.
  const BOAT_MODES = ['both', 'entity', 'pos', 'input'] // live test: inputs alone didn't move it, inputs + positions did
  const norm180 = a => ((((a + 180) % 360) + 360) % 360) - 180
  function boatModel () {
    const m = data.boatSteer
    return m && m.v === 2 && (m.s === 1 || m.s === -1) && Number.isFinite(m.off) ? m : { v: 2, s: 1, off: 0, mode: null, turn: 1 }
  }
  function saveBoatModel (m, why) {
    data.boatSteer = { v: 2, s: m.s, off: m.off, mode: m.mode || null, turn: m.turn === -1 ? -1 : 1, rotOff: Number.isFinite(m.rotOff) ? m.rotOff : undefined }; saveData()
    log('boat', `보트 조종 방식: ${data.boatSteer.mode || '?'}, 좌우 입력 ${data.boatSteer.turn === 1 ? '그대로' : '반대로'} (${why})`)
  }
  function learnSteering (b, sample) {
    // a sample right after boarding / a mode switch can be the server settling the boat: ignore those
    if (Date.now() - (b.steerSince || 0) < 1200) return
    b.samples = [...(b.samples || []), sample].slice(-8)
    const cur = { ...boatModel() }
    const before = { ...cur }
    const res = norm180(sample.actual - (cur.s * sample.cmd + cur.off))
    if (Math.abs(res) > 60) return // a big surprise: if it's real we'll stall and re-test properly
    if (Math.abs(res) > 6) cur.off = Math.round(norm180(cur.off + res * 0.5))
    const spread = Math.max(...b.samples.map(p => Math.abs(norm180(p.cmd - b.samples[0].cmd))))
    if (b.samples.length >= 3 && spread > 25) {
      const fit = sgn => {
        let sx = 0; let sz = 0
        for (const p of b.samples) { const r = (p.actual - sgn * p.cmd) * Math.PI / 180; sx += Math.cos(r); sz += Math.sin(r) }
        const off = Math.atan2(sz, sx) * 180 / Math.PI
        return { s: sgn, off: Math.round(off), err: b.samples.reduce((t, p) => t + Math.abs(norm180(p.actual - sgn * p.cmd - off)), 0) / b.samples.length }
      }
      const a1 = fit(cur.s); const a2 = fit(-cur.s)
      const best = a2.err < a1.err * 0.5 && a2.err < 20 ? a2 : a1
      if (best.err < 20) { cur.s = best.s; cur.off = best.off }
      if (best === a2) b.samples = b.samples.slice(-2)
    }
    if (cur.s !== before.s || Math.abs(norm180(cur.off - before.off)) > 4) saveBoatModel(cur, '움직임을 보고 학습')
  }
  // the next point to paddle to (manual target, or the planned water crossing)
  // a boat turns in a wide circle, so aim a few blocks ahead along the route (never at a point right next to us)
  function boatGoal (b) {
    if (b.waypoints) {
      const wp = b.waypoints
      let near = b.wi || 0 // the route point closest to us (only moving forward along the route)
      for (let k = near; k < Math.min(wp.length, near + 12); k++) if (dist2d(b.pos, wp[k]) < dist2d(b.pos, wp[near])) near = k
      b.wi = near
      let k = near
      while (k < wp.length - 1 && dist2d(b.pos, wp[k]) < 6) k++
      b.aimLast = k === wp.length - 1
      return wp[k]
    }
    return b.target
  }
  function waterAhead (pos, yaw, dist = 1.2) {
    const w = state.world; const rad = -yaw * Math.PI / 180
    const ax = Math.floor(pos.x + Math.sin(rad) * dist); const az = Math.floor(pos.z + Math.cos(rad) * dist)
    for (let y = Math.floor(pos.y + 0.5); y >= Math.floor(pos.y) - 2; y--) {
      const name = w.registry.blocksByStateId[w.stateIdAt(ax, y, az)]?.name || ''
      if (/air/.test(name)) continue
      return /water/.test(name)
    }
    return false
  }
  function boatArrived (b, msg, reached = false) {
    b.target = null
    const trip = b.trip
    if (trip && reached && extendCrossing(b)) return // more water ahead: keep paddling
    b.waypoints = null
    if (trip) { tripLanded(msg); return }
    boatReply(msg)
  }
  // at the end of the planned water part: plan again from here toward where the walk is going; when the way on
  // starts with more water, paddle on instead of getting out (the first plan may have stopped short)
  function extendCrossing (b) {
    const t = b.trip
    const goal = t.saved ? { x: t.saved.x, y: t.saved.y ?? undefined, z: t.saved.z } : t.follow ? findPlayer(t.follow)?.pos : null
    if (!goal || !state.pf || (t.extends || 0) >= 20) return false
    state.pf.swim = true
    const r = state.pf.find({ x: b.pos.x, y: b.pos.y - 0.4, z: b.pos.z }, goal, { radius: 1 })
    if (!r?.path?.length) return false
    let n = 0
    while (n < r.path.length && r.path[n].swim) n++
    if (n < 6) return false
    t.extends = (t.extends || 0) + 1
    b.waypoints = r.path.slice(0, n).map(p => ({ x: p.x + 0.5, z: p.z + 0.5 })); b.wi = 0; b.bestLeft = null
    log('boat', `앞에 물이 더 있어서 계속 노를 저어요 (${n}칸 더)`)
    return true
  }
  // calibration: returns the mode to use this tick (and advances through the trial modes). Each mode gets 1.5s,
  // split into 3 headings 120° apart (one of them points away from any shore), and we add up how far the server
  // says the boat went in each.
  function boatMode (b, now) {
    const m = boatModel()
    if (m.mode && !b.calib) return m.mode
    if (!b.calib) {
      b.calib = { i: 0, at: now, results: [], parts: [], part: null }
      log('boat', '보트 조종 방식을 시험해요 (방식마다 1.5초)')
    }
    const c = b.calib
    const k = Math.min(2, Math.floor((now - c.at) / 500))
    if (!c.part || c.part.k !== k) { c.part = { k, start: { ...b.pos }, last: { ...b.pos }, moved: 0, cmd: null }; c.parts.push(c.part) }
    c.part.moved += dist2d(c.part.last, b.pos); c.part.last = { ...b.pos }
    if (now - c.at >= 1500) {
      const mode = BOAT_MODES[c.i]
      const moved = c.parts.reduce((t, p) => t + p.moved, 0)
      const best = c.parts.reduce((a, p) => (p.moved > a.moved ? p : a))
      const heading = best.moved > 0.3 ? yawTo(best.start, best.last) : null
      c.results.push({ mode, moved, heading, cmd: best.cmd })
      log('boat', `시험 ${mode}: ${moved.toFixed(1)}블록 움직임${heading != null ? `, 실제 방향 ${heading.toFixed(0)}° / 보낸 방향 ${(best.cmd ?? 0).toFixed(0)}°` : ''}`)
      if (moved >= 2) { // this way works: keep it, and work out the heading mapping from the headings we tried
        const parts = c.parts.filter(p => p.moved > 0.4 && p.cmd != null).map(p => ({ cmd: p.cmd, actual: yawTo(p.start, p.last) }))
        const fit = sgn => {
          let sx = 0; let sz = 0
          for (const p of parts) { const r = (p.actual - sgn * p.cmd) * Math.PI / 180; sx += Math.cos(r); sz += Math.sin(r) }
          const off = Math.atan2(sz, sx) * 180 / Math.PI
          return { s: sgn, off: Math.round(off), err: parts.reduce((t, p) => t + Math.abs(norm180(p.actual - sgn * p.cmd - off)), 0) / parts.length }
        }
        const next = { ...m, mode }
        if (parts.length >= 2) { const f1 = fit(1); const f2 = fit(-1); const f = f2.err < f1.err ? f2 : f1; next.s = f.s; next.off = f.off } else if (parts.length === 1) { next.s = m.s; next.off = Math.round(norm180(parts[0].actual - m.s * parts[0].cmd)) }
        b.calib = null; b.steerSince = now; b.recal = 0; b.progressAt = now; b.sample = null
        saveBoatModel(next, `시험 결과 ${moved.toFixed(1)}블록`)
        return mode
      }
      if (c.only) { // re-test of the current way didn't move us
        b.calib = null
        if ((b.recal = (b.recal || 0) + 1) >= 3) { log('boat', '다시 시험해도 보트가 안 움직여요'); b.dead = true }
        return mode
      }
      c.i++; c.at = now; c.parts = []; c.part = null; b.steerSince = now
      if (c.i >= BOAT_MODES.length) {
        const top = c.results.reduce((a, r) => (r.moved > a.moved ? r : a))
        b.calib = null
        if (top.moved < 1) {
          log('boat', '어떤 방식으로도 보트가 움직이지 않았어요')
          b.dead = true
          return 'input'
        }
        const next = { ...m, mode: top.mode }
        if (top.heading != null && top.cmd != null) { next.s = 1; next.off = Math.round(norm180(top.heading - top.cmd)) }
        saveBoatModel(next, `시험 결과 ${top.moved.toFixed(1)}블록`)
        return top.mode
      }
    }
    return BOAT_MODES[c.i]
  }
  // one tick in a boat. Live test: the server moves the boat by its own physics along the way the BOAT faces;
  // our look direction doesn't turn it. So we steer like a player: forward + left/right to rotate the boat,
  // judging the boat's heading from how the server says it moves. Which input turns which way is learned
  // (data.boatSteer.turn). Gives up when the crossing keeps getting longer instead of shorter.
  function boatTick () {
    const b = state.boat; const me = state.me
    const boat = state.mobs.get(b.boatId)
    const now = Date.now()
    if (boat) {
      if (!b.serverPos || dist3d(b.serverPos, boat.pos) > 0.01) { b.serverPos = { ...boat.pos }; b.pred = { ...boat.pos } }
      b.pos = { ...boat.pos }
    } else if (!b.pos) b.pos = { ...toFeet(me.pos) }
    if (!b.pred) b.pred = { ...b.pos }
    // the boat's heading and speed from the last ~0.5s of server positions
    b.hist = [...(b.hist || []), { t: now, pos: { ...b.pos } }].filter(h => now - h.t <= 500)
    const h0 = b.hist[0]
    const span = dist2d(h0.pos, b.pos)
    const speed = (now - h0.t) > 150 ? span / ((now - h0.t) / 50) : 0 // blocks per tick
    const moveHeading = span > 0.3 ? yawTo(h0.pos, b.pos) : null
    // the boat's own facing from the server (rotation), turned into a travel direction with an offset learned
    // while moving; works when the boat stands still too (turning on the spot)
    const rotYaw = Number.isFinite(boat?.yaw) ? boat.yaw : null
    const sm0 = boatModel()
    // learn the offset only while going straight (no turning for 0.5s): while turning, the travel direction lags
    // behind the boat's nose
    const straight = !b.turnedAt || now - b.turnedAt > 500
    if (rotYaw != null && moveHeading != null && speed > 0.12 && straight) {
      const o = norm180(moveHeading - rotYaw)
      b.rotOff = b.rotOff == null ? (Number.isFinite(sm0.rotOff) ? sm0.rotOff : o) : norm180(b.rotOff + norm180(o - b.rotOff) * 0.15)
      b.rotOffN = (b.rotOffN || 0) + 1
      if (b.rotOffN === 30 && (!Number.isFinite(sm0.rotOff) || Math.abs(norm180(b.rotOff - sm0.rotOff)) > 10)) saveBoatModel({ ...sm0, rotOff: Math.round(b.rotOff) }, `보트 방향값과 실제 진행 방향 차이 ${Math.round(b.rotOff)}°`)
    }
    const rotOff = b.rotOff ?? (Number.isFinite(sm0.rotOff) ? sm0.rotOff : null)
    const rotHeading = rotYaw != null && rotOff != null && (b.rotOffN >= 10 || Number.isFinite(sm0.rotOff)) ? norm180(rotYaw + rotOff) : null
    // steer by the boat's nose (instant) once we know how it relates to travel; the travel direction lags
    const heading = rotHeading ?? moveHeading
    const inputs = ['client_predicted_vehicle']
    let move = { x: 0, z: 0 }
    const goal = boatGoal(b)
    let mode = 'input'
    if (goal) {
      mode = boatMode(b, now)
      const d = dist2d(b.pos, goal)
      const want = yawTo(b.pos, goal)
      const last = b.waypoints && b.aimLast
      const calibrating = !!b.calib
      // how far is the whole crossing still? (the last waypoint, not just the next one)
      const end = b.waypoints ? b.waypoints.at(-1) : goal
      const left = dist2d(b.pos, end)
      if (b.bestLeft == null || left < b.bestLeft) { b.bestLeft = left; b.closerAt = now }
      if (b.dead) {
        b.dead = false
        boatArrived(b, `보트가 앞으로 나가지 않아요 (서버가 조종을 안 받아줘요): ${fmt(b.pos)}`)
        if (b.trip) b.trip.failed = true
      } else if (!calibrating && (b.waypoints ? (last && d < 2.5) : d < 1.5)) boatArrived(b, `보트로 도착했어요: ${fmt(b.pos)}`, true)
      else if (!calibrating && left > b.bestLeft + 12 && now - b.closerAt > 4000) {
        boatArrived(b, `보트가 엉뚱한 쪽으로 가요 (목표까지 ${left.toFixed(0)}블록, 가장 가까웠을 때 ${b.bestLeft.toFixed(0)}블록). 내려서 다른 방법으로 가요: ${fmt(b.pos)}`)
        if (b.trip) b.trip.failed = true
      } else if (!calibrating && !b.waypoints && !waterAhead(b.pos, heading ?? want)) boatArrived(b, `물이 끝나서 멈췄어요 (물가): ${fmt(b.pos)}. ${PREFIX}boat leave 로 내려요`)
      else {
        // not moving for 6s even while spinning around: test this way again
        if (!calibrating && speed < 0.03 && now - (b.progressAt || (b.progressAt = now)) > 6000) {
          b.progressAt = now
          b.calib = { i: Math.max(0, BOAT_MODES.indexOf(mode)), only: true, at: now, results: [], parts: [], part: null }
          log('boat', `안 움직여서 조종 방식을 다시 시험해요 (${mode})`)
        }
        if (speed >= 0.03) b.progressAt = now
        const cal = !!b.calib
        const sm = boatModel()
        let turn = 0
        if (cal) turn = 1 // turn while testing: if it faces the shore it swings round and starts moving
        else if (heading == null) {
          // not moving (facing the bank?): paddle on one side to spin round, switching sides every 2s
          if (!b.spinAt || now - b.spinAt > 5000) { b.spin = -(b.spin || -1); b.spinAt = now }
          turn = b.spin
        } else {
          const err = norm180(want - heading)
          b.err = err
          // gentle: no turn within 10°, short taps (1 tick in 3) up to 35°, full turn beyond
          const ae = Math.abs(err)
          if (ae > 35 || (ae > 10 && state.tick % 3n === 0n)) turn = Math.sign(err) * (sm.turn || 1)
          // learn: we've been turning one way for a bit; did the heading turn the way we asked? (twice in a row
          // before we believe it: circling and waves make single readings noisy)
          const tr = b.turnRec
          const facing = rotYaw ?? heading
          if (turn && tr && tr.turn === turn && now - tr.at > 400) {
            const dh = norm180(facing - tr.heading)
            if (Math.abs(dh) > 10) {
              const wrong = Math.sign(dh) !== tr.wantSign
              b.turnWrong = wrong ? (b.turnWrong || 0) + 1 : 0
              if (b.turnWrong >= 2) {
                saveBoatModel({ ...sm, turn: -(sm.turn || 1) }, `좌우 입력이 반대였어요 (방향 ${tr.heading.toFixed(0)}° → ${heading.toFixed(0)}°)`)
                turn = -turn; b.turnWrong = 0
              }
              b.turnRec = { turn, at: now, heading: facing, wantSign: Math.sign(err) }
            }
          } else if (turn && (!tr || tr.turn !== turn)) b.turnRec = { turn, at: now, heading: facing, wantSign: Math.sign(err) }
          else if (!turn) b.turnRec = null
        }
        const cmd = cal ? norm180(want + 120 * (b.calib.part?.k || 0)) : want
        if (cal && b.calib.part) b.calib.part.cmd = cmd
        me.yaw = cmd; me.pitch = 0
        // far off course: stop paddling forward and turn on the spot first (tighter than a moving turn)
        const forward = cal || heading == null || Math.abs(b.err ?? 0) <= 50
        move = { x: turn, z: forward ? 1 : 0 }
        if (forward) inputs.push('up')
        if (turn > 0) inputs.push('left', 'paddling_right') // x > 0 is "left" on Bedrock
        else if (turn < 0) inputs.push('right', 'paddling_left')
        else inputs.push('paddling_left', 'paddling_right')
        b.cmd = cmd; b.turn = turn
        if (turn) b.turnedAt = now
        // our guess of where the boat goes next (for the 'pos' / 'entity' ways): along its real heading
        const dir = cal ? cmd : (heading ?? want)
        const step = cal ? 0.25 : Math.max(0.1, Math.min(0.45, speed || 0.25))
        const rad = -dir * Math.PI / 180
        b.pred = { x: b.pred.x + Math.sin(rad) * step, y: b.pos.y, z: b.pred.z + Math.cos(rad) * step }
        if (dist2d(b.pred, b.pos) > 3) b.pred = { ...b.pos }
      }
      if (!b.calib && now - (b.diagAt || 0) > 2000) {
        b.diagAt = now
        log('boat', `노 젓는 중 (${mode}): 보트 ${fmt(b.pos)}, 1초에 ${(speed * 20).toFixed(1)}블록, 보트 방향 ${heading != null ? heading.toFixed(0) + '°' : '?'} / 가려는 방향 ${want.toFixed(0)}°, 회전 ${b.turn > 0 ? '왼쪽 입력' : b.turn < 0 ? '오른쪽 입력' : '없음'}, 목표까지 ${d.toFixed(1)}블록`)
      }
    } else { b.progressAt = 0; b.pred = { ...b.pos }; b.bestLeft = null }
    const usePred = goal && (mode === 'pos' || mode === 'both')
    const at = usePred ? b.pred : b.pos
    me.pos = { x: at.x, y: at.y + 0.4 + EYE_HEIGHT, z: at.z } // sitting in it
    client.queue('player_auth_input', {
      pitch: me.pitch,
      yaw: me.yaw,
      position: me.pos,
      move_vector: move,
      head_yaw: me.yaw,
      input_data: inputs,
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: me.pitch, z: me.yaw },
      tick: state.tick,
      delta: { x: 0, y: 0, z: 0 },
      transaction: undefined,
      item_stack_request: undefined,
      block_action: undefined,
      vehicle_rotation: { x: 0, z: heading ?? me.yaw },
      predicted_vehicle: BigInt(b.boatUid || 0),
      analogue_move_vector: move,
      camera_orientation: { x: 0, y: 0, z: 1 },
      raw_move_vector: move
    })
    if (goal && (mode === 'entity' || mode === 'both') && b.boatId) {
      const r = heading ?? me.yaw
      const rot = (Math.round((((r % 360) + 360) % 360) / 1.40625) % 256) * 1.40625
      client.queue('move_entity', { runtime_entity_id: BigInt(b.boatId), flags: 1, position: b.pred, rotation: { yaw: rot, pitch: 0, head_yaw: rot } })
    }
  }

  // ---- automatic boat trips: a walk whose path crosses wide water takes the boat from the inventory ----
  // walk to the water's edge → put the boat down → paddle along the planned water part → get out at the far
  // side → break the boat and pick it up → carry on with the walk. Any failure: carry on swimming instead.
  const BOAT_MIN_WATER = 8 // swim waypoints in a row that make a boat worth it
  state.boatTripBlockedUntil = 0
  const boatSlot = () => state.inventory.slice(0, 9).findIndex(it => it && isBoatItem(it.name))
  const hasBoat = () => state.inventory.some(it => it && isBoatItem(it.name))
  function maybeBoatTrip () {
    if (!data.settings.move.boat || state.boat || state.flee || state.suicide || Date.now() < state.boatTripBlockedUntil) return false
    const nav = state.nav
    if (!nav?.path?.length) return false
    // a long run of swim waypoints starting within the next few steps
    let i = nav.i
    while (i < nav.path.length && i < nav.i + 4 && !nav.path[i].swim) i++
    if (i >= nav.path.length || !nav.path[i].swim) return false
    let j = i
    while (j < nav.path.length && nav.path[j].swim) j++
    if (j - i < BOAT_MIN_WATER) return false
    const slot = boatSlot()
    if (slot < 0) {
      if (hasBoat() && !state.boatTripToldAt) { state.boatTripToldAt = Date.now(); log('boat', '보트가 가방에만 있어서 못 써요 (단축바 1~9칸에 있어야 해요)') }
      return false
    }
    const seg = nav.path.slice(i, j)
    const first = seg[0]
    // where the walk will pick up again: the first land waypoint after the water (or the last water one)
    const exit = nav.path[j] || seg.at(-1)
    const me = toFeet(state.me.pos)
    const fromPath = seg.slice(0, 6).map(n => ({ x: n.x, y: Math.floor(n.F - 0.5), z: n.z }))
      .filter(p => isOpenWater(p.x, p.y, p.z) && Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) >= 1.5)
    const spots = [...fromPath.slice(0, 2), ...waterSpots(3)].slice(0, 4)
    if (!spots.length) { log('boat', '보트를 놓을 만한 물칸이 없어서 헤엄쳐 가요'); state.boatTripBlockedUntil = Date.now() + 60000; return false }
    state.boatTrip = {
      saved: gotoTarget, follow: followTarget, startedAt: Date.now(),
      waypoints: seg.map(n => ({ x: n.x + 0.5, z: n.z + 0.5 })),
      exit: { x: exit.x + 0.5, z: exit.z + 0.5 }
    }
    gotoTarget = null; followTarget = ''; state.nav = null
    state.boat = { phase: 'place', slot, spot: spots[0], spots, reply: msg => log('boat', msg), since: Date.now(), tries: 0, method: null, at: 0, trip: state.boatTrip }
    // on top of the job whose walk this is (it waits, then carries on with the same walk), or on its own
    brain.start(new BoatTripJob(state.boatTrip), { parent: brain.stack.at(-1) || null })
    log('boat', `넓은 물(${seg.length}칸)을 건너려고 보트를 꺼내요: (${first.x}, ${first.z}) → (${seg.at(-1).x}, ${seg.at(-1).z})`)
    return true
  }
  // crossing wide water by boat as a Brain job (docs/statemachine-plan.md, step 5): get the boat out and on (checkBoat),
  // paddle across (the body: boatTick), get out, break the boat and pick it up (checkBoatTrip), then the walk it
  // interrupted carries on (endBoatTrip). Every tick, like the old checks.
  class BoatTripJob extends Job {
    constructor (t) { super('보트로 물 건너기'); this.t = t; t.job = this; this.order = 12 }
    tick () {
      const t = this.t
      if (state.boatTrip !== t) return t.ok ? 'done' : { result: 'failed', why: t.why }
      if (state.dead) return 'running'
      if (state.boat && !state.boat.riding) checkBoat()
      if (state.boatTrip === t) checkBoatTrip()
      return state.boatTrip === t ? 'running' : t.ok ? 'done' : { result: 'failed', why: t.why }
    }

    exit (result) { // !stop / a new order: get out where we are
      if (result !== 'cancelled' || state.boatTrip !== this.t) return
      log('boat', '보트로 물 건너기 중지')
      state.boatTrip = null
      if (state.boat?.riding) client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(state.boat.boatId), has_position: false })
      state.boat = null
    }

    status () { return state.boat?.riding ? '보트로 물 건너는 중' : '보트 꺼내는/줍는 중' }
  }
  // called once we're in the boat for a trip
  function tripBoarded (b) {
    b.waypoints = b.trip.waypoints; b.wi = 0
    // start from the water waypoint nearest to where the boat actually is
    let best = 0
    b.waypoints.forEach((p, k) => { if (dist2d(p, b.pos || toFeet(state.me.pos)) < dist2d(b.waypoints[best], b.pos || toFeet(state.me.pos))) best = k })
    b.wi = best
  }
  function tripLanded (msg) {
    const b = state.boat; const trip = b?.trip
    log('boat', msg)
    if (!trip) return
    client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(b.boatId), has_position: false })
    trip.step = 'leaving'; trip.boatId = b.boatId; trip.at = Date.now()
  }
  // after getting out: break the boat, walk over the dropped item, then resume. Called every tick.
  function checkBoatTrip () {
    const t = state.boatTrip
    if (!t) return
    const now = Date.now()
    if (now - t.startedAt > 120000) { endBoatTrip(false, '보트로 건너는 데 너무 오래 걸려요'); return }
    if (t.step === 'leaving') {
      if (state.boat?.riding && now - t.at < 3000) return
      if (state.boat?.riding) { client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(t.boatId), has_position: false }); t.at = now; return }
      state.boat = null
      t.step = 'breaking'; t.at = now; t.hits = 0
      return
    }
    if (t.step === 'breaking') {
      const boat = state.mobs.get(t.boatId)
      if (!boat) { log('boat', `보트가 부서졌어요 (${t.hits}번 때림)`); t.step = 'pickup'; t.at = now; return }
      if (t.hits >= 24) { log('boat', '보트가 잘 안 부서져요. 떨어진 게 있으면 주우러 가요'); t.step = 'pickup'; t.at = now; return }
      // right after getting out the server is still placing us: give it a second (our position must be right
      // or the hits don't count), then stand close to the boat
      if (!t.settledAt) t.settledAt = now
      if (now - t.settledAt < 1000) return
      const dist = dist3d({ ...boat.pos, y: boat.pos.y + 0.3 }, state.me.pos)
      if (dist > 2.8) { if (!gotoTarget) startGoto({ x: boat.pos.x, z: boat.pos.z }, { silent: true, task: true, timeoutSec: 6 }); return }
      aimAt({ ...boat.pos, y: boat.pos.y + 0.3 }) // face it every tick, hit only after we've sent that look to the server
      if (!t.aimedAt) { t.aimedAt = now; return }
      // fast hits like a player clicking: a boat heals 1 damage per tick and needs 40+ (10 per hit) to break,
      // so hits half a second apart never add up
      if (now - t.aimedAt < 250 || now - t.at < 150) return
      if (gotoTarget) { gotoTarget = null; state.nav = null }
      t.at = now; t.hits++
      hitEntity(t.boatId, { ...boat.pos, y: boat.pos.y + 0.3 })
      if (t.hits === 1 || t.hits % 8 === 0) log('boat', `보트 때리기 ${t.hits}번째 (눈에서 거리 ${dist.toFixed(1)}블록, 내 위치 ${fmt(toFeet(state.me.pos))}, 보트 ${fmt(boat.pos)})`)
      return
    }
    if (t.step === 'pickup') {
      if (hasBoat()) { endBoatTrip(true, '보트를 다시 주웠어요'); return }
      // the dropped boat floats and drifts: keep walking/swimming to where it is now
      const item = [...state.droppedItems.values()].filter(it => isBoatItem(it.name) && dist2d(it.pos, state.me.pos) < 16).sort((a, b) => dist2d(a.pos, state.me.pos) - dist2d(b.pos, state.me.pos))[0]
      if (item && (!gotoTarget || dist2d(gotoTarget, item.pos) > 1)) startGoto({ x: item.pos.x, z: item.pos.z }, { silent: true, task: true, timeoutSec: 15 })
      if (!item && now - t.at > 4000) { endBoatTrip(true, '떨어진 보트가 안 보여요 (못 주웠어요)'); return }
      if (now - t.at > 20000) endBoatTrip(true, '떨어진 보트를 못 주웠어요')
    }
  }
  function endBoatTrip (ok, msg) {
    const t = state.boatTrip
    state.boatTrip = null
    gotoTarget = null
    if (state.boat && !state.boat.riding) state.boat = null
    log('boat', `보트 이동 ${ok ? '끝' : '실패'}: ${msg}`)
    t.ok = ok; t.why = ok ? undefined : msg
    if (t.job) brain.end(t.job, ok ? 'done' : 'failed', ok ? undefined : msg) // first: the job below carries on with the walk
    if (!ok || t.failed) state.boatTripBlockedUntil = Date.now() + 60000 // swim for a while instead of retrying
    // carry on with what we were doing (its clock restarts: the crossing shouldn't eat its time limit)
    if (t.saved) { gotoTarget = t.saved; state.gotoStartedAt = Date.now() }
    if (t.follow) followTarget = t.follow
    state.nav = null
  }
  // a boat step went wrong (couldn't place / board): give up on the trip, walk/swim instead
  function tripFailed (msg) {
    if (!state.boatTrip) return false
    state.boat = null
    endBoatTrip(false, msg)
    return true
  }

  // ---- dangerous mobs ----
  // Paths keep a distance from hostile mobs (a creeper much more), and a creeper that comes close makes us run.
  // hostile mobs worth walking away from when we can't fight (not the flying / water / stuck-in-place ones)
  const SHOOTERS = new Set(['skeleton', 'stray', 'bogged', 'parched', 'pillager', 'witch'])
  const RUN_FROM = new Set(HOSTILE_IDS.filter(t => !['phantom', 'ghast', 'guardian', 'elder_guardian', 'shulker', 'wither', 'ender_dragon', 'vex', 'blaze'].includes(t)))
  // can we deal with a hostile mob where we stand? combat mode with a diamond+ melee weapon or a bow with arrows (at 1
  // heart it still hits back what's in reach), or a shield in the left hand to block with
  const canFightBack = () => (combatOn() && ((bestWeapon()?.tier || 0) >= 4 || hasBow())) || (data.settings.combat?.shield !== false && hasShieldOff())
  // anyHostile: every hostile mob we'd run from (idle with nothing to fight with), not just creepers / named ones
  const dangerMobs = (radius, onlyCreepers, runOnly = false, anyHostile = false) => {
    if (!data.settings.move.avoidMobs || !state.me.pos) return []
    const feet = toFeet(state.me.pos)
    const out = []
    for (const [id, mob] of state.mobs) {
      const t = shortName(mob.type)
      // "only creepers" = the ones we run from / always keep away from: creepers. (Named hostile mobs are only kept
      // away from in paths: running from them made the bot stop dead whenever its way passed one.)
      if (onlyCreepers ? !(t === 'creeper' || (mob.named && HOSTILE_IDS.includes(t) && !runOnly) || (anyHostile && RUN_FROM.has(t))) : !HOSTILE_IDS.includes(t)) continue
      if (Math.abs(mob.pos.y - feet.y) > 4 || dist2d(mob.pos, feet) > radius) continue
      if (!canSeeMob(mob)) continue // behind a wall / under the ground: we don't know it's there
      out.push({ id, type: t, pos: mob.pos, d: dist2d(mob.pos, feet), named: !!mob.named })
    }
    return out.sort((a, b) => a.d - b.d)
  }
  const nearbyDanger = r => dangerMobs(r).length > 0
  // for the pathfinder: stay this far away, and how much each block closer costs
  // in combat mode with a proper weapon we go for hostile mobs instead of round them (creepers still kept away from)
  const dangerZones = () => dangerMobs(32, combatOn() && (bestWeapon()?.tier || 0) >= 4).map(m => m.type === 'creeper' ? { x: m.pos.x, z: m.pos.z, r: 7, w: 6 } : { x: m.pos.x, z: m.pos.z, r: 4, w: 2 })
  // creeper within 5 blocks → pick a spot ~10 blocks away from it and go there; done once it's 9+ blocks away
  state.flee = null
  function checkFlee () {
    // named hostile mobs (never hit back): stepped away from only while standing about — on the way somewhere we
    // just pass them (running made the bot stop dead), but standing still next to one it would kill us
    const idle = !(gotoTarget && !gotoTarget.hunt) && !followTarget && !state.route && !state.explore // (wandering about in combat mode counts as idle)
    // standing about with nothing to fight with (or 1 heart left): walk away from any hostile mob coming at us — live:
    // unarmed bots respawned among the zombies at the spawn point and died there hundreds of times a night
    const weak = idle && !canFightBack()
    // archers shoot from ~15 blocks: from them, unarmed, we keep going until 20 away (live: shot dead by a skeleton)
    const archer = weak ? dangerMobs(state.flee ? 20 : 14, true, !idle, true).find(o => SHOOTERS.has(o.type)) : null
    const c = dangerMobs(state.flee ? 9 : 5, true, !idle, weak)[0] || archer
    if (!c) {
      if (state.flee) { log('move', `${state.flee.what || '크리퍼'}에게서 멀어졌어요`); state.flee = null; state.nav = null }
      return null
    }
    const me = state.me.pos
    const f = state.flee
    // (re)pick the spot when starting, when we got there but it's still close, or when it now stands near the spot
    if (!f || dist2d(me, f) < 1.5 || dist2d(c.pos, f) < 6) {
      const dx = me.x - c.pos.x; const dz = me.z - c.pos.z; const len = Math.hypot(dx, dz) || 1
      // where we were going: flee to the side of the creeper that keeps us closest to it (not straight back)
      const goal = gotoTarget && !gotoTarget.hunt ? { x: gotoTarget.x, z: gotoTarget.z } : followTarget ? findPlayer(followTarget)?.pos : null
      // a crowd (the spawn point at night): away from all of them, not into the next one
      const crowd = weak ? dangerMobs(20, true, !idle, true) : []
      let best = null
      for (const turn of [0, 30, -30, 60, -60, 90, -90, 120, -120]) {
        if (f && f.tried?.includes(turn)) continue
        const a = Math.atan2(dz, dx) + turn * Math.PI / 180
        const p = { x: me.x + Math.cos(a) * 9, z: me.z + Math.sin(a) * 9 }
        if (dist2d(p, c.pos) < 8) continue // must really get away from it
        const nearest = crowd.length ? Math.min(...crowd.map(o => dist2d(p, o.pos))) : 99
        if (crowd.length > 1 && nearest < 6) continue
        const score = goal ? dist2d(p, goal) : crowd.length > 1 ? -nearest * 10 + Math.abs(turn) / 30 : Math.abs(turn) // no goal: straight away is best
        if (!best || score < best.score) best = { ...p, turn, score }
      }
      if (!best) best = { x: me.x + dx / len * 10, z: me.z + dz / len * 10, turn: 0 }
      const what = c.type === 'creeper' ? '크리퍼' : c.named ? `이름표 붙은 ${mobLabel(c.type)}` : mobLabel(c.type)
      state.flee = { x: best.x, z: best.z, tried: [...(f?.tried || []), best.turn].slice(-6), what }
      state.nav = null
      if (!f) {
        log('alert', `${withI(what)} ${c.d.toFixed(1)}블록 앞에 있어서 피해요${c.type !== 'creeper' && !c.named ? ' (싸울 수 없어요)' : ''}`)
        const plain = c.type !== 'creeper' && !c.named
        const key = plain ? 'weakFleeSaidAt' : 'fleeSaidAt'
        if (Date.now() - (state[key] || 0) > (plain ? 120000 : 20000)) {
          state[key] = Date.now()
          notify(c.type === 'creeper' ? '크리퍼다! 잠깐 피할게요' : c.named ? `${withI(what)} 다가와요. 때릴 수 없어서 피할게요` : `${withI(what)} 다가와요. 싸울 무기가 없어서 피할게요`)
        }
      }
    }
    return state.flee
  }

  // ---- stuck in one place for a long time (30s, 10s in water) while walking somewhere: re-route ----
  // The waypoint we keep failing to reach gets avoided for 2 minutes and a new path is planned; after 4 tries
  // around the same spot a !goto gives up and says where we are. Logs the blocks there to help find out why.
  state.stuckWatch = null
  // in water by what the server says: head under (not breathing) or its last correction (2s) has our feet in water
  function underWaterByServer () {
    if (state.me.breathing === false) return true
    const ls = state.moveDiag.lastServer
    if (!ls || Date.now() - ls.at > 2000 || !state.pf) return false
    const f = toFeet(ls.pos)
    return state.pf.isWater(Math.floor(f.x), Math.floor(f.y + 0.05), Math.floor(f.z))
  }
  // head under water for a while: say so in the log (once per dive), with our air, so a drowning can be traced
  function watchAir () {
    if (state.me.breathing !== false || state.dead) { state.airWarned = false; return }
    const under = Date.now() - (state.me.airLostAt || Date.now())
    if (under > 4000 && !state.airWarned && state.suicide?.phase !== 'drown') {
      state.airWarned = true
      const ls = state.moveDiag.lastServer
      log('warn', `물속에서 숨을 못 쉬고 있어요 (${(under / 1000).toFixed(0)}초째, 공기 ${state.me.air ?? '?'}): 위로 헤엄쳐요. 예측 ${fmt(toFeet(state.me.pos))}, 서버 ${ls ? fmt(toFeet(ls.pos)) : '?'}`)
    }
  }
  function checkStuck (moving) {
    const now = Date.now()
    const me = state.me.pos
    if (!moving || !me) { state.stuckWatch = null; return }
    // judge by where the server last put us when it's been correcting us: our own guess runs ahead (up to ~2 blocks)
    // before each correction pulls it back, which would keep restarting the watch while we really stand still
    const ls = state.moveDiag.lastServer
    const here = ls && now - ls.at < 3000 ? ls.pos : me
    const w = state.stuckWatch
    // moved on: 2 blocks sideways, or 3 up/down (bobbing in water or being pushed back up and down isn't progress)
    const movedOn = (a, b) => dist2d(a, b) > 2 || Math.abs(a.y - b.y) > 3
    if (!w || movedOn(w.pos, here)) { state.stuckWatch = { pos: { ...here }, at: now, tries: w && dist3d(w.pos, here) < 6 ? w.tries : 0 }; return }
    const feet = toFeet(me)
    const wet = !!state.pf?.isWater(Math.floor(me.x), Math.floor(feet.y + 0.05), Math.floor(me.z))
    if (now - w.at < (wet ? 5000 : 30000)) return
    w.at = now; w.tries++
    // the waypoint we head for may be several ahead (corner cutting): blame the path cell right in front of us
    let wp = state.nav?.path?.[state.nav.i]
    if (wp && state.nav.i > 0) {
      const dl = Math.hypot(wp.x + 0.5 - me.x, wp.z + 0.5 - me.z) || 1
      const probe = { x: me.x + (wp.x + 0.5 - me.x) / dl * 0.5, z: me.z + (wp.z + 0.5 - me.z) / dl * 0.5 }
      let bestD = Infinity
      for (const n of state.nav.path.slice(0, state.nav.i + 1)) { const d = Math.hypot(n.x + 0.5 - probe.x, n.z + 0.5 - probe.z); if (d < bestD) { bestD = d; wp = n } }
    }
    const around = wp ? [-1, 0, 1, 2].map(dy => `${Math.floor(wp.F) + dy}:${state.world.blockAt(wp.x, Math.floor(wp.F) + dy, wp.z)?.name || '?'}`).join(' ') : ''
    log('move', `${wet ? '물속에서 5' : '30'}초 동안 거의 못 움직였어요 (${fmt(feet)}, ${w.tries}번째). ${wp ? `막힌 지점 (${wp.x}, ${wp.F}, ${wp.z}) [${around}] 을 피해서 ` : ''}다른 길을 찾아요`)
    if (wp) state.pf.avoidNode(wp.x, wp.y, wp.z)
    // stuck in water below a bank: this server doesn't lift us up high banks, so stop planning those for 5 minutes
    if (wet && wp && wp.F - feet.y > 0.9 && state.pf.highWaterExit) {
      state.pf.highWaterExit = false
      log('move', '물에서 높은 둑으로는 못 올라가요. 5분 동안 낮은 물가로만 나가요')
      setTimeout(() => { if (state.pf) state.pf.highWaterExit = true }, 5 * 60000)
    }
    state.nav = null
    if (w.tries === 1 && gotoTarget && !gotoTarget.silent) notify(`여기서 막혔어요 (${fmt(feet)}). 다른 길을 찾아볼게요`)
    if (w.tries >= 4) {
      state.stuckWatch = null
      if (gotoTarget && escapeThenResume()) return
      if (gotoTarget) {
        if (!gotoTarget.silent) say(`계속 막혀서 포기할게요. 지금 위치: ${fmt(feet)} (${PREFIX}tp 를 써보세요)`)
        log('warn', `계속 막혀서 이동 포기: ${fmt(feet)}`)
        endGoto('noway')
      }
    }
  }

  // ---- biomes ----
  // biome of a player/bot position (eye position → feet), or null when that chunk isn't loaded
  const biomeOf = pos => (pos ? state.world.biomeAt(pos.x, pos.y - EYE_HEIGHT, pos.z) : null)
  // announce when the bot or a nearby player walks into another biome: only once the new biome has held for
  // 2 checks (2s, so walking along a border doesn't spam) and at most every 30s per person
  state.biomeSeen = new Map() // who -> { biome, pending, pendingCount, saidAt }
  function checkBiomes () {
    const now = Date.now()
    const people = [{ name: myName(), pos: state.me.pos, self: true }, ...[...state.entities.values()].map(e => ({ name: e.name, pos: e.pos }))]
    for (const p of people) {
      const b = biomeOf(p.pos)
      if (!b) continue
      let seen = state.biomeSeen.get(p.name)
      if (!seen) { state.biomeSeen.set(p.name, { biome: b.name, ko: b.ko, pending: null, pendingCount: 0, saidAt: 0 }); continue }
      if (b.name === seen.biome) { seen.pending = null; continue }
      if (seen.pending !== b.name) { seen.pending = b.name; seen.pendingCount = 1; continue }
      if (++seen.pendingCount < 2) continue
      const from = seen.ko
      seen.biome = b.name; seen.ko = b.ko; seen.pending = null
      log('biome', `${p.name}: ${from} → ${b.ko}`)
      if (!data.settings.biomeAlerts || now - seen.saidAt < 30000) continue
      if (!p.self && (isSibling(p.name) || !closestBotTo(p.pos))) continue // that bot says it / a closer bot of ours does
      seen.saidAt = now
      notify(p.self ? `저는 ${b.ko}에 들어왔어요` : `${p.name}님이 ${b.ko}에 들어왔어요`)
    }
  }

  // ---- doors ----
  // When the path goes through a closed door: stop next to it, face it and "right-click" it. Once we're out of the
  // doorway we always close it again.
  state.doorTry = null
  state.openedDoors = []
  function faceToward (b) { // the face of block b that points at us, and where on that face we click
    const dx = state.me.pos.x - (b.x + 0.5); const dz = state.me.pos.z - (b.z + 0.5)
    if (Math.abs(dx) < 0.7 && Math.abs(dz) < 0.7) { // a hatch right above or below us
      const feetY = state.me.pos.y - EYE_HEIGHT
      return b.y >= feetY + 0.5 ? [0, { x: 0.5, y: 0, z: 0.5 }] : [1, { x: 0.5, y: 0.18, z: 0.5 }]
    }
    if (Math.abs(dx) > Math.abs(dz)) return dx > 0 ? [5, { x: 1, y: 0.5, z: 0.5 }] : [4, { x: 0, y: 0.5, z: 0.5 }]
    return dz > 0 ? [3, { x: 0.5, y: 0.5, z: 1 }] : [2, { x: 0.5, y: 0.5, z: 0 }]
  }
  function useDoor (d) {
    const [face, pos] = faceToward(d)
    state.me.yaw = yawTo(state.me.pos, { x: d.x + 0.5, z: d.z + 0.5 })
    clickBlock(d, face, pos)
  }
  // called when the next waypoint has a closed door; returns true while we're busy with it (stand still)
  function handleDoor (d) {
    const key = `${d.x},${d.y},${d.z}`
    const cur = state.world.registry.blockStates[state.world.stateIdAt(d.x, d.y, d.z)]?.states
    if (cur?.open_bit?.value) { // already open: go on (and start counting afresh next time we meet a door)
      if (state.doorTry?.key === key) state.doorTry = null
      return false
    }
    if (dist2d(state.me.pos, { x: d.x + 0.5, z: d.z + 0.5 }) > 2.2) return false // walk closer first
    const now = Date.now()
    let t = state.doorTry
    if (!t || t.key !== key) t = state.doorTry = { key, door: d, tries: 0, lastAt: 0 }
    if (now - t.lastAt < 800) return true // wait for the server to open it
    if (t.tries >= 4) { // won't open (locked / needs redstone): treat it as a wall and find another way
      state.pf.locked.add(key); state.doorTry = null; state.nav = null
      log('move', `문이 안 열려요 (${key}) → 다른 길을 찾아요`)
      return true
    }
    t.tries++; t.lastAt = now
    useDoor(d)
    const o = state.openedDoors.find(o => o.key === key)
    if (o) { o.at = now; o.tries = 0; o.closedAt = 0 } else state.openedDoors.push({ key, door: d, at: now })
    log('move', `문 열기 (${key})${t.tries > 1 ? ` ${t.tries}번째` : ''}`)
    return true
  }
  // any open door / fence gate / trapdoor we walk through (opened by us or by someone else) is closed behind us too
  const OPENABLE = /(_door$|fence_gate$|trapdoor$)/
  function noteDoorsWeAreIn () {
    if (!state.me.pos) return
    const fx = Math.floor(state.me.pos.x); const fz = Math.floor(state.me.pos.z); const fy = Math.floor(state.me.pos.y - EYE_HEIGHT + 0.05)
    for (const y of [fy - 1, fy, fy + 1, fy + 2]) {
      const b = state.world.blockAt(fx, y, fz)
      if (!b || !OPENABLE.test(b.name) || /iron/.test(b.name)) continue
      const d = { x: fx, y: b.properties?.upper_block_bit ? y - 1 : y, z: fz }
      const key = `${d.x},${d.y},${d.z}`
      if (state.openedDoors.some(o => o.key === key)) continue
      if (!state.world.registry.blockStates[state.world.stateIdAt(d.x, d.y, d.z)]?.states?.open_bit?.value) continue
      state.openedDoors.push({ key, door: d, at: Date.now() })
    }
  }
  // always close those doors as soon as we're out of the doorway (even when we stopped right next to it).
  // Stopped inside a door/gate for 2s: close it anyway (we stay put); a trapdoor only once we're out from under it.
  // The click is checked: still open a second later → try again.
  function closeDoorsBehind () {
    if (!state.openedDoors.length || !state.me.pos) return
    const now = Date.now()
    const inDoorway = (pos, feetY, d) => Math.abs(pos.x - (d.x + 0.5)) < 0.7 && Math.abs(pos.z - (d.z + 0.5)) < 0.7 && feetY > d.y - 2.2 && feetY < d.y + 2
    state.openedDoors = state.openedDoors.filter(o => {
      const d = o.door
      const dist = dist2d(state.me.pos, { x: d.x + 0.5, z: d.z + 0.5 })
      const open = !!state.world.registry.blockStates[state.world.stateIdAt(d.x, d.y, d.z)]?.states?.open_bit?.value
      if (!open) {
        if (o.tries) { log('move', `문 닫힘 (${o.key})`); return false }
        return now - o.at < 3000 // the server hasn't shown it open yet: wait a little
      }
      if (dist > 5 || now - o.at > 300000) { log('move', `문을 못 닫고 지나왔어요 (${o.key}, ${dist.toFixed(1)}블록)`); return false }
      if (inDoorway(state.me.pos, state.me.pos.y - EYE_HEIGHT, d)) { // still in it: wait, unless we've stopped here
        const still = o.lastPos && dist3d(o.lastPos, state.me.pos) < 0.1
        o.lastPos = { ...state.me.pos }; o.stillChecks = still ? (o.stillChecks || 0) + 1 : 0
        const hatch = /trapdoor$/.test(state.world.blockAt(d.x, d.y, d.z)?.name || '')
        if (hatch || o.stillChecks < 4) return true
      }
      if (o.tries >= 3) { log('move', `문이 안 닫혀요 (${o.key})`); return false }
      if (now - (o.closedAt || 0) < 1000) return true // wait for the server
      o.tries = (o.tries || 0) + 1; o.closedAt = now
      useDoor(d); log('move', `문 닫기 (${o.key})${o.tries > 1 ? ` ${o.tries}번째` : ''}`)
      return true
    })
  }

  // air bubbles: 10 when full; counts down while the head is under water
  const airBubbles = () => (state.me.air == null ? null : Math.max(0, Math.min(10, Math.ceil(state.me.air / (state.me.maxAir || 300) * 10))))
  const airText = () => { const n = airBubbles(); return n == null ? '?' : `${n}/10${n < 10 ? ' (물속이에요!)' : ''}` }

  // ---- movement helpers ----
  // onDone('arrived' | 'timeout' | 'noway') is called when this walk ends by itself (not when it's cancelled);
  // without `task` a new walk also ends a running route / exploration
  // keepFollow: a short detour (going for the mob the followed player hit) — following carries on after it
  function startGoto (pos, { silent = false, onDone = null, timeoutSec, task = false, yTol, keepFollow = false } = {}) {
    if (state.sleeping) wake()
    if (!task) cancelTasks()
    log('move', `이동 시작 위치(예측): ${state.me.pos ? fmt(toFeet(state.me.pos)) : '?'}`)
    gotoTarget = { x: pos.x, y: pos.y ?? null, z: pos.z, silent, onDone, timeoutSec, yTol }
    if (!keepFollow) followTarget = ''
    state.gotoStartedAt = Date.now()
  }

  function endGoto (result) {
    const done = gotoTarget?.onDone
    gotoTarget = null
    state.nav = null; state.navJob = null
    if (done) done(result)
  }

  // ---- digging / placing single blocks (for getting out of pits) ----
  // Live-verified on the 1.26.65 server (2026-12-03):
  //  - breaking: player_auth_input carries block_action entries: start_break, continue_break every tick for the
  //    block's bare-hand break time, then predict_break + stop_break; the server answers with update_block.
  //    After that, abort_break on the next input (2026-12-11: without it the server kept mining the last cell)
  //  - placing under our feet: jump holding the jump input, and at the top of the jump send an
  //    inventory_transaction click_block on the top face of the block we stood on (placing too early, while
  //    the server still has us in that spot, makes it take the item and drop it back)
  function blockInfo (x, y, z) {
    const b = state.world.blockAt(x, y, z)
    if (!b) return null
    const name = shortName(b.name); const def = state.world.registry.blocksByName[name] || {}
    return { name, hardness: def.hardness, diggable: !!def.diggable, needsTool: !!(def.harvestTools && Object.keys(def.harvestTools).length), solid: def.boundingBox === 'block', air: /^(air|cave_air|void_air)$/.test(name) }
  }
  // ---- what we can actually see (no x-ray) ----
  // A full, non-see-through block stops the view (glass, leaves, fences, water... don't). Unloaded terrain: can't see.
  const opaqueCache = new Map()
  function opaqueAt (x, y, z) {
    const sid = state.world.stateIdAt(x, y, z)
    if (sid === null) return true
    let v = opaqueCache.get(sid)
    if (v === undefined) {
      const st = state.world.registry.blockStates[sid]
      const def = st && state.world.registry.blocksByName[shortName(st.name)]
      v = !!def && def.boundingBox === 'block' && !def.transparent
      opaqueCache.set(sid, v)
    }
    return v
  }
  // nothing opaque between a and b (cells of a and b themselves don't count); walks the cells the line crosses
  function clearLine (a, b, maxDist = 64) {
    const dx = b.x - a.x; const dy = b.y - a.y; const dz = b.z - a.z
    const len = Math.hypot(dx, dy, dz)
    if (len > maxDist) return false
    let x = Math.floor(a.x); let y = Math.floor(a.y); let z = Math.floor(a.z)
    const ex = Math.floor(b.x); const ey = Math.floor(b.y); const ez = Math.floor(b.z)
    const sx = Math.sign(dx); const sy = Math.sign(dy); const sz = Math.sign(dz)
    const tdx = sx ? Math.abs(1 / dx) : Infinity; const tdy = sy ? Math.abs(1 / dy) : Infinity; const tdz = sz ? Math.abs(1 / dz) : Infinity
    let tx = sx ? (sx > 0 ? x + 1 - a.x : a.x - x) * tdx : Infinity
    let ty = sy ? (sy > 0 ? y + 1 - a.y : a.y - y) * tdy : Infinity
    let tz = sz ? (sz > 0 ? z + 1 - a.z : a.z - z) * tdz : Infinity
    for (let i = 0; i < 400; i++) {
      if (tx <= ty && tx <= tz) { if (tx > 1) break; x += sx; tx += tdx } else if (ty <= tz) { if (ty > 1) break; y += sy; ty += tdy } else { if (tz > 1) break; z += sz; tz += tdz }
      if (x === ex && y === ey && z === ez) return true
      if (opaqueAt(x, y, z)) return false
    }
    return true
  }
  const eyes = () => state.me.pos // our position is at eye level
  // we can see block b: one of its faces that isn't covered has a clear line from our eyes
  function canSeeBlock (b, maxDist = 64) {
    if (!state.me.pos) return false
    const e = eyes()
    for (const [fx, fy, fz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
      if (opaqueAt(b.x + fx, b.y + fy, b.z + fz)) continue // that face is covered
      const p = { x: b.x + 0.5 + fx * 0.52, y: b.y + 0.5 + fy * 0.52, z: b.z + 0.5 + fz * 0.52 } // just outside that face
      if ((p.x - e.x) * fx + (p.y - e.y) * fy + (p.z - e.z) * fz > 0) continue // face points away from us
      if (Math.floor(p.x) === Math.floor(e.x) && Math.floor(p.y) === Math.floor(e.y) && Math.floor(p.z) === Math.floor(e.z)) return true
      if (clearLine(e, p, maxDist)) return true
    }
    return false
  }
  // blocks of these names around us that we can actually see, nearest first (world.find knows everything: filter it)
  function findVisible (names, radius, max = 50) {
    const out = []
    for (const b of state.world.find(names, toFeet(state.me.pos), radius)) {
      if (canSeeBlock(b, radius + 2)) out.push(b)
      if (out.length >= max) break
    }
    return out
  }
  // a mob we can see (its feet or head in view), or saw a moment ago; mob.pos is at its feet
  const MOB_MEMORY_MS = 5000
  function canSeeMob (mob, maxDist = 64) {
    if (!state.me.pos || !mob?.pos) return false
    const now = Date.now()
    if (mob.seenCheck && now - mob.seenCheck < 500) return now - (mob.seenAt || 0) < MOB_MEMORY_MS
    mob.seenCheck = now
    const e = eyes()
    if (clearLine(e, { x: mob.pos.x, y: mob.pos.y + 0.3, z: mob.pos.z }, maxDist) || clearLine(e, { x: mob.pos.x, y: mob.pos.y + 1.4, z: mob.pos.z }, maxDist)) mob.seenAt = now
    return now - (mob.seenAt || 0) < MOB_MEMORY_MS
  }
  // bare-hand break time (vanilla: hardness × 1.5, × 5 for blocks that need a tool to drop anything)
  const handBreakSec = info => info.hardness * (info.needsTool ? 5 : 1.5)
  // ---- tools ----
  // A block's data says which tool kind mines it (material "mineable/pickaxe", "leaves;mineable/hoe"...) and, for
  // blocks that drop nothing by hand, which tools do. We dig with the fastest fitting tool we have.
  const TOOL_SPEED = { wooden: 2, stone: 4, copper: 5, iron: 6, diamond: 8, netherite: 9, golden: 12 }
  function bestToolFor (blockName) {
    const def = state.world?.registry?.blocksByName?.[blockName]
    if (!def) return null
    const kinds = String(def.material || '').split(';').map(m => (/^mineable\/(\w+)$/.exec(m) || [])[1]).filter(Boolean)
    const shears = /leaves|wool|cobweb|vine/.test(blockName)
    const reg = state.world.registry
    const harvest = def.harvestTools ? new Set(Object.keys(def.harvestTools).map(id => reg.items[id]?.name).filter(Boolean)) : null
    let best = null
    state.inventory.forEach((it, i) => {
      if (!it) return
      let speed = 0
      const m = /^([a-z]+)_(pickaxe|axe|shovel|hoe|sword)$/.exec(it.name)
      if (m && kinds.includes(m[2])) {
        speed = TOOL_SPEED[m[1]] || 1
        const eff = armorEnchants(it.raw).find(e => e.id === 15)?.lvl || 0 // efficiency: + level² + 1 (vanilla)
        if (eff) speed += eff * eff + 1
      }
      else if (it.name === 'shears' && shears) speed = 5
      if (!speed) return
      const canHarvest = !harvest || harvest.has(it.name)
      const left = toolLeft(it)
      const rank = (canHarvest ? 100 : 0) + speed - (left != null && left <= 0.10 ? 50 : 0) // a nearly broken one last
      if (!best || rank > best.rank) best = { slot: i, it, speed, canHarvest, rank }
    })
    return best
  }
  // seconds to break `info` holding `tool` (vanilla: hardness × 1.5 ÷ speed with a tool that harvests it, × 5 without)
  const breakSec = (info, tool) => (tool ? info.hardness * ((info.needsTool && !tool.canHarvest) ? 5 : 1.5) / tool.speed : handBreakSec(info))
  const digSec = info => breakSec(info, bestToolFor(info.name))
  // which face of block b the bot's eyes look at
  function digFace (b) {
    const e = state.me.pos; const d = { x: e.x - (b.x + 0.5), y: e.y - (b.y + 0.5), z: e.z - (b.z + 0.5) }
    const ax = Math.abs(d.x); const ay = Math.abs(d.y); const az = Math.abs(d.z)
    if (ay >= ax && ay >= az) return d.y > 0 ? 1 : 0
    if (ax >= az) return d.x > 0 ? 5 : 4
    return d.z > 0 ? 3 : 2
  }
  const feetCell = () => { const f = toFeet(state.me.pos); return { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) } }
  const swingArm = () => client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: BigInt(state.me.runtimeId), data: 0, has_swing_source: false, hand: 'main_hand' })
  function selectSlot (slot) {
    const it = state.inventory[slot]
    if (state.selectedSlot === slot || !it) return
    client.queue('mob_equipment', { runtime_entity_id: BigInt(state.me.runtimeId), item: it.raw, slot, selected_slot: slot, window_id: 'inventory' })
    state.selectedSlot = slot
  }

  // break the block at pos with bare hands; done('ok' | 'refused' | reason text)
  function digBlock (pos, done = () => {}, waited = 0) {
    if (!state.me.pos) return done('아직 위치를 몰라요')
    const info = blockInfo(pos.x, pos.y, pos.z)
    if (!info) return done('그 블록 정보를 아직 몰라요')
    if (info.air) return done('비어 있어요')
    if (!info.diggable || !(info.hardness >= 0)) return done(`${info.name} 은(는) 캘 수 없어요`)
    const reach = dist3d(state.me.pos, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
    if (reach > 5.5) return done(`너무 멀어요 (${reach.toFixed(1)}블록)`)
    // the fitting tool in hand first (it may have to come into the hotbar: try again in a moment)
    const tool = bestToolFor(info.name)
    if (tool && !holdWeapon(tool)) {
      if (waited < 5) { setTimeout(() => digBlock(pos, done, waited + 1), 300); return }
    }
    const usable = tool && state.selectedSlot === tool.slot
    const sec = breakSec(info, usable ? tool : null)
    if (usable) {
      log('dig', `${withRo(itemLabel(tool.it.name))} 캐요`)
    }
    state.place = null
    state.dig = { pos: { ...pos }, face: digFace(pos), name: info.name, needTicks: Math.max(1, Math.ceil(sec * 20 * 1.1)), ticks: 0, phase: 'start', done }
    log('dig', `캐기 시작: ${info.name} (${pos.x}, ${pos.y}, ${pos.z}), ${usable ? itemLabel(tool.it.name) : '맨손'} ${sec.toFixed(2)}초`)
  }
  // one tick of digging; returns the block_action list for this player_auth_input (or undefined)
  function digTick (d) {
    const c = { x: d.pos.x + 0.5, y: d.pos.y + 0.5, z: d.pos.z + 0.5 }
    state.me.yaw = yawTo(state.me.pos, c); state.me.pitch = pitchTo(state.me.pos, c); state.faceUntil = Date.now() + 1000
    const act = action => ({ action, position: { ...d.pos }, face: d.face })
    // a block that breaks at once (efficiency pickaxe on netherrack): start, done and stop in the same input
    if (d.phase === 'start' && d.needTicks <= 1) { d.phase = 'wait'; d.startedAt = d.sentAt = Date.now(); swingArm(); return [act('start_break'), act('predict_break'), act('stop_break')] }
    if (d.phase === 'start') { d.phase = 'breaking'; d.startedAt = Date.now(); swingArm(); return [act('start_break')] }
    if (d.phase === 'breaking') {
      d.ticks++
      if (d.ticks % 4 === 0) swingArm()
      if (d.ticks < d.needTicks) return [act('continue_break')]
      d.phase = 'wait'; d.sentAt = Date.now()
      return [act('predict_break'), act('stop_break')]
    }
  }
  // did the server take it? (the world copy changes when the server sends update_block)
  function checkDig () {
    const d = state.dig
    if (!d || d.phase !== 'wait') return
    const now = blockInfo(d.pos.x, d.pos.y, d.pos.z)
    if (now && now.name !== d.name) {
      state.dig = null
      log('dig', `캐기 성공: ${d.name} → ${now.name} (${((Date.now() - d.startedAt) / 1000).toFixed(1)}초)`)
      const f = feetCell()
      if (d.pos.x === f.x && d.pos.z === f.z && d.pos.y === f.y - 1) { // dug out what we stood on: we fall onto what's below
        const g = state.world.groundBelow(f.x + 0.5, d.pos.y, f.z + 0.5, 30)
        if (g && g.name !== 'air') state.me.pos.y = g.y + 1 + EYE_HEIGHT
      }
      d.done('ok')
    } else if (Date.now() - d.sentAt > 3000) {
      state.dig = null
      log('dig', `캐기 실패: 3초 기다려도 ${d.name} 그대로예요`)
      d.done('refused')
    }
  }

  // a block item in the hotbar to build with (plain building blocks first)
  function placeableSlot (only) {
    let best = null
    for (let s = 0; s < 9; s++) {
      const it = state.inventory[s]
      if (!it || !(it.count > 0)) continue
      const n = shortName(it.name); const def = state.world.registry.blocksByName[n]
      if (only) { if (n === only) return { slot: s, name: n, pref: 0 }; continue }
      if (!def || def.boundingBox !== 'block' || /powder|anvil|tnt|bed$|chest|door|leaves|shulker|barrel|furnace|table|_ore$/.test(n)) continue
      // sand/gravel fall, so only when nothing else: fine under our feet (there's a block below)
      const pref = /^(dirt|cobblestone|stone|cobbled_deepslate|netherrack|grass_block|coarse_dirt)$/.test(n) ? 0 : /sand|gravel/.test(n) ? 2 : 1
      if (!best || pref < best.pref) best = { slot: s, name: n, pref }
    }
    return best
  }
  // jump and put a block under our feet (one step of a pillar); done('ok' | 'refused' | reason text)
  function placeUnderFeet (done = () => {}, { block } = {}) {
    if (!state.me.pos) return done('아직 위치를 몰라요')
    const item = placeableSlot(block) || placeableSlot()
    if (!item) return done('단축바에 놓을 블록(흙, 돌 등)이 없어요')
    const c = feetCell()
    if (!blockInfo(c.x, c.y + 2, c.z)?.air) return done('머리 위가 막혀 있어요')
    if (!blockInfo(c.x, c.y - 1, c.z)?.solid) return done('발밑에 받침 블록이 없어요')
    state.dig = null
    state.place = { slot: item.slot, name: item.name, spot: c, click: { x: c.x, y: c.y - 1, z: c.z }, phase: 'start', done, y0: state.me.pos.y }
    log('dig', `발밑에 블록 놓기 시작: ${item.name} (단축바 ${item.slot}) → (${c.x}, ${c.y}, ${c.z})`)
  }
  // put a block into cell `spot` (air or water/lava) by clicking the side of a solid neighbour facing it, standing still
  const FACE_DIRS = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]] // face index → direction
  function placeAt (spot, done = () => {}, { block } = {}) {
    if (!state.me.pos) return done('아직 위치를 몰라요')
    const item = placeableSlot(block)
    if (!item) return done(block ? `단축바에 ${itemLabel(block)}이 없어요` : '단축바에 놓을 블록(흙, 돌 등)이 없어요')
    const e = state.me.pos
    let best = null
    FACE_DIRS.forEach(([dx, dy, dz], face) => { // the support sits at spot - dir, and we click its face pointing at spot
      const sup = { x: spot.x - dx, y: spot.y - dy, z: spot.z - dz }
      const info = blockInfo(sup.x, sup.y, sup.z)
      if (!info?.solid || /water|lava/.test(info.name)) return
      const d = dist3d(e, { x: spot.x + 0.5 - dx * 0.5, y: spot.y + 0.5 - dy * 0.5, z: spot.z + 0.5 - dz * 0.5 })
      if (d <= 4.5 && (!best || d < best.d)) best = { sup, face, d, clickPos: { x: 0.5 + dx * 0.5, y: 0.5 + dy * 0.5, z: 0.5 + dz * 0.5 } }
    })
    if (!best) return done('붙일 블록이 옆에 없거나 너무 멀어요')
    state.dig = null
    state.place = { slot: item.slot, name: item.name, spot: { ...spot }, click: best.sup, face: best.face, clickPos: best.clickPos, still: true, phase: 'start', done }
    log('dig', `블록 놓기 시작: ${item.name} → (${spot.x}, ${spot.y}, ${spot.z}) 자리 (${blockInfo(spot.x, spot.y, spot.z)?.name || '?'})`)
  }
  function sendPlace (p) {
    const it = state.inventory[p.slot]
    if (!it) return
    selectSlot(p.slot); swingArm()
    const tx = { ...useItemData(p.slot, it.raw, true), action_type: 'click_block', block_position: { ...p.click }, face: p.face ?? 1, click_pos: p.clickPos || { x: 0.5, y: 1, z: 0.5 }, block_runtime_id: state.world.runtimeIdAt(p.click.x, p.click.y, p.click.z) ?? 0 }
    p.sentAt = Date.now(); p.phase = 'wait'
    log('dig', `블록 놓기 보냄: (${p.click.x}, ${p.click.y}, ${p.click.z}) ${p.face ?? 1}번 면, 내 위치 ${fmt(toFeet(state.me.pos))}`)
    client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: tx } })
  }
  // one tick of placing; returns the jump input for this player_auth_input: 'start' | 'hold' | undefined
  function placeTick (p) {
    const me = state.me
    if (p.still) { // look at the spot and click once
      const c = { x: p.spot.x + 0.5, y: p.spot.y + 0.5, z: p.spot.z + 0.5 }
      me.yaw = yawTo(me.pos, c); me.pitch = Math.max(-89, Math.min(89, -Math.atan2(c.y - me.pos.y, Math.hypot(c.x - me.pos.x, c.z - me.pos.z)) * 180 / Math.PI))
      state.faceUntil = Date.now() + 1000
      if (p.phase === 'start') sendPlace(p)
      return undefined
    }
    me.pitch = 89; state.faceUntil = Date.now() + 1000
    let jump
    // our own jump arc (vanilla: 0.42 up, gravity 0.08, drag 0.98), holding jump the whole way up
    if (p.phase === 'start') { p.vy = 0.42; p.phase = 'rising'; jump = 'start' } else if (p.phase === 'rising') jump = 'hold'
    if (p.vy != null) {
      me.pos.y += p.vy; p.vy = (p.vy - 0.08) * 0.98
      const placed = !blockInfo(p.spot.x, p.spot.y, p.spot.z)?.air
      const floor = p.y0 + (placed ? 1 : 0)
      if (p.vy < 0 && me.pos.y <= floor) { me.pos.y = floor; p.vy = null }
    }
    // place at the top of the jump (~1.25 up), so the server also has our feet clear of the spot
    if (p.phase === 'rising' && me.pos.y - p.y0 >= 1.05 && p.vy <= 0.05) sendPlace(p)
    return jump
  }
  function checkPlace () {
    const p = state.place
    if (!p) return
    p.startedAt = p.startedAt || Date.now()
    // never got as far as clicking (live: a jump that never got high enough left the bot standing there 6+ minutes)
    if (p.phase !== 'wait' && Date.now() - p.startedAt > 6000) { state.place = null; log('dig', '블록 놓기 실패: 6초 안에 놓지 못했어요'); p.done('timeout'); return }
    if (p.phase !== 'wait') return
    const now = blockInfo(p.spot.x, p.spot.y, p.spot.z)
    if (now && !now.air && !/water|lava/.test(now.name) && p.vy == null) {
      state.place = null
      const it = state.inventory[p.slot]
      // the server often doesn't tell us; when it did (live, placing cobblestone: the whole inventory right after),
      // taking one off again put us one short and the next placement was refused
      if (it && !(state.invAt >= p.sentAt)) state.inventory[p.slot] = it.count > 1 ? { ...it, count: it.count - 1, raw: { ...it.raw, count: it.count - 1 } } : null
      log('dig', `블록 놓기 성공: ${now.name} (${p.spot.x}, ${p.spot.y}, ${p.spot.z}), 내 위치 ${fmt(toFeet(state.me.pos))}`)
      p.done('ok')
    } else if (Date.now() - p.sentAt > 3000) {
      state.place = null
      log('dig', `블록 놓기 실패: 3초 기다려도 (${p.spot.x}, ${p.spot.y}, ${p.spot.z}) 그대로예요`)
      askInventory() // (often the held stack we sent no longer matched the server's: get the real inventory before the next try)
      p.done('refused')
    }
  }
  if (process.env.BOT_TEST) global.__botBlocks = { digBlock, placeUnderFeet, placeAt }

  // ---- getting out of a pit ----
  // "Trapped": the walkable area around us is closed all round (pathfinder.reach). Then, one action at a time:
  //  1. with a block in the hotbar: jump and put it under our feet (pillar up), digging the block over our head
  //     first when it's in the way
  //  2. without one: dig dirt out of the pit wall (it drops and we pick it up) and pillar with that
  //  3. walls that drop nothing (stone): dig a staircase up the wall and climb it
  // Only natural blocks are dug (never next to water/lava, never under a sand/gravel block, never under our
  // feet, never ones taking over 10s by hand). Gives up after 40 dug / 30 placed blocks or 5 minutes, asks for
  // a /tp and doesn't try again at the same spot for 10 minutes.
  // deep pits by hand: stone takes ~8s a block and a step up needs up to 3, so a 30-block climb is ~90 blocks / ~13 min
  const ESCAPE_MAX_DIG = 200
  const ESCAPE_MAX_PLACE = 64
  const ESCAPE_MAX_MS = 30 * 60000
  const ESCAPE_MAX_MOVES = 100
  const TRAP_AREA = 1500 // a walkable area closed all round, up to this many cells, is a pit (bigger: probably fine)
  const NATURAL = /^(\w*leaves\d?|\w+_ore|\w+_log|\w+_stem|soul_sand|gravel|sand|red_sand|dirt|grass_block|coarse_dirt|podzol|rooted_dirt|dirt_with_roots|mud|clay|mycelium|moss_block|stone|andesite|diorite|granite|tuff|calcite|deepslate|cobbled_deepslate|sandstone|red_sandstone|netherrack|soul_soil|dripstone_block|snow_block|(\w+_)?terracotta)$/
  const FALLING = /(^|_)sand$|gravel|concrete_powder|anvil|pointed_dripstone|scaffolding/
  const DIRS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  state.escape = null
  state.escapeFailed = null // { pos, at }: gave up here; don't keep trying (and announcing) at the same spot

  function trappedHere () {
    if (!state.me.pos) return false
    state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
    // in water we swim (up, and out) rather than dig; the walkable-area check doesn't work from under the surface
    const f = toFeet(state.me.pos); const bx = Math.floor(f.x); const bz = Math.floor(f.z)
    if (state.pf.isWater(bx, Math.floor(f.y + 0.05), bz) || state.pf.isWater(bx, Math.floor(state.me.pos.y), bz)) return false
    const f0 = toFeet(state.me.pos)
    const r = state.pf.reach(f0, TRAP_AREA)
    if (!r || r.capped) return false
    if (!r.climb) return true
    // a ladder or vine inside: closed only if a real search (which climbs) also runs out of places to go
    const far = { x: f0.x + 1000, y: f0.y, z: f0.z }
    const s = state.pf.find(f0, far, { maxNodes: TRAP_AREA * 3 })
    return !!s && !s.complete && s.expanded < TRAP_AREA * 3
  }
  // may we dig this block? true, 'air' (nothing to dig) or false
  // 'air' (nothing to dig), true (ok to dig), or why not (a short Korean reason)
  function digVerdict (x, y, z, maxSec = 10, below = false) {
    const info = blockInfo(x, y, z)
    if (!info) return '모름'
    if (info.air) return 'air'
    if (!NATURAL.test(info.name)) return `${info.name}(자연 블록 아님)`
    if (!info.diggable || !(info.hardness >= 0) || digSec(info) > maxSec) return `${info.name}(${bestToolFor(info.name) ? '도구로' : '맨손으로'} ${digSec(info).toFixed(0)}초)`
    if (y < feetCell().y && !below) return `${info.name}(발밑)`
    // getting out is moving, and for moving the map is known: never open a block onto water or lava behind it
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const n = blockInfo(x + dx, y + dy, z + dz)
      if (!n) return `${info.name}(옆 블록 모름)`
      if (/water|lava/.test(n.name)) return `${info.name}(옆에 ${n.name})`
    }
    // sand/gravel on top falls into the hole: fine beside us (we just dig it again), not over our own head
    const above = blockInfo(x, y + 1, z); const f = feetCell()
    if (above && FALLING.test(above.name) && x === f.x && z === f.z) return `${info.name}(위에 ${above.name})`
    return true
  }
  function safeToDig (x, y, z, maxSec) {
    const v = digVerdict(x, y, z, maxSec)
    return v === 'air' || v === true ? v : false
  }
  // why no stair step works from c (for the log)
  function stairWhyNot (c, maxSec) {
    return DIRS4.map(([dx, dz]) => {
      const n = { x: c.x + dx, z: c.z + dz }
      const step = blockInfo(n.x, c.y, n.z)
      const where = `${dx > 0 ? '동' : dx < 0 ? '서' : dz > 0 ? '남' : '북'}`
      if (!step?.solid) return `${where}: 디딜 블록 없음(${step?.name || '모름'})`
      const bad = [{ x: c.x, y: c.y + 2, z: c.z }, { x: n.x, y: c.y + 1, z: n.z }, { x: n.x, y: c.y + 2, z: n.z }]
        .map(p => [p, digVerdict(p.x, p.y, p.z, maxSec)]).filter(([, v]) => v !== true && v !== 'air')
      return `${where}: ${bad.map(([p, v]) => `(${p.x},${p.y},${p.z}) ${v}`).join(', ')}`
    }).join(' / ')
  }
  // a block right next to us (at our feet or head height) that drops itself when dug by hand, to build with:
  // dirt-like ground, sand, gravel, logs. Only these two levels beside us, so the item drops where we pick it up
  // (dug higher or further out, it stays in the wall). Never a block with open air on top: that's the ground at
  // the rim (or a step) we'd walk out on, and digging it widens the pit instead. Beside us before diagonal,
  // lower before higher; we must be able to reach and see it
  const DROPS_ITSELF = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|dirt_with_roots|mud|mycelium|moss_block|sand|red_sand|gravel|soul_sand|soul_soil|\w+_log|\w+_stem)$/
  function wallBlockToCollect (c) {
    let best = null
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 0; dy <= 1; dy++) {
      if (dx === 0 && dz === 0) continue // our own column: over our head is the pillar's job
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      const info = blockInfo(p.x, p.y, p.z)
      if (!info || info.air || !DROPS_ITSELF.test(info.name) || safeToDig(p.x, p.y, p.z) !== true) continue
      if (!blockInfo(p.x, p.y + 1, p.z)?.solid) continue // the top of the ground: what we'd climb out onto
      const reach = dist3d(state.me.pos, { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 })
      if (reach > 4.5 || !canSeeBlock(p)) continue
      const rank = (dx && dz ? 10 : 0) + dy * 2 + reach / 10
      if (!best || rank < best.rank) best = { ...p, name: info.name, reach, rank }
    }
    return best
  }
  // a building block we dug that's lying in the cell right beside us (not picked up from where we stand):
  // step into that cell to pick it up ({ x, y, z } to move to), or null. Each item once
  function dropToFetch (c, e) {
    e.fetched = e.fetched || new Set()
    let best = null
    for (const [id, it] of state.droppedItems) {
      if (e.fetched.has(id) || !DROPS_ITSELF.test(shortName(it.name || ''))) continue
      const p = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.1), z: Math.floor(it.pos.z) }
      if (Math.abs(p.x - c.x) + Math.abs(p.z - c.z) !== 1 || p.y < c.y || p.y > c.y + 1) continue
      const clear = y => { const b = blockInfo(p.x, y, p.z); return b && !b.solid && !/water|lava/.test(b.name) }
      if (!blockInfo(p.x, p.y - 1, p.z)?.solid || !clear(p.y) || !clear(p.y + 1)) continue
      if (p.y > c.y && !blockInfo(c.x, c.y + 2, c.z)?.air) continue // a step up needs room over our head
      if (!best || p.y < best.y) best = { ...p, id }
    }
    if (best) e.fetched.add(best.id)
    return best
  }
  // a sideways step on the same level (dig the 2-high gap next to us, then walk into it), to a column we haven't
  // been in during this escape: { dig } or { go }, or null
  function sideStep (c, e) {
    e.sideSeen = e.sideSeen || new Set([`${c.x},${c.z}`])
    const dirs = [...DIRS4]
    if (e.toward) dirs.sort(([ax, az], [bx, bz]) => dist2d({ x: c.x + ax, z: c.z + az }, e.toward) - dist2d({ x: c.x + bx, z: c.z + bz }, e.toward))
    for (const [dx, dz] of dirs) {
      const n = { x: c.x + dx, z: c.z + dz }
      if (e.sideSeen.has(`${n.x},${n.z}`) || !blockInfo(n.x, c.y - 1, n.z)?.solid) continue // been there / nothing to stand on
      const cells = [{ x: n.x, y: c.y + 1, z: n.z }, { x: n.x, y: c.y, z: n.z }]
      const v = cells.map(p => safeToDig(p.x, p.y, p.z, 40))
      if (v.some(x => x === false)) continue
      const i = v.findIndex(x => x === true)
      return i >= 0 ? { dig: cells[i] } : { go: { x: n.x, y: c.y, z: n.z } }
    }
    // stuck on top of a column with air all round (e.g. our own pillar, the walls dug away): climb down beside it
    // (up to 4 blocks, onto solid ground, no water/lava) and try again from there
    for (const [dx, dz] of dirs) {
      const n = { x: c.x + dx, z: c.z + dz }
      if (e.sideSeen.has(`${n.x},${n.z}`) || blockInfo(n.x, c.y - 1, n.z)?.solid) continue
      const open = y => { const b = blockInfo(n.x, y, n.z); return b && !b.solid && !/water|lava/.test(b.name) }
      if (!open(c.y) || !open(c.y + 1)) continue
      for (let y = c.y - 1; y >= c.y - 4; y--) {
        if (!open(y)) break
        const floor = blockInfo(n.x, y - 1, n.z)
        if (!floor) break
        if (/water|lava/.test(floor.name)) break
        if (floor.solid) return { go: { x: n.x, y, z: n.z }, down: true }
      }
    }
    return null
  }
  function stairStep (c, toward, maxSec) {
    const dirs = [...DIRS4]
    if (toward) dirs.sort(([ax, az], [bx, bz]) => dist2d({ x: c.x + ax, z: c.z + az }, toward) - dist2d({ x: c.x + bx, z: c.z + bz }, toward)) // toward where we were going first
    for (const [dx, dz] of dirs) {
      const n = { x: c.x + dx, z: c.z + dz }
      if (!blockInfo(n.x, c.y, n.z)?.solid) continue // nothing to step up onto that way
      const cells = [{ x: c.x, y: c.y + 2, z: c.z }, { x: n.x, y: c.y + 1, z: n.z }, { x: n.x, y: c.y + 2, z: n.z }]
      const verdicts = cells.map(p => safeToDig(p.x, p.y, p.z, maxSec))
      if (verdicts.some(v => v === false)) continue
      const i = verdicts.findIndex(v => v === true)
      return i >= 0 ? { dig: cells[i] } : { up: { x: n.x, y: c.y + 1, z: n.z } }
    }
    return null
  }

  // walk: the walk that got stuck — carried on when we're out (EscapeJob.exit)
  function startEscape ({ walk = null, toward = null } = {}) {
    const f = toFeet(state.me.pos)
    const e = state.escape = { walk, toward, startedAt: Date.now(), from: { ...f }, dug: 0, placed: 0, fails: 0 }
    // on top of the job whose walk got stuck (it waits, then carries on with the same walk), or on its own
    const top = brain.stack.at(-1)
    brain.start(new EscapeJob(e), { parent: top || null })
    log('move', `구덩이에 갇혔어요 (${fmt(f)}). 빠져나가 볼게요`)
    notify(`구덩이에 갇혔어요 (${fmt(f)}). 블록을 쌓거나 계단을 파서 나가 볼게요`)
    escapeStep()
  }
  // getting out of a pit as a Brain job (docs/statemachine-plan.md, step 5). The steps are still driven by the
  // dig/place/move callbacks (escapeStep) and the BODY table moves us; state.escape is the job's data.
  class EscapeJob extends Job {
    constructor (e) { super('구덩이 탈출'); this.e = e; e.job = this; this.order = 5 }
    tick () { return state.escape === this.e ? 'running' : { result: this.e.result || 'failed', why: this.e.why } }
    exit (result) {
      const e = this.e; const g = e.walk; e.walk = null
      if (result === 'cancelled') { // !stop / a new order
        if (state.escape === e) { log('move', '구덩이 탈출 중지'); state.escape = null; state.dig = null; state.place = null }
        return
      }
      if (!g || state.dead || e.why === '죽음') return
      // out: the same walk again (the job below it, if any, goes on with it) / not out: that walk can't go on
      if (result === 'done') { gotoTarget = g; state.gotoStartedAt = Date.now(); log('move', '하던 이동을 계속해요') } else g.onDone?.('trapped')
    }

    status () { return '구덩이에서 빠져나가는 중' }
  }
  function endEscape (why) {
    const e = state.escape
    if (!e) return
    state.escape = null; state.dig = null; state.place = null
    e.result = why ? 'failed' : 'done'; e.why = why
    const f = toFeet(state.me.pos)
    if (!why) {
      log('move', `구덩이에서 나왔어요 (${fmt(f)}, 캔 블록 ${e.dug}개, 쌓은 블록 ${e.placed}개)`)
      notify(`구덩이에서 나왔어요 (캔 블록 ${e.dug}개, 쌓은 블록 ${e.placed}개)`)
    } else {
      state.escapeFailed = { pos: { ...f }, at: Date.now() }
      log('warn', `구덩이 탈출 실패 (${fmt(f)}): ${why}`)
      say(`구덩이에서 못 나가요 (${fmt(f)}): ${why}. ${PREFIX}tp 로 꺼내 주세요`)
    }
    if (e.job) brain.end(e.job, e.result, why) // (its exit carries on with the walk, or tells it it can't)
  }
  // the nearest water/lava we can see right around us (not in our own feet/head cells), or null
  function liquidNear (c) {
    let best = null
    for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0 && (dy === 0 || dy === 1)) continue
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      const info = blockInfo(p.x, p.y, p.z)
      if (!info || !/water|lava/.test(info.name) || !canSeeBlock(p)) continue
      const d = Math.abs(dx) + Math.abs(dy - 0.5) + Math.abs(dz) - (/lava/.test(info.name) ? 10 : 0) // lava first
      if (!best || d < best.d) best = { ...p, name: info.name, d }
    }
    return best
  }
  function escapeStep () {
    const e = state.escape
    if (!e || state.dead) return
    if (!trappedHere()) return endEscape()
    if (Date.now() - e.startedAt > ESCAPE_MAX_MS) return endEscape(`${ESCAPE_MAX_MS / 60000}분 동안 못 나왔어요`)
    if (e.dug >= ESCAPE_MAX_DIG || e.placed >= ESCAPE_MAX_PLACE) return endEscape(`블록을 ${e.dug}개 캐고 ${e.placed}개 쌓았는데도 못 나왔어요`)
    if (e.fails >= 4) return endEscape(e.lastWhy === 'refused' ? '서버가 캐기나 쌓기를 계속 받아주지 않아요' : `계속 안 돼요 (${e.lastWhy})`)
    if ((e.moves || 0) >= ESCAPE_MAX_MOVES) return endEscape(`계단을 ${ESCAPE_MAX_MOVES}번 올라가려 했는데도 못 나왔어요`)
    const c = feetCell()
    const after = (count, wait = 300) => r => {
      if (state.escape !== e) return
      if (r === 'ok') { e.fails = 0; count() } else { e.fails++; e.lastWhy = r; log('move', `탈출: ${r}`) }
      setTimeout(escapeStep, r === 'ok' ? wait : 1000)
    }
    // digging opened onto water or lava (now in sight): wall it off with a block if we have one; lava and nothing to block it: stop
    const leak = liquidNear(c)
    if (leak) {
      if (placeableSlot() && (e.sealed || 0) < 12) {
        if (!e.sealedSaid) { e.sealedSaid = true; notify(`파다가 ${/lava/.test(leak.name) ? '용암' : '물'}이 나와서 블록으로 막을게요`) }
        log('move', `탈출: ${leak.name} (${leak.x}, ${leak.y}, ${leak.z}) 막기`)
        return placeAt(leak, after(() => { e.sealed = (e.sealed || 0) + 1; e.placed++ }))
      }
      if (/lava/.test(leak.name)) return endEscape('파다 보니 바로 옆에 용암이 있는데 막을 블록이 없어서 멈췄어요')
    }
    // standing on the edge of a block next to our column (the centre is over air): get onto that block properly
    if (!blockInfo(c.x, c.y - 1, c.z)?.solid && !/water/.test(blockInfo(c.x, c.y, c.z)?.name || '')) {
      const sup = supportCell()
      if (sup) return escapeMove({ x: sup.x, y: c.y, z: sup.z })
    }
    const dug = () => e.dug++
    // sand/gravel fell into our head space: dig it out first (it's choking us)
    const headNow = blockInfo(c.x, c.y + 1, c.z)
    if (headNow?.solid && FALLING.test(headNow.name)) return digBlock({ x: c.x, y: c.y + 1, z: c.z }, after(dug, 1000))
    // climbing down our own column (nothing to stand on beside it): don't build it straight back up
    const aloneHere = DIRS4.every(([dx, dz]) => !blockInfo(c.x + dx, c.y - 1, c.z + dz)?.solid)
    if (e.descending && !aloneHere) e.descending = false
    const item = e.descending ? null : placeableSlot()
    // a pillar only gets us out next to a wall we can step off onto: never build a tower in the open (that just
    // strands us up in the air). No wall beside us: first step over to a spot next to one
    const wallAt = (x, z) => DIRS4.some(([dx, dz]) => blockInfo(x + dx, c.y, z + dz)?.solid)
    const wallBeside = wallAt(c.x, c.z)
    if (item && !wallBeside) {
      for (const [dx, dz] of DIRS4) {
        const n = { x: c.x + dx, y: c.y, z: c.z + dz }
        const open = y => { const b = blockInfo(n.x, y, n.z); return b && !b.solid && !/water|lava/.test(b.name) }
        if (blockInfo(n.x, c.y - 1, n.z)?.solid && open(c.y) && open(c.y + 1) && wallAt(n.x, n.z) && !(e.wallSteps || new Set()).has(`${n.x},${n.z}`)) {
          e.wallSteps = e.wallSteps || new Set(); e.wallSteps.add(`${n.x},${n.z}`)
          log('move', `탈출: 벽 옆으로 가서 쌓을게요 (${n.x}, ${n.y}, ${n.z})`)
          return escapeMove(n)
        }
      }
    }
    if (item && wallBeside) { // 1. pillar straight up: dig what's over our head, jump and put a block under us
      const head = { x: c.x, y: c.y + 2, z: c.z }
      const v = safeToDig(head.x, head.y, head.z, e.hard ? 40 : 10)
      if (v === 'air') return placeUnderFeet(after(() => e.placed++))
      if (v === true) return digBlock(head, after(dug))
    }
    if (!item) { // 2. no blocks: pick up ones we dug that landed beside us, else dig ones that drop themselves (dirt, sand, gravel, logs)
      const fetch = dropToFetch(c, e)
      if (fetch) { log('move', `탈출: 떨어진 블록을 주우러 가요 (${fetch.x}, ${fetch.y}, ${fetch.z})`); return escapeMove({ x: fetch.x, y: fetch.y, z: fetch.z }) }
      const w = wallBlockToCollect(c)
      if (w) { log('move', `탈출: 쌓을 블록을 모아요 (${w.name} ${w.x}, ${w.y}, ${w.z})`); return digBlock(w, after(dug, 1500)) }
    }
    let s = stairStep(c, e.toward) // 3. staircase
    if (!s && !e.hard) { // 4. nothing else works: also dig the slow ones (ores, deepslate… up to 40s each by hand)
      e.hard = true
      log('move', `탈출: 다른 방법이 없어서 오래 걸리는 블록도 캘게요 (계단 못 만드는 이유: ${stairWhyNot(c)})`)
      if (item && wallBeside) return setTimeout(escapeStep, 100) // the pillar may work now
      s = stairStep(c, e.toward, 40)
    } else if (!s) s = stairStep(c, e.toward, 40)
    if (!s) { // 5. no way up from this column (e.g. sand/gravel over our head): tunnel sideways a block and try from there
      const side = sideStep(c, e)
      if (side?.dig) return digBlock(side.dig, after(dug, FALLING.test(blockInfo(side.dig.x, side.dig.y + 1, side.dig.z)?.name || '') ? 1500 : 300))
      if (side?.go) {
        e.sideSeen.add(`${side.go.x},${side.go.z}`)
        if (side.down) log('move', `탈출: 사방이 비어서 옆으로 내려가서 다시 해 볼게요 (${side.go.x}, ${side.go.y}, ${side.go.z})`)
        return escapeMove(side.go)
      }
    }
    // 6. nothing beside us to stand on, nothing to dig or build with (on top of a tall column, e.g. our own pillar
    // with the walls dug away): dig down through the block we stand on (we drop a block onto the one below and
    // pick up what we dug), so we get back down to where there are walls again
    if (!s) {
      const under = { x: c.x, y: c.y - 1, z: c.z }
      const floor2 = blockInfo(c.x, c.y - 2, c.z)
      const alone = DIRS4.every(([dx, dz]) => !blockInfo(c.x + dx, c.y - 1, c.z + dz)?.solid) // a column on its own, not a pit floor
      if (alone && (e.downs || 0) < 40 && floor2?.solid && !/water|lava/.test(floor2.name) && digVerdict(under.x, under.y, under.z, 40, true) === true) {
        e.downs = (e.downs || 0) + 1; e.descending = true
        log('move', `탈출: 디딜 곳이 없어서 발밑을 파고 한 칸 내려가요 (${under.x}, ${under.y}, ${under.z})`)
        return digBlock(under, after(() => { dug(); state.me.pos = { ...state.me.pos, y: under.y + EYE_HEIGHT } }, 800)) // we drop onto the block below
      }
    }
    // sand/gravel above it will drop into the hole: give it time to land before we look again
    if (s?.dig) return digBlock(s.dig, after(dug, FALLING.test(blockInfo(s.dig.x, s.dig.y + 1, s.dig.z)?.name || '') ? 1500 : 300))
    if (s?.up) return escapeMove(s.up)
    log('move', `탈출 계단을 못 만드는 이유 (${c.x},${c.y},${c.z}): ${stairWhyNot(c, e.hard ? 40 : 10)}`)
    endEscape('캘 수 있는 블록도, 쌓을 블록도 없어요')
  }
  // the block next to our column that we're actually standing on (our 0.6-wide body can rest on its edge)
  function supportCell () {
    const f = toFeet(state.me.pos); const y = Math.floor(f.y + 0.05)
    const out = []
    for (const x of new Set([Math.floor(f.x - 0.3), Math.floor(f.x + 0.3)])) {
      for (const z of new Set([Math.floor(f.z - 0.3), Math.floor(f.z + 0.3)])) {
        if (blockInfo(x, y - 1, z)?.solid && blockInfo(x, y, z)?.air && blockInfo(x, y + 1, z)?.air) out.push({ x, z, d: dist2d(f, { x: x + 0.5, z: z + 0.5 }) })
      }
    }
    return out.sort((a, b) => a.d - b.d)[0] || null
  }
  // move ourselves exactly onto the middle of cell `to` (feet at to.y), jumping up a step if it's higher.
  // (walking with goto would stop as soon as we're within a block of it — often still at the bottom of the step)
  function escapeMove (to) {
    const e = state.escape
    e.moves = (e.moves || 0) + 1
    e.move = { to, since: Date.now(), vy: null }
    log('move', `탈출: (${to.x}, ${to.y}, ${to.z}) 로 올라서요`)
  }
  // returns true when we're walking forward this tick (the caller sends the forward input: the server moves us
  // by our inputs, the position we send alone isn't enough)
  function escapeMoveTick (e, inputs) {
    const mv = e.move; const me = state.me
    const c = { x: mv.to.x + 0.5, z: mv.to.z + 0.5 }
    let feetY = me.pos.y - EYE_HEIGHT
    if (mv.y0 == null) mv.y0 = feetY
    if (mv.to.y > feetY + 0.05 && mv.vy == null) { mv.vy = 0.42; inputs.push('start_jumping') }
    if (mv.vy != null) { // our jump arc, capped at the step's top; back down where we started if we didn't make it
      inputs.push('jump_down', 'jumping', 'want_up')
      me.pos.y = Math.min(mv.to.y + EYE_HEIGHT, me.pos.y + mv.vy); mv.vy = (mv.vy - 0.08) * 0.98
      feetY = me.pos.y - EYE_HEIGHT
      if (feetY >= mv.to.y - 0.001) mv.vy = null
      else if (mv.vy < 0 && feetY <= mv.y0) { me.pos.y = mv.y0 + EYE_HEIGHT; feetY = mv.y0; mv.vy = null }
    }
    const d = dist2d(me.pos, c)
    me.yaw = yawTo(me.pos, c); me.pitch = 0; state.faceUntil = Date.now() + 1000
    let walking = false
    if (d > 0.08) { // push toward it the whole time (the server stops us at the step's face until we're up)
      walking = true
      if (feetY >= mv.to.y - 0.4) {
        const step = Math.min(0.2, d)
        me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
      }
    }
    if (mv.to.y < feetY - 0.001 && dist2d(me.pos, c) < 0.5) { // stepping down: fall once we're over the cell
      me.pos.y = Math.max(mv.to.y, feetY - 0.5) + EYE_HEIGHT; feetY = me.pos.y - EYE_HEIGHT
    }
    if (dist2d(me.pos, c) <= 0.08 && Math.abs(feetY - mv.to.y) < 0.01) {
      e.move = null
      setTimeout(escapeStep, 400) // the server corrects us within that time if it didn't go through
    } else if (Date.now() - mv.since > 4000) {
      e.move = null; e.fails++; e.lastWhy = `(${mv.to.x}, ${mv.to.y}, ${mv.to.z}) 로 못 올라갔어요`
      log('move', `탈출: ${e.lastWhy}`)
      setTimeout(escapeStep, 1000)
    }
    return walking
  }
  // a walk can't go on: if we're shut in a pit, get out first, then carry on with the same walk
  function escapeThenResume () {
    const g = gotoTarget
    if (!g || state.escape || (g.escapes || 0) >= 2 || !state.me.pos || data.settings.move.escape === false) return false
    // the road digs its own stairs, also while it's paused (live: the pit escape pillared three bots up to the nether
    // roof, and later, with the road paused for a moment, dug one from y15 up to y51)
    if (state.road || (data.road && data.road.worldKey === shared.worldKey && !data.road.finishedAt)) return false
    const ef = state.escapeFailed
    if (ef && Date.now() - ef.at < 10 * 60000 && dist3d(ef.pos, toFeet(state.me.pos)) < 3) return false
    if (!trappedHere()) return false
    g.escapes = (g.escapes || 0) + 1
    gotoTarget = null; state.nav = null; state.stuckWatch = null
    startEscape({ walk: g, toward: { x: g.x, z: g.z } })
    return true
  }
  if (process.env.BOT_TEST) global.__botBlocks.trappedHere = trappedHere

  // ---- portals: going between the overworld and the nether ----
  // Live (bot_test, 2026-12-05): standing in a nether portal for ~4s gets change_dimension; checkDimChange then
  // acks it. The pathfinder never walks into portal blocks, so we walk to the cell in front of one and step in
  // by hand (state.stepIn), wait there, and step out on the other side so we don't go straight back.
  state.portalTrip = null // { want, entry, cell, phase: 'walk' | 'in' | 'out', since, tries, done }
  state.stepIn = null // { to: {x, y, z}, since, done }: walk ourselves onto the middle of one cell next to us
  const otherDim = d => (d === 'nether' ? 'overworld' : 'nether')
  // portal cells we could step into (the bottom ones: something else below) with a cell in front to stand on
  function portalEntries (radius = 48, around = toFeet(state.me.pos)) {
    const pf = state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
    const out = []
    for (const b of state.world.find(['portal'], around, radius, 400)) {
      if (shortName(state.world.blockAt(b.x, b.y - 1, b.z)?.name || '') === 'portal') continue
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const F = pf.floorAt(b.x + dx, b.y, b.z + dz)
        if (F == null || Math.abs(F - b.y) > 0.6) continue
        out.push({ cell: { x: b.x, y: b.y, z: b.z }, entry: { x: b.x + dx, y: b.y, z: b.z + dz }, d: dist3d(around, { x: b.x + 0.5, y: b.y, z: b.z + 0.5 }) })
      }
    }
    return out.sort((a, b) => a.d - b.d)
  }
  // a job's end for a callback outside the Brain's stack (a command's reply, the road running alongside):
  // done('ok' | why); not when it was cancelled (!stop / a new order says so itself)
  const doneOnEnd = done => done ? ({ result, why }) => { if (result !== 'cancelled') done(result === 'done' ? 'ok' : why || '실패했어요') } : null
  // go to dimension `want` through the nearest portal (within 48 blocks). On top of `parent` (which hears how it
  // went in resume()), or with done('ok' | why) when it ends. Returns the outcome when there's nothing to do or it
  // can't start ('ok' / why, also passed to done), else null (started)
  function startPortalTrip (want, done = null, { task = false, parent = null } = {}) {
    const now = r => { if (done) done(r); return r }
    if (!state.me.pos) return now('아직 위치를 몰라요')
    if (state.world.dimension === want && !state.dimChange) return now('ok')
    if (!task) cancelTasks()
    const list = portalEntries()
    if (!list.length) return now('근처(48블록)에 들어갈 수 있는 지옥문이 없어요')
    const t = state.portalTrip = { want, ...list[0], phase: 'walk', since: Date.now(), startedAt: Date.now(), tries: 0 }
    log('move', `지옥문으로 가요: (${list[0].cell.x}, ${list[0].cell.y}, ${list[0].cell.z}) → ${DIM_KO[want]}`)
    brain.start(new PortalJob(t), { parent: parent && brain.isRunning(parent) ? parent : null, onEnd: doneOnEnd(done) }) // (on top of the job that wants it)
    t.job.ph.start() // walk now (as before), not on the Brain's next tick
    return null
  }
  // the portal trip as a Brain job (docs/statemachine-plan.md, step 5): walk (to the cell in front) → in (step into
  // the portal, wait to be sent; 12s without → walk again, 3 times) → out (arrived: step out of the portal there).
  // Moving on comes from events: arriving in front (goto's onDone) → in; changing dimension → out; stepped out → done.
  class PortalJob extends Job {
    constructor (t) {
      super('지옥문 이동', { everyTicks: 10, offset: 6 }) // (the old portalTick's cadence)
      this.t = t; t.job = this
      this.order = 2
      this.ph = new Phases({
        walk: { enter: () => portalWalk(t) },
        in: {
          enter: () => {
            t.phase = 'in'; t.since = Date.now()
            state.stepIn = { to: { ...t.cell }, since: Date.now() }
            log('move', `지옥문 안으로 들어가요 (${t.cell.x}, ${t.cell.y}, ${t.cell.z})`)
          },
          tick: () => {
            if (Date.now() - t.since <= 12000) return
            t.tries++
            if (t.tries >= 3) return endPortalTrip('지옥문 안에 서 있어도 넘어가지지 않아요')
            log('move', `지옥문에서 12초 기다려도 안 넘어가서 다시 들어가요 (${t.tries}번째)`)
            state.stepIn = null
            return 'walk'
          }
        },
        out: { enter: () => { t.phase = 'out' } }
      }, 'walk', { log: msg => log('brain', `지옥문 이동 단계: ${msg}`) })
    }

    tick () {
      const t = this.t
      if (state.portalTrip !== t) return t.result || 'done'
      if (state.dimChange) return 'running'
      this.ph.tick()
      return state.portalTrip === t ? 'running' : t.result
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || state.portalTrip !== this.t) return
      log('info', '지옥문 이동 중지'); state.portalTrip = null; state.stepIn = null
    }

    status () { return `지옥문으로 ${this.t.want === 'nether' ? '지옥에' : '지상으로'} 가는 중` }
  }
  function portalWalk (t) {
    t.phase = 'walk'
    startGoto({ x: t.entry.x + 0.5, y: t.entry.y, z: t.entry.z + 0.5 }, {
      silent: true,
      task: true,
      yTol: 1,
      onDone: r => {
        if (state.portalTrip !== t) return
        if (r !== 'arrived') return endPortalTrip(`지옥문 앞까지 못 갔어요 (${r})`)
        t.job.ph.go('in')
      }
    })
  }
  function endPortalTrip (result) {
    const t = state.portalTrip
    if (!t) return
    state.portalTrip = null; state.stepIn = null
    t.result = result === 'ok' ? 'done' : 'failed'
    log('move', `지옥문 이동 ${result === 'ok' ? '성공' : '실패: ' + result}`)
    brain.end(t.job, t.result, result === 'ok' ? undefined : result) // (whoever wanted it hears it: resume / onEnd)
  }
  // arrived in another dimension (portal or respawn). Standing in a portal there (always after a portal trip;
  // also after reconnecting where we left off in one): step out of it, or it sends us back
  function onDimensionArrived (c) {
    const t = state.portalTrip && c.at >= state.portalTrip.startedAt ? state.portalTrip : null
    if (t && c.dim !== t.want) return endPortalTrip(`엉뚱한 곳(${DIM_KO[c.dim] || c.dim})에 왔어요`)
    if (t) { t.job.ph.go('out'); if (c.from) notePortal(c.from, t.cell) }
    setTimeout(() => {
      if (t && state.portalTrip !== t) return
      const finish = () => { if (t && state.portalTrip === t) endPortalTrip('ok') }
      const f = toFeet(state.me.pos)
      const here = { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) }
      const inPortal = [0, 1].some(dy => shortName(state.world.blockAt(here.x, here.y + dy, here.z)?.name || '') === 'portal')
      if (!inPortal) return finish()
      notePortal(state.world.dimension, here)
      const pf = state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
      let best = null
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          for (const dy of [0, -1, 1]) {
            const x = here.x + dx; const y = here.y + dy; const z = here.z + dz
            if ([0, 1].some(h => shortName(state.world.blockAt(x, y + h, z)?.name || '') === 'portal')) continue
            const F = pf.floorAt(x, y, z)
            if (F == null) continue
            const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy) * 2
            if (!best || d < best.d) best = { x, y, z, d }
          }
        }
      }
      if (!best) return finish() // nowhere to step: stay (the portal won't send us back until we leave it)
      log('move', `지옥문에서 나와요 → (${best.x}, ${best.y}, ${best.z})`)
      walkOnto(best, finish)
    }, 1000)
  }
  // walk onto the middle of cell `to` exactly (goto stops within a block): goto when it's further, then step
  function walkOnto (to, done = () => {}, { quick = false } = {}) {
    const step = () => { state.stepIn = { to: { ...to }, since: Date.now(), done, quick } }
    if (dist2d(state.me.pos, { x: to.x + 0.5, z: to.z + 0.5 }) <= 1.5) return step()
    startGoto({ x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, { silent: true, task: true, yTol: 1, onDone: r => { if (r === 'arrived') step(); else done(r) } })
  }
  // one tick of stepping onto the middle of cell `to` (pushing forward the whole time, like escapeMoveTick)
  function stepInTick (inputs) {
    const st = state.stepIn; const me = state.me
    const c = { x: st.to.x + 0.5, z: st.to.z + 0.5 }
    let feetY = me.pos.y - EYE_HEIGHT
    if (st.y0 == null) st.y0 = feetY
    // a step up: our own jump arc, capped at the step's top (as in escapeMoveTick)
    if (st.to.y > feetY + 0.05 && st.vy == null && !st.jumped) { st.vy = 0.42; st.jumped = true; inputs.push('start_jumping') }
    if (st.vy != null) {
      inputs.push('jump_down', 'jumping', 'want_up')
      me.pos.y = Math.min(st.to.y + EYE_HEIGHT, me.pos.y + st.vy); st.vy = (st.vy - 0.08) * 0.98
      feetY = me.pos.y - EYE_HEIGHT
      if (feetY >= st.to.y - 0.001) st.vy = null
      else if (st.vy < 0 && feetY <= st.y0) { me.pos.y = st.y0 + EYE_HEIGHT; st.vy = null; st.jumped = false }
    }
    const d = dist2d(me.pos, c)
    me.yaw = yawTo(me.pos, c); me.pitch = 0; state.faceUntil = Date.now() + 1000
    if (st.to.y < feetY - 0.001 && d < 0.5) { me.pos.y = Math.max(st.to.y, feetY - 0.5) + EYE_HEIGHT } // stepping down
    if (d <= 0.1 && Math.abs(me.pos.y - EYE_HEIGHT - st.to.y) < 0.6) {
      if (st.done) { state.stepIn = null; setTimeout(() => st.done('arrived'), st.quick ? 30 : 300) }
      return false
    }
    if (st.done && Date.now() - st.since > 5000) { state.stepIn = null; st.done('stuck'); return false }
    if (d <= 0.1) return false
    if (feetY < st.to.y - 0.4) return true // still below the step: keep pushing, the jump lifts us
    // going somewhere (trail, our own way): sprint like the normal walk does (asked for: it walked the whole way)
    const run = st.quick && data.settings.move.sprint !== false && (state.me.hunger == null || state.me.hunger > 6) && st.vy == null
    if (run) { if (!state.sprinting) inputs.push('start_sprinting'); inputs.push('sprint_down', 'sprinting'); state.sprinting = true }
    const step = Math.min(run ? 0.28 : 0.2, d)
    me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
    return true
  }
  // standing still while the server loads us into another dimension
  function sendStillInput () {
    const me = state.me
    client.queue('player_auth_input', {
      pitch: me.pitch, yaw: me.yaw, position: me.pos, move_vector: { x: 0, z: 0 }, head_yaw: me.yaw, input_data: [], input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: me.pitch, z: me.yaw }, tick: state.tick, delta: { x: 0, y: 0, z: 0 }, transaction: undefined, item_stack_request: undefined, block_action: undefined, vehicle_rotation: undefined, predicted_vehicle: undefined, analogue_move_vector: { x: 0, z: 0 }, camera_orientation: { x: 0, y: 0, z: 1 }, raw_move_vector: { x: 0, z: 0 }
    })
  }

  // ---- nether road (!road): a straight 5 wide × 4 high corridor in the nether, walled with cobblestone ----
  // data.road (saved): { worldKey, axis: 'x'|'z', dir: ±1, sx, sz (start), lat (the other coordinate), y (floor we
  // walk on), len (slices), done (slices finished), chests: [names], active, stats }. Slice s is the 7×6 cross-section
  // at sx/sz + s·dir: laterals -3..3, heights y-1..y+4. The middle 5×4 is dug out; the ring around it (floor y-1,
  // ceiling y+4, walls ±3, corners too) ends up all cobblestone. We stand in the finished slice s-1 (middle, feet at
  // y) and work on slice s, one action at a time, in this order of priority:
  //   1. lava in or around the slice: fill it with cobblestone (cells next to our open space first, sources too)
  //   2. ancient debris we can see from the opening: dig it (diamond pickaxe), tell, pick up what drops
  //   3. dig everything in the 7×6 (top to bottom; gravel that falls in is dug again), the ring's cobblestone stays
  //   4. floor ring, then walls (bottom up), then ceiling: cobblestone
  //   5. step forward onto the new slice
  // Before each slice: enough cobblestone, a pickaxe that mines ancient debris and food, else fetch them from the
  // road's chests (through the portal if they're in the overworld); missing everywhere: ask every 15 minutes.
  // Fights only what comes within reach (state.road counts as "on the move"), drops nether junk behind it.
  state.road = null // runtime: { busy, why, waitUntil, supply, fails, ... }
  const ROAD_MIN_COBBLE = 30 // one slice's ring is 22, plus some for lava
  const ROAD_JUNK = /^(netherrack|soul_sand|soul_soil|basalt|smooth_basalt|polished_basalt|blackstone|gilded_blackstone|gravel|flint|magma|magma_block|quartz|nether_quartz_ore|quartz_ore|gold_nugget|glowstone|glowstone_dust|nether_gold_ore|crimson_\w+|warped_\w+|nether_wart_block|warped_wart_block|shroomlight|weeping_vines|twisting_vines|nether_sprouts|crimson_roots|warped_roots|bone_block)$/
  const AIRISH = /^(air|cave_air|void_air)$/
  // blocks that hurt us standing on them: never stood on, replaced when there's no way round (asked for)
  const HURT_FLOOR = /^(magma|campfire|soul_campfire|cactus|pointed_dripstone|sweet_berry_bush|wither_rose)$/
  const hurtFloor = c => HURT_FLOOR.test(nameAt(c) || '')
  const isLavaName = n => /^(flowing_)?lava$/.test(n || '')
  const isLiquidName = n => /^(flowing_)?(lava|water)$/.test(n || '')
  const isLavaSource = c => { const sid = state.world.stateIdAt(c.x, c.y, c.z); return sid != null && state.world.registry.blockStates[sid]?.states?.liquid_depth?.value === 0 }
  const invCount = test => state.inventory.reduce((n, it) => n + (it && test(it.name) ? it.count : 0), 0)
  const cobbleCount = () => invCount(n => n === 'cobblestone')
  const debrisPick = () => { const t = bestToolFor('ancient_debris'); return t && t.canHarvest ? t : null }
  // a diamond/netherite pickaxe with more than 10% left: below that the road swaps it for a fresh one at the
  // supply chest (the worn one goes into the chest) before the 5% stop rule would end the work
  const WORN_SWAP = 0.10
  const goodPick = () => state.inventory.some(it => it && /^(diamond|netherite)_pickaxe$/.test(it.name) && !(toolLeft(it) <= WORN_SWAP))
  const swordWorn = () => { const w = bestWeapon(); return !!w && toolLeft(w.it) <= WORN_SWAP }
  const roadHere = () => data.road && data.road.worldKey === shared.worldKey
  // world cell of slice s, lateral l, height h
  const roadCell = (D, s, l, h) => (D.axis === 'x' ? { x: D.sx + s * D.dir, y: h, z: D.lat + l } : { x: D.lat + l, y: h, z: D.sz + s * D.dir })
  // where we stand to work on slice s: the middle of slice s-1 — on its floor (feet at y) once that's there, else on
  // the ground of the dug-out 7×6 one lower (feet at y-1) while we're still only digging
  const roadStand = (D, s) => { const c = roadCell(D, s - 1, 0, D.y); return s - 1 < D.done || blockInfo(c.x, D.y - 1, c.z)?.solid ? c : { ...c, y: D.y - 1 } } // (walkway placed over bad ground: on it)
  // two passes (asked for): first the whole 7×6 dug out to the end (D.dug), then back to the start and the
  // cobblestone ring put in slice by slice (D.done). Where the dug-out ground under the middle is missing we put a
  // cobblestone at floor height (y-1) on the way — one up, so it already is the road's floor later
  const roadPhase = D => ((D.dug ?? D.done) < D.len ? 'dig' : 'line')
  const LAT_ORDER = [0, -1, 1, -2, 2, -3, 3]
  function sliceParts (D, s) {
    const y = D.y; const out = { interior: [], floor: [], walls: [], ceiling: [] }
    for (let h = y + 3; h >= y; h--) for (const l of LAT_ORDER.slice(0, 5)) out.interior.push(roadCell(D, s, l, h))
    for (const l of LAT_ORDER) out.floor.push(roadCell(D, s, l, y - 1))
    for (let h = y; h <= y + 3; h++) for (const l of [-3, 3]) out.walls.push(roadCell(D, s, l, h))
    for (const l of LAT_ORDER) out.ceiling.push(roadCell(D, s, l, y + 4))
    return out
  }
  const nameAt = c => blockInfo(c.x, c.y, c.z)?.name
  const reach = c => dist3d(state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 })
  // a cell a block could be put into from here: some solid (non-liquid) neighbour face within 4.5 of our eyes
  function placeable (c) {
    for (const [dx, dy, dz] of FACE_DIRS) {
      const info = blockInfo(c.x - dx, c.y - dy, c.z - dz)
      if (!info?.solid || isLiquidName(info.name)) continue
      if (dist3d(state.me.pos, { x: c.x + 0.5 - dx * 0.5, y: c.y + 0.5 - dy * 0.5, z: c.z + 0.5 - dz * 0.5 }) <= 4.5) return true
    }
    return false
  }
  // lava that could flow into our open space: lava in slices s-1..s's 7×6, or right next to an open (not solid)
  // cell of it (slice s+1's lava touching slice s's front too). From those we follow the connected lava a few
  // cells back to find its source and fill that first when we can reach it, then the rest, nearest first.
  // (Live: sealing every lava cell in a 9×8 box had it trying to fill whole lava lakes beside the road.)
  function lavaToSeal (D, s) {
    const R = state.road
    const now = Date.now()
    const skip = k => R?.sealSkip?.get(k) > now
    const inRegion = c => { for (let ds = -1; ds <= 0; ds++) for (let l = -3; l <= 3; l++) for (let h = D.y - 1; h <= D.y + 4; h++) { const r = roadCell(D, s + ds, l, h); if (r.x === c.x && r.y === c.y && r.z === c.z) return true } return false }
    const open = c => { const n = nameAt(c); return n != null && (AIRISH.test(n) || isLiquidName(n) || !blockInfo(c.x, c.y, c.z)?.solid) }
    const touching = []
    for (let ds = -1; ds <= 1; ds++) {
      for (let l = -4; l <= 4; l++) {
        for (let h = D.y - 2; h <= D.y + 5; h++) {
          const c = roadCell(D, s + ds, l, h)
          if (!isLavaName(nameAt(c))) continue
          if (inRegion(c) || FACE_DIRS.some(([dx, dy, dz]) => { const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; return inRegion(n) && open(n) })) touching.push(c)
        }
      }
    }
    if (!touching.length) return null
    // the lava they're fed from: walk the connected lava cells (up to 6 steps) looking for sources we can fill
    const queue = touching.map(c => ({ c, d: 0 })); const visited = new Set(touching.map(c => `${c.x},${c.y},${c.z}`))
    const sources = []
    while (queue.length) {
      const { c, d } = queue.shift()
      if (isLavaSource(c) && placeable(c) && !skip(`${c.x},${c.y},${c.z}`)) sources.push(c)
      if (d >= 6) continue
      for (const [dx, dy, dz] of FACE_DIRS) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const k = `${n.x},${n.y},${n.z}`
        if (visited.has(k) || !isLavaName(nameAt(n))) continue
        visited.add(k); queue.push({ c: n, d: d + 1 })
      }
    }
    const byDist = list => list.sort((a, b) => reach(a) - reach(b))
    const src = byDist(sources)[0]
    if (src) return { ...src, src: true }
    const fill = byDist(touching.filter(c => placeable(c) && !skip(`${c.x},${c.y},${c.z}`)))[0]
    return fill ? { ...fill, src: isLavaSource(fill) } : null
  }
  // ancient debris we can actually see (not through blocks), around slice s and the one ahead
  // ancient debris we can actually see (not through blocks) around the dug-out part near us: 12 slices back to 1
  // ahead, 2 past the walls, from below the floor to above the ceiling. Out of reach: a cell in the dug-out tunnel
  // to stand in where we reach it (asked for: always dig it — one high up on the wall was passed by, 5.7 away)
  function debrisInSight (D, s) {
    const lo = Math.max(0, s - 12)
    for (let ds = lo - s; ds <= 1; ds++) {
      for (let l = -5; l <= 5; l++) {
        for (let h = D.y - 3; h <= D.y + 6; h++) {
          const c = roadCell(D, s + ds, l, h)
          if (nameAt(c) !== 'ancient_debris' || !canSeeBlock(c, 12)) continue
          if (reach(c) <= 5.3) return c
          // somewhere in the dug-out part to reach it from
          let best = null
          for (let ps = Math.max(-1, s + ds - 2); ps <= Math.min(s - 1, s + ds + 2); ps++) {
            for (let pl = -3; pl <= 3; pl++) {
              for (const fy of [D.y - 1, D.y]) {
                const st = roadCell(D, ps, pl, fy)
                if (!standable(st)) continue
                const d = dist3d({ x: st.x + 0.5, y: st.y + EYE_HEIGHT, z: st.z + 0.5 }, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 })
                if (d <= 4.8 && (!best || d < best.d)) best = { ...st, d }
              }
            }
          }
          if (best) return { ...c, standAt: best }
        }
      }
    }
    return null
  }
  // what still has to be done for slice s (null = finished)
  // (onlyRepair: past the end, just the last slices' check before reporting)
  function roadNext (D, s, onlyRepair = false) {
    const digging = !onlyRepair && roadPhase(D) === 'dig'
    const lava = lavaToSeal(D, s)
    if (lava) return { type: 'seal', cell: lava }
    const debris = !onlyRepair && debrisInSight(D, s)
    if (debris) return { type: 'debris', cell: debris }
    // the last two finished slices: a cobblestone the server took back (live: now and then a placed block
    // turned back into air a moment later) is put in again
    const f = toFeet(state.me.pos); const under = { x: Math.floor(f.x), y: Math.floor(f.y + 0.05) - 1, z: Math.floor(f.z) }
    for (let ps = Math.max(0, (digging ? D.done : s) - 2); ps < (digging ? D.done : s); ps++) {
      const Q = sliceParts(D, ps)
      for (const c of [...Q.floor, ...Q.walls, ...Q.ceiling]) {
        if (c.x === under.x && c.y === under.y && c.z === under.z) continue
        const n = nameAt(c)
        if (n != null && (AIRISH.test(n) || isLiquidName(n)) && placeable(c)) return { type: 'place', cell: c, repair: true }
      }
    }
    if (onlyRepair) return null
    const P = sliceParts(D, s)
    // gravel / sand that fell into the last slices we dug (from above them): everything in the 7×6 goes, whatever
    // fell in (asked for) — only our cobblestone floor stays
    for (let ps = Math.max(0, s - 3); ps < s; ps++) {
      if (!digging && ps < D.done) continue // (lined slices are checked by the repair above)
      for (let l = -3; l <= 3; l++) {
        for (let h = D.y + 4; h >= D.y - 1; h--) {
          const c = roadCell(D, ps, l, h); const n = nameAt(c)
          if (n && !AIRISH.test(n) && !isLiquidName(n) && n !== 'cobblestone' && reach(c) <= 5.3) return { type: 'dig', cell: c }
        }
      }
    }
    if (digging) { // first pass: sweep from one side to the other, each column top to bottom (gravel falls into
      // what's still to be dug), every other slice the other way round — no turning back and forth (asked for: faster)
      const ls = s % 2 ? [3, 2, 1, 0, -1, -2, -3] : [-3, -2, -1, 0, 1, 2, 3]
      for (const l of ls) {
        for (let h = D.y + 4; h >= D.y - 1; h--) {
          const c = roadCell(D, s, l, h); const n = nameAt(c)
          if (n == null) return { type: 'unknown', cell: c }
          const ring = Math.abs(l) === 3 || h === D.y - 1 || h === D.y + 4
          if (!AIRISH.test(n) && !isLiquidName(n) && !(ring && n === 'cobblestone')) return { type: 'dig', cell: c }
        }
      }
    }
    for (const c of P.interior) { const n = nameAt(c); if (n == null) return { type: 'unknown', cell: c }; if (!AIRISH.test(n) && !isLiquidName(n)) return { type: 'dig', cell: c } }
    for (const c of [...P.ceiling, ...P.walls, ...P.floor]) { const n = nameAt(c); if (n == null) return { type: 'unknown', cell: c }; if (!AIRISH.test(n) && !isLiquidName(n) && n !== 'cobblestone') return { type: 'dig', cell: c } }
    const item = debrisItemNear(D, s)
    if (item) return { type: 'collect', item }
    if (digging) { // first pass: no ring yet; floor blocks only where the ground under the dug-out 7×6 is missing
      // (or is magma etc.) — across all 7, not just where we walk (asked for), middle first so each one hangs on
      // the one before; nothing to attach one to: a block under it first, against the ground below
      for (const l of LAT_ORDER) {
        const mid = roadCell(D, s, l, D.y - 1)
        const under = { x: mid.x, y: mid.y - 1, z: mid.z }
        if (blockInfo(mid.x, mid.y, mid.z)?.solid) continue
        if (blockInfo(under.x, under.y, under.z)?.solid && !hurtFloor(under)) continue
        if (!placeable(mid) && !blockInfo(under.x, under.y, under.z)?.solid && placeable(under)) return { type: 'place', cell: under, walkway: true }
        if (placeable(mid) || l === 0) return { type: 'place', cell: mid, walkway: true } // (the middle, where we walk, must get one)
      }
      return null
    }
    for (const c of [...P.floor, ...P.walls, ...P.ceiling]) if (nameAt(c) !== 'cobblestone') return { type: 'place', cell: c }
    const wet = P.interior.find(c => isLiquidName(nameAt(c)))
    if (wet) return { type: 'stuck', why: `(${wet.x}, ${wet.y}, ${wet.z}) 의 ${nameAt(wet)}을(를) 막을 수가 없어요` }
    return null
  }
  // an ancient debris item lying around the work area that we haven't given up on
  function debrisItemNear (D, s) {
    const R = state.road
    for (const [id, it] of state.droppedItems) {
      if (it.name !== 'ancient_debris' || (R.gaveUp && R.gaveUp.has(id))) continue
      // lying in a slice we haven't dug yet: no way there now — picked up once we've dug that far (live: walked at it
      // for over a minute and gave up)
      const a = Math.floor((D.axis === 'x' ? it.pos.x - D.sx : it.pos.z - D.sz) * D.dir)
      if (a > s) continue
      if (dist3d(it.pos, roadStand(D, s)) < 10) return { id, ...it }
    }
    return null
  }
  // a stack of `name` into the hotbar: true when it's there now
  function toHotbar (name) {
    const i = state.inventory.findIndex(it => it?.name === name)
    if (i < 0) return false
    if (i < 9) return true
    holdWeapon({ slot: i, it: state.inventory[i] })
    return false
  }
  // a tool (pickaxe, sword, shield...) we carry with 5% or less durability left: { it, pct } or null
  const TOOL_RE = /_(pickaxe|axe|shovel|hoe|sword)$|^(shears|bow|crossbow|flint_and_steel|fishing_rod|trident|shield)$/
  // durability left (0..1) of a tool/weapon/armor piece, or null for things that don't wear
  function toolLeft (it) {
    const max = it && state.world.registry.itemsByName[it.name]?.maxDurability
    if (!max) return null
    return (max - (Number(nbtVal(itemNbt(it.raw).Damage)) || 0)) / max
  }
  function wornOutTool (limit = 0.05) {
    for (const it of [...state.inventory, ...(state.windows.offhand || [])]) {
      if (!it || !TOOL_RE.test(it.name)) continue
      const max = state.world.registry.itemsByName[it.name]?.maxDurability
      if (!max) continue
      const left = (max - (Number(nbtVal(itemNbt(it.raw).Damage)) || 0)) / max
      if (left <= limit) return { it, pct: Math.max(0, Math.round(left * 100)) }
    }
    return null
  }
  const roadSay = msg => { log('info', `[지옥 도로] ${msg}`); notify(`지옥 도로: ${msg}`) }
  // blocks we put down ourselves on the way (lava fills, floors): ours to dig again if they're in the way
  state.myPlaced = new Set()
  function notePlaced (c) { if (state.myPlaced.size > 5000) state.myPlaced.clear(); state.myPlaced.add(`${c.x},${c.y},${c.z}`) }
  function roadBusy (R, why) { R.busy = true; R.why = why; R.busySince = Date.now() }
  function roadFree (R) { if (state.road === R) { R.busy = false; R.why = null } }

  // ---- the trail: every cell we've stood in while working on the road (nether, this world) ----
  // The path search often finds no way through our own stairs and tunnels (and we then dug a new straight tunnel
  // every trip). So we remember where we've walked and, going to the supply chests or back to work, follow that:
  // a breadth-first search over the remembered cells (steps of one block across, up or down one).
  const ROAD_TRAIL_MAX = 30000
  function trailMap () {
    const k = `${shared.worldKey || '?'}:${state.world.dimension}`
    data.roadTrails = data.roadTrails || {}
    if (!state.trail || state.trail.key !== k) state.trail = { key: k, set: new Set(data.roadTrails[k] || []), dirty: false }
    return state.trail
  }
  function noteTrail () {
    if (!state.me.pos || state.dead || state.dimChange || state.world.dimension !== 'nether') return
    if (!(data.road && data.road.worldKey === shared.worldKey)) return
    const f = state.me.pos; const x = Math.floor(f.x); const y = Math.floor(f.y - EYE_HEIGHT + 0.05); const z = Math.floor(f.z)
    const k = `${x},${y},${z}`
    if (state.lastTrail === k) return
    state.lastTrail = k
    if (!blockInfo(x, y - 1, z)?.solid || hurtFloor({ x, y: y - 1, z }) || /shulker_box$|chest$|barrel$/.test(nameAt({ x, y: y - 1, z }) || '')) return // only cells we stood in on solid, safe ground (not on top of chests)
    const T = trailMap()
    if (T.set.has(k)) return
    T.set.add(k); T.dirty = true
    if (T.set.size > ROAD_TRAIL_MAX) { const first = T.set.values().next().value; T.set.delete(first) }
    if (!state.trailSaveAt || Date.now() - state.trailSaveAt > 30000) { state.trailSaveAt = Date.now(); data.roadTrails[T.key] = [...T.set]; T.dirty = false; saveData() }
  }
  const standable = c => { const a = blockInfo(c.x, c.y, c.z); const b = blockInfo(c.x, c.y + 1, c.z); const fl = blockInfo(c.x, c.y - 1, c.z); return !!a && !!b && !a.solid && !b.solid && !isLiquidName(a.name) && !isLiquidName(b.name) && !!fl?.solid && !hurtFloor({ x: c.x, y: c.y - 1, z: c.z }) && !/shulker_box$|chest$|barrel$/.test(fl.name) }
  // cells from the trail cell nearest us to the one nearest `to` (both within 3 blocks), or null
  function trailRoute (to) {
    const T = trailMap(); if (T.set.size < 2) return null
    const f = toFeet(state.me.pos); const me = { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) }
    const parse = k => { const [x, y, z] = k.split(',').map(Number); return { x, y, z } }
    let start = null; let goal = null; let ds = 4; let dg = 4
    for (const k of T.set) {
      const c = parse(k)
      const a = Math.abs(c.x - me.x) + Math.abs(c.z - me.z) + Math.abs(c.y - me.y); if (a < ds) { ds = a; start = k }
      const b = Math.abs(c.x - to.x) + Math.abs(c.z - to.z) + Math.abs(c.y - to.y); if (b < dg) { dg = b; goal = k }
    }
    if (!start || !goal || start === goal) return null
    const prev = new Map([[start, null]]); const q = [start]
    while (q.length) {
      const k = q.shift(); if (k === goal) break
      const c = parse(k)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        for (const dy of [0, 1, -1]) {
          const n = `${c.x + dx},${c.y + dy},${c.z + dz}`
          if (!prev.has(n) && T.set.has(n)) { prev.set(n, k); q.push(n) }
        }
      }
    }
    if (!prev.has(goal)) return null
    const out = []; for (let k = goal; k; k = prev.get(k)) out.unshift(parse(k))
    return out
  }
  // walk the trail route cell by cell; done(true) when at its end, done(false) when a cell isn't walkable any more
  // (a wall went up there: the cell is dropped from the trail)
  function followTrail (route, done) {
    const owner = () => state.road || state.recover; const R = owner()
    let i = 0
    const next = () => {
      if (owner() !== R) return
      if (i >= route.length) return done(true)
      const c = route[i++]
      if (!standable(c)) { trailMap().set.delete(`${c.x},${c.y},${c.z}`); return done(false) }
      // couldn't get onto it: drop it from the trail so the next try takes another way (live: the same blocked cell
      // made every trip fail and the bot stood by the chests)
      walkOnto(c, r => { if (r === 'arrived') return next(); log('move', `발자취 (${c.x}, ${c.y}, ${c.z}) 로 못 가서 빼요 (${i}/${route.length}번째, 내 위치 ${fmt(toFeet(state.me.pos))})`); trailMap().set.delete(`${c.x},${c.y},${c.z}`); done(false) }, { quick: true })
    }
    log('move', `발자취를 따라가요 (${route.length}칸)`)
    next()
  }

  // ---- getting somewhere: a path if there is one, else dig our own 1×2 way there (with a floor) ----
  // done('ok' | reason)
  function digWalkTo (to, done, { maxSteps = 400 } = {}) {
    // whoever asked (the road's work, or going back for our things after a death): stop when that's over
    const owner = () => state.road || state.recover
    const R = owner()
    let steps = 0; let tried = false; let trailTried = false
    const visited = new Set() // cells we stood in (detours don't go back and forth)
    let lastDir = null // the way the last step went (stairs keep going straight)
    const floorFails = new Map() // floor blocks the server refused, by cell
    const step = () => {
      if (owner() !== R) return
      const f = state.me.pos; const fy = Math.floor(f.y - EYE_HEIGHT + 0.05)
      const cx = Math.floor(f.x); const cz = Math.floor(f.z)
      if (cx === to.x && cz === to.z && fy === to.y) return walkOnto(to, () => done('ok'))
      if (cx === to.x && cz === to.z && fy < to.y && !blockInfo(to.x, to.y - 1, to.z)?.solid) { // in the hole where the floor should be: pillar up
        if (!toHotbar('cobblestone')) return setTimeout(step, 400)
        return placeUnderFeet(r => setTimeout(r === 'ok' ? step : () => done(`블록을 쌓지 못했어요 (${r})`), 300), { block: 'cobblestone' })
      }
      if (!tried && !trailTried && state.world.dimension === 'nether') { // our own trail first (stairs and tunnels we've dug)
        trailTried = true
        const route = trailRoute(to)
        if (route && route.length > 3) return followTrail(route, () => setTimeout(step, 100))
      }
      // in the nether, for the road: no path search across the terrain (live: it led up to the lava sea at y32, where
      // the bot burned) — our own trail above, else dig our own way at the road's level
      if (!tried && state.world.dimension === 'nether' && data.road && data.road.worldKey === shared.worldKey) tried = true
      if (!tried) { // try walking first
        tried = true
        return startGoto({ x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, { silent: true, task: true, yTol: 0.5, timeoutSec: Math.max(30, Math.ceil(dist3d(f, to) * 1.5)), onDone: r => { if (owner() !== R) return; if (r === 'arrived') walkOnto(to, () => setTimeout(step, 200)); else step() } })
      }
      if (steps++ >= maxSteps) return done('너무 멀어요')
      const dx = to.x - cx; const dz = to.z - cz
      // the height is only matched once we're about as close as it is high: until then we follow the ground as it is
      // (live: it held the target's height from the start and laid a 40-block line of cobblestone to walk on)
      let dy = Math.abs(to.y - fy) >= Math.abs(dx) + Math.abs(dz) - 1 ? Math.sign(to.y - fy) : 0
      // straight up: pillar up. Straight down is never dug (live: the floor dug out from under us opened a 20 block
      // drop into lava): we go down a staircase beside it instead (the step below, dy = -1 with a floor check)
      if (!dx && !dz) {
        if (dy > 0) {
          const head = { x: cx, y: fy + 2, z: cz }
          if (!AIRISH.test(nameAt(head) || 'air')) return digBlock(head, () => setTimeout(step, 150))
          if (!toHotbar('cobblestone')) return setTimeout(step, 400)
          return placeUnderFeet(r => setTimeout(r === 'ok' ? step : () => done(`블록을 쌓지 못했어요 (${r})`), 300), { block: 'cobblestone' })
        }
      }
      // the step: along the longer way first, else the other way, else sideways around what's in the way (we only
      // dig natural ground; live: the straight way ran into another road's cobblestone walls and the bot gave up)
      let ny = fy + dy
      const cellsFor = n => { const c = [{ ...n, y: ny }, { ...n, y: ny + 1 }]; if (dy > 0) c.push({ x: cx, y: fy + 2, z: cz }); if (dy < 0) c.push({ ...n, y: ny + 2 }); return c }
      // (inside our own road's 7×6, the stand before it included, everything gets dug anyway: not "built" for us —
      //  live: our own lava-fill cobblestone on the start cell kept the bot walking round it for 400 steps)
      const inOwnRoad = c => { const D = data.road; if (!D || !roadHere()) return false; const a = (D.axis === 'x' ? c.x - D.sx : c.z - D.sz) * D.dir; const l = (D.axis === 'x' ? c.z : c.x) - D.lat; if (a === D.done - 1) return Math.abs(l) <= 2 && c.y >= D.y && c.y <= D.y + 3; if (c.y === D.y - 1 && nameAt(c) === 'cobblestone') return false /* the walkway floor stays */; return a >= D.done && a < D.len && Math.abs(l) <= 3 && c.y >= D.y - 1 && c.y <= D.y + 4 } // (the finished part's walls stay)
      const builtIn = c => { const nm = nameAt(c); return !!nm && !AIRISH.test(nm) && !isLiquidName(nm) && !state.myPlaced.has(`${c.x},${c.y},${c.z}`) && !inOwnRoad(c) && (nm === 'cobblestone' || !(NATURAL.test(nm) || ROAD_JUNK.test(nm) || /^(ancient_debris|glowstone|\w+_nylium|\w+_wart_block|shroomlight)$/.test(nm))) }
      const sx = Math.sign(dx); const sz = Math.sign(dz)
      const down = !dx && !dz // right above (or below) the target: a stair step beside it
      const major = down ? [1, 0] : Math.abs(dx) >= Math.abs(dz) ? [sx, 0] : [0, sz]
      const minor = down ? [0, 1] : major[0] ? (sz ? [0, sz] : null) : (sx ? [sx, 0] : null)
      const side = down ? [[-1, 0], [0, -1]] : major[0] ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]]
      visited.add(`${cx},${fy},${cz}`)
      // more to go down/up than across: keep the stair going the same way (a straight stair is a way back too;
      // turning round every step made a cramped zigzag shaft)
      const steep = dy && Math.abs(to.y - fy) > Math.abs(dx) + Math.abs(dz)
      const options = [steep && lastDir, major, minor, ...side].filter(Boolean).map(([ax, az]) => ({ x: cx + ax, z: cz + az }))
      const badFloor = o => hurtFloor({ x: o.x, y: ny - 1, z: o.z })
      let n = options.find(o => !cellsFor(o).some(builtIn) && !visited.has(`${o.x},${ny},${o.z}`) && !badFloor(o)) || options.find(o => !cellsFor(o).some(builtIn) && !badFloor(o)) ||
        options.find(o => !cellsFor(o).some(builtIn) && !visited.has(`${o.x},${ny},${o.z}`)) || options.find(o => !cellsFor(o).some(builtIn))
      // no stair step anywhere (e.g. right under the bedrock roof, no room to step down): one level step sideways first
      if (!n && dy) { const keep = { dy, ny }; dy = 0; ny = fy; n = options.find(o => !cellsFor(o).some(builtIn)); if (!n) { dy = keep.dy; ny = keep.ny } }
      if (!n) { const b = cellsFor(options[0]).find(builtIn); return done(`가는 길에 ${withI(itemLabel(nameAt(b)))} 막고 있어요 (${b.x}, ${b.y}, ${b.z})`) }
      const clear = cellsFor(n)
      lastDir = [n.x - cx, n.z - cz]
      for (const c of [...clear, { ...n, y: ny - 1 }]) { // lava where we'd open up: fill it first
        for (const [ax, ay, az] of [[0, 0, 0], ...FACE_DIRS]) {
          const l = { x: c.x + ax, y: c.y + ay, z: c.z + az }
          if (isLavaName(nameAt(l)) && placeable(l)) { if (!placeableSlot() && !toHotbar('cobblestone')) return setTimeout(step, 400); return placeAt(l, r => { if (r === 'ok') notePlaced(l); setTimeout(step, 200) }) } // (lava: any block we hold)
        }
      }
      const solid = clear.find(c => { const nm = nameAt(c); return nm && !AIRISH.test(nm) && !isLiquidName(nm) })
      if (solid) return digBlock(solid, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`길을 못 팠어요 (${r})`), 150))
      let floor = { ...n, y: ny - 1 }
      // level step onto nothing, but there's ground one lower: step down onto it instead of laying a block
      if (dy === 0 && !blockInfo(floor.x, floor.y, floor.z)?.solid && blockInfo(n.x, fy - 2, n.z)?.solid && !hurtFloor({ x: n.x, y: fy - 2, z: n.z }) && !isLiquidName(nameAt(floor))) {
        dy = -1; ny = fy - 1; floor = { ...n, y: ny - 1 }
        clear.length = 0; clear.push(...cellsFor(n))
        const s2 = clear.find(c => { const nm = nameAt(c); return nm && !AIRISH.test(nm) && !isLiquidName(nm) })
        if (s2) return digBlock(s2, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`길을 못 팠어요 (${r})`), 150))
      }
      if (hurtFloor(floor)) { // no way round it: dig the magma (etc.) out — the floor check below puts a block in its place
        return digBlock(floor, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`${itemLabel(nameAt(floor) || '?')}을(를) 못 바꿨어요 (${r})`), 150))
      }
      // going down into open air with nothing to put the step's floor against (a big cave): build the stair out of
      // blocks — first one under the block we stand on, then the step next to it hangs on that (asked for: when
      // there's nothing to dig on the way down, make the stairs from blocks)
      const helper = { x: cx, y: fy - 2, z: cz }
      if (dy < 0 && !blockInfo(floor.x, floor.y, floor.z)?.solid && !placeable(floor) && blockInfo(cx, fy - 1, cz)?.solid &&
          !blockInfo(helper.x, helper.y, helper.z)?.solid && placeable(helper)) {
        if (!toHotbar('cobblestone')) return setTimeout(step, 400)
        return placeAt(helper, r => { if (r === 'ok') notePlaced(helper); setTimeout(r === 'ok' ? step : () => done(`계단 블록을 못 놓았어요 (${r})`), 200) }, { block: 'cobblestone' })
      }
      // still nowhere to attach it: bridge across at our own level and go down further on
      if (dy < 0 && !blockInfo(floor.x, floor.y, floor.z)?.solid && !placeable(floor)) {
        dy = 0; ny = fy; floor = { ...n, y: fy - 1 }
        clear.length = 0; clear.push(...cellsFor(n))
        const solid2 = clear.find(c => { const nm = nameAt(c); return nm && !AIRISH.test(nm) && !isLiquidName(nm) })
        if (solid2) return digBlock(solid2, r => setTimeout(r === 'ok' || r === '비어 있어요' ? step : () => done(`길을 못 팠어요 (${r})`), 150))
      }
      if (!blockInfo(floor.x, floor.y, floor.z)?.solid) {
        if (!toHotbar('cobblestone')) return setTimeout(step, 400)
        return placeAt(floor, r => {
          if (r === 'ok') { notePlaced(floor); return setTimeout(step, 200) }
          // refused (live: the server still had us partly in that cell): stand in the middle of ours and try once more,
          // then give up on that way and take another
          const fk = `${floor.x},${floor.y},${floor.z}`
          floorFails.set(fk, (floorFails.get(fk) || 0) + 1)
          if (floorFails.get(fk) === 1) return walkOnto({ x: cx, y: fy, z: cz }, () => setTimeout(step, 200))
          if (floorFails.get(fk) > 4) return done(`발판을 못 놓았어요 (${r})`)
          visited.add(`${n.x},${ny},${n.z}`)
          setTimeout(step, 200)
        }, { block: 'cobblestone' })
      }
      // straight on to the next step, no stopping at every block (asked for: moving to a place should be quick)
      walkOnto({ ...n, y: ny }, r => (r === 'arrived' ? step() : setTimeout(() => done(`한 칸 앞 (${n.x}, ${ny}, ${n.z}) 으로 못 갔어요`), 200)), { quick: true })
    }
    step()
  }

  // ---- supplies ----
  // armor pieces we don't have in iron or better (worn or carried) — asked for: iron at least
  const GOOD_ARMOR = /^(iron|diamond|netherite)_/
  function armorGaps () {
    const have = [...(state.windows.armor || []), ...state.inventory].filter(it => it && GOOD_ARMOR.test(it.name))
    return ['helmet', 'chestplate', 'leggings', 'boots'].filter(p => !have.some(it => it.name.endsWith('_' + p)))
  }
  function roadNeeds () {
    const need = []
    if (cobbleCount() < ROAD_MIN_COBBLE) need.push('cobblestone')
    if (!goodPick()) need.push('diamond_pickaxe')
    if (foodCount() < 2) need.push('food')
    if (swordWorn() || (combatOn() && !(bestWeapon()?.tier >= 4))) need.push('diamond_sword') // (unarmed it only runs: died again and again to magma cubes)
    if (armorGaps().length >= 2) need.push('armor')
    return need
  }
  const NEED_KO = { cobblestone: '조약돌', diamond_pickaxe: '다이아몬드(이상) 곡괭이', food: '음식', diamond_sword: '다이아몬드(이상) 검', armor: '철 이상 방어구' }
  // what to take out of the road's chests: fill up, not just the minimum
  function roadTakeList () {
    const take = {}
    const freeSlots = state.inventory.slice(0, 36).filter(x => !x).length + Math.floor(cobbleCount() / 64)
    take.cobblestone = Math.max(64, Math.min(64 * 12, (freeSlots - 6) * 64)) // (12 stacks a trip: the bots share the chests)
    if (!goodPick()) take._pickaxe = 1
    if (foodCount() < 16) for (const f of ['cooked_beef', 'cooked_porkchop', 'golden_carrot', 'cooked_mutton', 'cooked_chicken', 'bread', 'baked_potato', 'cooked_salmon', 'cooked_cod']) take[f] = 16
    if (!(bestWeapon()?.tier >= 4) || swordWorn()) take._sword = 1
    // one per missing piece, whichever iron-or-better one the chest has (live: one key per material took three
    // helmets per bot and the chest's armor ran out at once)
    for (const piece of armorGaps()) take['_' + piece] = 1
    return take
  }
  // go to another dimension: through a portal within 48 blocks, else walk to the nearest one we've used first.
  // A job (docs/statemachine-plan.md, step 6): on top of `parent` (it hears how it went in resume()), or done('ok' |
  // why) when it ends. Returns the outcome right away when there's nothing to do or no way ('ok' / why, also passed to
  // done), else null (on its way)
  const knownPortal = () => portalsHere().filter(p => p.dim === state.world.dimension).sort((a, b) => dist3d(a, toFeet(state.me.pos)) - dist3d(b, toFeet(state.me.pos)))[0]
  function travelDim (dim, done = null, { parent = null } = {}) {
    const now = r => { if (done) done(r); return r }
    if (state.world.dimension === dim && !state.dimChange) return now('ok')
    if (!state.me.pos) return now('아직 위치를 몰라요')
    if (!state.dimChange && !portalEntries().length && !knownPortal()) return now(`${DIM_KO[state.world.dimension]}에서 지옥문 위치를 몰라요`)
    const job = new TravelJob(dim)
    brain.start(job, { parent: parent && brain.isRunning(parent) ? parent : null, onEnd: doneOnEnd(done) })
    job.begin()
    return null
  }
  // walk (to a portal we've used, when none is close) → the portal trip on top → done
  class TravelJob extends Job {
    constructor (dim) {
      super('다른 차원으로 가기', { everyTicks: 10, offset: 8 })
      this.dim = dim; this.order = 1.8; this.phase = 'start'; this.result = null; this.why = null
    }

    begin () {
      if (this.result) return
      if (state.dimChange) { this.phase = 'loading'; return } // still loading in: tick tries again
      if (state.world.dimension === this.dim) return this.end('done')
      if (portalEntries().length) {
        this.phase = 'portal'
        const r = startPortalTrip(this.dim, null, { task: true, parent: this })
        if (r) this.end(r === 'ok' ? 'done' : 'failed', r === 'ok' ? null : r)
        return
      }
      const known = knownPortal()
      if (!known) return this.end('failed', `${DIM_KO[state.world.dimension]}에서 지옥문 위치를 몰라요`)
      this.phase = 'walk'; this.known = known
      startGoto({ x: known.x + 0.5, y: known.y, z: known.z + 0.5 }, {
        silent: true,
        task: true,
        yTol: 3,
        timeoutSec: 1800,
        onDone: r => {
          if (!brain.isRunning(this) || this.phase !== 'walk') return
          if (r === 'arrived' || dist3d(known, toFeet(state.me.pos)) < 30) return this.begin() // (a portal within 48 now)
          this.end('failed', `지옥문까지 못 갔어요 (${r})`)
        }
      })
    }

    end (result, why = null) { this.result = result; this.why = why; brain.end(this, result, why || undefined) }
    tick () {
      if (this.result) return { result: this.result, why: this.why }
      if (this.phase === 'loading' && !state.dimChange) this.begin()
      return 'running'
    }

    resume (ctx, child) { // the portal trip on top of us ended
      if (!(child?.job instanceof PortalJob) || this.result) return
      this.end(child.result === 'done' ? 'done' : 'failed', child.result === 'done' ? null : child.why || child.result)
    }

    exit (result) { if (result === 'cancelled' && this.phase === 'walk' && gotoTarget) { gotoTarget = null; state.nav = null } }
    get show () { return this.phase === 'walk' ? 'job' : 'hidden' } // (the portal trip on top says it while it runs)
    set show (v) {}
    status () { return `${DIM_KO[this.dim]}에 가려고 지옥문 (${this.known?.x}, ${this.known?.y}, ${this.known?.z}) 으로 걸어가는 중` }
  }
  // the road's supply trip as a Brain job (docs/statemachine-plan.md, step 6), chest after chest of the list until
  // nothing is missing: travel (other dimension: the trip there on top of this job) → walk (next to the chest, our
  // own stairs if need be) → chest (the chest job on top) → pause → the next one. The jobs on top hand back in
  // resume(). At the end: back to work, or wait for a refill (roadMissing). The road (running alongside) waits
  // meanwhile (busy 'supply') and is freed when this ends, however it ends.
  class SupplyJob extends Job {
    constructor (R, names) {
      super('보급', { everyTicks: 5, offset: 2 })
      this.R = R; this.names = names; this.i = 0; this.order = 1.5; this.result = null
      this.ph = new Phases({
        next: { tick: () => this.next() },
        travel: {}, // (resume moves on)
        walk: { enter: () => this.walk() }, // (the walk's callback moves on)
        chest: { enter: () => this.open() }, // (resume moves on)
        pause: { tick: () => (this.ph.in() >= 500 ? 'next' : undefined) }
      }, 'next', { log: msg => log('brain', `보급 단계: ${msg}`) })
    }

    tick () {
      if (state.road !== this.R) return { result: 'failed', why: '지옥 도로가 멈췄어요' }
      if (this.result) return this.result
      if (!state.dead) this.ph.tick()
      return this.result || 'running'
    }

    next () {
      if (this.i >= this.names.length || !roadNeeds().length) return this.finish()
      const name = this.cur = this.names[this.i++]
      const c = this.c = data.chests[name]
      if (!c) { log('warn', `[지옥 도로] 상자 보급 실패: '${name}' 상자가 없어요`); return 'pause' }
      const r = travelDim(c.dim || 'overworld', null, { parent: this })
      if (r === null) return 'travel'
      if (r !== 'ok') { log('warn', `[지옥 도로] 상자 보급 실패: ${r}`); return 'pause' }
      return 'walk'
    }

    resume (ctx, child) {
      if (!child || this.result) return
      if (child.job instanceof TravelJob && this.ph.name === 'travel') {
        if (child.result === 'done') return this.ph.go('walk')
        log('warn', `[지옥 도로] 상자 보급 실패: ${child.why || child.result}`); return this.ph.go('pause')
      }
      if (child.job instanceof ChestJob && this.ph.name === 'chest') this.ph.go('pause') // (its report is in the log)
    }

    walk () {
      const c = this.c
      if (dist3d(state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 5) return this.ph.go('chest')
      // a path if there is one, else our own stairs up/down (live: from deep in the stairs the walk to the chest
      // found no way and the supply failed again and again)
      const cell = chestStandCell({ x: c.x, y: c.y, z: c.z }) || { x: c.x + 1, y: c.y, z: c.z }
      digWalkTo({ x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) }, () => { if (brain.isRunning(this) && this.ph.name === 'walk') this.ph.go('chest') })
    }

    open () {
      const c = this.c; const name = this.cur
      const take = roadTakeList()
      const putSlots = [] // nearly broken pickaxes/swords go into the chest
      state.inventory.forEach((it, i) => { if (i < 36 && it && /_(pickaxe|sword|axe|shovel)$/.test(it.name) && toolLeft(it) <= WORN_SWAP) putSlots.push(i) })
      log('info', `[지옥 도로] '${name}' 상자에서 보급: ${Object.entries(take).map(([k, v]) => `${k} ${v}`).join(', ')}`)
      startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, put: [], putSlots, take }, reply: msg => log('info', `[지옥 도로] ${msg}`) }, { parent: this })
    }

    finish () {
      const R = this.R
      this.result = 'done'
      brain.end(this, 'done') // first: waiting for a refill may walk to the chest (a job of its own)
      const still = roadNeeds()
      if (still.length) return roadMissing(R, still)
      roadSay(`보급 끝: 조약돌 ${cobbleCount()}개${debrisPick() ? `, ${itemLabel(debrisPick().it.name)}` : ''}, 음식 ${foodCount()}개. 작업하러 돌아가요`)
      roadFree(R)
    }

    exit (result) { if (result !== 'done' && state.road === this.R && this.R.why === 'supply') roadFree(this.R) } // (stopped half way: the road tries again)
    status () { return this.cur ? `'${this.cur}' 상자로 보급하러 가는 중 (${this.i}/${this.names.length})` : '보급하러 가는 중' }
  }
  function roadResupply (R, D) {
    const names = (data.roadChests || []).filter(n => data.chests[n])
    const need = roadNeeds()
    // (live: handed what it needed while it waited, it then asked for "" and waited on)
    if (!need.length) { log('info', '[지옥 도로] 모자란 게 없어요. 작업하러 돌아가요'); return roadFree(R) }
    if (!names.length) return roadMissing(R, need, `보급 상자가 정해지지 않았어요 (${PREFIX}road chest <상자 이름>)`)
    roadBusy(R, 'supply')
    // a full inventory can't take anything out: the nether junk goes first, right here (live: "inventory full", no
    // pickaxe taken, the bot waited for one forever)
    const junk = []
    state.inventory.forEach((it, i) => { if (i < 36 && it && ROAD_JUNK.test(it.name)) junk.push({ slot: i, count: it.count }) })
    if (junk.length && state.inventory.slice(0, 36).filter(x => !x).length <= 3 && !R.supplyDropped) {
      R.supplyDropped = true
      // dropped where we stand it was picked straight back up (live: 653 dropped and picked up again every minute):
      // walk 5–8 blocks off, drop it there, and come back for the chest
      const pf = state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
      const f = toFeet(state.me.pos); const fx = Math.floor(f.x); const fy = Math.floor(f.y + 0.05); const fz = Math.floor(f.z)
      let spot = null
      for (let r = 6; r <= 8 && !spot; r++) for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, r], [r, -r], [-r, -r]]) {
        for (const dy of [0, -1, 1, -2, 2]) { if (pf.floorAt(fx + dx, fy + dy, fz + dz) != null) { spot = { x: fx + dx, y: fy + dy, z: fz + dz }; break } }
        if (spot) break
      }
      const drop = () => {
        if (state.invScreen == null) client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(state.me.runtimeId), has_position: false })
        const list = []; state.inventory.forEach((it, i) => { if (i < 36 && it && ROAD_JUNK.test(it.name)) list.push({ slot: i, count: it.count }) })
        setTimeout(() => dropSlots(list, '지옥 부산물', msg => { log('info', `[지옥 도로] ${msg}`); closeInvScreen(); setTimeout(() => roadFree(R), 300) }), 300)
      }
      if (!spot) { drop(); return }
      return startGoto({ x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, { silent: true, task: true, yTol: 2, timeoutSec: 20, onDone: () => { if (state.road === R) drop() } })
    }
    R.supplyDropped = false
    brain.start(new SupplyJob(R, names))
  }
  // missing everywhere: ask (game chat too: it's an item request) now and every 15 minutes, look again then
  // missing everywhere: ask (game chat too: it's an item request) now and every 15 minutes. Meanwhile we wait right
  // at the (first) supply chest and look in it again every minute, so a refill gets used at once (asked for: the
  // bots used to sit out the whole 15 minutes wherever they were)
  function roadMissing (R, need, why) {
    // waiting for supplies after a death: don't let our things vanish meanwhile (5 minutes) — go and get them now
    if (state.recoverAfterSupply && state.deathLoot) { state.recoverAfterSupply = false; R.busy = false; if (startRecover()) return }
    const list = need.map(n => NEED_KO[n] || itemLabel(n)).join(', ')
    const now = Date.now()
    if (!R.askedAt || now - R.askedAt >= 15 * 60000 || R.askedWhat !== list) {
      R.askedAt = now; R.askedWhat = list
      say(`지옥 도로를 계속하려면 ${withI(list)} 필요한데 ${why || '인벤토리에도 보급 상자에도 없어요'}. 보급 상자 앞에서 기다리다가 채워지면 바로 가져갈게요`)
    }
    R.busy = false; R.waitUntil = now + 60000; R.waitWhy = 'supply'
    const c = data.chests[(data.roadChests || []).find(n => data.chests[n])]
    if (!c) return
    const near = (c.dim || 'overworld') === state.world.dimension && dist3d(state.me.pos, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) < 6
    if (near) return
    roadBusy(R, 'travel')
    travelDim(c.dim || 'overworld', r => {
      if (state.road !== R) return
      if (r !== 'ok') return roadFree(R)
      const cell = chestStandCell({ x: c.x, y: c.y, z: c.z })
      startGoto(cell ? { x: cell.x, y: cell.y, z: cell.z } : { x: c.x + 0.5, z: c.z + 0.5 }, { silent: true, task: true, yTol: 2, timeoutSec: 1800, onDone: () => { if (state.road === R) { roadFree(R); log('info', '[지옥 도로] 보급 상자 앞에서 기다려요') } } })
    })
  }

  // ---- the work loop ----
  function hostileClose (r) {
    const f = toFeet(state.me.pos)
    for (const m of state.mobs.values()) if (HOSTILE_IDS.includes(shortName(m.type)) && !m.named && dist3d(m.pos, f) < r && canSeeMob(m)) return m
    return null
  }
  // lava right under our feet or beside them (feet/head level, and the cells below those): put a block into the lava
  // cell itself at once, whatever we're doing (walking, digging our way) — asked for after bots walked into lava
  function lavaGuard (R) {
    if (state.place || state.dig || state.dead || state.dimChange || !state.me.pos) return false
    const f = state.me.pos; const fy = Math.floor(f.y - EYE_HEIGHT + 0.05); const x = Math.floor(f.x); const z = Math.floor(f.z)
    const cells = [{ x, y: fy - 1, z }, { x, y: fy, z }]
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [-1, 0, 1]) cells.push({ x: x + dx, y: fy + dy, z: z + dz })
    const lava = cells.find(c => isLavaName(nameAt(c)) && placeable(c) && !(R.sealSkip?.get(`${c.x},${c.y},${c.z}`) > Date.now()))
    if (!lava) return false
    if (!placeableSlot() && !toHotbar('cobblestone') && !toHotbar('netherrack')) return true
    // (a walk in progress just pauses: placing comes before walking in the tick, and it re-plans afterwards)
    state.holdUntil = Date.now() + 1500; state.nav = null
    if (!R.lavaSaidAt || Date.now() - R.lavaSaidAt > 30000) { R.lavaSaidAt = Date.now(); roadSay(`${lava.y < fy ? '발밑' : '바로 옆'}에 용암이 있어서 블록으로 막아요 (${lava.x}, ${lava.y}, ${lava.z})`) }
    placeAt(lava, r => {
      if (r === 'ok') return notePlaced(lava)
      const k = `${lava.x},${lava.y},${lava.z}`
      R.sealFails = R.sealFails || new Map(); R.sealFails.set(k, (R.sealFails.get(k) || 0) + 1)
      if (R.sealFails.get(k) >= 2) { R.sealSkip = R.sealSkip || new Map(); R.sealSkip.set(k, Date.now() + 30000); R.sealFails.delete(k) }
    }, placeableSlot('cobblestone') ? { block: 'cobblestone' } : {})
    return true
  }
  // how long the last slices must stay whole after the last cobblestone before the road counts as finished
  const ROAD_END_SETTLE_MS = 15000
  function roadTick () {
    if (!state.road && roadHere() && data.road.active && state.spawned && !state.dead) startRoadRuntime()
    if (state.pf) state.pf.maxDrop = data.road?.active && roadHere() ? 1.25 : undefined // (also while getting our things back)
    const R = state.road
    if (!R || state.dead || state.dimChange || !state.me.pos) return
    const D = data.road
    if (!roadHere() || !D.active) { state.road = null; return }
    // walking for the road: never drop down further than we can climb back up (asked for: the way down must also be
    // a way back up — the bots had jumped down ledges they could never climb again)
    if (state.pf) state.pf.maxDrop = 1.25
    if (state.world.dimension === 'nether' && lavaGuard(R)) return
    const now = Date.now()
    // low on health (magma cubes come in swarms when they split): back off 6 blocks into what's already dug, eat
    // there and wait for the health to come back, then carry on (asked for: it fought on until it died)
    const hp = state.me.health
    if (hp != null && hp <= 8 && !R.retreat && state.world.dimension === 'nether') {
      const ph = roadPhase(D); const cur = ph === 'dig' ? D.dug : D.done
      if (cur > 3) {
        R.retreat = { since: now }
        state.hunt = null; state.dig = null; state.place = null; state.stepIn = null; if (gotoTarget) { gotoTarget = null; state.nav = null }
        roadSay(`체력이 ${Math.round(hp)}밖에 없어서 뒤로 물러나 회복할게요`)
        roadBusy(R, 'retreat')
        return walkOnto(roadStand(D, Math.max(0, cur - 6)), () => roadFree(R))
      }
    }
    if (R.retreat) {
      if ((hp ?? 20) >= 14 || now - R.retreat.since > 90000) { log('info', `[지옥 도로] 회복했어요 (체력 ${Math.round(hp ?? 0)}). 작업으로 돌아가요`); R.retreat = null } else {
        if (!R.busy && !state.eat && (state.me.hunger ?? 20) < 20) startEat('auto')
        return
      }
    }
    if (R.busy) {
      // a walk that nothing drives any more (its target was cleared by a fight, a retreat...): its "done" never
      // comes — free it after 20s of standing still with nothing going on (live: stood there 20 minutes)
      const fk = `${Math.floor(state.me.pos.x)},${Math.floor(state.me.pos.y)},${Math.floor(state.me.pos.z)}`
      if (fk !== R.lastPosKey) { R.lastPosKey = fk; R.lastMoveAt = now }
      if (R.why !== 'supply' && !brain.any('roadStallOk') && now - (R.lastMoveAt || now) > 20000 && now - R.busySince > 20000) {
        log('warn', `[지옥 도로] '${R.why}' 단계가 멈춰 있어서 다시 시작해요`); roadFree(R); return
      }
      if (now - R.busySince > (R.why === 'supply' || R.why === 'travel' ? 30 * 60000 : 90000)) { log('warn', `[지옥 도로] '${R.why}' 단계가 너무 오래 걸려서 다시 시작해요`); roadFree(R); state.dig = null; state.place = null; state.stepIn = null; gotoTarget = null; state.nav = null }
      return
    }
    if (R.waitUntil && now < R.waitUntil) return
    if (R.waitUntil) { R.waitUntil = 0; if (R.waitWhy === 'supply') return roadResupply(R, D) }
    if (Date.now() - (state.aliveAt || 0) < 5000) return // just respawned
    if (state.deathLoot && !state.recoverAfterSupply) return // getting our things back comes first
    if (state.deathLoot && state.recoverAfterSupply && !roadNeeds().length && !R.busy) { // supplied: now back for our things
      state.recoverAfterSupply = false
      if (startRecover()) return
    }
    if (brain.any('roadWaits')) return
    if (combatOn() && (bestWeapon()?.tier >= 4 || hasBow()) && hostileClose(10)) return // a mob close by: the fight comes first (huntTick), then we carry on
    // the end: the last slices checked again until they've stayed whole for a while after the last block we put in
    // (live: the server took back a floor block right after the last one was placed; on 2026-12-11 it took one back
    // 6s after it had confirmed it, and once more after a 4s check had passed — the road was reported finished with
    // a hole in its last floor corner), then the report
    if (D.done >= D.len && !roadNext(D, D.len, true)) {
      if (!R.endCheckAt) { R.endCheckAt = Math.max(now + 4000, (R.lastPlaceAt || 0) + ROAD_END_SETTLE_MS); return }
      if (now < R.endCheckAt) return
      return finishRoad(R, D)
    }
    if (D.done >= D.len) R.endCheckAt = 0 // something to fix: fix it, then wait and look again
    // a tool about to break: stop the work and go back to the overworld (asked for: don't lose it in the nether)
    const worn = wornOutTool()
    if (worn) {
      roadSay(`${itemLabel(worn.it.name)} 내구도가 ${worn.pct}%밖에 안 남아서 작업을 멈추고 오버월드로 돌아가요 (${D.done}/${D.len}블록, ${PREFIX}road 로 이어서 해요)`)
      stopRoad(true)
      if (state.world.dimension !== 'overworld') travelDim('overworld', r => notify(r === 'ok' ? `오버월드로 돌아왔어요: ${fmt(toFeet(state.me.pos))}` : `오버월드로 못 돌아갔어요: ${r}`))
      return
    } // (else: the last slices' fix-ups below first)
    // in the overworld (died, or just started there): to the nether
    if (state.world.dimension !== 'nether') {
      if (roadNeeds().length) return roadResupply(R, D)
      roadBusy(R, 'travel')
      return travelDim('nether', r => { if (state.road !== R) return; roadFree(R); if (r !== 'ok') { roadSay(`지옥으로 못 가요: ${r}. 5분 뒤에 다시 해볼게요`); R.waitUntil = Date.now() + 5 * 60000 } })
    }
    if (D.dug == null) D.dug = D.done // (roads started before the two passes: carry on from there)
    const phase = roadPhase(D)
    if (phase === 'line' && !R.lineSaid && D.done === 0) { R.lineSaid = true; roadSay(`굴을 끝까지 팠어요 (${D.len}블록). 시작점으로 돌아가서 바닥·벽·천장을 조약돌로 만들게요`) }
    const s = phase === 'dig' ? D.dug : D.done
    const stand = roadStand(D, s)
    const f = state.me.pos; const fy = Math.floor(f.y - EYE_HEIGHT + 0.05)
    // within a block of the middle of the work spot, at its height: close enough to reach the whole slice (live: the
    // server kept putting us back 0.8 short of the middle, and the bot walked there again and again for minutes)
    const atStand = fy === stand.y && dist2d(f, { x: stand.x + 0.5, z: stand.z + 0.5 }) < 1.0
    // supplies (checked where we stand between slices, and after coming back)
    const need = roadNeeds()
    if (need.length) { if (!R.toldNeed) { R.toldNeed = true; roadSay(`${withI(need.map(n => NEED_KO[n]).join(', '))} 모자라서 보급하러 가요`) } return roadResupply(R, D) }
    R.toldNeed = false
    // walked over to some ancient debris we couldn't reach from the work spot: dig it from here before going back
    if (!atStand) {
      const dn = debrisInSight(D, s)
      if (dn && !dn.standAt && goodPick()) {
        roadBusy(R, 'debris')
        return digBlock(dn, r => { if (r === 'ok') { D.stats.debris = (D.stats.debris || 0) + 1; saveData() } setTimeout(() => roadFree(R), 600) })
      }
    }
    if (!atStand) {
      // fell below the road: say so (the walk back pillars up / digs its own way)
      if (fy < D.y - 1 && !R.fellSaid) { R.fellSaid = true; roadSay(`도로 아래로 떨어졌어요 (${fmt(toFeet(f))}). 블록을 쌓고 올라갈게요`) }
      roadBusy(R, 'travel')
      // outside the finished part of the road: get to its entrance first (the walls are never dug through), then
      // walk in along it
      const inRoad = (() => {
        const a = D.axis === 'x' ? (Math.floor(f.x) - D.sx) * D.dir : (Math.floor(f.z) - D.sz) * D.dir
        const l = D.axis === 'x' ? Math.floor(f.z) - D.lat : Math.floor(f.x) - D.lat
        return a >= -1 && a <= s && Math.abs(l) <= 3 && Math.abs(fy - D.y) <= 1 // (the slice being worked on too)
      })()
      const target = s > 0 && !inRoad && !R.triedDirect ? roadStand(D, 0) : stand
      if (target !== stand) log('info', `[지옥 도로] 도로 입구 (${target.x}, ${target.y}, ${target.z}) 로 먼저 가요`)
      return digWalkTo(target, r => {
        if (state.road !== R) return
        if (target !== stand) { roadFree(R); if (r !== 'ok') R.triedDirect = true; return } // at the entrance: next tick walks in
        R.triedDirect = false
        roadFree(R)
        if (r === 'ok') { R.fellSaid = false; R.walkFails = 0; return }
        R.walkFails = (R.walkFails || 0) + 1
        log('warn', `[지옥 도로] 작업 자리 (${stand.x}, ${stand.y}, ${stand.z}) 로 못 갔어요: ${r}`)
        if (R.walkFails >= 3) { roadSay(`작업 자리로 돌아가지 못해서 멈췄어요 (${r}). ${PREFIX}road 로 다시 시작해요`); stopRoad(false) }
      })
    }
    // junk out (facing back the way we came, so we don't walk over it again)
    const junk = []
    state.inventory.forEach((it, i) => { if (it && ROAD_JUNK.test(it.name)) junk.push({ slot: i, count: it.count }) })
    // (only when the inventory is full — 2 free slots or fewer; asked for. Ancient debris is never junk)
    if (junk.length && !(R.dropPauseUntil > now) && state.inventory.slice(0, 36).filter(x => !x).length <= 2) {
      // picked-up stacks have guessed ids until the server resends the inventory (dropping them was refused live)
      if (!R.invAskedAt || now - R.invAskedAt > 20000) { R.invAskedAt = now; askInventory(); roadBusy(R, 'drop'); return setTimeout(() => roadFree(R), 1500) }
      // dropped at our feet it was picked straight back up, and fell into the floor hole we were about to fill (the
      // block was then refused there): drop it 3 blocks back in the finished road and walk away before it can be
      // picked up again
      if (s < 4) { R.dropPauseUntil = now + 120000 } else {
        roadBusy(R, 'drop')
        const back = roadStand(D, s - 3)
        return walkOnto(back, r => {
          if (state.road !== R) return
          if (r !== 'arrived') { R.dropPauseUntil = Date.now() + 60000; return roadFree(R) }
          state.me.yaw = (D.axis === 'x' ? (D.dir > 0 ? 90 : -90) : (D.dir > 0 ? 180 : 0)); state.me.pitch = 0; state.faceUntil = Date.now() + 3000
          const list = []
          state.inventory.forEach((it, i) => { if (i < 36 && it && ROAD_JUNK.test(it.name)) list.push({ slot: i, count: it.count }) })
          // with our inventory screen open (moves in our own inventory needed it)
          if (state.invScreen == null) client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(state.me.runtimeId), has_position: false })
          setTimeout(() => dropSlots(list, '지옥 부산물', msg => {
            log('info', `[지옥 도로] ${msg}`)
            closeInvScreen()
            if (/못|실패/.test(msg)) R.dropPauseUntil = Date.now() + 60000
            walkOnto(stand, () => roadFree(R)) // back to work at once, away from what we dropped
          }), 300)
        })
      }
    }
    const a = roadNext(D, s, phase === 'line' && s >= D.len)
    if (!a) { // slice finished: step onto it
      roadBusy(R, 'advance')
      const to = roadStand(D, s + 1)
      if (phase === 'dig' && s + 1 >= D.len) { D.dug = D.len; saveData(); return roadFree(R) } // dug to the end: back to the start next
      return walkOnto(to, r => {
        if (state.road !== R) return
        roadFree(R)
        if (r !== 'arrived') return
        if (phase === 'dig') {
          D.dug = s + 1; saveData()
          if (D.dug % 16 === 0) roadSay(`굴 ${D.dug}/${D.len}블록 (${Math.round(D.dug / D.len * 100)}%) 팠어요`)
        } else {
          D.done = s + 1; D.stats.slices = (D.stats.slices || 0) + 1; saveData()
          if (D.done % 16 === 0) roadSay(`벽 ${D.done}/${D.len}블록 (${Math.round(D.done / D.len * 100)}%) 만들었어요. 조약돌 ${cobbleCount()}개 남음`)
        }
      })
    }
    R.lastAction = a
    if (a.type === 'stuck') { roadSay(`${a.why}. 멈췄어요`); return stopRoad(false) }
    if (a.type === 'unknown') { roadBusy(R, 'wait'); return setTimeout(() => roadFree(R), 1000) } // terrain not here yet
    if (a.type === 'seal') { // (any block we hold does for lava; cobblestone when there's no other)
      if (!placeableSlot() && !toHotbar('cobblestone')) return
      if (!R.lavaSaidAt || now - R.lavaSaidAt > 60000) { R.lavaSaidAt = now; roadSay(`용암이 나와서 블록으로 막아요${a.cell.src ? " (근원지)" : ""} (${a.cell.x}, ${a.cell.y}, ${a.cell.z})`) }
      D.stats.lava = (D.stats.lava || 0) + 1
      roadBusy(R, 'seal')
      return placeAt(a.cell, r => {
        if (r === 'ok') notePlaced(a.cell)
        if (r !== 'ok') { // don't keep trying the same cell: leave it for a minute
          log('warn', `[지옥 도로] 용암 막기 실패: ${r}`)
          const k = `${a.cell.x},${a.cell.y},${a.cell.z}`
          R.sealFails = R.sealFails || new Map(); R.sealFails.set(k, (R.sealFails.get(k) || 0) + 1)
          if (R.sealFails.get(k) >= 2) { R.sealSkip = R.sealSkip || new Map(); R.sealSkip.set(k, Date.now() + 60000); R.sealFails.delete(k) }
        }
        setTimeout(() => roadFree(R), 100)
      }, placeableSlot('cobblestone') ? { block: 'cobblestone' } : {}) // (cobblestone first: a seal in the ring's place can stay)
    }
    if (a.type === 'debris') {
      const key = `${a.cell.x},${a.cell.y},${a.cell.z}`
      if (!R.debrisSaid?.has(key)) { R.debrisSaid = R.debrisSaid || new Set(); R.debrisSaid.add(key); roadSay(`고대의 잔해를 찾았어요! (${key.replace(/,/g, ', ')}) 캐서 가져갈게요`) }
      roadBusy(R, 'debris')
      if (a.cell.standAt) { // walk to where we reach it first (the next tick digs it, then we go back to work)
        const st = a.cell.standAt
        log('info', `[지옥 도로] 고대의 잔해가 손에 안 닿아서 (${st.x}, ${st.y}, ${st.z}) 로 가서 캐요`)
        return walkOnto({ x: st.x, y: st.y, z: st.z }, () => setTimeout(() => roadFree(R), 200))
      }
      return digBlock(a.cell, r => {
        if (r === 'ok') { D.stats.debris = (D.stats.debris || 0) + 1; saveData() } else log('warn', `[지옥 도로] 고대의 잔해 캐기 실패: ${r}`)
        setTimeout(() => roadFree(R), 600) // let the drop appear
      })
    }
    if (a.type === 'dig') {
      // only with a diamond-or-better pickaxe in the inventory (asked for): none → fetch one first, never by hand
      if (!goodPick()) return roadResupply(R, D)
      const key = `${a.cell.x},${a.cell.y},${a.cell.z}`
      R.digTries = R.digKey === key ? (R.digTries || 0) + 1 : 1; R.digKey = key
      if (R.digTries > 40) { roadSay(`(${key.replace(/,/g, ', ')}) 블록이 계속 다시 생겨서(자갈?) 멈췄어요`); return stopRoad(false) }
      roadBusy(R, 'dig')
      return digBlock(a.cell, r => {
        if (r !== 'ok' && r !== '비어 있어요') log('warn', `[지옥 도로] 캐기 실패 (${key}): ${r}`)
        if (r !== 'ok' && /캘 수 없어요/.test(r)) { roadSay(`길에 캘 수 없는 블록(${nameAt(a.cell)})이 있어서 멈췄어요: (${key.replace(/,/g, ', ')})`); return stopRoad(false) }
        // next block right away (not on the next road tick); falling blocks get a moment to land
        if (/gravel|sand/.test(nameAt(a.cell) || '')) return setTimeout(() => roadFree(R), 400)
        roadFree(R); setImmediate(roadTick)
      })
    }
    if (a.type === 'collect') {
      R.gaveUp = R.gaveUp || new Map()
      roadBusy(R, 'collect')
      const it = a.item
      // lying in a hole above our reach (a wall's debris high up): dig what's under it so it drops down to us
      // (live: one stayed 2 above the floor in its hole and was given up) — only natural blocks outside the road
      if (it.pos.y > D.y + 1.3) {
        const below = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.05) - 1, z: Math.floor(it.pos.z) }
        const n = nameAt(below)
        if (n && !AIRISH.test(n) && n !== 'cobblestone' && (NATURAL.test(n) || ROAD_JUNK.test(n)) && reach(below) <= 5.3) {
          log('info', `[지옥 도로] 고대의 잔해가 높은 곳에 있어서 아래 ${withEul(itemLabel(n))} 파서 떨어뜨려요`)
          return digBlock(below, () => setTimeout(() => roadFree(R), 1200))
        }
      }
      log('info', `[지옥 도로] 고대의 잔해 주우러 가요 (${fmt(it.pos)})`)
      return startGoto({ x: it.pos.x, y: Math.round(it.pos.y), z: it.pos.z }, {
        silent: true, task: true, yTol: 2, timeoutSec: 15,
        onDone: () => setTimeout(() => {
          if (state.road !== R) return
          if (state.droppedItems.has(it.id)) {
            const n = (R.collectTries?.get(it.id) || 0) + 1
            R.collectTries = R.collectTries || new Map(); R.collectTries.set(it.id, n)
            if (n >= 5) { R.gaveUp.set(it.id, true); roadSay(`고대의 잔해를 캤는데 주울 수 없는 곳에 떨어졌어요 (${fmt(it.pos)})`) }
          } // (picked up: announced where the pickup is seen)
          roadFree(R)
        }, 800)
      })
    }
    if (a.type === 'place') {
      if (!toHotbar('cobblestone')) return
      roadBusy(R, 'place')
      const key = `${a.cell.x},${a.cell.y},${a.cell.z}`
      R.placeTries = R.placeKey === key ? (R.placeTries || 0) + 1 : 1; R.placeKey = key
      if (R.placeTries > 6) { roadSay(`(${key.replace(/,/g, ', ')}) 에 조약돌을 못 놓아서 멈췄어요`); return stopRoad(false) }
      return placeAt(a.cell, r => {
        if (r === 'ok') { D.stats.cobble = (D.stats.cobble || 0) + 1; R.lastPlaceAt = Date.now() } else log('warn', `[지옥 도로] 조약돌 놓기 실패 (${key}): ${r}`)
        setTimeout(() => roadFree(R), 80)
      }, { block: 'cobblestone' })
    }
  }
  // the road as a Brain job running alongside (docs/statemachine-plan.md, step 5): it starts itself whenever this
  // world's road is active (roadTick), and keeps ticking under the jobs it starts — the supply chest, the portal,
  // getting our things back — so the lava guard and the stall checks never stop. !stop / a new order pauses it.
  class RoadJob extends Job {
    constructor () {
      super('지옥 도로', { everyTicks: 5, offset: 4 }) // (the old roadTick's cadence)
      this.order = 1
      this.tags = new Set(['work'])
    }

    on () { return roadHereActive() }
    tick () { roadTick() }
    cancel () { if (state.road) { log('info', '지옥 도로 작업 멈춤'); stopRoad(true) } }
    text () { const D = data.road; const R = state.road; return `지옥 도로 ${D.done}/${D.len}블록 (조약돌 ${cobbleCount()}개${D.stats?.debrisPicked ? `, 고대의 잔해 ${D.stats.debrisPicked}개` : ''}${R?.waitUntil > Date.now() ? ', 보급 기다리는 중' : R?.why === 'supply' ? ', 보급 중' : R?.retreat ? ', 물러나서 회복 중' : ''})` }
  }
  brain.alongside(new RoadJob(), { after: true })
  function startRoadRuntime () {
    state.road = { busy: false, startedAt: Date.now() }
    const D = data.road
    log('info', `[지옥 도로] 작업 시작/계속: ${D.done}/${D.len}블록`)
  }
  function stopRoad (byUser) {
    if (state.pf) state.pf.maxDrop = undefined
    const D = data.road
    if (D) { D.active = false; saveData() }
    const R = state.road
    state.road = null
    if (R) { state.dig = null; state.place = null; state.stepIn = null; if (gotoTarget) { gotoTarget = null; state.nav = null } }
    if (!byUser && D) roadSay(`작업을 멈췄어요 (${D.done}/${D.len}블록). ${PREFIX}road 로 이어서 할 수 있어요`)
  }
  function finishRoad (R, D) {
    state.road = null
    if (state.pf) state.pf.maxDrop = undefined
    D.active = false; D.finishedAt = Date.now(); saveData()
    const mins = Math.round((Date.now() - D.startedAt) / 60000)
    const a = roadCell(D, 0, 0, D.y); const b = roadCell(D, D.len - 1, 0, D.y)
    const st = D.stats || {}
    say(`지옥 도로 완성! (${a.x}, ${a.y}, ${a.z}) → (${b.x}, ${b.y}, ${b.z}) ${D.len}블록, ${mins}분 걸렸어요. 조약돌 ${st.cobble || 0}개 사용, 고대의 잔해 ${st.debrisPicked || 0}개 주움${st.lava ? `, 용암 ${st.lava}번 막음` : ''}${st.deaths ? `, ${st.deaths}번 죽음` : ''}`)
  }
  // !road x1 y z1 x2 z2 [over]
  function setupRoad (args, reply) {
    const over = args.some(a => /^(over|overworld|오버월드)$/i.test(a))
    const nums = args.filter(a => Number.isFinite(Number(a))).map(Number)
    if (nums.length !== 5) return reply(`사용법: ${PREFIX}road <x1> <y> <z1> <x2> <z2> (지옥 좌표, y는 걸을 바닥 높이. 오버월드 좌표면 끝에 over)`)
    let [x1, y, z1, x2, z2] = nums
    if (over) { x1 = Math.floor(x1 / 8); z1 = Math.floor(z1 / 8); x2 = Math.floor(x2 / 8); z2 = Math.floor(z2 / 8) }
    x1 = Math.floor(x1); z1 = Math.floor(z1); x2 = Math.floor(x2); z2 = Math.floor(z2); y = Math.floor(y)
    if (y - 2 < 5 || y + 5 > 122) return reply('높이가 지옥 기반암에 너무 가까워요 (y 7~117 사이로 해주세요)')
    const axis = Math.abs(x2 - x1) >= Math.abs(z2 - z1) ? 'x' : 'z'
    const len = Math.abs(axis === 'x' ? x2 - x1 : z2 - z1) + 1
    if (len < 2) return reply('시작점과 끝점이 너무 가까워요')
    if (len > 4000) return reply('한 번에 4000블록까지만 할 수 있어요')
    const off = axis === 'x' ? z2 - z1 : x2 - x1
    cancelTasks()
    data.road = { worldKey: shared.worldKey, axis, dir: Math.sign(axis === 'x' ? x2 - x1 : z2 - z1), sx: x1, sz: z1, lat: axis === 'x' ? z1 : x1, y, len, done: 0, active: true, startedAt: Date.now(), stats: {} }
    saveData()
    const end = roadCell(data.road, len - 1, 0, y)
    reply(`지옥 도로를 팔게요: (${x1}, ${y}, ${z1}) → (${end.x}, ${y}, ${end.z}), ${len}블록, ${axis === 'x' ? 'x' : 'z'}축 일직선${off ? ` (끝점이 일직선에서 ${Math.abs(off)}블록 벗어나서 시작점에 맞췄어요)` : ''}. 안쪽 5×4, 벽은 모두 조약돌이에요`)
    if (!(data.roadChests || []).length) reply(`보급 상자가 아직 없어요: ${PREFIX}road chest <상자 이름> [이름...] (조약돌·곡괭이·음식을 꺼내 와요)`)
  }
  function roadStatus () {
    const D = data.road
    if (!D || !roadHere()) return '지옥 도로 작업이 없어요'
    const a = roadCell(D, 0, 0, D.y); const b = roadCell(D, D.len - 1, 0, D.y)
    const R = state.road
    const st = D.stats || {}
    return `지옥 도로 (${a.x}, ${a.y}, ${a.z}) → (${b.x}, ${b.y}, ${b.z}): 굴 ${D.dug ?? D.done}/${D.len}, 벽 ${D.done}/${D.len}블록 ${D.finishedAt ? '완성' : D.active ? (R?.waitUntil > Date.now() ? '(보급 기다리는 중)' : '(작업 중)') : '(멈춤)'} / 조약돌 ${cobbleCount()}개, 고대의 잔해 ${st.debrisPicked || 0}개 / 보급 상자: ${(data.roadChests || []).join(', ') || '없음'}`
  }
  // the portals we've been through, per world (to find our way back from far away)
  function portalsHere () { data.portalWorlds = data.portalWorlds || {}; return data.portalWorlds[shared.worldKey || '?'] || [] }
  function notePortal (dim, pos) {
    const list = portalsHere()
    const p = { dim, x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
    if (list.some(q => q.dim === dim && dist3d(q, p) < 6)) return
    list.push(p); while (list.length > 20) list.shift()
    data.portalWorlds[shared.worldKey || '?'] = list; saveData()
  }

  // ---- !suicide: die on purpose (to respawn) without cheats ----
  // /kill needs cheats, so we get ourselves killed the survival way, whichever works here first:
  //  1. drown: walk/swim to deep water nearby (2+ blocks deep), sink to the bottom and stay there
  //  2. fall: walk to a cliff edge we can reach whose drop is deadly (health + 4 blocks, onto something solid)
  //  3. pillar: with that many blocks in the hotbar, stack them under our feet, then step off
  // Never lava (it burns the items we drop). Asks for "!suicide yes" first since we drop everything.
  state.suicide = null
  const deadlyDrop = () => Math.ceil(state.me.health ?? 20) + 4 // fall damage is (blocks fallen - 3)
  // deep water within reach: still water (not flowing) 3+ blocks deep with air above, so that standing on the
  // bottom our eyes are a whole block under the surface (2 deep left our eyes at the surface: no drowning)
  const stillWater = (x, y, z) => { const b = state.world.blockAt(x, y, z); return !!b && /water/.test(b.name) && !(Number(b.properties?.liquid_depth) > 0) }
  function suicideWater (skip = new Set()) {
    const f = toFeet(state.me.pos)
    const area = walkableArea()
    for (const w of state.world.find(['water', 'flowing_water'], f, 32, 4000)) {
      if (!nextToWalkable(w, area)) continue // water we can't walk to (inside the rock, behind a wall)
      if (!canSeeBlock(w)) continue // no x-ray: only water we can see from here
      if (skip.has(`${w.x},${w.z}`)) continue
      if (w.y < f.y - 6 || w.y > f.y + 3) continue // far above or below us (a lake deep underground): can't walk there
      if (stillWater(w.x, w.y, w.z) && stillWater(w.x, w.y - 1, w.z) && stillWater(w.x, w.y - 2, w.z) && blockInfo(w.x, w.y + 1, w.z)?.air) return { x: w.x, y: w.y, z: w.z }
    }
    return null
  }
  // a spot we can walk to next to a deadly drop: { stand: node, edge: {x, z}, land: feet y at the bottom }
  function suicideCliff () {
    state.pf = state.pf || Object.assign(new Pathfinder(state.world), { breakLeaves: true })
    const r = state.pf.reach(toFeet(state.me.pos), 3000)
    if (!r) return null
    const need = deadlyDrop()
    const me = toFeet(state.me.pos)
    const nodes = [...r.nodes].sort((a, b) => dist2d(a, me) - dist2d(b, me))
    for (const n of nodes) {
      for (const [dx, dz] of DIRS4) {
        const x = n.x + dx; const z = n.z + dz
        let y = n.y; let ok = true
        for (const cy of [n.y, n.y + 1]) { const c = state.pf.cell(x, cy, z); if (!c || c.collide || c.water || c.bad) ok = false }
        if (!ok) continue
        while (y > n.y - 80) { // fall until something solid (water or unknown: no good)
          const c = state.pf.cell(x, y - 1, z)
          if (!c || c.water || c.bad || c.climb) { ok = false; break }
          if (c.collide) break
          y--
        }
        if (ok && n.F - y >= need) return { stand: n, edge: { x, z }, land: y }
      }
    }
    return null
  }
  // the way it would go now: { method, ... } or null
  function suicidePlan () {
    const w = suicideWater(new Set([...(state.badWater || new Map())].filter(([, until]) => until > Date.now()).map(([k]) => k)))
    if (w) return { method: 'drown', water: w, text: `물에 빠지기 (${w.x}, ${w.y}, ${w.z})` }
    const c = suicideCliff()
    if (c) return { method: 'fall', cliff: c, text: `낭떠러지에서 떨어지기 (${c.edge.x}, ${c.stand.y}, ${c.edge.z}, ${Math.round(c.stand.F - c.land)}칸)` }
    const item = placeableSlot(); const need = deadlyDrop()
    const have = item ? state.inventory.slice(0, 9).reduce((n, it) => n + (it && shortName(it.name) === item.name ? it.count : 0), 0) : 0
    if (item && have >= need) return { method: 'pillar', need, text: `블록 ${need}개 쌓고 떨어지기` }
    return null
  }
  function startSuicide (reply, tries = 0) {
    const plan = suicidePlan()
    if (!plan) return reply(`스스로 죽을 방법이 없어요: 근처(32칸)에 깊은 물도, 걸어갈 수 있는 ${deadlyDrop()}칸 넘는 낭떠러지도 없고, 단축바에 블록이 ${deadlyDrop()}개도 없어요 (용암은 아이템이 타서 안 써요)`)
    gotoTarget = null; followTarget = ''; cancelTasks()
    const s = state.suicide = { ...plan, phase: 'walk', reply, tries, startedAt: Date.now(), placed: 0 }
    brain.start(new SuicideJob(s))
    log('info', `스스로 죽기 시작: ${plan.text}`)
    reply(`${withRo(plan.text)} 죽을게요. 리스폰하면 거기서부터 다시 시작해요`)
    const fail = why => { if (state.suicide !== s) return; state.suicide = null; gotoTarget = null; s.result = 'failed'; brain.end(s.job, 'failed', why); log('warn', `스스로 죽기 실패: ${why}`); reply(`죽지 못했어요: ${why}`) }
    s.fail = fail
    if (plan.method === 'drown') {
      startGoto({ x: plan.water.x + 0.5, z: plan.water.z + 0.5 }, { silent: true, task: true, timeoutSec: 90, onDone: r => {
        if (state.suicide !== s) return
        // already in the water next to the spot (the path search can't start from under the surface): good enough
        const f = toFeet(state.me.pos)
        const inWater = state.pf?.isWater(Math.floor(f.x), Math.floor(f.y + 0.05), Math.floor(f.z)) && dist2d(f, { x: plan.water.x + 0.5, z: plan.water.z + 0.5 }) <= 3
        if (r !== 'arrived' && !inWater) return fail(`물까지 못 갔어요 (${r})`)
        if (f.y > plan.water.y + 2) return fail(`물 위쪽(높이 ${Math.round(f.y)})에 서 있어요. 물은 y=${plan.water.y} 에 있어요`) // standing over it (a lake under the ground)
        s.phase = 'drown'; s.since = Date.now()
      } })
    } else if (plan.method === 'fall') {
      const n = plan.cliff.stand
      startGoto({ x: n.x + 0.5, y: n.F, z: n.z + 0.5 }, { silent: true, task: true, timeoutSec: 90, onDone: r => {
        if (state.suicide !== s) return
        if (r !== 'arrived') return fail(`낭떠러지까지 못 갔어요 (${r})`)
        s.phase = 'fall'; s.edge = plan.cliff.edge; s.land = plan.cliff.land; s.vy = 0
      } })
    } else {
      s.phase = 'pillar'; s.base = toFeet(state.me.pos).y
      const up = () => {
        if (state.suicide !== s) return
        if (toFeet(state.me.pos).y - s.base >= s.need) { // high enough: step off the side with room
          const c = feetCell()
          for (const [dx, dz] of DIRS4) {
            if (!blockInfo(c.x + dx, c.y, c.z + dz)?.air || !blockInfo(c.x + dx, c.y + 1, c.z + dz)?.air) continue
            const g = state.world.groundBelow(c.x + dx + 0.5, c.y, c.z + dz + 0.5, 80)
            if (!g || g.name === 'air' || /water/.test(g.name)) continue
            s.phase = 'fall'; s.edge = { x: c.x + dx, z: c.z + dz }; s.land = g.y + 1; s.vy = 0
            return
          }
          return fail('기둥 옆으로 떨어질 곳이 없어요')
        }
        placeUnderFeet(r => {
          if (state.suicide !== s) return
          if (r !== 'ok') return fail(`블록을 못 쌓았어요 (${r})`)
          s.placed++; setTimeout(up, 300)
        })
      }
      up()
    }
  }
  // dying on purpose as a Brain job (docs/statemachine-plan.md, step 5): walk → drown / fall, or pillar → fall, then
  // wait. Walks and placing call back; the BODY table moves us (suicideTick). Ends done when we died (onDeath).
  class SuicideJob extends Job {
    constructor (s) { super('스스로 죽기'); this.s = s; s.job = this; this.order = 6 }
    tick () { return state.suicide === this.s ? 'running' : (this.s.result || 'failed') }
    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || state.suicide !== this.s) return
      log('info', '스스로 죽기 중지'); state.suicide = null; state.place = null
    }

    status () { return `스스로 죽기 중 (${this.s.text})` }
  }
  // drown / fall: we move ourselves (called from tick instead of walking)
  function suicideTick (s, inputs) {
    const me = state.me
    if (s.phase === 'drown') {
      // let go of the surface and sink to the bottom (sneak = swim down)
      // "arrived" may be on the bank next to it: step into the middle of the water first
      const w = s.water; const c = { x: w.x + 0.5, z: w.z + 0.5 }
      const d = dist2d(me.pos, c)
      let walking = false
      if (d > 0.15) {
        const step = Math.min(0.2, d); me.yaw = yawTo(me.pos, c); walking = true
        me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
      }
      inputs.push('sneak_down', 'sneaking', 'want_down')
      if (Math.floor(me.pos.x) === w.x && Math.floor(me.pos.z) === w.z) {
        let bottom = w.y
        while (bottom > -64 && /water/.test(blockInfo(w.x, bottom - 1, w.z)?.name || '')) bottom--
        me.pos.y = Math.max(bottom + EYE_HEIGHT, me.pos.y - 0.1)
      }
      me.pitch = 60; state.faceUntil = Date.now() + 1000
      // our air should be going down once we're under: if it isn't after 20s, we aren't really under water
      if (s.air0 == null && Math.floor(me.pos.x) === w.x && Math.floor(me.pos.z) === w.z) {
        s.air0 = state.me.air ?? null; s.underAt = Date.now()
        const col = [0, 1, 2, 3].map(d => `y${w.y - d}=${(state.world.layersAt(w.x, w.y - d, w.z) || ['?']).join('/')}`).join(' ')
        log('info', `물속으로 들어갔어요 (${fmt(toFeet(me.pos))}, 공기 ${s.air0 ?? '?'}) 물기둥: ${col}`)
      }
      // the server keeps us standing on top of it (not sinking): it isn't water we can sink in. Avoid it and try another
      const ls = state.moveDiag.lastServer
      if (s.underAt && Date.now() - s.underAt > 4000 && ls && Date.now() - ls.at < 1500 && toFeet(ls.pos).y > w.y + 0.5) {
        // the whole pool, not just this column (its neighbours behave the same; the next try picked the one beside it)
        state.badWater = state.badWater || new Map()
        const seen = new Set([`${w.x},${w.z}`]); const todo = [[w.x, w.z]]
        while (todo.length && seen.size < 400) {
          const [x, z] = todo.pop()
          for (const [dx, dz] of DIRS4) {
            const k = `${x + dx},${z + dz}`
            if (seen.has(k) || !/water/.test(blockInfo(x + dx, w.y, z + dz)?.name || '')) continue
            seen.add(k); todo.push([x + dx, z + dz])
          }
        }
        for (const k of seen) state.badWater.set(k, Date.now() + 30 * 60000)
        log('warn', `물에 안 가라앉아요: 서버에서는 (${w.x}, ${w.z}) 위 y=${toFeet(ls.pos).y.toFixed(1)} 에 서 있어요 → 30분 동안 이 물(${seen.size}칸)은 안 써요`)
        const reply = s.reply; const tries = (s.tries || 0) + 1
        s.fail(`(${w.x}, ${w.y}, ${w.z}) 물에 가라앉지 않아요 (서버에서는 그 위에 서 있어요)`)
        if (tries < 3) setTimeout(() => { if (!state.suicide && !state.dead) startSuicide(reply, tries) }, 500)
        return false
      }
      if (s.underAt && Date.now() - s.underAt > 20000 && s.air0 != null && state.me.air != null && state.me.air >= s.air0) {
        s.fail(`물속인데 숨(공기 ${state.me.air})이 줄지 않아요. 물이 얕은 것 같아요`)
        return false
      }
      if (!s.diagAt || Date.now() - s.diagAt > 5000) { // where we think we are vs what the server last said, and our air
        s.diagAt = Date.now()
        const ls = state.moveDiag.lastServer
        const eye = blockInfo(Math.floor(me.pos.x), Math.floor(me.pos.y), Math.floor(me.pos.z))?.name
        log('info', `물속 상태: 예측 ${fmt(toFeet(me.pos))}, 눈 칸 ${eye || '?'}, 공기 ${state.me.air ?? '?'}, 서버 마지막 보정 ${ls ? `${fmt(toFeet(ls.pos))} (${((Date.now() - ls.at) / 1000).toFixed(0)}초 전, ${ls.off.toFixed(1)}블록 차이)` : '없음'}, 보정 누적 ${state.moveDiag.corrections}회`)
      }
      if (Date.now() - s.since > 90000) s.fail(`물속에 90초 있었는데 안 죽었어요 (공기 ${state.me.air ?? '?'})`)
      return walking
    }
    if (s.phase === 'fall') {
      const c = { x: s.edge.x + 0.5, z: s.edge.z + 0.5 }
      let walking = false
      me.pitch = 0; state.faceUntil = Date.now() + 1000
      if (dist2d(me.pos, c) > 0.15) { // walk over the edge
        const d = dist2d(me.pos, c); const step = Math.min(0.2, d)
        me.yaw = yawTo(me.pos, c); walking = true
        me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
      }
      const f = toFeet(me.pos)
      if (Math.floor(f.x) === s.edge.x && Math.floor(f.z) === s.edge.z && f.y > s.land) { // falling
        me.pos.y += s.vy; s.vy = Math.max(-3.9, (s.vy - 0.08) * 0.98)
        if (me.pos.y - EYE_HEIGHT <= s.land) { me.pos.y = s.land + EYE_HEIGHT; s.phase = 'wait'; s.since = Date.now() }
      }
      return walking
    }
    if (s.phase === 'wait' && Date.now() - s.since > 5000) s.fail('떨어졌는데 안 죽었어요')
  }

  // a new order / !stop: what each task does is in its row of the task table (brain.track, near busyOtherwise)
  function cancelTasks () {
    brain.cancelAll()
    state.lowHpExplore = null
  }

  // ---- routes: several places / coordinates one after another ----
  // stops: [{ name, pos }]
  state.route = null
  function startRoute (stops, reply, loop = false) {
    cancelTasks()
    state.route = { stops, i: 0, reply, loop, laps: 0 }
    brain.start(new RouteJob(state.route))
    routeLeg()
  }
  // a route as a Brain job (docs/statemachine-plan.md, step 5): each leg is a walk whose onDone starts the next one
  // (routeLeg); state.route stays the job's data, and the job ends when the route does.
  class RouteJob extends Job {
    constructor (r) { super('경로 이동'); this.r = r; r.job = this; this.order = 10 }
    tick () { return state.route === this.r ? 'running' : (this.r.result || 'done') }
    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || state.route !== this.r) return
      log('info', '경로 이동 중지'); state.route = null
    }

    status () { const r = this.r; return `경로 이동 중 ${r.i + 1}/${r.stops.length}: ${r.stops[r.i]?.name ?? ''}${r.loop ? ' (반복)' : ''}` }
  }
  function routeLeg () {
    const r = state.route
    if (!r) return
    const s = r.stops[r.i]
    startGoto(s.pos, {
      silent: true,
      task: true,
      onDone: result => {
        if (state.route !== r) return
        const where = `${r.i + 1}/${r.stops.length} ${s.name}`
        if (result !== 'arrived') {
          const why = result === 'timeout' ? `${fmtTimeout(data.settings.move.timeoutSec)} 안에 못 갔어요` : '길을 못 찾았어요'
          r.reply(`경로 중단: ${where} 까지 ${why}. 지금 위치: ${fmt(toFeet(state.me.pos))}`)
          state.route = null; r.result = 'failed'; brain.end(r.job, 'failed', why)
          return
        }
        if (r.i + 1 < r.stops.length) {
          r.reply(`경유지 도착 (${where})`)
          r.i++; routeLeg(); return
        }
        if (r.loop && r.stops.length > 1) {
          r.laps++
          r.reply(`한 바퀴 돌았어요 (${r.laps}바퀴). 다시 처음으로`)
          r.i = 0; routeLeg(); return
        }
        r.reply(`경로 끝까지 도착했어요 (${where}): ${fmt(toFeet(state.me.pos))}`)
        state.route = null; brain.end(r.job, 'done')
      }
    })
  }
  // "집, 100 64 -20, 광산" → stops, or a string error
  function parseStops (text) {
    const parts = text.split(/\s*(?:,|->|→|>)\s*/).map(p => p.trim()).filter(Boolean)
    if (!parts.length) return '경유지를 적어주세요'
    const stops = []
    for (const p of parts) {
      const nums = p.split(/\s+/)
      if ((nums.length === 2 || nums.length === 3) && nums.every(a => Number.isFinite(Number(a)))) {
        const n = nums.map(Number)
        stops.push({ name: `(${nums.join(', ')})`, pos: n.length === 2 ? { x: n[0], z: n[1] } : { x: n[0], y: n[1], z: n[2] } })
        continue
      }
      const name = findPlaceName(p)
      if (!name) return `'${p}' 장소가 없어요 (장소 이름이나 x y z 좌표를 쉼표로 나눠 적어주세요)`
      stops.push({ name, pos: data.bookmarks[name] })
    }
    return stops
  }

  // ---- exploring: wander off toward chunks we haven't been to ----
  state.explore = null
  const chunkKey = (x, z) => `${Math.floor(x / 16)},${Math.floor(z / 16)}`
  // radius: null = no limit. trail: the spots we got to, so a dead end (3 tries that go nowhere) walks back along it
  // until somewhere new can be reached from there.
  const EXPLORE_TRIES = 3; const TRAIL_MAX = 1000
  function startExplore (radius, reply) {
    cancelTasks()
    const c = toFeet(state.me.pos)
    state.explore = { center: { x: c.x, z: c.z }, radius, visited: new Set([chunkKey(c.x, c.z)]), blocked: new Set(), reply, startedAt: Date.now(), heading: null, legs: 0, fails: 0, trail: [{ x: c.x, z: c.z }], backtracking: false, backtracks: 0 }
    brain.start(new ExploreJob(state.explore))
    exploreLeg()
  }
  // exploring as a Brain job (docs/statemachine-plan.md, step 5): legs and backtracking are walks whose onDone
  // picks the next one (exploreLeg / exploreBacktrack); the job's tick is the old once-a-second exploreTick. The
  // state.explore object is the job's data. Dying keeps it (e.dead) on the stack: after the respawn it carries on
  // from there (carryOn), straight away or once going back for our things — a job on top of it — is over.
  class ExploreJob extends Job {
    constructor (e) { super('탐험', { everyTicks: 20, offset: 10 }); this.e = e; e.job = this; this.order = 9 }
    tick () {
      const e = this.e
      if (state.explore !== e) return e.result || 'done'
      if (!state.dead && !e.dead) exploreTick()
      return state.explore === e ? 'running' : (e.result || 'done')
    }

    resume (ctx, child) { if (this.e.dead && child?.job instanceof RecoverJob && !state.dead) this.carryOn() }
    // after dying: carry on from the spawn point, remembering where we've been (the old trail is far away now)
    carryOn () {
      const e = this.e
      if (state.explore !== e || !e.dead) return
      const c = toFeet(state.me.pos)
      e.dead = false; e.visited.add(chunkKey(c.x, c.z))
      Object.assign(e, { heading: null, fails: 0, trail: [{ x: c.x, z: c.z }], backtracking: false, waiting: null, deaths: (e.deaths || 0) + 1 })
      e.reply(`다시 탐험할게요 (지금까지 ${e.visited.size}개 청크, 리스폰 위치 ${fmt(c)})`)
      log('info', `리스폰 후 탐험 다시 시작 (${e.deaths}번째)`)
      exploreLeg()
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || state.explore !== this.e) return
      log('info', '탐험 중지'); state.explore = null
    }

    status () { const e = this.e; return e.dead ? `탐험 중 (죽어서 리스폰 기다리는 중, ${e.visited.size}개 청크)` : `탐험 중 (${e.visited.size}개 청크${e.radius ? ', 반경 ' + e.radius : ''}${e.waiting ? ', 갇혀서 기다리는 중' : e.backtracking ? ', 막혀서 되돌아가는 중' : ''})` }
  }
  // the explore job ended by itself (it may be inside a walk's onDone, not its own tick)
  function endExplore (e, result, why) { if (state.explore === e) state.explore = null; e.result = result; if (e.job) brain.end(e.job, result, why) }
  // can't move on: stay put (keeping the trail) until someone gets us out, then carry on
  function exploreWait (e, why) {
    const f = toFeet(state.me.pos)
    e.waiting = { pos: { ...f }, since: Date.now(), checkedAt: Date.now() }
    e.backtracking = false; e.stillFails = 0
    log('info', `탐험: 갇혀서 기다려요 (${fmt(f)})${why ? `: ${why}` : ''}`)
    if (why) e.reply(`탐험 중에 갇혔어요 (${fmt(f)}): ${why}. ${PREFIX}tp 로 꺼내 주면 이어서 탐험할게요`)
  }
  function exploreTick () { // every second: note where we've been, stop when it's getting dangerous
    const e = state.explore
    if (!e || !state.me.pos) return
    if (e.waiting) {
      const f = toFeet(state.me.pos)
      const moved = dist3d(f, e.waiting.pos) > 3
      // every minute: maybe someone dug us a way out
      const opened = !moved && Date.now() - e.waiting.checkedAt > 60000 && (e.waiting.checkedAt = Date.now()) && !trappedHere()
      if (moved || opened) {
        e.waiting = null; e.fails = 0; e.heading = null; state.escapeFailed = null
        log('info', `탐험: ${moved ? '다른 곳으로 옮겨졌어요' : '길이 생겼어요'}. 탐험을 이어가요 (${fmt(f)})`)
        e.reply(`다시 움직일 수 있어서 탐험을 이어가요 (${fmt(f)})`)
        e.trail.push({ x: f.x, z: f.z })
        exploreLeg()
      }
      return
    }
    const k = chunkKey(state.me.pos.x, state.me.pos.z)
    if (!e.visited.has(k)) {
      e.visited.add(k)
      if (e.visited.size % 10 === 0) log('info', `탐험 중: ${e.visited.size}개 청크 둘러봤어요`)
    }
    if (state.me.health != null && state.me.health <= 8) {
      e.reply(`체력이 낮아서(${state.me.health}) 탐험을 멈춰요. 지금 위치: ${fmt(toFeet(state.me.pos))}`)
      endExplore(e, 'failed', '체력 낮음'); gotoTarget = null
      state.lowHpExplore = { e, at: Date.now() } // dying anyway soon after: carry on after respawn
    }
  }
  // feet height of the open ground at x,z (the highest solid block that isn't a tree, or the top of water), or null
  function surfaceFeet (x, z) {
    const col = state.world.columns?.get(`${x >> 4},${z >> 4}`)
    if (!col) return null
    for (let y = (col.maxY ?? 320) - 1; y > (col.minY ?? -64); y--) {
      const b = blockInfo(x, y, z)
      if (!b || b.air) continue
      if (/leaves|log$|wood$|vine|snow_layer|tallgrass|short_grass|flower/.test(b.name)) continue
      if (/water/.test(b.name) || b.solid) return y + 1
    }
    return null
  }
  function exploreTarget (e) { // the best unvisited spot around here, or null
    const me = toFeet(state.me.pos)
    let best = null
    for (let a = 0; a < 16; a++) {
      const ang = a * Math.PI / 8
      for (const d of [24, 40]) {
        const p = { x: me.x + Math.cos(ang) * d, z: me.z + Math.sin(ang) * d }
        if (e.radius && Math.hypot(p.x - e.center.x, p.z - e.center.z) > e.radius) continue
        const k = chunkKey(p.x, p.z)
        if (e.visited.has(k) || e.blocked.has(k)) continue
        let seen = 0 // visited chunks around it: fewer = more unexplored
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (e.visited.has(chunkKey(p.x + dx * 16, p.z + dz * 16))) seen++
        const turn = e.heading == null ? 0 : Math.abs(((ang - e.heading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI)
        const score = seen * 20 + turn * 8 + d * 0.3 + Math.random() * 4 // keep going roughly the same way
        if (!best || score < best.score) best = { ...p, ang, score }
      }
    }
    return best
  }
  function exploreLeg () {
    const e = state.explore
    if (!e) return
    const best = exploreTarget(e)
    if (!best) return exploreBacktrack(e, '근처에 안 가본 곳이 없어요')
    e.heading = best.ang; e.legs++
    // stay on the surface (the map is known for moving): aim at the ground under the open sky there, not a cave below
    const sx = Math.round(best.x); const sz = Math.round(best.z)
    const surf = surfaceFeet(sx, sz)
    startGoto({ x: sx + 0.5, y: surf ?? undefined, z: sz + 0.5 }, {
      yTol: 3,
      silent: true,
      task: true,
      timeoutSec: 90,
      onDone: result => {
        if (state.explore !== e) return
        if (result === 'trapped') return exploreWait(e, null) // stuck in a pit and couldn't get out (already said)
        if (result === 'arrived') {
          e.fails = 0
          const me = toFeet(state.me.pos)
          e.trail.push({ x: me.x, z: me.z })
          if (e.trail.length > TRAIL_MAX) e.trail.shift()
        } else {
          e.blocked.add(chunkKey(best.x, best.z)); e.heading = null; e.fails++
          if (e.fails >= EXPLORE_TRIES) return exploreBacktrack(e, `${EXPLORE_TRIES}번 시도했는데 길이 없어요`)
        }
        exploreLeg()
      }
    })
  }
  // walk back to the previous spot on the trail, then look for a new way from there
  function exploreBacktrack (e, why) {
    const me = toFeet(state.me.pos)
    while (e.trail.length && dist2d(e.trail.at(-1), me) < 8) e.trail.pop() // where we are now
    const back = e.trail.pop()
    if (!back) {
      e.reply(`${why}. 되돌아갈 길도 없어서 탐험을 멈춰요 (${e.visited.size}개 청크, 지금 위치 ${fmt(me)})`)
      endExplore(e, 'done', why)
      return
    }
    if (!e.backtracking) log('info', `탐험: ${why}. 왔던 길로 되돌아가요`)
    e.backtracking = true; e.backtracks++; e.heading = null; e.fails = 0
    const from = { ...me }
    startGoto({ x: Math.round(back.x) + 0.5, z: Math.round(back.z) + 0.5 }, {
      silent: true,
      task: true,
      timeoutSec: 90,
      onDone: result => {
        if (state.explore !== e) return
        if (result === 'trapped') { e.trail.push(back); return exploreWait(e, null) }
        if (result !== 'arrived') {
          // didn't even get going: going further back won't work any better, so keep the trail and wait for help
          if (dist2d(toFeet(state.me.pos), from) < 2) {
            e.stillFails = (e.stillFails || 0) + 1
            if (e.stillFails >= 3) { e.trail.push(back); return exploreWait(e, '되돌아갈 길로도 한 걸음도 못 움직여요') }
          } else e.stillFails = 0
          return exploreBacktrack(e, why) // can't get there: one more step back
        }
        e.stillFails = 0
        e.trail.push({ x: back.x, z: back.z })
        const next = exploreTarget(e)
        if (!next) return exploreBacktrack(e, why)
        e.backtracking = false
        log('info', `탐험: 되돌아가다가 새 길을 찾았어요 (${fmt(toFeet(state.me.pos))})`)
        exploreLeg()
      }
    })
  }

  function teleportTo (pos, reply) {
    gotoTarget = null; followTarget = ''; cancelTasks()
    runCommand(`/tp @s ${pos.x} ${pos.y} ${pos.z}`, reply)
  }

  // ---- commands (from game chat or the terminal) ----
  // `from` is the player who typed it ('' from the terminal), `reply` sends the answer back.
  function handleCommand (from, line, reply) {
    const [cmd, ...args] = line.split(/\s+/)
    const arg = args.join(' ')
    const who = arg || from
    const needName = () => { reply('이름을 같이 적어주세요 (터미널에서는 누가 말했는지 몰라요)'); return null }

    switch ((cmd || '').toLowerCase()) {
      case 'help':
        reply(`이동: ${PREFIX}follow [이름], ${PREFIX}goto <x> [y] <z>, ${PREFIX}tp [이름|장소|x y z], ${PREFIX}stop, ${PREFIX}stay [장소], ${PREFIX}unstay, ${PREFIX}suicide (스스로 죽어서 리스폰)`)
        reply(`장소: ${PREFIX}save <이름> [x y z], ${PREFIX}places, ${PREFIX}place <이름>, ${PREFIX}go <이름>, ${PREFIX}tp <이름>, ${PREFIX}rename <옛 이름> <새 이름>, ${PREFIX}delplace <이름>`)
        reply(`경로/탐험: ${PREFIX}route <장소|x y z>, <...> [loop], ${PREFIX}explore [반경] (기본: 거리 제한 없음), ${PREFIX}explore status`)
        reply(`지옥: ${PREFIX}portal [nether|overworld] (근처 지옥문으로 넘어가기), ${PREFIX}road <x1> <y> <z1> <x2> <z2> [over] (지옥 도로 파기), ${PREFIX}road stop|status|cancel, ${PREFIX}road chest <상자...>`)
        reply(`이동 설정: ${PREFIX}move [time <초|off> | sprint/swim/avoid/boat on/off]`)
        reply(`타기: ${PREFIX}ride [보트|마인카트|말|당나귀|노새|돼지|낙타|라마|스트라이더|...] (근처에 보이는 것에 타기, 기본 보트), ${PREFIX}ride leave (내리기), 보트 조종은 ${PREFIX}boat`)
        reply(`상태: ${PREFIX}status (한눈에 보기), ${PREFIX}health (체력·배고픔·공기), ${PREFIX}air (공기방울)`)
        reply(`블록: ${PREFIX}block [x y z], ${PREFIX}find <블록> [반경], ${PREFIX}world, ${PREFIX}biome [이름|all|alert on/off], ${PREFIX}sleep [반경], ${PREFIX}wake`)
        reply(`정보: ${PREFIX}pos, ${PREFIX}where <이름>, ${PREFIX}players, ${PREFIX}time, ${PREFIX}health, ${PREFIX}inv [all|log], ${PREFIX}remind <10m> <내용>, ${PREFIX}reminders`)
        reply(`먹기: ${PREFIX}eat (지금 먹기), ${PREFIX}autoeat [on|off|<배고픔 기준>] / 버리기: ${PREFIX}drop <아이템> [개수|all], ${PREFIX}drop slot <칸> [개수]`)
        reply(`방어구: ${PREFIX}armor (입은 것 보기), ${PREFIX}armor on|off (더 좋은 방어구를 받으면 알아서 입기, 기본 켜짐)`)
        reply(`상자: ${PREFIX}chest (목록), ${PREFIX}chest add <이름> [x y z], ${PREFIX}chest put <이름> <아이템...>, ${PREFIX}chest take <이름> <아이템> <개수>, ${PREFIX}chest go <이름> (가서 넣고 빼기), del/unput/untake/show`)
        reply(`죽었을 때: ${PREFIX}recover (상태·귀한 아이템 목록), ${PREFIX}recover on|off, ${PREFIX}recover add|remove <이름>, ${PREFIX}recover reset`)
        reply(`전투: ${PREFIX}combat (상태), ${PREFIX}combat on|off (다이아몬드 이상 검·도끼나 활로 적대적인 몹 사냥), ${PREFIX}combat style melee|ranged (근접/원거리 선호), ${PREFIX}combat shield on|off (방패), ${PREFIX}combat hunt on|off (돌 검 이상으로 야생 동물 사냥해서 음식 모으기, 기본 켜짐)`)
        reply(`알림 설정: ${PREFIX}mobs [add|remove <몹>|all|none], ${PREFIX}range [블록], ${PREFIX}weather [thunder|rain on|off], ${PREFIX}chat [quiet|all] (게임 채팅엔 필요한 것만 / 전부)`)
        if (multiBotHelp()) reply(multiBotHelp())
        break

      // ----- info -----
      case 'status': case '상태': {
        const me = state.me
        const doing = idleText(brain.describe())
        const others = [...state.online.values()].filter(n => n !== myName())
        reply(`${shared.host ? shared.host + ' 님 월드' : '월드'} / 위치 ${me.pos ? fmt(toFeet(me.pos)) : '?'}${biomeOf(me.pos) ? ` (${biomeOf(me.pos).ko})` : ''} / 체력 ${me.health == null ? '?' : Math.round(me.health)}/${Math.round(me.maxHealth)}, 배고픔 ${me.hunger == null ? '?' : Math.round(me.hunger)}/20, 공기 ${airText()} / ${doing} / 접속자: ${others.join(', ') || '없음'}`)
        break
      }
      case 'pos':
        reply(state.me.pos ? `봇 위치: ${fmt(toFeet(state.me.pos))}` : '아직 위치를 몰라요')
        break
      case 'where': {
        if (!who) return needName()
        const target = findPlayer(who)
        reply(target ? `${target.name}: ${fmt(toFeet(target.pos))} (봇과 ${dist3d(target.pos, state.me.pos).toFixed(0)}블록)` : `${who} 님이 근처에 안 보여요 (너무 멀면 위치를 못 받아요)`)
        break
      }
      case 'players': {
        const near = [...state.entities.values()].map(e => `${e.name}(${dist3d(e.pos, state.me.pos).toFixed(0)}m)`)
        const all = [...state.online.values()].filter(n => n !== myName())
        reply(`접속 중: ${all.join(', ') || '없음'} / 근처: ${near.join(', ') || '없음'}`)
        break
      }
      case 'time': {
        if (state.time == null) { reply('아직 시간 정보를 못 받았어요'); break }
        reply(`${gameDay(state.time)}일째 ${gameClock(state.time)} (${isNight(state.time) ? '밤' : '낮'}, ${weatherName(state.weather)}) / 현실 ${new Date().toLocaleTimeString('ko-KR')}`)
        break
      }
      case 'health': {
        const hp = state.me.health == null ? '?' : `${Math.round(state.me.health)}/${Math.round(state.me.maxHealth)}`
        const food = state.me.hunger == null ? '?' : `${Math.round(state.me.hunger)}/20`
        reply(`봇 체력 ${hp}, 배고픔 ${food}, 공기 ${airText()}`)
        break
      }
      case 'air': case '공기':
        reply(`봇 공기방울 ${airText()}`)
        break
      // !drop <아이템> [개수|all]   /   !drop slot <칸 번호 1-36> [개수|all]
      case 'drop': {
        if (state.dead) { reply('죽어 있어서 못 버려요'); break }
        if (!state.inventory.length) { reply('인벤토리 정보를 아직 못 받았어요'); break }
        let r
        if ((args[0] || '').toLowerCase() === 'slot' || args[0] === '칸') {
          const n = Number(args[1])
          const it = state.inventory[n - 1]
          if (!Number.isInteger(n) || n < 1 || n > 36 || !it) { reply(`${args[1] ?? '?'}번 칸이 비어 있거나 없는 칸이에요`); break }
          const c = args[2] === undefined || /^(all|전부|모두)$/i.test(args[2]) ? it.count : Math.min(it.count, Number(args[2]))
          if (!Number.isInteger(c) || c < 1) { reply('개수는 1 이상의 숫자나 all 로 적어주세요'); break }
          r = { plan: [{ slot: n - 1, count: c }], label: itemLabel(it.name), count: c }
        } else {
          const last = args.at(-1)
          const hasCount = args.length > 1 && (/^\d+$/.test(last) || /^(all|전부|모두)$/i.test(last))
          r = planDrop((hasCount ? args.slice(0, -1) : args).join(' '), hasCount ? last : undefined)
        }
        if (r.error) { reply(r.error); break }
        faceSpeaker(from)
        dropSlots(r.plan, r.label, reply)
        break
      }
      case 'eat':
        startEat('manual', reply)
        break
      // !chest                                  → list
      // !chest add <이름> [x y z]               → save a chest (no coordinates: the nearest chest the bot can see)
      // !chest del <이름>                        → forget it
      // !chest put <이름> <아이템> [아이템...]   → also put these in;   !chest unput <이름> <아이템>
      // !chest take <이름> <아이템> <개수>       → take out up to that many; !chest untake <이름> <아이템>
      // !chest show <이름> / !chest go <이름>    → see the rules / go and do it now
      case 'chest': case '상자': {
        const [sub = '', nm = '', ...rest] = args
        const fmtChest = (n, c) => `${n} (${c.x}, ${c.y}, ${c.z}) 넣기: ${c.put.length ? c.put.join(', ') : '없음'} / 빼기: ${Object.keys(c.take).length ? Object.entries(c.take).map(([k, v]) => `${k} ${v}개`).join(', ') : '없음'}`
        try {
          switch (sub.toLowerCase()) {
            case '': case 'list': case '목록': {
              const names = Object.keys(data.chests)
              if (!names.length) { reply(`정해진 상자가 없어요. ${PREFIX}chest add <이름> [x y z] 로 정해요 (좌표 없으면 봇 근처 상자)`); break }
              for (const n of names.slice(0, 10)) reply(fmtChest(n, data.chests[n]))
              if (!sub) reply(`${PREFIX}chest add|del|put|unput|take|untake|show|go <이름> ...`)
              break
            }
            case 'add': case 'save': case '추가': {
              if (!nm) { reply(`사용법: ${PREFIX}chest add <이름> [x y z]`); break }
              let pos
              if (rest.length >= 3 && rest.slice(0, 3).every(v => Number.isFinite(Number(v)))) pos = { x: Number(rest[0]), y: Number(rest[1]), z: Number(rest[2]) }
              else {
                const b = state.me.pos && nearestChest(6)
                if (!b) { reply('봇 근처(6블록 안)에 보이는 상자가 없어요. 좌표를 같이 적어주세요'); break }
                pos = b
              }
              const r = chests.save(nm, { ...pos, dim: state.world.dimension }, from || '터미널')
              reply(`'${r.name}' 상자를 ${r.overwritten ? '옮겼어요' : '정했어요'}: (${r.chest.x}, ${r.chest.y}, ${r.chest.z})`)
              break
            }
            case 'del': case 'remove': case '삭제': reply(`'${chests.remove(nm, from || '터미널')}' 상자를 지웠어요`); break
            case 'put': case '넣기': case 'unput': {
              const real = findChestName(nm); if (!real) throw new Error(`'${nm}' 상자가 없어요`)
              const items = rest.join(' ').split(/[,\s]+/).map(cleanItemKey).filter(Boolean)
              if (!items.length) throw new Error(`사용법: ${PREFIX}chest ${sub} <이름> <아이템> [아이템...]`)
              const cur = data.chests[real].put
              const put = sub.toLowerCase() === 'unput' ? cur.filter(x => !items.includes(x)) : [...cur, ...items]
              reply(fmtChest(real, chests.rules(real, { put }, from || '터미널').chest))
              break
            }
            case 'take': case '빼기': case 'untake': {
              const real = findChestName(nm); if (!real) throw new Error(`'${nm}' 상자가 없어요`)
              const take = { ...data.chests[real].take }
              if (sub.toLowerCase() === 'untake') { for (const k of rest.map(cleanItemKey)) delete take[k] } else {
                const n = Number(rest.at(-1)); const item = cleanItemKey(rest.slice(0, -1).join('_'))
                if (!item || !Number.isFinite(n)) throw new Error(`사용법: ${PREFIX}chest take <이름> <아이템> <개수>`)
                take[item] = n
              }
              reply(fmtChest(real, chests.rules(real, { take }, from || '터미널').chest))
              break
            }
            case 'show': case '보기': { const real = findChestName(nm); if (!real) throw new Error(`'${nm}' 상자가 없어요`); reply(fmtChest(real, data.chests[real])); break }
            case 'go': case 'run': case '정리': startChest(nm, reply); break
            default: reply(`사용법: ${PREFIX}chest [list|add|del|put|unput|take|untake|show|go] <이름> ...`)
          }
        } catch (err) { reply(err.message) }
        break
      }
      case 'recover': { // !recover [on|off|list|add <이름>|remove <이름>|reset]
        const R = data.settings.recover
        const a = (args[0] || '').toLowerCase(); const term = args.slice(1).join('').trim().toLowerCase()
        const key = t => RECOVER_ALIAS[t.replace(/\s+/g, '')] || t.replace(/^minecraft:/, '').replace(/\s+/g, '_')
        if (['on', '켬', '켜기'].includes(a)) { R.enabled = true; saveData(); reply('죽으면 귀한 아이템을 찾으러 죽은 자리로 먼저 갈게요') } else if (['off', '끔', '끄기'].includes(a)) { R.enabled = false; saveData(); reply('죽어도 아이템을 찾으러 가지 않을게요') } else if (['add', '추가'].includes(a)) {
          if (!term) { reply(`사용법: ${PREFIX}recover add <아이템 이름이나 그 일부> (예: diamond, 다이아, golden_apple, 인챈트)`); break }
          const k = key(term)
          if (R.items.includes(k)) reply(`'${k}'은(는) 이미 목록에 있어요`); else { R.items.push(k); saveData(); reply(`귀한 아이템 목록에 '${k}' 추가했어요 (이름에 ${k === '인챈트' ? '상관없이 인챈트된 것' : `'${k}'가 들어간 아이템`})`) }
        } else if (['remove', 'del', '삭제', '빼기'].includes(a)) {
          const k = key(term)
          if (!R.items.includes(k)) reply(`'${k}'은(는) 목록에 없어요. 지금 목록: ${R.items.join(', ')}`); else { R.items = R.items.filter(x => x !== k); saveData(); reply(`목록에서 '${k}' 뺐어요`) }
        } else if (['reset', '초기화'].includes(a)) { R.items = [...RECOVER_DEFAULT]; saveData(); reply(`귀한 아이템 목록을 기본으로 되돌렸어요: ${R.items.join(', ')}`) } else {
          const now = state.recover
          reply(`죽은 자리로 아이템 찾으러 가기: ${R.enabled === false ? '꺼짐' : '켜짐'} / 귀한 아이템: ${R.items.join(', ')}${now ? ` / 지금 찾으러 가는 중: ${lootText(now.items)}` : ''}`)
          if (!a) reply(`${PREFIX}recover on|off, ${PREFIX}recover add <이름>, ${PREFIX}recover remove <이름>, ${PREFIX}recover reset`)
        }
        break
      }
      case 'combat': { // !combat: status; !combat on|off; !combat hunt on|off (hunting animals for food)
        const a = (args[0] || '').toLowerCase(); const b = (args[1] || '').toLowerCase()
        const c = data.settings.combat
        const on = x => ['on', '켬', '켜기'].includes(x); const off = x => ['off', '끔', '끄기'].includes(x)
        if (a === 'style' || a === '스타일') {
          const st = /^(ranged|원거리|활|bow)$/.test(b) ? 'ranged' : /^(melee|근접|칼|sword)$/.test(b) ? 'melee' : null
          if (!st) { reply(`사용법: ${PREFIX}combat style melee|ranged (근접/원거리) · 지금: ${c.style === 'ranged' ? '원거리' : '근접'}`); break }
          c.style = st; saveData(); reply(st === 'ranged' ? '원거리를 선호할게요: 활과 화살이 있으면 떨어져서 쏘고, 바짝 붙으면 검으로 싸워요' : '근접을 선호할게요: 검·도끼로 싸우고, 근접 무기가 없을 때만 활을 써요'); break
        }
        if (a === 'shield' || a === '방패') {
          if (!on(b) && !off(b)) { reply(`사용법: ${PREFIX}combat shield on|off · 지금: ${c.shield === false ? '꺼짐' : '켜짐'}`); break }
          c.shield = on(b); saveData(); if (!c.shield) state.shieldUp = false
          reply(c.shield ? '방패가 있으면 왼손에 들고, 몹이 가까이 오면 막을게요' : '방패를 쓰지 않을게요'); break
        }
        if (a === 'hunt' && Number.isFinite(Number(b)) && b !== '') {
          const n = Math.round(Number(b)); if (n < 0 || n > 256) { reply('음식 개수는 0~256 사이로 적어주세요'); break }
          c.huntBelow = n; c.hunt = true; saveData(); reply(`음식이 ${n}개 이하일 때만 야생 동물을 사냥할게요`); break
        }
        if (a === 'hunt' && (on(b) || off(b))) { c.hunt = on(b); saveData(); reply(c.hunt ? '돌 검 이상이 있으면 야생 동물을 사냥해서 먹을 걸 모을게요' : '동물 사냥을 하지 않을게요'); break }
        if (on(a)) {
          c.enabled = true; saveData(); state.roam = null; state.combatAskAt = 0
          const w = bestWeapon()
          const withBow = hasBow()
          const arms = [w && w.tier >= 4 ? itemLabel(w.it.name) : null, withBow ? `활(화살 ${arrowCount()}개)` : null].filter(Boolean)
          reply(arms.length ? `전투 모드 켰어요 (${c.style === 'ranged' ? '원거리' : '근접'} 선호). ${withRo(arms.join(', '))} 적대적인 몹을 잡을게요 (가만히 있을 땐 주변을 돌아다니며 사냥, 이동 중엔 가까이 온 몹만)` : '전투 모드 켰어요. 다이아몬드 이상 검·도끼나 활과 화살이 있어야 싸울 수 있어요. 봇 근처에 던져 주세요')
          break
        }
        if (off(a)) {
          c.enabled = false; saveData(); state.roam = null
          if (state.hunt?.kind === 'combat') { state.hunt = null; if (gotoTarget?.hunt) { gotoTarget = null; state.nav = null } }
          reply('전투 모드 껐어요'); break
        }
        const w = bestWeapon(); const sw = bestWeapon(['sword'])
        const h = state.hunt && state.mobs.get(state.hunt.id)
        reply(`전투 모드 ${c.enabled ? '켜짐' : '꺼짐'} (${c.style === 'ranged' ? '원거리' : '근접'} 선호) / 무기: ${w ? `${itemLabel(w.it.name)}${w.tier >= 4 ? '' : ' (근접 전투엔 다이아몬드 이상 필요)'}` : '없음'} / 활: ${bowSlot() >= 0 ? `있음, 화살 ${arrowCount()}개` : '없음'} / 방패: ${hasShieldOff() ? '왼손에 듦' : state.inventory.some(it => it?.name === 'shield') ? '있음' : '없음'}${c.shield === false ? ' (안 씀)' : ''} / 동물 사냥 ${c.hunt === false ? '꺼짐' : `켜짐 (음식 ${c.huntBelow ?? 8}개 이하일 때, ${sw && sw.tier >= 2 ? `${itemLabel(sw.it.name)}, 지금 음식 ${foodCount()}개` : '돌 검 이상 필요'})`}${h ? ` / 지금 상대: ${mobLabel(shortName(h.type))}` : ''}`)
        break
      }
      case 'road': case '도로': case '지옥도로': { // !road x1 y z1 x2 z2 [over] | stop | status | cancel | chest <names>
        const words = arg ? arg.split(/\s+/) : []
        const sub = (words[0] || '').toLowerCase()
        if (!sub) {
          if (!data.road || !roadHere() || data.road.finishedAt) { reply(`사용법: ${PREFIX}road <x1> <y> <z1> <x2> <z2> [over] / ${PREFIX}road stop|status|cancel / ${PREFIX}road chest <상자 이름...>`); break }
          cancelTasks(); data.road.active = true; saveData()
          reply(`지옥 도로를 이어서 팔게요 (${data.road.done}/${data.road.len}블록)`)
          break
        }
        if (['stop', '멈춰', '정지', 'pause'].includes(sub)) { if (!data.road?.active) { reply('하고 있는 지옥 도로 작업이 없어요'); break } stopRoad(true); reply(`지옥 도로 작업을 멈췄어요 (${data.road.done}/${data.road.len}블록). ${PREFIX}road 로 이어서 해요`); break }
        if (['status', '상태'].includes(sub)) { reply(roadStatus()); break }
        if (sub === 'debug') { // what the road loop is waiting on (to find out why it stands still)
          const R = state.road; const now = Date.now()
          reply(`runtime ${R ? 'O' : 'X'} / busy ${R?.busy ? `${R.why} ${Math.round((now - R.busySince) / 1000)}초` : '-'} / 멈춘 지 ${R?.lastMoveAt ? Math.round((now - R.lastMoveAt) / 1000) + '초' : '-'} / wait ${R?.waitUntil > now ? Math.round((R.waitUntil - now) / 1000) + '초 ' + (R.waitWhy || '') : '-'} / retreat ${R?.retreat ? 'O' : '-'} / goto ${gotoTarget ? 'O' : '-'} stepIn ${state.stepIn ? 'O' : '-'} dig ${state.dig ? state.dig.phase : '-'} place ${state.place ? state.place.phase : '-'} hunt ${state.hunt ? 'O' : '-'} eat ${state.eat ? 'O' : '-'} weaponMove ${state.weaponMove ? 'O' : '-'} chest ${state.chestTask ? state.chestTask.phase : '-'} recover ${state.recover ? 'O' : '-'} deathLoot ${state.deathLoot ? 'O' : '-'} dimChange ${state.dimChange ? 'O' : '-'}`)
          break
        }
        if (['cancel', '취소', '삭제'].includes(sub)) { if (state.road) stopRoad(true); data.road = null; saveData(); reply('지옥 도로 작업을 지웠어요'); break }
        if (['chest', '상자'].includes(sub)) {
          const list = words.slice(1).join(' ').split(/\s*,\s*|\s+/).filter(Boolean)
          if (!list.length) { reply(`지옥 도로 보급 상자: ${(data.roadChests || []).join(', ') || '없음'} (바꾸기: ${PREFIX}road chest <상자 이름> [이름...], 지우기: ${PREFIX}road chest none)`); break }
          if (/^(none|없음)$/i.test(list[0])) { data.roadChests = []; saveData(); reply('지옥 도로 보급 상자를 지웠어요'); break }
          const real = list.map(n => findChestName(n))
          const bad = list.filter((n, i) => !real[i])
          if (bad.length) { reply(`없는 상자예요: ${bad.join(', ')} (${PREFIX}chest add <이름> 으로 먼저 정해요)`); break }
          data.roadChests = [...new Set(real)]; saveData()
          reply(`지옥 도로 보급 상자: ${data.roadChests.map(n => `${n}(${DIM_KO[data.chests[n].dim || 'overworld']})`).join(', ')}. 조약돌·다이아몬드 곡괭이·음식(·무기·방어구)을 여기서 꺼내 와요`)
          break
        }
        setupRoad(words, reply)
        break
      }
      case 'portal': case '지옥문': case '포탈': { // !portal [nether|overworld]: through the nearest nether portal
        const a = (arg || '').toLowerCase()
        const want = /^(nether|지옥|네더)$/.test(a) ? 'nether' : /^(overworld|over|오버월드|지상)$/.test(a) ? 'overworld' : otherDim(state.dimChange ? state.dimChange.from : state.world.dimension)
        if (!state.dimChange && state.world.dimension === want) { reply(`이미 ${DIM_KO[want]}에 있어요`); break }
        reply(`가까운 지옥문으로 ${DIM_KO[want]}에 갈게요`)
        cancelTasks()
        travelDim(want, r => reply(r === 'ok' ? `${DIM_KO[want]}에 왔어요: ${fmt(toFeet(state.me.pos))}` : `${DIM_KO[want]}에 못 갔어요: ${r}`)) // (no portal close by: walks to one we've used)
        break
      }
      case 'chat': case '채팅': { // !chat: what goes in the game chat; !chat quiet|all
        const a = (args[0] || '').toLowerCase()
        if (['quiet', '조용히', '필요한것만', 'off', '끔'].includes(a)) { data.settings.chat = 'quiet'; saveData(); reply('게임 채팅엔 명령어 답, 아이템 요청, 아침·밤 알림만 쓰고 나머지는 디스코드로 보낼게요'); break }
        if (['all', '전부', 'on', '켬'].includes(a)) { data.settings.chat = 'all'; saveData(); reply('하는 일을 전부 게임 채팅에도 쓸게요'); break }
        reply(`게임 채팅: ${data.settings.chat === 'all' ? '전부' : '필요한 것만 (명령어 답·아이템 요청·아침/밤 알림, 나머지는 디스코드)'} / 바꾸기: ${PREFIX}chat quiet|all`)
        break
      }
      case 'armor': { // !armor: what we wear and how good it is; !armor on|off: put on better armor by ourselves
        const a = (args[0] || '').toLowerCase()
        if (['on', '켬', '켜기'].includes(a)) { data.settings.autoArmor = true; saveData(); reply('더 좋은 방어구를 받으면 알아서 입을게요'); setTimeout(checkArmor, 100); break }
        if (['off', '끔', '끄기'].includes(a)) { data.settings.autoArmor = false; saveData(); reply('방어구를 알아서 입지 않을게요'); break }
        const worn = [0, 1, 2, 3].map(i => {
          const it = state.windows?.armor?.[i]; const sc = it && armorScore(it)
          return `${ARMOR_SLOTS[i]}: ${it ? `${itemLabel(it.name)} (${sc?.why || '?'})` : '없음'}`
        })
        reply(`방어구 자동 입기 ${data.settings.autoArmor === false ? '꺼짐' : '켜짐'} / ${worn.join(' / ')}`)
        if (data.settings.autoArmor !== false) checkArmor()
        break
      }
      case 'autoeat': {
        const ae = data.settings.autoEat
        const a = (args[0] || '').toLowerCase()
        try {
          if (!a) {
            const pick = pickFood()
            reply(`자동 먹기: ${ae.enabled ? `켜짐 (배고픔 ${ae.below} 이하일 때)` : '꺼짐'} / 지금 배고픔 ${state.me.hunger ?? '?'}/20 / 먹을 음식: ${pick ? `${pick.food.ko} x${pick.item.count}` : '없음'}`)
          } else if (['on', '켬', '켜기'].includes(a)) {
            updateSettings({ autoEat: { enabled: true } }, from || '터미널'); reply(`자동 먹기를 켰어요 (배고픔 ${ae.below} 이하일 때)`)
          } else if (['off', '끔', '끄기'].includes(a)) {
            updateSettings({ autoEat: { enabled: false } }, from || '터미널'); reply('자동 먹기를 껐어요')
          } else if (Number.isFinite(Number(a))) {
            updateSettings({ autoEat: { below: a, enabled: true } }, from || '터미널'); reply(`배고픔이 ${ae.below} 이하가 되면 먹을게요`)
          } else reply(`사용법: ${PREFIX}autoeat, ${PREFIX}autoeat on|off, ${PREFIX}autoeat <1~19>`)
        } catch (err) { reply(err.message) }
        break
      }
      // !inv: hotbar slot by slot + backpack totals; !inv all: every filled slot; !inv log: recent inventory packets
      case 'inv': {
        const mode = (args[0] || '').toLowerCase()
        const inv = state.inventory
        if (mode === 'log' || mode === '기록') {
          const ev = state.invEvents.slice(-5).map(e => e.text)
          reply(ev.length ? `최근 인벤토리 기록: ${ev.join(' / ')}`.slice(0, 480) : '서버에서 받은 인벤토리 정보가 아직 없어요')
          break
        }
        if (!inv.length) { reply('서버에서 받은 인벤토리 정보가 아직 없어요'); break }
        if (mode === 'all' || mode === '전체') {
          const filled = inv.map((it, i) => it && `${i < 9 ? '단축바' : '가방'}${i < 9 ? i + 1 : i - 8}:${itemLabel(it.name)} x${it.count}`).filter(Boolean)
          reply(filled.length ? filled.join(', ').slice(0, 480) : '인벤토리가 비어 있어요')
          break
        }
        const hotbar = inv.slice(0, 9).map((it, i) => `${i + 1}:${it ? `${itemLabel(it.name)} x${it.count}` : '-'}`).join(' ')
        const totals = new Map()
        for (const it of inv.slice(9)) if (it) totals.set(it.name, (totals.get(it.name) || 0) + it.count)
        const bag = [...totals].map(([n, c]) => `${itemLabel(n)} x${c}`).join(', ')
        const extra = []
        const armor = (state.windows.armor || []).filter(Boolean).map(it => itemLabel(it.name))
        const off = (state.windows.offhand || []).filter(Boolean).map(it => itemLabel(it.name))
        if (armor.length) extra.push(`갑옷: ${armor.join(', ')}`)
        if (off.length) extra.push(`왼손: ${off.join(', ')}`)
        reply(`단축바 ${hotbar} / 가방: ${bag || '비어 있음'}${extra.length ? ' / ' + extra.join(' / ') : ''}`.slice(0, 480))
        break
      }

      // ----- movement -----
      case 'goto': {
        if (args.length && !args.every(a => a !== '' && Number.isFinite(Number(a))) && findPlaceName(arg)) {
          return handleCommand(from, `go ${arg}`, reply) // "!goto <saved place>" works like !go
        }
        const n = args.map(Number)
        if (!(n.length === 2 || n.length === 3) || n.some(v => !Number.isFinite(v))) {
          reply(`사용법: ${PREFIX}goto <x> <z> 또는 ${PREFIX}goto <x> <y> <z>`); break
        }
        startGoto(n.length === 2 ? { x: n[0], z: n[1] } : { x: n[0], y: n[1], z: n[2] })
        reply(`(${args.join(', ')}) 로 걸어갈게요`)
        log('info', `좌표 이동 시작: ${args.join(', ')}`)
        break
      }
      case 'go': {
        const name = findPlaceName(arg)
        if (!name) { reply(`'${arg}' 장소가 없어요. ${PREFIX}places 로 목록을 확인하세요`); break }
        const place = data.bookmarks[name]
        startGoto(place)
        reply(`${name}(${fmt(place)}) 로 걸어갈게요`)
        log('info', `장소로 이동 시작: ${name}`)
        break
      }
      case 'tp': {
        // Needs cheats on + operator permission for the bot account
        if (args.length === 3 && args.every(a => /^~?-?\d*\.?\d*$/.test(a) && a !== '')) {
          gotoTarget = null; followTarget = ''; cancelTasks()
          runCommand(`/tp @s ${args.join(' ')}`, reply)
        } else if (findPlaceName(arg)) {
          teleportTo(data.bookmarks[findPlaceName(arg)], reply)
        } else {
          if (!who) return needName()
          gotoTarget = null; followTarget = ''; cancelTasks()
          runCommand(`/tp @s "${who.replace(/"/g, '')}"`, reply) // player name, may contain spaces
        }
        log('info', `텔레포트 요청: ${arg || from}`)
        break
      }
      case 'follow': {
        if (!who) return needName()
        if (state.sleeping) wake()
        gotoTarget = null; cancelTasks()
        followTarget = who
        const seen = findPlayer(who)
        reply(seen
          ? `${seen.name} 님을 따라갈게요 (${dist3d(seen.pos, state.me.pos).toFixed(0)}블록 떨어져 있어요)`
          : `${who} 님이 봇 근처에 안 보여요. 보이는 거리에 오면 따라갈게요`)
        log('info', `따라가기 시작: ${followTarget}${seen ? '' : ' (지금은 안 보임)'}`)
        state.moveDiag.startedAt = Date.now(); state.moveDiag.startPos = state.me.pos && { ...state.me.pos }; state.moveDiag.startCorr = state.moveDiag.corrections
        break
      }
      // !route 집, 100 64 -20, 광산 [loop]   → walk to each in turn
      case 'route': case '경로': {
        let text = arg; let loop = false
        if (/\s+(loop|반복)$/i.test(text)) { loop = true; text = text.replace(/\s+(loop|반복)$/i, '') }
        if (!text) {
          const r = state.route
          reply(r ? `경로 이동 중: ${r.stops.map((s, i) => (i === r.i ? `[${s.name}]` : s.name)).join(' → ')}${r.loop ? ' (반복)' : ''}` : `사용법: ${PREFIX}route <장소|x y z>, <장소|x y z>, ... [loop]`)
          break
        }
        const stops = parseStops(text)
        if (typeof stops === 'string') { reply(stops); break }
        reply(`경로 이동 시작: ${stops.map(s => s.name).join(' → ')}${loop ? ' (반복, 멈추려면 ' + PREFIX + 'stop)' : ''}`)
        log('info', `경로 이동: ${stops.map(s => s.name).join(' → ')}`)
        startRoute(stops, reply, loop)
        break
      }
      // !explore [반경]   → wander toward places the bot hasn't been (no limit unless a radius is given), !stop ends it
      case 'explore': case '탐험': {
        if (!state.me.pos) { reply('아직 봇 위치를 몰라요'); break }
        if (/^(status|상태)$/.test(arg)) {
          const e = state.explore
          if (e?.dead) { reply(`죽어서 리스폰을 기다리는 중이에요. 리스폰하면 다시 탐험해요 (${e.visited.size}개 청크)`); break }
          reply(e ? `탐험 중: ${e.visited.size}개 청크, ${formatDuration(Date.now() - e.startedAt)} 지났어요, 시작점에서 ${dist2d(toFeet(state.me.pos), e.center).toFixed(0)}블록${e.waiting ? `, 갇혀서 기다리는 중 (${formatDuration(Date.now() - e.waiting.since)}째, ${PREFIX}tp 로 꺼내 주세요)` : ''}${state.escape ? ', 구덩이에서 빠져나가는 중' : ''}${e.backtracking ? ', 길이 막혀서 왔던 길로 되돌아가는 중' : ''}${e.backtracks ? ` (되돌아간 횟수 ${e.backtracks})` : ''}` : '탐험 중이 아니에요')
          break
        }
        const r = arg ? Number(arg) : null
        if (arg && (!Number.isFinite(r) || r < 32)) { reply(`사용법: ${PREFIX}explore (거리 제한 없음) 또는 ${PREFIX}explore <반경 32 이상>, ${PREFIX}explore status, 멈추기 ${PREFIX}stop`); break }
        reply(`탐험 시작! ${r ? `여기서 ${r}블록 안의` : '거리 제한 없이'} 안 가본 곳을 돌아다닐게요. 길이 막히면 왔던 길로 되돌아가서 다른 길을 찾아요 (멈추기: ${PREFIX}stop, 체력이 8 이하가 되면 멈춰요)`)
        log('info', `탐험 시작: ${r ? '반경 ' + r : '거리 제한 없음'}`)
        startExplore(r, reply)
        break
      }
      // !boat [ride|go x z|leave|take]
      case 'ride': case '타기': { // !ride [보트|마인카트|말|...] / !ride leave
        const what = args.join(' ').trim()
        if (/^(leave|내리기|내려|off)$/i.test(what)) { leaveBoat(reply); break }
        startRide(what, reply)
        break
      }
      case 'boat': case '보트': {
        const [sub = '', ...rest] = args
        switch (sub.toLowerCase()) {
          case 'ride': case '타기': case '탑승': startBoatRide(reply); break
          case 'go': case '이동': {
            const n = rest.map(Number)
            if (n.length !== 2 || n.some(v => !Number.isFinite(v))) { reply(`사용법: ${PREFIX}boat go <x> <z>`); break }
            if (!state.boat?.riding) { reply(`먼저 ${PREFIX}boat ride 로 타야 해요`); break }
            state.boat.target = { x: n[0], z: n[1] }; state.boat.reply = reply; state.boat.bestLeft = null
            reply(`(${n[0]}, ${n[1]}) 쪽으로 노를 저을게요 (멈추기: ${PREFIX}boat stop)`)
            break
          }
          case 'stop': case '멈춤': if (state.boat?.riding) { state.boat.target = null; reply('노 젓기를 멈췄어요') } else reply('보트에 안 타 있어요'); break
          case 'leave': case '내리기': leaveBoat(reply); break
          case 'take': case '회수': takeBoat(reply); break
          default: {
            const b = state.boat
            reply(b?.riding ? `보트에 타 있어요: ${fmt(b.pos)}${b.target ? `, (${b.target.x}, ${b.target.z}) 로 가는 중` : ''}` : b ? `보트 ${b.phase === 'place' ? '놓는' : '타는'} 중` : '보트에 안 타 있어요')
            reply(`${PREFIX}boat ride (타기), ${PREFIX}boat go <x> <z>, ${PREFIX}boat stop, ${PREFIX}boat leave (내리기), ${PREFIX}boat take (부숴서 줍기)`)
          }
        }
        break
      }
      // !move                      → movement settings
      // !move time <초|분m|off>    → time limit for !goto / !go
      // !move sprint|swim|avoid on|off
      case 'timeout': return handleCommand(from, `move time ${arg}`, reply)
      case 'move': {
        const [what = '', val = ''] = args.map(a => a.toLowerCase())
        const onoff = v => (/^(on|켬|켜|true|1)$/.test(v) ? true : /^(off|끔|꺼|false|0)$/.test(v) ? false : null)
        try {
          if (!what) { reply(`${moveSummary()} (바꾸기: ${PREFIX}move time <초|off>, ${PREFIX}move sprint|swim|avoid|boat|escape on/off)`); break }
          if (what === 'time') {
            if (!val) { reply(`이동 제한 시간: ${fmtTimeout(data.settings.move.timeoutSec)}`); break }
            const mm = /^(\d+(?:\.\d+)?)(m|분|s|초)?$/.exec(val)
            const sec = /^(off|끔|없음|0)$/.test(val) ? 0 : mm ? Number(mm[1]) * (/m|분/.test(mm[2] || '') ? 60 : 1) : NaN
            updateSettings({ move: { timeoutSec: sec } }, from || '터미널')
            reply(`이동 제한 시간을 ${fmtTimeout(data.settings.move.timeoutSec)}(으)로 바꿨어요`)
            break
          }
          const key = { sprint: 'sprint', run: 'sprint', 달리기: 'sprint', swim: 'swim', 수영: 'swim', avoid: 'avoidMobs', 회피: 'avoidMobs', boat: 'boat', 보트: 'boat', escape: 'escape', 탈출: 'escape' }[what]
          const v = onoff(val)
          if (!key || v === null) { reply(`사용법: ${PREFIX}move time <초|off>, ${PREFIX}move sprint|swim|avoid|boat|escape on/off`); break }
          updateSettings({ move: { [key]: v } }, from || '터미널')
          reply(moveSummary())
        } catch (err) { reply(err.message) }
        break
      }
      case 'stop':
        followTarget = ''
        gotoTarget = null
        cancelTasks()
        if (state.boatTrip) { // stop a boat crossing: get out where we are
          state.boatTrip = null
          if (state.boat?.riding) client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(state.boat.boatId), has_position: false })
          state.boat = null
        } else if (state.boat) { if (state.boat.riding) { state.boat.target = null; state.boat.waypoints = null } else state.boat = null }
        state.sleepTask = null // also cancels walking to a bed
        state.nav = null
        state.dig = null; state.place = null
        reply(stayHere() ? `이동을 멈췄어요 (자리 지키기는 계속돼요. 끄려면 ${PREFIX}unstay)` : '이동을 멈췄어요')
        log('info', '이동 중지')
        break

      // !suicide: explains how it would die; !suicide yes: does it
      case 'suicide': case '자살': {
        if (!/^(yes|네|응|확인)$/i.test(args[0] || '')) {
          const plan = suicidePlan()
          reply(plan ? `${withRo(plan.text)} 죽을 수 있어요. 가진 아이템은 그 자리에 떨어뜨려요. 정말 하려면 ${PREFIX}${cmd} yes` : `지금은 스스로 죽을 방법이 없어요 (근처 깊은 물, 걸어갈 수 있는 ${deadlyDrop()}칸 넘는 낭떠러지, 단축바 블록 ${deadlyDrop()}개 중 하나가 필요해요)`)
          break
        }
        startSuicide(reply)
        break
      }

      // ----- blocks (world.js) -----
      // !block            → the block under whoever typed it (and under the bot)
      // !block x y z      → the block at those coordinates
      case 'block': {
        const w = state.world
        const show = (b, where) => (b ? `${where}: ${b.name}${Object.keys(b.properties || {}).length ? ` (${Object.entries(b.properties).slice(0, 3).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}` : `${where}: 그 위치의 땅 정보가 아직 없어요 (봇에게서 너무 멀어요)`)
        if (args.length === 3 && args.every(a => Number.isFinite(Number(a)))) {
          const [x, y, z] = args.map(Number)
          reply(show(w.blockAt(x, y, z), `(${x}, ${y}, ${z})`))
          break
        }
        const parts = []
        const speaker = from && findPlayer(arg || from)
        if (speaker) {
          const f = toFeet(speaker.pos); const g = w.groundBelow(f.x, f.y - 0.01, f.z)
          parts.push(show(g, `${speaker.name}님 발밑 y=${g?.y ?? '?'}`))
        } else if (arg) parts.push(`${arg}님이 봇 근처에 안 보여요`)
        if (state.me.pos) {
          const f = toFeet(state.me.pos); const g = w.groundBelow(f.x, f.y - 0.01, f.z)
          parts.push(show(g, `봇 발밑 y=${g?.y ?? '?'}`))
        }
        reply(parts.join(' / ') || '아직 위치를 몰라요')
        break
      }
      // !find <블록> [반경]  → nearest matching blocks around whoever typed it (or the bot)
      case 'find': {
        const w = state.world
        const r = Number(args.at(-1))
        const radius = Number.isFinite(r) && args.length > 1 ? Math.max(4, Math.min(96, r)) : 32
        const term = (Number.isFinite(r) && args.length > 1 ? args.slice(0, -1) : args).join(' ')
        if (!term) { reply(`사용법: ${PREFIX}find <블록> [반경] (예: ${PREFIX}find diamond 48, ${PREFIX}find 상자)`); break }
        const names = w.matchNames(BLOCK_ALIASES[term] || term)
        if (!names.length) { reply(`'${term}' 이름의 블록을 모르겠어요 (영어 ID로 써보세요, 예: iron_ore)`); break }
        const speaker = from && findPlayer(from)
        const origin = speaker ? toFeet(speaker.pos) : state.me.pos && toFeet(state.me.pos)
        if (!origin) { reply('아직 위치를 몰라요'); break }
        const found = w.find(names, origin, radius).filter(b => canSeeBlock(b, radius + 64)).slice(0, 200) // no x-ray: only what the bot can see
        if (!found.length) { reply(`${speaker ? speaker.name + '님' : '봇'} 주변 ${radius}블록 안에 봇 눈에 보이는 ${term} 없어요 (땅속이나 벽 너머는 못 봐요)`); break }
        const kinds = [...new Set(found.map(f => f.name))]
        const near = found.slice(0, 3).map(f => `${f.name} (${f.x}, ${f.y}, ${f.z}) ${f.distance.toFixed(0)}m`)
        reply(`${speaker ? speaker.name + '님' : '봇'} 주변 ${radius}블록: ${term} ${found.length}개${kinds.length > 1 ? ` (${kinds.join(', ')})` : ''} / 가까운 곳: ${near.join(', ')}`.slice(0, 480))
        log('info', `블록 찾기 '${term}': ${found.length}개`)
        break
      }
      case 'sleep': {
        const r = Number(arg)
        startSleep(Number.isFinite(r) && arg ? Math.max(4, Math.min(64, r)) : 24, reply)
        break
      }
      case 'wake':
        wake(reply)
        break
      // !biome            → the speaker's and the bot's biome
      // !biome <이름>      → that player's biome;  !biome all → everyone in view
      // !biome alert on|off → biome-change announcements
      case 'biome': {
        const a0 = (args[0] || '').toLowerCase()
        if (a0 === 'alert' || a0 === '알림') {
          const v = (args[1] || '').toLowerCase()
          if (!['on', 'off', '켬', '끔'].includes(v)) { reply(`바이옴 알림: ${data.settings.biomeAlerts ? '켜짐' : '꺼짐'} (바꾸려면 ${PREFIX}biome alert on|off)`); break }
          updateSettings({ biomeAlerts: v === 'on' || v === '켬' }, from || '터미널')
          reply(`바이옴 알림을 ${data.settings.biomeAlerts ? '켰어요' : '껐어요'}`)
          break
        }
        const line = (name, pos) => { const b = biomeOf(pos); return `${name}: ${b ? b.ko : '알 수 없음 (땅 정보 없음)'}` }
        if (a0 === 'all' || a0 === '전체') {
          const list = [line('봇', state.me.pos), ...[...state.entities.values()].map(e => line(e.name, e.pos))]
          reply(list.join(' / ').slice(0, 480))
          break
        }
        const parts = []
        const who = arg ? findPlayer(arg) : from && findPlayer(from)
        if (who) parts.push(line(`${who.name}님`, who.pos))
        else if (arg) parts.push(`${arg}님이 봇 근처에 안 보여요`)
        parts.push(line('봇', state.me.pos))
        reply(parts.join(' / '))
        break
      }
      case 'world': {
        const s = state.world.summary()
        reply(`불러온 땅: 청크 ${s.columns}개, 섹션 ${s.sections}개 (${s.dimension}${s.radiusChunks ? `, 반경 약 ${s.radiusChunks}청크` : ''})${s.errors ? `, 해석 오류 ${s.errors}건` : ''}`)
        break
      }

      // ----- places -----
      // !save <이름>          → the position of whoever typed it (bot's position if they're out of sight / terminal)
      // !save <이름> <x> <y> <z> → those coordinates
      case 'save': {
        if (!arg) { reply(`사용법: ${PREFIX}save <장소 이름> (지금 내 위치) 또는 ${PREFIX}save <장소 이름> <x> <y> <z>`); break }
        let name = arg; let pos; let source
        const tail = args.slice(-3)
        if (args.length >= 4 && tail.every(a => a !== '' && Number.isFinite(Number(a)))) {
          name = args.slice(0, -3).join(' ')
          pos = { x: +tail[0], y: +tail[1], z: +tail[2] }; source = '입력한 좌표'
        } else {
          const speaker = from && findPlayer(from)
          if (speaker) { pos = toFeet(speaker.pos); source = `${speaker.name}님 위치` } else if (state.me.pos) {
            pos = toFeet(state.me.pos); source = from ? `봇 위치 (${from}님이 봇 근처에 안 보여서)` : '봇 위치'
          } else { reply('아직 위치를 몰라요'); break }
        }
        try {
          const r = places.save(name, pos, from || '터미널')
          reply(`'${r.name}' ${r.overwritten ? '장소를 새 위치로 바꿨어요' : '장소를 저장했어요'}: ${fmt(r.pos)} (${source})`)
        } catch (err) { reply(err.message) }
        break
      }
      case 'places': {
        const list = Object.entries(data.bookmarks).map(([n, p]) => `${n}(${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})`)
        reply(list.length ? `저장된 장소 ${list.length}곳: ${list.join(', ')}`.slice(0, 480) : `저장된 장소가 없어요. ${PREFIX}save <장소 이름> 으로 저장하세요`)
        break
      }
      case 'place': {
        const name = findPlaceName(arg)
        if (!name) { reply(arg ? `'${arg}' 장소가 없어요` : `사용법: ${PREFIX}place <장소 이름>`); break }
        const p = data.bookmarks[name]
        const d = state.me.pos ? ` · 봇에서 ${dist2d(toFeet(state.me.pos), p).toFixed(0)}블록` : ''
        reply(`${name}: ${fmt(p)}${d}`)
        break
      }
      case 'delplace':
        try { reply(`'${places.remove(arg, from || '터미널')}' 장소를 지웠어요`) } catch (err) { reply(err.message) }
        break
      // !rename <옛 이름> <새 이름> — the old name may contain spaces; the longest matching saved name wins
      case 'rename': {
        const lower = arg.toLowerCase()
        const old = Object.keys(data.bookmarks).filter(n => lower.startsWith(n.toLowerCase() + ' ')).sort((a, b) => b.length - a.length)[0]
        if (!old) { reply(`사용법: ${PREFIX}rename <옛 이름> <새 이름>`); break }
        try {
          const r = places.rename(old, arg.slice(old.length + 1), from || '터미널')
          reply(`'${r.from}' 이름을 '${r.to}' (으)로 바꿨어요`)
        } catch (err) { reply(err.message) }
        break
      }

      // ----- stay (keep a spot occupied, e.g. to keep a farm's chunks running) -----
      case 'stay': {
        let pos
        if (arg) {
          pos = data.bookmarks[findPlaceName(arg)]
          if (!pos) { reply(`'${arg}' 장소가 없어요`); break }
        } else if (state.me.pos) {
          pos = toFeet(state.me.pos)
        } else { reply('아직 봇 위치를 몰라요'); break }
        data.stays[stayKey()] = { ...pos, dim: state.world.dimension }; saveData()
        followTarget = ''; gotoTarget = null; cancelTasks()
        reply(`이 자리(${fmt(pos)})를 지킬게요. 죽거나 재접속해도 돌아와요. 끄려면 ${PREFIX}unstay`)
        log('info', `자리 지키기: ${fmt(pos)}`)
        break
      }
      case 'unstay':
        delete data.stays[stayKey()]
        saveData()
        reply('자리 지키기를 껐어요 (이 월드)')
        log('info', '자리 지키기 해제')
        break

      // ----- alert settings -----
      case 'mobs': {
        const [sub, ...rest] = args
        const list = rest.join(' ').split(/[,，]/).map(x => x.trim()).filter(Boolean)
        const cur = data.settings.alertMobs
        try {
          switch ((sub || '').toLowerCase()) {
            case '':
            case 'list': {
              const names = cur.map(mobLabel)
              reply(`경고 몹 ${names.length}종 (범위 ${data.settings.alertRadius}블록): ${names.join(', ') || '없음'}`.slice(0, 480))
              return
            }
            case 'add': {
              const ids = list.map(resolveMob)
              const bad = list.filter((x, i) => !ids[i])
              if (!list.length || bad.length) { reply(`사용법: ${PREFIX}mobs add 엔더맨, 피글린 ${bad.length ? `(모르는 이름: ${bad.join(', ')})` : ''}`); return }
              updateSettings({ alertMobs: [...cur, ...ids] }, from || '터미널')
              reply(`추가했어요: ${ids.map(mobLabel).join(', ')} (지금 ${data.settings.alertMobs.length}종)`)
              return
            }
            case 'remove': case 'del': {
              const ids = list.map(resolveMob).filter(Boolean)
              if (!ids.length) { reply(`사용법: ${PREFIX}mobs remove 거미, 슬라임`); return }
              updateSettings({ alertMobs: cur.filter(m => !ids.includes(m)) }, from || '터미널')
              reply(`뺐어요: ${ids.map(mobLabel).join(', ')} (지금 ${data.settings.alertMobs.length}종)`)
              return
            }
            case 'all':
              updateSettings({ alertMobs: HOSTILE_IDS }, from || '터미널')
              reply(`적대적인 몹 ${HOSTILE_IDS.length}종 모두 경고할게요`)
              return
            case 'none': case 'off':
              updateSettings({ alertMobs: [] }, from || '터미널')
              reply(`몹 경고를 껐어요. 다시 켜려면 ${PREFIX}mobs all`)
              return
            default:
              reply(`사용법: ${PREFIX}mobs, ${PREFIX}mobs add <몹>, ${PREFIX}mobs remove <몹>, ${PREFIX}mobs all, ${PREFIX}mobs none`)
          }
        } catch (err) { reply(err.message) }
        break
      }
      case 'range': {
        if (!arg) { reply(`몹 인식 범위: ${data.settings.alertRadius}블록 (바꾸려면 ${PREFIX}range <${RADIUS_MIN}~${RADIUS_MAX}>)`); break }
        try {
          updateSettings({ alertRadius: arg }, from || '터미널')
          reply(`몹 인식 범위를 ${data.settings.alertRadius}블록으로 바꿨어요`)
        } catch (err) { reply(err.message) }
        break
      }
      case 'weather': {
        const [kindText, onText] = args.map(a => a.toLowerCase())
        const wa = data.settings.weatherAlerts
        if (!kindText) {
          reply(`지금 날씨: ${weatherName(state.weather)} / 알림: 뇌우 ${wa.thunder ? '켬' : '끔'}, 비 ${wa.rain ? '켬' : '끔'}`)
          break
        }
        const kind = { thunder: 'thunder', 뇌우: 'thunder', rain: 'rain', 비: 'rain' }[kindText]
        const on = { on: true, 켬: true, 켜기: true, off: false, 끔: false, 끄기: false }[onText]
        if (!kind || on === undefined) { reply(`사용법: ${PREFIX}weather thunder on|off, ${PREFIX}weather rain on|off`); break }
        updateSettings({ weatherAlerts: { [kind]: on } }, from || '터미널')
        reply(`${kind === 'thunder' ? '뇌우' : '비'} 알림을 ${on ? '켰어요' : '껐어요'}`)
        break
      }

      // ----- reminders -----
      case 'remind': {
        const [when, ...rest] = args
        const ms = parseDuration(when)
        const text = rest.join(' ')
        if (!ms || !text) { reply(`사용법: ${PREFIX}remind <10m|1h30m|45s> <내용>`); break }
        data.reminders.push({ id: randomUUID().slice(0, 8), due: Date.now() + ms, who: from, text }); saveData()
        reply(`${formatDuration(ms)} 뒤에 알려드릴게요: ${text}`)
        log('info', `알림 예약 (${formatDuration(ms)} 뒤): ${text}`)
        break
      }
      case 'reminders': {
        const list = data.reminders.map(r => `${r.text}(${formatDuration(r.due - Date.now())} 뒤)`)
        reply(list.length ? `예약된 알림: ${list.join(', ')}` : '예약된 알림이 없어요')
        break
      }
      default:
        reply(`모르는 명령어예요. ${PREFIX}help 를 입력해보세요`)
    }
  }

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

  function checkStay () {
    const spot = stayHere()
    if (!spot || followTarget || gotoTarget || Date.now() < state.stayCooldownUntil) return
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
  const BODY = [
    { name: '블록 캐기', wants: () => state.dig, step: (inputs, out) => { out.blockActions = digTick(state.dig); if (out.blockActions) inputs.push('block_action'); checkDig() } },
    { name: '구덩이 탈출', wants: () => state.escape?.move, step: (inputs, out) => { if (escapeMoveTick(state.escape, inputs)) out.forward = true } },
    { name: '스스로 죽기', wants: () => state.suicide && ['drown', 'fall', 'wait'].includes(state.suicide.phase), step: (inputs, out) => { if (suicideTick(state.suicide, inputs)) out.forward = true } },
    { name: '블록 놓기', wants: () => state.place && !state.eat, step: (inputs, out) => { out.placeJump = placeTick(state.place); checkPlace() } },
    { name: '들어가기', wants: () => state.stepIn, step: (inputs, out) => { if (stepInTick(inputs)) out.forward = true } }
  ]
  // checks run while alive, before moving, in this order: [every n ticks, at tick % n === offset, what]
  const WHILE_ALIVE = [
    [20n, 0n, () => { checkMobs(); if (!state.sleeping && !state.sleepTask) checkStay() }],
    [1n, 0n, () => noteDoorsWeAreIn()],
    [10n, 0n, () => closeDoorsBehind()],
    [20n, 10n, () => checkBiomes()], // (exploring: the ExploreJob's tick)
    // (getting on a boat, crossing water by boat: the BoardJob / BoatTripJob, every tick)
    [1n, 0n, () => { if (!state.sleeping) checkEat() }]
  ]
  // the tasks' own ticks, after walking is worked out, in this order (the old cadences: they time server answers)
  const TASK_TICKS = [
    [20n, 5n, () => watchAir()],
    [60n, 7n, () => { if (state.spawned) armorTick() }],
    [1n, 0n, () => brain.tick({}, state.tick)], // the Brain's jobs, each at its old cadence: hunting (5) alongside, then the main job (chest 5, portal 10, sleep 1 / bed 5 …), then the shield (4)
    [4n, 1n, () => noteTrail()]
  ]
  const runEvery = list => { for (const [n, at, fn] of list) if (state.tick % n === at) fn() }

  function tick () {
    if (!state.spawned || !state.me.pos) return
    state.tick++
    brain.observe() // (for how long each task has been going on: brain.describe)
    fireballTick()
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
      stopDistance = 1
      // arrived: horizontally close and, when the target has a height, at about that height (not on a roof above it)
      const levelOk = gotoTarget.y == null || Math.abs(toFeet(me.pos).y - gotoTarget.y) <= (gotoTarget.yTol ?? 0.5)
      if (!levelOk && dist2d(me.pos, target.pos) <= stopDistance) stopDistance = 0.2 // keep navigating to the right level
      if (levelOk && dist2d(me.pos, target.pos) <= 1) {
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
    if (state.eat) {
      target = null // stand still while eating
      if (!state.eat.flagSent) { inputs.push('start_using_item'); state.eat.flagSent = true }
      if (state.eat.authUse) { useTx = state.eat.authUse; state.eat.authUse = null; inputs.push('item_interact') }
    }
    if (state.dead) { state.dig = null; state.place = null }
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
    if (state.holdUntil > Date.now()) target = null // just corrected by the server: re-plan before walking on
    // a creeper close by: run away from it first (whatever we were doing carries on afterwards)
    const flee = !state.dead && !state.sleeping ? checkFlee() : null
    if (flee) { target = { pos: { x: flee.x, y: me.pos.y, z: flee.z } }; stopDistance = 1 }

    if (target && dist2d(me.pos, target.pos) > stopDistance && state.tick % 200n === 0n) {
      const d = state.moveDiag
      log('move', `이동 중: 예측 위치 ${fmt(toFeet(me.pos))}, 목표까지 ${dist2d(me.pos, target.pos).toFixed(1)}블록, 서버 보정 ${d.corrections}회 / 서버 위치 지정 ${d.serverMoves}회`)
    }
    // pick where to walk this tick: along a planned path when we know the terrain, else straight at the target
    let aim = null; let jump = false; let climb = null; let navInfo = null
    if (target && (dist2d(me.pos, target.pos) > stopDistance || (!flee && gotoTarget && gotoTarget.y != null && Math.abs(toFeet(me.pos).y - gotoTarget.y) > 0.5))) {
      const exact = gotoTarget && !flee
      const goalY = flee ? undefined : gotoTarget ? gotoTarget.y : target.pos.y - EYE_HEIGHT // feet height of the goal (players: eye - 1.62)
      // following a player: any spot near them is fine, height can differ more (they may be on a slab, jumping...)
      const nav = navInfo = navigate({ x: target.pos.x, y: goalY ?? undefined, z: target.pos.z, yTolerance: exact ? (gotoTarget.yTol ?? 0.5) : 1.6 }, exact ? 0.8 : flee ? 2 : Math.max(1, stopDistance - 1), me)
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
      }
      // (pathEnd of a partial path / blocked: stand still this tick; the next tick plans again)
    } else state.nav = null

    if (climb) {
      // stay centred on the ladder column; up: push toward the ladder's wall + jump; down: no input, slide down
      const c = climb.point
      me.pos.x += (c.x - me.pos.x) * 0.3; me.pos.z += (c.z - me.pos.z) * 0.3
      if (climb.climb === 'up') {
        me.yaw = climb.push ? -Math.atan2(climb.push[0], climb.push[1]) * 180 / Math.PI : yawTo(me.pos, c)
        me.pitch = -30
        move = { x: 0, z: 1 }
        inputs.push('up', 'jump_down', 'jumping', 'want_up')
        me.pos.y = Math.min(me.pos.y + 0.2, c.y + 0.3)
      } else {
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
      const canSprint = data.settings.move.sprint && far && !navInfo?.door && (state.me.hunger == null || state.me.hunger > 3)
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
      const stepLen = Math.min(swimFast ? 0.2 : inWater ? 0.1 : sprint ? 0.28 : 0.215, dist2d(me.pos, aim))
      me.pos = { x: me.pos.x + Math.sin(rad) * stepLen, y: me.pos.y, z: me.pos.z + Math.cos(rad) * stepLen }
      // our height estimate follows the path: fall toward a lower cell / rise onto a higher one when close
      if (aim.y !== undefined && dist2d(me.pos, aim) < 0.8) {
        if (aim.y < me.pos.y - 0.05) me.pos.y = Math.max(aim.y, me.pos.y - 0.5)
        else if (aim.y > me.pos.y + 0.05) me.pos.y = Math.min(aim.y, me.pos.y + (inWater ? 0.1 : 0.42)) // swimming up is slow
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
    if (state.tick % 20n === 5n) checkStuck(!!(target && (aim || climb || navInfo)) && !state.eat)
    if (!aim) {
      if (state.sprinting && !(state.stepIn?.quick && forward)) { inputs.push('stop_sprinting'); state.sprinting = false }
      if (state.swimming) { inputs.push('stop_swimming'); state.swimming = false }
      // standing still in deep water, or on the bottom with our head under: keep paddling up so we don't drown
      const fy = Math.floor(toFeet(me.pos).y + 0.05); const bx = Math.floor(me.pos.x); const bz = Math.floor(me.pos.z)
      const deep = state.pf?.isWater(bx, fy, bz) && state.pf.isWater(bx, fy - 1, bz)
      const headUnder = state.pf?.isWater(bx, Math.floor(me.pos.y), bz)
      if (!climb && state.suicide?.phase !== 'drown' && (deep || headUnder || underWaterByServer())) inputs.push('jump_down', 'jumping', 'want_up')
    }
    if (placeJump) inputs.push('jump_down', 'jumping', 'want_up', ...(placeJump === 'start' ? ['start_jumping'] : []))
    if (forward) { move = { x: 0, z: 1 }; inputs.push('up') }
    client.queue('player_auth_input', {
      pitch: me.pitch,
      yaw: me.yaw,
      position: me.pos,
      move_vector: move,
      head_yaw: me.yaw,
      input_data: inputs,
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

  // ---- what the terminal, reminders and web page use ----
  const api = {
    nearestChest: () => (state.me.pos ? nearestChest(6) : null),
    // leave properly so the server drops our session right away (otherwise the next start gets "server_id_conflict")
    leave: (why = '봇 종료') => { try { client.disconnect(why) } catch {} ; scheduleReconnect(why) },
    say,
    runCommand,
    handleCommand,
    name: () => myName(),
    blockAt: (x, y, z) => state.world.blockAt(x, y, z),
    // a top-down map around the bot for the web page (asked for: a way to see what the bots see). Each cell: the first
    // block looking down from a little above us (12 up; in the nether 3, under the roof) and its height relative to our
    // feet; -1 = terrain we don't have. Plus who and what is around, the way we're walking, places, chests, the road.
    mapView: (radius = 32) => {
      const me = state.me.pos; const w = state.world
      if (!me || !w || !state.spawned) return null
      const r = Math.max(8, Math.min(64, Math.round(Number(radius)) || 32))
      const fy = Math.floor(toFeet(me).y + 0.05)
      const dim = w.dimension || 'overworld'
      const top = fy + (dim === 'nether' ? 3 : 12); const bottom = fy - 24
      const bx = Math.floor(me.x); const bz = Math.floor(me.z); const size = 2 * r + 1
      const palette = []; const byName = new Map(); const bySid = new Map() // state id → palette index (-2: air)
      const cells = new Array(size * size).fill(-1); const heights = new Array(size * size).fill(0)
      for (let dz = -r; dz <= r; dz++) {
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
      const near = p => p && Math.abs(p.x - bx) <= r + 1 && Math.abs(p.z - bz) <= r + 1
      const at = p => ({ x: +p.x.toFixed(1), z: +p.z.toFixed(1) })
      const sameDim = p => (p?.dim || 'overworld') === dim
      const D = data.road
      return {
        r, center: { x: bx, z: bz }, dimension: dim, palette, cells, heights,
        me: { ...at(me), y: fy, yaw: state.me.yaw || 0 },
        players: [...state.entities.values()].filter(e => near(e.pos)).map(e => ({ name: e.name, ...at(e.pos) })),
        mobs: [...state.mobs.values()].filter(m => near(m.pos) && !NOT_A_MOB.test(shortName(m.type))).map(m => { const t = shortName(m.type); return { type: t, ko: MOB_KO.get(t) || OTHER_MOB_KO[t] || t, kind: HOSTILE_IDS.includes(t) ? 'hostile' : MOB_KO.has(t) ? 'neutral' : 'animal', named: !!m.named, ...at(m.pos) } }),
        items: [...state.droppedItems.values()].filter(it => near(it.pos)).slice(0, 100).map(it => ({ name: itemLabel(it.name), count: it.count, ...at(it.pos) })),
        path: state.nav?.path ? state.nav.path.slice(state.nav.i || 0, (state.nav.i || 0) + 300).map(p => ({ x: p.x + 0.5, z: p.z + 0.5 })) : [],
        goto: gotoTarget ? { x: gotoTarget.x, z: gotoTarget.z } : null,
        stay: sameDim(stayHere()) ? stayHere() : null,
        chests: Object.entries(data.chests || {}).filter(([, c]) => sameDim(c) && near(c)).map(([name, c]) => ({ name, x: c.x + 0.5, z: c.z + 0.5 })),
        places: Object.entries(data.bookmarks || {}).filter(([, p]) => p && Number.isFinite(p.x) && sameDim(p) && near(p)).map(([name, p]) => ({ name, ...at(p) })),
        road: D && roadHere() && dim === 'nether' ? { axis: D.axis, dir: D.dir, sx: D.sx, sz: D.sz, lat: D.lat, len: D.len, done: D.done, dug: D.dug ?? D.done } : null,
        doing: idleText(brain.describe())
      }
    },
    dimension: () => state.world.dimension,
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
        .map(m => ({ type: mobLabel(shortName(m.type)), distance: +dist3d(m.pos, state.me.pos).toFixed(1) })),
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
        armorInfo: [0, 1, 2, 3].map(i => { const it = state.windows.armor?.[i]; return it ? { name: itemLabel(it.name), why: armorScore(it)?.why || '', ...itemDetail(it) } : null }),
        offhand: (state.windows.offhand || []).map(slotView),
        selected: state.selectedSlot ?? null
      },
      invEvents: state.invEvents.slice(-15),
      eating: state.eat ? state.eat.food.ko : null,
      dead: !!state.dead,
      biome: biomeOf(state.me.pos),
      sleeping: !!state.sleeping,
      combat: (() => { const w = bestWeapon(); const h = state.hunt && state.mobs.get(state.hunt.id); return { weapon: w ? itemLabel(w.it.name) : null, canFight: !!(w && w.tier >= 4) || hasBow(), bow: bowSlot() >= 0, arrows: arrowCount(), shield: hasShieldOff() ? 'offhand' : state.inventory.some(it => it?.name === 'shield') ? 'inventory' : null, shieldUp: !!state.shieldUp, drawing: !!state.bow, target: h ? { kind: state.hunt.kind, mob: mobLabel(shortName(h.type)), hits: state.hunt.hits } : null, food: foodCount() } })(),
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
      road: data.road && roadHere() ? { done: data.road.done, len: data.road.len, active: !!data.road.active, finished: !!data.road.finishedAt, start: roadCell(data.road, 0, 0, data.road.y), end: roadCell(data.road, data.road.len - 1, 0, data.road.y), cobble: cobbleCount(), debris: data.road.stats?.debrisPicked || 0, waiting: !!(state.road?.waitUntil > Date.now()), doing: state.road?.why || null, chests: data.roadChests || [] } : null
    })
  }

  // ---- disconnect / reconnect ----
  function scheduleReconnect (reason) {
    if (state.ended) return // close() below re-emits 'close'; handle each client once
    state.ended = true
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
// !worlds, !connect [번호|친구 이름|auto], !disconnect, !webpass <비밀번호>|off, !tunnel on|off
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
      discordCommand(args, reply)
      return true
    case 'webpass':
      if (!guard) { reply('웹 페이지가 꺼져 있어요 (config webPort)'); return true }
      try {
        if (/^(off|끔)$/i.test(arg)) {
          if (tunnel?.want) tunnel.stop()
          guard.setPassword(null); reply('웹 비밀번호를 지웠어요 (이 PC에서만 열려요, 터널도 껐어요)')
        } else if (!arg) reply(`웹 비밀번호: ${guard.hasPassword() ? '설정됨' : '없음'} (${PREFIX}webpass <8글자 이상> / ${PREFIX}webpass off)`)
        else { guard.setPassword(arg); reply('웹 비밀번호를 바꿨어요. 로그인한 사람은 모두 다시 로그인해야 해요') }
      } catch (err) { reply(err.message) }
      return true
    case 'tunnel':
      if (!tunnel) { reply('웹 페이지가 꺼져 있어요 (config webPort)'); return true }
      try {
        const [sub, ...rest] = args
        if (/^token$/i.test(sub || '')) { // !tunnel token <cloudflare tunnel token> [https://고정 주소] | !tunnel token off
          if (/^(off|끔)$/i.test(rest[0] || '')) { data.web = { ...(data.web || {}), tunnelToken: undefined, tunnelUrl: undefined }; saveData(); reply('고정 터널 설정을 지웠어요 (다음부터 임시 주소)') } else if (!rest[0] || rest[0].length < 50) reply(`사용법: ${PREFIX}tunnel token <Cloudflare 터널 토큰> [https://내주소]`)
          else { data.web = { ...(data.web || {}), tunnelToken: rest[0], tunnelUrl: rest[1] || undefined }; saveData(); reply(`고정 터널 토큰을 저장했어요${rest[1] ? ` (주소 ${rest[1]})` : ''}. ${PREFIX}tunnel off 후 on 하면 적용돼요`) }
          return true
        }
        if (/^(on|켬|켜)$/i.test(arg)) { reply(startTunnel('터미널')) } else if (/^(off|끔|꺼)$/i.test(arg)) { tunnel.stop(); setTunnelWanted(false); reply('터널을 껐어요') } else {
          const t = tunnel.info()
          reply(`터널: ${t.state === 'on' ? '켜짐 ' + t.url : t.state === 'starting' ? '켜는 중' : '꺼짐'}${t.error ? ' (' + t.error + ')' : ''} (${PREFIX}tunnel on/off)`)
        }
      } catch (err) { reply(err.message) }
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
function discordOut (kind, text) { // kind: 'alert' (bot's own lines / connection), 'chat' (players), 'reply'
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
      return reply(`지금은 외부 접속 주소가 없어요 (터널 ${t?.state === 'starting' ? '켜는 중' : '꺼짐'})`)
    }
    if (['webpass', 'tunnel', 'discord'].includes(cmd)) return reply('이 명령어는 봇을 켠 PC 의 터미널에서만 돼요')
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
// places of the world we're in), discordIn (a Discord line meant for this bot), console (a terminal line).
// The bot sends: state (connection, world, gamertag), web (its internal port), discord (lines to post),
// join (entered a world), placesSet (places changed here), console (answers to terminal lines).
let siblings = [] // [{ alias, gamertag }]
if (MANAGED && data.placesSeeded) data.bookmarks = {} // the world's places arrive once we're in it
function ipcSend (msg) { if (MANAGED && process.connected !== false) { try { process.send(msg, () => {}) } catch {} } } // errors (manager gone) are ignored
const ONE_BOT_COMMANDS = /^(help|remind|reminders)$/i // with no bot name, only one of our bots in the world takes these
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
  if (!MANAGED) return
  // the first time, the places this bot saved before (one bot, one data.json) become the world's places
  const seed = !data.placesSeeded && Object.keys(data.bookmarks || {}).length ? data.bookmarks : null
  ipcSend({ t: 'join', worldKey: shared.worldKey, world: shared.world, host: shared.host, seed, chestSeed: Object.keys(data.chests).length ? data.chests : null })
  if (!data.placesSeeded) { data.placesSeeded = true; saveData() }
}
if (MANAGED) {
  process.on('message', msg => {
    try {
      if (msg?.t === 'siblings') siblings = Array.isArray(msg.list) ? msg.list : []
      else if (msg?.t === 'places' && msg.worldKey === shared.worldKey) {
        data.bookmarks = msg.places || {}; data.placesVersion++; saveData()
      } else if (msg?.t === 'chests' && msg.worldKey === shared.worldKey) {
        data.chests = msg.chests || {}; data.chestWorlds[shared.worldKey] = data.chests; data.chestsVersion++; saveData()
      } else if (msg?.t === 'discordIn') onDiscordMessage({ author: String(msg.author || '?'), content: String(msg.content || '') })
      else if (msg?.t === 'console') terminalLine(String(msg.line || ''), text => ipcSend({ t: 'console', id: msg.id, text: String(text) }))
    } catch (err) { log('error', `관리자 메시지 처리 실패: ${err.message}`) }
  })
  process.on('disconnect', () => shutdown()) // the manager went away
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

if (process.env.BOT_TEST) global.__botGlobal = { globalCommand, connectBot, disconnectBot, shared, discord, account }

// ---------- web status page ----------
let guard = null; let tunnel = null
function setTunnelWanted (on) { data.web = { ...(data.web || {}), tunnel: on }; saveData() }
function startTunnel (by) {
  if (!guard.hasPassword()) throw new Error(`먼저 웹 비밀번호를 정해주세요: 터미널에서 ${PREFIX}webpass <8글자 이상>`)
  tunnel.bin = tunnel.bin || Tunnel.findBin(ROOT, config.cloudflaredPath)
  tunnel.start()
  setTunnelWanted(true)
  log('info', `터널 켜기 (${by})`)
  return '터널을 켜는 중이에요. 몇 초 뒤 주소가 나와요 (웹 페이지 / 로그)'
}
if (config.webPort !== 0 || MANAGED) {
  // managed: an internal port on this PC only; the manager checks the password and forwards with BOT_WEB_KEY
  const port = MANAGED ? Number(process.env.BOT_WEB_PORT || 0) : config.webPort || 8080
  const host = MANAGED ? '127.0.0.1' : config.webHost || '127.0.0.1'
  guard = new WebGuard({ get: () => data.web?.password || null, set: v => { data.web = { ...(data.web || {}), password: v }; saveData() } }, log)
  // a new tunnel address (it changes every time the free tunnel starts): tell the Discord channel
  let toldUrl = null
  const onTunnelChange = info => {
    if (info.state !== 'on' || !info.url || info.url === toldUrl) return
    toldUrl = info.url
    discordOut('web', `🌐 웹 페이지 주소${data.web?.tunnelToken ? '' : '가 바뀌었어요'}: ${info.url} (비밀번호로 로그인)`)
  }
  tunnel = new Tunnel({ port, bin: Tunnel.findBin(ROOT, config.cloudflaredPath), log, onChange: onTunnelChange, named: () => (data.web?.tunnelToken ? { token: data.web.tunnelToken, url: data.web.tunnelUrl } : null) })
  if (data.web?.tunnel && guard.hasPassword() && !MANAGED) { try { tunnel.start() } catch (err) { log('warn', `터널을 못 켰어요: ${err.message}`) } }
  const page = fs.readFileSync(path.join(ROOT, 'status.html'))
  // JSON only: browsers must preflight a cross-site JSON POST, which this server never approves,
  // so other websites can't change anything through your browser.
  function readJson (req, res, handle) {
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(415, { error: 'JSON 으로 보내주세요' })
    let body = ''
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy() })
    req.on('end', () => {
      try { json(200, handle(JSON.parse(body || '{}'))) } catch (err) { json(400, { error: err.message }) }
    })
  }
  function readJsonAsync (req, res, handle) {
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)) }
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(415, { error: 'JSON 으로 보내주세요' })
    let body = ''
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy() })
    req.on('end', async () => {
      try { json(200, await handle(JSON.parse(body || '{}'))) } catch (err) { json(400, { error: err.message }) }
    })
  }
  const handler = (req, res) => {
    res.setHeader('x-frame-options', 'DENY')
    res.setHeader('referrer-policy', 'no-referrer')
    const sendJson = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)) }
    if (MANAGED) { // only the manager may talk to us (it did the login check)
      const key = Buffer.from(String(req.headers['x-bot-key'] || ''))
      const want = Buffer.from(String(process.env.BOT_WEB_KEY || ''))
      if (!want.length || key.length !== want.length || !require('crypto').timingSafeEqual(key, want)) return sendJson(403, { error: 'forbidden' })
    } else if (req.url === '/api/login' && req.method === 'POST') {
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
    if (!MANAGED && !guard.allowed(req)) {
      if (!guard.hasPassword()) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('비밀번호가 정해지지 않아서 외부에서는 열 수 없어요') }
      if (req.url.startsWith('/api/')) return sendJson(401, { error: '로그인이 필요해요', login: true })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(LOGIN_PAGE)
    }
    if (req.url === '/api/logout' && req.method === 'POST') { guard.logout(req); return sendJson(200, { ok: true }, { 'set-cookie': 'botsid=; Path=/; Max-Age=0' }) }
    // a terminal line (same as typing it in the bot's / manager's terminal): answers that come within a second
    if (req.url === '/api/console' && req.method === 'POST') {
      return readJsonAsync(req, res, async b => {
        const replies = []
        terminalLine(String(b.line || ''), t => replies.push(String(t)))
        await new Promise(resolve => setTimeout(resolve, 1000))
        return { ok: true, replies }
      })
    }
    if (req.url === '/api/worlds') {
      return listWorlds(false).then(list => sendJson(200, { worlds: list, target: targetHost() })).catch(err => sendJson(502, { error: `월드 목록을 못 가져왔어요: ${err.message}` }))
    }
    if (req.url === '/api/connect' && req.method === 'POST') return readJson(req, res, b => ({ ok: true, message: connectBot(b.host === undefined ? undefined : String(b.host ?? ''), '웹') }))
    if (req.url === '/api/disconnect' && req.method === 'POST') return readJson(req, res, () => { disconnectBot('웹'); return { ok: true, message: '접속을 끊었어요' } })
    if (req.url === '/api/account' && req.method === 'POST') {
      // Xbox account: { action: 'login' | 'cancel' | 'logout' }. Answers never contain tokens (see xboxaccount.js).
      return readJsonAsync(req, res, async b => {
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
      return readJson(req, res, b => {
        if (b.on) return { ok: true, message: startTunnel('웹') }
        tunnel.stop(); setTunnelWanted(false)
        return { ok: true, message: '터널을 껐어요' + (WebGuard.viaTunnel(req) ? ' (이 페이지도 곧 끊겨요)' : '') }
      })
    }
    if (req.url === '/api/items') { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ items: itemChoices(), groups: RECOVER_GROUPS })) }
    if (req.url === '/api/status') {
      const body = {
        connected: shared.connected,
        alias: ALIAS || null,
        conn: { status: shared.status, offline: shared.offline, target: targetHost() },
        discord: discord.info(),
        account: account.info(),
        web: { password: guard.hasPassword(), tunnel: tunnel.info(), tunnelAvailable: !!(tunnel.bin || Tunnel.findBin(ROOT, config.cloudflaredPath)), viaTunnel: WebGuard.viaTunnel(req) },
        world: shared.world,
        host: shared.host,
        since: shared.since,
        bot: current ? current.status() : null,
        places: data.bookmarks,
        placesVersion: data.placesVersion,
        chests: data.chests,
        chestsVersion: data.chestsVersion,
        stay: stayHere(),
        reminders: data.reminders.map(r => ({ text: r.text, who: r.who, inMs: r.due - Date.now() })),
        settings: data.settings,
        mobCatalog: MOB_CATALOG.map(([id, ko, hostile]) => ({ id, ko, hostile })),
        radiusRange: [RADIUS_MIN, RADIUS_MAX],
        log: recentLog
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    } else if (req.url === '/api/map' || req.url.startsWith('/api/map?')) {
      const q = new URL(req.url, 'http://x').searchParams
      const m = current ? current.mapView(Number(q.get('r')) || 32) : null
      res.writeHead(m ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(m || { error: '봇이 월드에 없어요' }))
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
          case 'save': { const r = chests.save(name, { ...pos, dim: pos?.dim || current?.dimension?.() }, '웹'); return { ok: true, message: `'${r.name}' 상자를 ${r.overwritten ? '옮겼어요' : '정했어요'}` } }
          case 'savenear': { // the nearest chest the bot can see
            if (!current) throw new Error('봇이 월드에 없어요')
            const b = current.nearestChest()
            if (!b) throw new Error('봇 근처(6블록 안)에 보이는 상자가 없어요')
            const r = chests.save(name, { ...b, dim: current.dimension() }, '웹')
            return { ok: true, message: `'${r.name}' 상자를 정했어요: (${r.chest.x}, ${r.chest.y}, ${r.chest.z})` }
          }
          case 'remove': return { ok: true, message: `'${chests.remove(name, '웹')}' 상자를 지웠어요` }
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
            const r = places.save(name, p, '웹')
            return { ok: true, message: `'${r.name}' 을(를) 봇 위치로 저장했어요` }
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
          const { alertMobs, alertRadius, weatherAlerts, autoEat, biomeAlerts, move, combat, autoArmor, recover, chat } = JSON.parse(body)
          updateSettings({ alertMobs, alertRadius, weatherAlerts, autoEat, biomeAlerts, move, combat, autoArmor, recover, chat }, '웹')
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
start()
