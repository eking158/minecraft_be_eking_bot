// 몹 한도 세기 (the web map tab: "한도에 드는 몹 15+@/200", under it "사라질 수 있음 12+@ · 안 사라짐 3+@ · 한도 밖 몹 4").
// Bedrock's global mob cap (200) holds back environmental spawning only, but what fills it is every mob of a kind with
// spawn rules in a ticking chunk, however it came to be — bred animals and named mobs too (MCPE-178663, MCPE-127387;
// minecraft.wiki "Mob spawning": "Only mobs that have spawn rules count toward the global cap"). Kinds without spawn
// rules (villagers, golems, traders, vexes, bosses) don't count at all: 한도 밖.
// What the game itself tells apart is persistence: a persistent mob never despawns, so it holds its place in the cap
// for good; the others go when no player is near. The server doesn't send the persistence flag, so a bot guesses it
// from what it can see (minecraft.wiki "Mob spawning", persistence):
//  - always persistent kinds: villagers, golems, allays, sniffers, happy ghasts, shulkers, evokers, vindicators,
//    piglin brutes, elder guardians, bosses
//  - someone's: a name tag, tamed, leashed, saddled (ridden), carrying a chest, in love (bred)
//  - picked up an item: holding or wearing something its kind never spawns with (SPAWN_GEAR: a zombie with a diamond
//    sword, rotten flesh or netherite boots) — this finds mobs that picked things up before the bot came too; or seen
//    with empty hands / other gear, then holding or wearing something new (later than the gear a mob comes with, see
//    SPAWN_GEAR_MS). Witches drinking potions don't count
//  - seen appearing within 24 blocks of a player while the bot was settled where it is: natural spawning never
//    happens that close, so most likely a spawn egg, /summon or breeding (persistent). Spawner mobs (a spawner within
//    a few blocks) despawn like natural ones; phantoms spawn right over a player
//  - anything else: can despawn (natural spawns, zombified piglins out of a nether portal, spawner mobs...)
// Only mobs in ticking chunks are counted (see ticking). Shared by bot.js (each mob) and manager.js (adding up what all
// the bots see, each mob once).

const NEAR = 24 // natural spawning: never closer to a player than this (blocks, spherical)
const SETTLE_MS = 10000 // after joining / a portal / a teleport the server sends every mob round us at once
const SPAWN_GEAR_MS = 3000 // equipment sent this soon after the mob itself: it came with it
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
const short = t => String(t || '').replace(/^minecraft:/, '')
const capped = type => CAPPED.has(short(type))

// always persistent (minecraft.wiki "Mob spawning": "Mobs with persistence do not despawn", the always-persistent list)
const ALWAYS_KEPT = new Set(['villager', 'villager_v2', 'iron_golem', 'snow_golem', 'allay', 'sniffer', 'happy_ghast', 'ghastling', 'shulker',
  'evocation_illager', 'vindicator', 'piglin_brute', 'elder_guardian', 'wither', 'ender_dragon', 'npc', 'agent'])
const NO_PICKUP = new Set(['witch']) // (their hands change all the time: potions)
const SPAWNS_NEAR_PLAYER = new Set(['phantom']) // (natural, though right by a player)

