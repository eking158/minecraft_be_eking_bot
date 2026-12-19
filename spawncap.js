// 몹 한도 세기 (the web map tab: "한도에 드는 몹 15+@/200", under it "자연 스폰 12+@ · 자연 스폰 아님 3+@ · 한도 밖
// 몹 4"). Bedrock's global mob cap (200) holds back environmental spawning only, but what fills it is every mob of a kind
// with spawn rules in a ticking chunk — bred animals and named mobs too (MCPE-178663, MCPE-127387; minecraft.wiki
// "Mob spawning": "Only mobs that have spawn rules count toward the global cap"). Kinds without spawn rules (villagers,
// golems, traders, vexes, bosses) don't count at all. Natural or not is shown apart; the server never says how a mob
// came to be, so without cheats a bot can only guess from what it sees:
//  - marks of a player: a name tag, tamed, leashed, saddled, carrying a chest, in love (bred) → not natural
//  - kinds that never spawn on their own (villagers, golems, traders, bosses, vexes...) → not natural
//  - seen appearing within 24 blocks of a player, while the bot was settled where it is (not just joined, through a
//    portal or teleported): natural spawning never happens that close (minecraft.wiki "Mob spawning": 24 to 44/128
//    blocks from the player) — so it came out of an egg, a command, a spawner, breeding, a split slime or a
//    conversion. Phantoms are the exception: they spawn right over a player who hasn't slept
//  - anything else: natural (as far as we can tell)
// Only mobs in ticking chunks are counted (see ticking below). Shared by bot.js (each mob) and manager.js (adding up what all the bots see, each mob once).

const NEAR = 24 // natural spawning: never closer to a player than this (blocks, spherical)
const SETTLE_MS = 10000 // after joining / a portal / a teleport the server sends every mob round us at once
const MAX_KEPT = 5000
const SIM_DEFAULT = 6 // the server's simulation distance (chunks): config.simulationDistance

// Only mobs in ticking chunks count toward the global cap ("mobs not ticked do not count"). A player ticks the chunks
// round it out to the simulation distance; the server sends a bot chunks (and their mobs) further out than that
// (~10 chunks), where nothing moves. A chunk ticks when its centre is within sim × 16 blocks of a player (as the
// spawning: "does not run in chunks whose center exceeds 96 blocks from the player" at 6).
// pos: the mob; players: positions of every player we know of (the bot itself too); sim: chunks
function ticking (pos, players, sim = SIM_DEFAULT) {
  const cx = (Math.floor(pos.x) >> 4) * 16 + 8; const cz = (Math.floor(pos.z) >> 4) * 16 + 8
  const r = sim * 16
  return players.some(p => p && Math.hypot(cx - p.x, cz - p.z) <= r)
}

// kinds that count toward the global cap: those with spawn rules (minecraft.wiki "Mob spawning", the Bedrock mob cap
// table's ambient / animal / cat / monster / pillager / water animal lists; Bedrock ids). Zombie villagers and cave
// spiders aren't there (MCPE-62030: zombie villagers don't count)
const CAPPED = new Set([
  'bat',
  'armadillo', 'bee', 'camel', 'chicken', 'cow', 'dolphin', 'donkey', 'fox', 'frog', 'glow_squid', 'goat', 'hoglin', 'horse', 'llama',
  'mooshroom', 'nautilus', 'ocelot', 'panda', 'parrot', 'pig', 'polar_bear', 'rabbit', 'sheep', 'squid', 'strider', 'turtle', 'wolf', 'cat',
  'blaze', 'bogged', 'camel_husk', 'creeper', 'drowned', 'enderman', 'frostbite', 'ghast', 'guardian', 'husk', 'magma_cube', 'parched',
  'phantom', 'piglin', 'skeleton', 'slime', 'spider', 'stray', 'sulfur_cube', 'witch', 'wither_skeleton', 'zombie', 'zombie_horse', 'zombie_pigman',
  'pillager',
  'axolotl', 'cod', 'pufferfish', 'salmon', 'tropicalfish'
])
const capped = type => CAPPED.has(String(type || '').replace(/^minecraft:/, ''))

