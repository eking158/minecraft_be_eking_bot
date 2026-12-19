// "모을 몹 알림": mobs someone is collecting (e.g. "샴 고양이", "한대 돼지", "사막 사서 주민"). When a wild one of them is
// within its radius of a bot, the game chat and Discord (with @everyone) are told once per mob (its unique id stays
// the same across reconnects: live 2026-12-18, 154 of 154 mobs). Shared by bot.js (standalone) and manager.js (all bots).

const RADIUS_DEFAULT = 32
const RADIUS_MAX = 128
const MAX_TERMS = 30
const MAX_SEEN = 5000 // per world

const norm = s => String(s || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, ' ')
const despace = s => norm(s).replace(/[\s()]/g, '')
const tokens = s => norm(s).replace(/[()]/g, ' ').split(' ').filter(Boolean)

// a term names a known mob when it ends with that mob's Korean name ("샴 고양이" → 고양이) or is its id ("cat")
function knownTerm (term, catalog) {
  const t = norm(term); const d = despace(term)
  if (!t || t.length > 40) return false
  return catalog.some(({ id, ko }) => t === id || (ko && d.endsWith(despace(ko))))
}

// does the watch term fit this mob? mob: { id, base (Korean name of the kind), ko (whole name: "평원 사서 주민") }
// "주민" → every villager, "사서 주민" → librarians of any biome, "사막 주민" → desert villagers, but "주민" is
// not a zombie villager ("좀비 주민": its kind's name has to be the end of the term)
function matches (term, { id, base, ko }) {
  const t = norm(term)
  if (!t) return false
  if (t === id) return true
  const name = ko || base || id
  if (despace(t) === despace(name) || despace(t) === despace(String(name).replace(/\s*\(.*\)\s*$/, ''))) return true
  const tt = tokens(t); const nt = tokens(name); const bt = tokens(base || id)
  if (bt.length > tt.length || bt.some((w, i) => tt[tt.length - bt.length + i] !== w)) return false
  let j = 0
  for (const w of nt) if (w === tt[j]) j++
  return j === tt.length
}

const hangulLast = w => { const m = /([가-힣])[^가-힣]*$/.exec(String(w)); return m ? m[1].charCodeAt(0) - 0xac00 : -1 }
const withI = w => `${w}${hangulLast(w) >= 0 && hangulLast(w) % 28 ? '이' : '가'}`
const withEun = w => `${w}${hangulLast(w) >= 0 && hangulLast(w) % 28 ? '은' : '는'}`

// "Yee 158 주변 32블록 이내에 샴 고양이 2마리가 있습니다" (no coordinates: asked for 2026-12-18)
function hitText ({ who, radius, ko, count }) {
  const what = count > 1 ? `${ko} ${count}마리` : ko
  return `${who} 주변 ${radius}블록 이내에 ${withI(what)} 있습니다`
}

// new hits (not told before in this world) grouped per name: the lines to say; seen ({ key: time }) is updated;
// newKeys (when given) gets the keys told now (the bot that told keeps an eye on those mobs — goneText)
function takeHits (seen, who, hits, now = Date.now(), newKeys = null) {
  const groups = new Map()
  for (const h of hits || []) {
    const key = String(h.key || '')
    if (!key || seen[key]) continue
    seen[key] = now
    if (newKeys) newKeys.push(key)
    const g = groups.get(h.ko) || { ko: h.ko, radius: h.radius, count: 0, pos: h.pos, d: Infinity }
    g.count++
    if ((h.d ?? 0) < g.d) { g.d = h.d ?? 0; g.pos = h.pos }
    groups.set(h.ko, g)
  }
  const keys = Object.keys(seen)
  if (keys.length > MAX_SEEN) for (const k of keys.sort((a, b) => seen[a] - seen[b]).slice(0, keys.length - MAX_SEEN)) delete seen[k]
  return [...groups.values()].map(g => hitText({ who, ...g }))
}

// A watched mob that was told about and then went out of the bot's sight (asked for 2026-12-19: a zombie nautilus
// told at 6:55 was gone from the map before 7:17, and the logs couldn't say why). why: 'died' (its death animation
// came first), 'far' (the server stopped sending it: out of the bot's view — it went off, or the bot did), 'despawn'
// (gone while close to the bot without dying: the server removed it). Coordinates stay out of the chat / Discord
// line (asked for 2026-12-18) — they go to the log and the map's "last seen" marks.
const GONE_FAR = 96 // (blocks from the bot: farther than this the server just stops sending it)
function goneWhy ({ died, d }) { return died ? 'died' : d >= GONE_FAR ? 'far' : 'despawn' }
function goneText ({ who, ko, d, why, mins }) {
  const dist = `${Math.round(d)}블록`
  const since = mins >= 1 ? ` (알린 지 ${Math.round(mins)}분)` : ''
  if (why === 'died') return `${withI(ko)} 죽었어요 · ${who}에서 ${dist}${since}`
  if (why === 'far') return `${withI(ko)} ${who}에게서 ${dist} 멀어져서 안 보여요${since}`
  return `${withI(ko)} ${who} ${dist} 앞에서 사라졌어요 (죽지 않았는데 없어짐: 서버가 없앤 것 같아요)${since}`
}
// the map's "last seen" marks: kept an hour, the newest 30 per list
const GONE_KEEP_MS = 60 * 60 * 1000
function keepGone (list, rec, now = Date.now()) {
  const out = (list || []).filter(g => now - g.at < GONE_KEEP_MS && !(g.u && g.u === rec.u))
  out.push(rec)
  return out.slice(-30)
}
const freshGone = (list, now = Date.now()) => (list || []).filter(g => now - g.at < GONE_KEEP_MS)