// what each kind may come with when it spawns (Bedrock; a little wider than the game's tables where unsure, so a mob's
// own gear is never taken for something it picked up): hand (main hand and off hand), armor (true: any leather /
// chain / iron / gold / diamond piece, plus a carved pumpkin or jack o'lantern on the head at Halloween). Kinds not
// here spawn with nothing: anything they hold was picked up (or put on them by a player: saddles, horse armor —
// those are someone's anyway)
const ARMOR = /^(leather|chainmail|copper|iron|golden|diamond)_(helmet|chestplate|leggings|boots)$|^(carved_pumpkin|lit_pumpkin)$/ // (copper: live 2026-12-19, a zombie in a copper helmet)
const ZOMBIE = { hand: ['iron_sword', 'iron_shovel'], armor: true }
const SKELETON = { hand: ['bow'], armor: true }
const SPAWN_GEAR = {
  zombie: ZOMBIE, husk: ZOMBIE, zombie_villager: ZOMBIE, zombie_villager_v2: ZOMBIE,
  drowned: { hand: ['trident', 'fishing_rod', 'nautilus_shell'], armor: true },
  skeleton: SKELETON, stray: SKELETON, bogged: SKELETON, parched: SKELETON,
  wither_skeleton: { hand: ['stone_sword', 'bow'], armor: true },
  zombie_pigman: { hand: ['golden_sword'], armor: true },
  piglin: { hand: ['golden_sword', 'crossbow'], armor: true },
  pillager: { hand: ['crossbow'], head: ['banner'] },
  vindicator: { hand: ['iron_axe'], head: ['banner'] }, evocation_illager: { head: ['banner'] },
  vex: { hand: ['iron_sword'] },
  fox: { hand: ['emerald', 'rabbit_foot', 'rabbit_hide', 'egg', 'wheat', 'leather', 'feather'] }
}
// a remembered pickup (data.json) that turns out to be gear this kind spawns with (the list was missing it): forget it
const spawnsWith = (type, item) => !/^#\d+$/.test(short(item)) && SPAWN_GEAR[short(type)] !== undefined && (!oddGear(type, item, 'hand') || ['helmet', 'chestplate', 'leggings', 'boots'].some(w => !oddGear(type, item, w)))
// item: its short name; where: 'hand' | 'helmet' | 'chestplate' | 'leggings' | 'boots' | 'body'
// → true when this kind never spawns with it (so it was picked up)
function oddGear (type, item, where) {
  const t = short(type); const it = short(item)
  if (!it || it === 'air' || NO_PICKUP.has(t) || ALWAYS_KEPT.has(t)) return false
  if (/^#\d+$/.test(it)) return false // (an item we can't name: don't guess)
  const g = SPAWN_GEAR[t]
  if (!g) return where === 'hand' // (a saddle, horse / wolf armour, a llama's carpet: put on by a player, seen as someone's already)
  // (spears: live 2026-12-19, 18 zombified piglins round a gold farm each with a golden spear — the new weapon kinds that
  //  hold a sword at spawn come with too; any spear for those, as the materials aren't known)
  if (where === 'hand') return !((g.hand || []).includes(it) || (/_spear$/.test(it) && (g.hand || []).some(h => /_sword$/.test(h))))
  if (where === 'helmet' && (g.head || []).some(h => it === h || it.endsWith('_' + h))) return false
  return where === 'body' ? true : !(g.armor && ARMOR.test(it))
}

const FLAG_WHY = [['named', '이름표'], ['tamed', '길들임'], ['owned', '길들임'], ['sitting', '길들임'], ['leashed', '목줄'], ['saddled', '안장'], ['chested', '상자를 멤'], ['inlove', '번식']]

// mob: { type, named, tamed, ..., appeared: 'near' | 'spawner' | 'pickup' | 'pickup:<item>' | undefined, pickedLabel }
// → { persistent: bool, why: Korean text ('' when nothing to say), capped: counts toward the global cap }
function classify (mob) {
  const t = short(mob.type)
  const c = capped(t)
  const kept = why => ({ persistent: true, why, capped: c })
  if (ALWAYS_KEPT.has(t)) return kept('원래 안 사라지는 몹')
  for (const [k, ko] of FLAG_WHY) if (mob[k]) return kept(ko)
  const a = String(mob.appeared || '')
  if (a.startsWith('pickup')) return kept(mob.pickedLabel ? `아이템 주움: ${mob.pickedLabel}` : '아이템 주움')
  if (a === 'near') return kept(`플레이어 ${NEAR}블록 안에서 나타남 (스폰 알·명령어·번식 등)`)
  if (a === 'spawner') return { persistent: false, why: '스포너 몹', capped: c }
  return { persistent: false, why: '', capped: c }
}

// a mob just sent to us (add_entity): did it appear close by? settled: the bot has been where it is for a while;
// d: how far the nearest player (a bot too) is; spawnerNear: a spawner block within a few blocks of it
function appeared ({ type, d, settled, spawnerNear }) {
  if (!settled || !Number.isFinite(d) || d >= NEAR) return undefined
  if (SPAWNS_NEAR_PLAYER.has(short(type))) return undefined
  return spawnerNear ? 'spawner' : 'near'
}

// mob_equipment / mob_armor_equipment for a mob: gear = { [slot]: item network id } as the mob has it now (kept on
// the mob), slot / id: what just came; seenAt: when the mob itself was sent to us. → true when it picked something up
// (a slot that was empty or held something else now holds an item, later than the mob's own gear arrives)
function pickedUp ({ type, gear, slot, id, seenAt, now = Date.now() }) {
  const before = gear[slot] || 0
  gear[slot] = id || 0
  if (!id || id === before) return false
  if (NO_PICKUP.has(short(type)) || ALWAYS_KEPT.has(short(type))) return false
  return now - (seenAt || 0) > SPAWN_GEAR_MS
}

// remember what we saw happen to a mob (unique id → 'near' | 'spawner' | 'pickup:<item>'): a mob keeps its unique id
// across reconnects
function keep (store, uid, how) {
  if (!uid || !how) return store || {}
  const out = { ...(store || {}) }
  delete out[uid]; out[uid] = how
  const keys = Object.keys(out)
  for (let i = 0; i < keys.length - MAX_KEPT; i++) delete out[keys[i]]
  return out
}

// the manager: every bot's { gone: [uid], kept: [uid], outside: [uid] } in one world and dimension (ticking chunks
// only; gone / kept: kinds that count toward the cap — can despawn / never despawns; outside: kinds that don't count)
// → counts, each mob once (one bot saw it become persistent: persistent, whatever the others think).
// total = gone + kept: what fills the 200
function addUp (lists) {
  const kept = new Set(); const gone = new Set(); const outside = new Set()
  for (const l of lists) for (const u of l?.outside || []) outside.add(String(u))
  for (const l of lists) for (const u of l?.kept || []) if (!outside.has(String(u))) kept.add(String(u))
  for (const l of lists) for (const u of l?.gone || []) if (!kept.has(String(u)) && !outside.has(String(u))) gone.add(String(u))
  return { total: gone.size + kept.size, gone: gone.size, kept: kept.size, outside: outside.size }
}

module.exports = { NEAR, SETTLE_MS, SPAWN_GEAR_MS, SIM_DEFAULT, CAPPED, ALWAYS_KEPT, SPAWN_GEAR, capped, classify, appeared, pickedUp, oddGear, spawnsWith, ticking, keep, addUp }
