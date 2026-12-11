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
  // ---- KIT (generated by tools/split-task.js: what the task files use) ----
  const bot = {
    get aimAt () { return aimAt },
    get ARMOR_KO_MAT () { return ARMOR_KO_MAT },
    get armorEnchants () { return armorEnchants },
    get askInventory () { return askInventory },
    get bestToolFor () { return bestToolFor },
    get bestWeapon () { return bestWeapon },
    get blockInfo () { return blockInfo },
    get brain () { return brain },
    get busyOtherwise () { return busyOtherwise },
    get cancelTasks () { return cancelTasks },
    get canSeeBlock () { return canSeeBlock },
    get canSeeMob () { return canSeeMob },
    get ChestJob () { return ChestJob },
    get chestStandCell () { return chestStandCell },
    get clickBlock () { return clickBlock },
    get client () { return client },
    get closeInvScreen () { return closeInvScreen },
    get COMBAT_MIN_HEALTH () { return COMBAT_MIN_HEALTH },
    get combatOn () { return combatOn },
    get config () { return config },
    get data () { return data }, set data (v) { data = v },
    get digBlock () { return digBlock },
    get digFace () { return digFace },
    get digSec () { return digSec },
    get digWalkTo () { return digWalkTo },
    get DIM_KO () { return DIM_KO },
    get DIRS4 () { return DIRS4 },
    get dist2d () { return dist2d },
    get dist3d () { return dist3d },
    get dropSlots () { return dropSlots },
    get endGoto () { return endGoto },
    get equipRequest () { return equipRequest },
    get EYE_HEIGHT () { return EYE_HEIGHT },
    get FACE_DIRS () { return FACE_DIRS },
    get feetCell () { return feetCell },
    get findChestName () { return findChestName },
    get findPlaceName () { return findPlaceName },
    get findPlayer () { return findPlayer },
    get findVisible () { return findVisible },
    get finishChestMove () { return finishChestMove },
    get finishEquip () { return finishEquip },
    get finishOffhand () { return finishOffhand },
    get finishWeaponMove () { return finishWeaponMove },
    get fmt () { return fmt },
    get fmtTimeout () { return fmtTimeout },
    get followTarget () { return followTarget }, set followTarget (v) { followTarget = v },
    get FOOD () { return FOOD },
    get FOOD_ANIMALS () { return FOOD_ANIMALS },
    get foodCount () { return foodCount },
    get FOODS () { return FOODS },
    get gotoTarget () { return gotoTarget }, set gotoTarget (v) { gotoTarget = v },
    get hasBow () { return hasBow },
    get HIT_EVERY_MS () { return HIT_EVERY_MS },
    get hitEntity () { return hitEntity },
    get holdWeapon () { return holdWeapon },
    get HOSTILE_IDS () { return HOSTILE_IDS },
    get isNight () { return isNight },
    get itemLabel () { return itemLabel },
    get itemNbt () { return itemNbt },
    get log () { return log },
    get MELEE_TARGETS () { return MELEE_TARGETS },
    get mobLabel () { return mobLabel },
    get myName () { return myName },
    get NATURAL () { return NATURAL },
    get navigate () { return navigate },
    get nbtVal () { return nbtVal },
    get nextToWalkable () { return nextToWalkable },
    get notePortal () { return notePortal },
    get notify () { return notify },
    get onTheMove () { return onTheMove },
    get pitchTo () { return pitchTo },
    get placeableSlot () { return placeableSlot },
    get placeAt () { return placeAt },
    get placeUnderFeet () { return placeUnderFeet },
    get portalsHere () { return portalsHere },
    get PREFIX () { return PREFIX },
    get REACH () { return REACH },
    get RECOVER_ALIAS () { return RECOVER_ALIAS },
    get RecoverJob () { return RecoverJob },
    get ROAD_JUNK () { return ROAD_JUNK },
    get roadHereActive () { return roadHereActive },
    get runCommand () { return runCommand },
    get saveData () { return saveData },
    get say () { return say },
    get selectSlot () { return selectSlot },
    get sendStackRequest () { return sendStackRequest },
    get shared () { return shared },
    get shortName () { return shortName },
    get startChestJob () { return startChestJob },
    get startEat () { return startEat },
    get startGoto () { return startGoto },
    get startRecover () { return startRecover },
    get state () { return state },
    get toFeet () { return toFeet },
    get toolLeft () { return toolLeft },
    get trappedHere () { return trappedHere },
    get travelDim () { return travelDim },
    get TravelJob () { return TravelJob },
    get useItemData () { return useItemData },
    get walkableArea () { return walkableArea },
    get walkOnto () { return walkOnto },
    get wildAnimal () { return wildAnimal },
    get withEul () { return withEul },
    get withI () { return withI },
    get withRo () { return withRo },
    get yawTo () { return yawTo }
  }
  // ---- KIT end ----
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

  const { checkEat, onHungerChanged, onInventoryChanged, pickFood, startEat, useItemData } = require('./tasks/eat')(bot)

  const { dropSlots, sendStackRequest } = require('./tasks/items')(bot)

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

  const { arrowCount, bowSlot, closeInvScreen, finishOffhand, finishWeaponMove, hasBow, hasShieldOff, holdWeapon, onMobGone, onMobHurt, shieldTick } = require('./tasks/combat')(bot)

  const { RecoverJob, lootText, noteDeathLoot, noteValuables, startRecover } = require('./tasks/recover')(bot)

  const { ChestJob, chestStandCell, finishChestMove, nearestChest, startChest, startChestJob } = require('./tasks/chest')(bot)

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

  const { clickBlock, nextToWalkable, onBedMessage, onSleepingFlag, startSleep, wake, walkableArea } = require('./tasks/sleep')(bot)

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

  const { aimAt, boatSlot, boatTick, cantSteer, checkBoatTrip, fireballTick, hitEntity, isBoatType, leaveBoat, maybeBoatTrip, mountTick, onBoatAdded, onEntityLink, rideLabel, rideTick, startBoatRide, startRide, takeBoat } = require('./tasks/boat')(bot)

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

  const { DIRS4, NATURAL, escapeMoveTick, escapeThenResume, trappedHere } = require('./tasks/escape')(bot)

  const { TravelJob, onDimensionArrived, otherDim, sendStillInput, stepInTick, travelDim, walkOnto } = require('./tasks/portal')(bot)

  const { ROAD_JUNK, cobbleCount, digWalkTo, notePortal, noteTrail, portalsHere, roadCell, roadHere, roadNeeds, roadStatus, setupRoad, stopRoad, toolLeft } = require('./tasks/road')(bot)

  const { deadlyDrop, startSuicide, suicidePlan, suicideTick } = require('./tasks/suicide')(bot)

  // a new order / !stop: what each task does is in its row of the task table (brain.track, near busyOtherwise)
  function cancelTasks () {
    brain.cancelAll()
    state.lowHpExplore = null
  }

  const { ExploreJob, parseStops, startExplore, startRoute, teleportTo } = require('./tasks/explore')(bot)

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