function cleanList (list) {
  if (!Array.isArray(list)) throw new Error('몹 알림 목록이 이상해요')
  const out = []
  for (const x of list) {
    const name = norm(x?.name)
    if (!name || name.length > 40) throw new Error('몹 이름은 1~40글자로 적어주세요')
    const r = x.radius === undefined || x.radius === null || x.radius === '' ? RADIUS_DEFAULT : Number(x.radius)
    if (!Number.isFinite(r) || r < 1 || r > RADIUS_MAX) throw new Error(`알림 반경은 1~${RADIUS_MAX} 블록이에요`)
    if (!out.some(o => o.name === name)) out.push({ name, radius: Math.round(r) })
  }
  if (out.length > MAX_TERMS) throw new Error(`몹 알림은 ${MAX_TERMS}개까지예요`)
  return out
}

const listText = list => list.length ? list.map(x => `${x.name} (${x.radius}블록)`).join(', ') : '없음'

// !watch ... → { list (changed list or undefined), reset (forget which mobs were told), msg }
function watchCommand (args, list, catalog, prefix = '!') {
  const [sub = '', ...rest] = args
  const s = sub.toLowerCase()
  const usage = `사용법: ${prefix}watch <몹 이름> [반경] (추가, 기본 ${RADIUS_DEFAULT}블록), ${prefix}watch remove <몹 이름>, ${prefix}watch clear, ${prefix}watch again (이미 알린 몹도 다시 알리기). 예: ${prefix}watch 샴 고양이 48`
  if (!s || ['list', '목록'].includes(s)) return { msg: `모을 몹 알림: ${listText(list)}${list.length ? '' : `. ${usage}`}` }
  if (['help', '도움말'].includes(s)) return { msg: usage }
  if (['clear', '비우기', '전부삭제'].includes(s)) return { list: [], msg: '모을 몹 알림을 모두 지웠어요' }
  if (['again', 'reset', '다시'].includes(s)) return { reset: true, msg: '이미 알린 몹도 다시 알릴게요' }
  if (['remove', 'del', 'delete', 'rm', '빼기', '삭제', '지우기'].includes(s)) {
    const name = norm(rest.join(' '))
    if (!name) return { msg: usage }
    if (!list.some(x => x.name === name)) return { msg: `${withEun(`'${name}'`)} 목록에 없어요. 지금: ${listText(list)}` }
    const next = list.filter(x => x.name !== name)
    return { list: next, msg: `'${name}' 알림을 뺐어요. 지금: ${listText(next)}` }
  }
  const words = ['add', '추가'].includes(s) ? rest : args
  let radius = RADIUS_DEFAULT; let w = [...words]
  if (w.length > 1 && /^\d+$/.test(w.at(-1))) radius = Number(w.pop())
  const name = norm(w.join(' '))
  if (!name) return { msg: usage }
  if (!knownTerm(name, catalog)) return { msg: `${withEun(`'${name}'`)} 모르는 몹이에요. 몹 이름으로 끝나게 적어주세요 (예: 샴 고양이, 한대 돼지, 사서 주민, 늑대)` }
  if (radius < 1 || radius > RADIUS_MAX) return { msg: `반경은 1~${RADIUS_MAX} 블록이에요` }
  const had = list.some(x => x.name === name)
  if (!had && list.length >= MAX_TERMS) return { msg: `몹 알림은 ${MAX_TERMS}개까지예요` }
  const next = had ? list.map(x => x.name === name ? { name, radius } : x) : [...list, { name, radius }]
  return { list: next, msg: `${had ? '바꿨어요' : '추가했어요'}: 주변 ${radius}블록 이내에 ${withI(`'${name}'`)} 보이면 알릴게요. 지금: ${listText(next)}` }
}

module.exports = { RADIUS_DEFAULT, RADIUS_MAX, GONE_FAR, knownTerm, matches, hitText, takeHits, goneWhy, goneText, keepGone, freshGone, cleanList, watchCommand, listText, withI }