// kinds that don't spawn naturally (each: why, shown on the map)
const NEVER = {
  villager: '주민', villager_v2: '주민', wandering_trader: '떠돌이 상인', trader_llama: '상인 라마',
  iron_golem: '철 골렘', snow_golem: '눈 골렘', allay: '알레이', sniffer: '스니퍼', happy_ghast: '행복한 가스트', ghastling: '아기 가스트',
  wither: '위더', ender_dragon: '엔더 드래곤', elder_guardian: '엘더 가디언', shulker: '셜커', warden: '워든', creaking: '삐걱이',
  breeze: '브리즈', vex: '벡스', evocation_illager: '소환사', vindicator: '변명자', piglin_brute: '난폭한 피글린',
  tadpole: '올챙이', npc: 'NPC', agent: '에이전트'
}
const SPAWNS_NEAR_PLAYER = new Set(['phantom']) // (natural, though right by a player)

const FLAG_WHY = [['named', '이름표'], ['tamed', '길들임'], ['owned', '길들임'], ['sitting', '길들임'], ['leashed', '목줄'], ['saddled', '안장'], ['chested', '상자를 멤'], ['inlove', '번식']]

// mob: { type (short id), named, tamed, ... , appeared: 'near' | 'spawner' | undefined }
// → { natural: bool, why: Korean text, capped: counts toward the global cap }
function classify (mob) {
  const t = String(mob.type || '').replace(/^minecraft:/, '')
  const c = capped(t)
  if (NEVER[t]) return { natural: false, why: '자연 스폰으로 안 생기는 몹', capped: c }
  for (const [k, ko] of FLAG_WHY) if (mob[k]) return { natural: false, why: ko, capped: c }
  if (mob.appeared === 'spawner') return { natural: false, why: '스포너 옆에서 나타남', capped: c }
  if (mob.appeared === 'near') return { natural: false, why: `플레이어 ${NEAR}블록 안에서 나타남 (스폰 알·명령어·번식·변신 등)`, capped: c }
  if (Number.isFinite(mob.firstD)) return { natural: true, why: `처음 볼 때 플레이어에게서 ${Math.round(mob.firstD)}블록`, capped: c }
  return { natural: true, why: '봇이 오기 전부터 있던 몹', capped: c }
}

// a mob just sent to us (add_entity): did it appear close by? settled: the bot has been where it is for a while;
// d: how far the nearest player (a bot too) is; spawnerNear: a spawner block within a few blocks of it
function appeared ({ type, d, settled, spawnerNear }) {
  if (!settled || !Number.isFinite(d) || d >= NEAR) return undefined
  if (SPAWNS_NEAR_PLAYER.has(String(type || '').replace(/^minecraft:/, ''))) return undefined
  return spawnerNear ? 'spawner' : 'near'
}

// remember mobs seen appearing (unique id → 'near' | 'spawner'): a mob keeps its unique id across reconnects
function keep (store, uid, how) {
  if (!uid || !how) return store || {}
  const out = { ...(store || {}) }
  delete out[uid]; out[uid] = how
  const keys = Object.keys(out)
  for (let i = 0; i < keys.length - MAX_KEPT; i++) delete out[keys[i]]
  return out
}

// the manager: every bot's { natural: [uid], other: [uid], outside: [uid] } in one world and dimension (ticking chunks
// only; natural / other: kinds that count toward the cap, outside: kinds that don't) → counts, each mob once (one bot
// saw it appear next to a player: not natural, whatever the others think). total = natural + other: what fills the 200
function addUp (lists) {
  const other = new Set(); const natural = new Set(); const outside = new Set()
  for (const l of lists) for (const u of l?.outside || []) outside.add(String(u))
  for (const l of lists) for (const u of l?.other || []) if (!outside.has(String(u))) other.add(String(u))
  for (const l of lists) for (const u of l?.natural || []) if (!other.has(String(u)) && !outside.has(String(u))) natural.add(String(u))
  return { total: natural.size + other.size, natural: natural.size, other: other.size, outside: outside.size }
}

module.exports = { NEAR, SETTLE_MS, SIM_DEFAULT, NEVER, CAPPED, capped, classify, appeared, ticking, keep, addUp }
