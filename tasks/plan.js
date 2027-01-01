// plan: blocks of what to do, one after another (asked 2026-12-20: "a 위치의 x 상자에서 아이템을 꺼내고 b 로 가서 주민과
// 거래한 뒤 에메랄드를 c 의 y 상자에 넣기 — 시간 예약으로"). Made on the web page (or !every for one command), kept per
// world in data.json (data.plans[worldKey]: place and chest names belong to a world).
//   plan: { id, name, every (ms, 0 = only when asked), next (when it's due), onFail: 'stop' | 'skip', steps: [step],
//           until: { mob, radius } (optional: the blocks again and again until the bot sees that mob that close, then it
//           stops where it is — asked 2026-12-20 for a zombie nautilus: a bot standing still keeps the mobs round it from
//           despawning, so it walks between spots, and must stop on seeing one or it walks off and that one may go too) }
//   step: { type: 'go', place } · { type: 'take', chest, item, count } · { type: 'put', chest, item }
//         · { type: 'trade', area, prof, give, get, radius } · { type: 'wait', sec } · { type: 'cmd', line }
// The runner is outside the Brain: each step starts something the bot already does (walking, the chest job, the trading
// round, a !command) and the runner looks every few ticks whether it has ended and how — so a step that cancels
// whatever was going on (most commands do) doesn't cancel the plan. !stop stops it.
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { randomUUID } = require('crypto')
const MobWatch = require('../mobwatch')

const TYPES = ['go', 'take', 'put', 'trade', 'wait', 'cmd']
const MAX_STEPS = 30

module.exports = function install (bot) {
  const key = () => bot.shared.worldKey || '?'
  const list = () => { bot.data.plans = bot.data.plans || {}; return bot.data.plans[key()] || [] }
  const setList = l => { bot.data.plans = bot.data.plans || {}; if (l.length) bot.data.plans[key()] = l; else delete bot.data.plans[key()]; bot.saveData() }
  bot.state.plan = null // the one running: { plan, i, S (the step's own state), startedAt, reply, done: [] }

  // free for a due plan: nothing asked of the bot is going on
  const free = () => !bot.brain.any('work') && !bot.brain.stack.length && !bot.followTarget && !bot.state.sleeping && !bot.state.sleepTask && !bot.state.dead
  // (a step's !command has ended: like free(), but our own "블록 계획" row doesn't count)
  const quiet = () => !bot.brain.activeTracked('work').some(j => j.name !== '블록 계획') && !bot.brain.stack.length && !bot.gotoTarget && !bot.followTarget && !bot.state.sleepTask

  // ---- checking a plan (from the web page): throws with the words to show ----
  const num = (v, lo, hi, what) => { const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${what}: ${lo}~${hi} 사이 숫자로 적어 주세요`); return Math.round(n) }
  const str = (v, what) => { const t = String(v ?? '').trim(); if (!t) throw new Error(`${bot.withEul(what)} 적어 주세요`); return t.slice(0, 200) }
  function cleanStep (s, n) {
    const where = `${n}번째 블록`
    if (!s || !TYPES.includes(s.type)) throw new Error(`${where}: 모르는 종류예요`)
    try {
      switch (s.type) {
        case 'go': return { type: 'go', place: str(s.place, '장소') }
        case 'take': return { type: 'take', chest: str(s.chest, '상자'), item: str(s.item, '아이템'), count: num(s.count ?? 64, 1, 2304, '개수') }
        case 'put': return { type: 'put', chest: str(s.chest, '상자'), item: str(s.item, '아이템') }
        case 'trade': return { type: 'trade', area: str(s.area, '장소'), prof: bot.PROFS[s.prof] ? s.prof : 'cleric', give: String(s.give || '').trim(), get: String(s.get || 'emerald').trim() || 'emerald', radius: num(s.radius ?? 24, 2, 64, '반경') }
        case 'wait': return { type: 'wait', sec: num(s.sec ?? 10, 1, 3600, '기다릴 초') }
        case 'cmd': {
          const line = str(s.line, '명령').replace(new RegExp(`^${bot.PREFIX.replace(/\W/g, '\\$&')}`), '').trim()
          if (/^(every|예약|plan|계획)\b/i.test(line)) throw new Error('계획 안에 예약·계획 명령은 넣을 수 없어요')
          return { type: 'cmd', line }
        }
      }
    } catch (err) { throw new Error(`${where}: ${err.message}`) }
  }
  function cleanPlan (p, old) {
    const name = String(p?.name ?? '').trim().slice(0, 40)
    if (!name) throw new Error('계획 이름을 적어 주세요')
    const steps = Array.isArray(p.steps) ? p.steps : []
    if (!steps.length) throw new Error(`'${name}': 블록이 하나도 없어요`)
    if (steps.length > MAX_STEPS) throw new Error(`'${name}': 블록은 ${MAX_STEPS}개까지예요`)
    const every = p.every ? Number(p.every) : 0
    if (every && (!Number.isFinite(every) || every < 60000 || every > 7 * 86400000)) throw new Error(`'${name}': 간격은 1분~7일이에요`)
    let cleaned
    try { cleaned = steps.map((s, i) => cleanStep(s, i + 1)) } catch (err) { throw new Error(`'${name}' ${err.message}`) }
    const next = every ? (old && old.every === every && old.next ? old.next : Date.now() + every) : 0
    let until = null
    if (p.until && String(p.until.mob ?? '').trim()) {
      const mob = String(p.until.mob).trim().slice(0, 40)
      if (!MobWatch.knownTerm(mob, bot.WATCH_CATALOG)) throw new Error(`'${name}': '${mob}' 모르는 몹이에요 (몹 이름으로 끝나게: 좀비 앵무조개, 샴 고양이…)`)
      try { until = { mob, radius: num(p.until.radius ?? 32, 4, 64, '몹 반경') } } catch (err) { throw new Error(`'${name}' ${err.message}`) }
    }
    return { id: old?.id || String(p.id || randomUUID().slice(0, 8)), name, every, next, onFail: p.onFail === 'skip' ? 'skip' : 'stop', steps: cleaned, ...(until ? { until } : {}), ...(old?.who ? { who: old.who } : {}), ...(old?.last ? { last: old.last } : {}) }
  }
  // the whole list from the web page (same ids keep their next time)
  function savePlans (plans) {
    if (!Array.isArray(plans)) throw new Error('계획 목록이 아니에요')
    const old = new Map(list().map(p => [p.id, p]))
    const out = plans.map(p => cleanPlan(p, old.get(String(p?.id))))
    const names = new Set(); for (const p of out) { if (names.has(p.name)) throw new Error(`'${p.name}' 이름이 두 번 있어요`); names.add(p.name) }
    setList(out)
    return out
  }

  // ---- what a step says it is ----
  const PROF_KO = () => bot.PROFS
  function stepText (s) {
    switch (s.type) {
      case 'go': return `${bot.withRo(s.place)} 가기`
      case 'take': return `'${s.chest}' 상자에서 ${bot.itemLabel(s.item)} ${s.count}개 꺼내기`
      case 'put': return `'${s.chest}' 상자에 ${bot.withEul(bot.itemLabel(s.item))} 넣기`
      case 'trade': return `${s.area}의 ${PROF_KO()[s.prof]}에게 ${s.give ? bot.withEul(bot.itemLabel(s.give)) : '가진 것을'} 주고 ${bot.itemLabel(s.get)} 받기`
      case 'wait': return `${bot.formatDuration(s.sec * 1000)} 기다리기`
      case 'cmd': return `${bot.PREFIX}${s.line}`
    }
    return s.type
  }

  // ---- the steps: start(step, S) gets it going, poll(step, S) → null (still going) | { ok, msg } ----
  const have = item => [...bot.state.inventory.slice(0, 36), ...(bot.state.windows.offhand || [])].reduce((n, it) => n + (it && (it.name === item || it.name.includes(item)) ? it.count : 0), 0)
  const chestOf = (name, S) => {
    const real = bot.findChestName(name)
    if (!real) { S.res = { ok: false, msg: `'${name}' 상자가 없어요` }; return null }
    const c = bot.data.chests[real]
    if (bot.placeDim(c) !== bot.state.world.dimension) { S.res = { ok: false, msg: `'${real}' 상자는 ${bot.DIM_KO[bot.placeDim(c)]}에 있어요 (먼저 그 차원의 장소로 가는 블록을 넣어 주세요)` }; return null }
    return { real, c }
  }
  function startChestStep (S, real, c, rule) {
    bot.gotoTarget = null; bot.followTarget = ''; bot.state.nav = null
    S.T = bot.startChestJob({ name: real, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, ...rule }, reply: msg => { S.msg = msg } })
  }
  function placeOf (text) {
    const nums = text.split(/[\s,]+/).filter(Boolean)
    if ((nums.length === 2 || nums.length === 3) && nums.every(a => Number.isFinite(Number(a)))) {
      const n = nums.map(Number)
      return { name: `(${nums.join(', ')})`, pos: n.length === 2 ? { x: n[0], z: n[1] } : { x: n[0], y: n[1], z: n[2] }, dim: bot.state.world.dimension }
    }
    const name = bot.findPlaceName(text)
    if (!name) return null
    const p = bot.data.bookmarks[name]
    return { name, pos: { x: p.x, y: p.y, z: p.z }, dim: bot.placeDim(p) }
  }
  const STEPS = {
    go: {
      start (s, S) {
        const P = placeOf(s.place)
        if (!P) { S.res = { ok: false, msg: `'${s.place}' 장소가 없어요` }; return }
        S.P = P; S.walks = 0
        if (P.dim !== bot.state.world.dimension || bot.state.dimChange) {
          S.travel = true
          bot.travelDim(P.dim, r => { S.travel = false; if (r !== 'ok') S.res = { ok: false, msg: `${bot.DIM_KO[P.dim]}에 못 갔어요 (${r})` }; else this.walk(S) }, { near: P.pos })
        } else this.walk(S)
      },
      walk (S) {
        S.walks++; S.walking = true; S.waitAt = 0
        bot.startGoto(S.P.pos, { silent: true, onDone: r => { S.walking = false; if (r === 'arrived') S.res = { ok: true, msg: `${S.P.name} 도착` }; else S.last = r } })
        S.target = bot.gotoTarget
      },
      poll (s, S) {
        if (S.res || S.travel || bot.state.dead) return S.res || null
        if (S.walking && bot.gotoTarget === S.target) return null
        // someone told it to go elsewhere / follow (a !goto, the web's 걸어가기, !come): theirs wins
        if ((bot.gotoTarget && bot.gotoTarget !== S.target) || bot.followTarget) return { ok: false, msg: '다른 이동 명령이 들어왔어요' }
        // our walk was dropped without ending (live 2026-12-20: 구덩이 탈출 took over at the first step, three plans in a
        // row failed with "이동이 멈췄어요"): wait for whatever took over, then walk again (it counts as one of the 3)
        if (S.walking) {
          S.walking = false; S.last = 'cut'
          if (!S.died) S.cutBy = [...bot.brain.stack, ...bot.brain.activeTracked('work')].map(j => j?.name).filter(n => n && n !== '블록 계획')[0] || S.cutBy || ''
        }
        if (S.walks >= 3) return { ok: false, msg: `${S.P.name}에 못 갔어요 (${S.last === 'noway' ? '길이 없어요' : S.last === 'cut' ? `이동이 자꾸 끊겼어요${S.cutBy ? `: ${S.cutBy}` : ''}` : '시간이 너무 걸려요'})` }
        if (!quiet()) { S.waitAt = S.waitAt || Date.now(); return Date.now() - S.waitAt > 180000 ? { ok: false, msg: `${bot.withI(S.cutBy || '다른 일')} 3분 넘게 안 끝나요` } : null }
        S.died = false; this.walk(S); return null
      }
    },
    take: {
      start (s, S) {
        const ch = chestOf(s.chest, S); if (!ch) return
        S.before = have(s.item)
        startChestStep(S, ch.real, ch.c, { put: [], take: { [s.item]: S.before + s.count } })
      },
      poll (s, S) {
        if (S.res) return S.res
        if (bot.state.chestTask === S.T) return null
        const got = have(s.item) - S.before
        if (S.T.result === 'failed') return { ok: false, msg: S.msg || '상자 정리 실패' }
        if (S.T.result !== 'done') return { ok: false, msg: '상자 정리가 멈췄어요' }
        if (got <= 0) return { ok: false, msg: `'${S.T.name}' 상자에 ${bot.withI(bot.itemLabel(s.item))} 없어요` }
        return { ok: true, msg: `${bot.itemLabel(s.item)} ${got}개 꺼냄${got < s.count ? ` (${s.count}개 중, 상자에 모자랐어요)` : ''}` }
      }
    },
    put: {
      start (s, S) {
        const ch = chestOf(s.chest, S); if (!ch) return
        S.before = have(s.item)
        if (!S.before) { S.res = { ok: true, msg: `넣을 ${bot.withI(bot.itemLabel(s.item))} 없었어요` }; return }
        startChestStep(S, ch.real, ch.c, { put: [s.item], take: {} })
      },
      poll (s, S) {
        if (S.res) return S.res
        if (bot.state.chestTask === S.T) return null
        if (S.T.result === 'failed') return { ok: false, msg: S.msg || '상자 정리 실패' }
        if (S.T.result !== 'done') return { ok: false, msg: '상자 정리가 멈췄어요' }
        const n = S.before - have(s.item)
        return n > 0 ? { ok: true, msg: `${bot.itemLabel(s.item)} ${n}개 넣음${have(s.item) ? ' (상자가 꽉 차서 일부 남았어요)' : ''}` } : { ok: false, msg: S.msg || '하나도 못 넣었어요' }
      }
    },
    trade: {
      start (s, S) {
        if (!bot.findPlaceName(s.area)) { S.res = { ok: false, msg: `'${s.area}' 장소가 없어요` }; return }
        bot.gotoTarget = null; bot.followTarget = ''
        bot.startTradeRun(() => {}, { opts: { area: bot.findPlaceName(s.area), prof: s.prof, give: s.give, get: s.get, radius: s.radius }, onDone: (result, why, msg) => { S.res = result === 'done' ? { ok: true, msg } : { ok: false, msg: result === 'cancelled' ? '거래가 멈췄어요' : msg || why } } })
      },
      poll (s, S) { return S.res || null }
    },
    wait: {
      start (s, S) { S.until = Date.now() + s.sec * 1000 },
      poll (s, S) { return Date.now() >= S.until ? { ok: true, msg: '' } : null }
    },
    cmd: {
      start (s, S) { S.at = Date.now(); S.replies = []; bot.handleCommand(S.who, s.line, msg => { S.replies.push(String(msg)) }) },
      // (ended when the bot has nothing going on any more; a command answers at once or starts something)
      poll (s, S) { return Date.now() - S.at > 1500 && quiet() && !bot.state.dead ? { ok: true, msg: S.replies.join(' / ').slice(0, 300) } : null }
    }
  }

  // ---- running one ----
  const tell = (R, msg) => { bot.log('info', `[계획 ${R.plan.name}] ${msg}`); bot.notify(`[계획 ${R.plan.name}] ${msg}`) }
  function runPlan (plan, reply = () => {}, { auto = false } = {}) {
    if (bot.state.plan) { reply(`이미 '${bot.state.plan.plan.name}' 계획을 하는 중이에요 (${bot.PREFIX}stop 으로 멈춰요)`); return false }
    bot.followTarget = ''; bot.gotoTarget = null; bot.cancelTasks()
    bot.state.plan = { plan, i: -1, S: null, startedAt: Date.now(), auto, done: [], round: 1, roundAt: Date.now() }
    const msg = `'${plan.name}' 계획 시작 (블록 ${plan.steps.length}개)`
    if (auto) tell(bot.state.plan, `${auto === 'schedule' ? '예약된 시간이에요. ' : ''}시작 (블록 ${plan.steps.length}개)`); else { reply(msg); bot.log('info', msg) }
    nextStep()
    return true
  }
  function nextStep () {
    const R = bot.state.plan
    if (!R) return
    R.i++
    if (R.i >= R.plan.steps.length) {
      if (!R.plan.until) return endPlan('done')
      if (Date.now() - R.roundAt < 1000) { R.i--; return endPlan('stopped', '한 바퀴가 1초도 안 걸려요, 가기·기다리기 블록을 넣어 주세요') } // (or it spins)
      R.round++; R.roundAt = Date.now(); R.i = 0
    }
    const s = R.plan.steps[R.i]
    R.S = { who: R.plan.who || '', since: Date.now() }
    bot.log('info', `[계획 ${R.plan.name}] ${R.i + 1}/${R.plan.steps.length}: ${stepText(s)}`)
    try { STEPS[s.type].start(s, R.S) } catch (err) { R.S.res = { ok: false, msg: err.message } }
  }
  function endPlan (result, why = '') {
    const R = bot.state.plan
    if (!R) return
    bot.state.plan = null
    const fails = R.done.filter(d => !d.ok).length
    const text = result === 'done'
      ? `끝 (블록 ${R.plan.steps.length}개${fails ? `, 실패 ${fails}개 건너뜀` : ''}, ${bot.formatDuration(Date.now() - R.startedAt)})`
      : result === 'found' ? `${why} — 그 자리에 멈췄어요 (${R.round}바퀴째, ${bot.formatDuration(Date.now() - R.startedAt)})`
      : result === 'stopped' ? `멈췄어요 (${R.i + 1}/${R.plan.steps.length}번째 블록에서${why ? `: ${why}` : ''})` : `실패: ${R.i + 1}번째 블록 '${stepText(R.plan.steps[R.i])}' — ${why}`
    tell(R, text)
    R.plan.last = { at: Date.now(), result, text }
    const saved = list().find(p => p.id === R.plan.id); if (saved) { saved.last = R.plan.last; bot.saveData() }
  }
  function stopPlan (why = '멈춤') {
    const R = bot.state.plan
    if (!R) return false
    endPlan('stopped', why)
    return true
  }

  // the until mob, seen (no x-ray: only one the bot can see) within the radius → { ko, d } | null
  function untilSeen ({ mob: term, radius }) {
    const me = bot.state.me.pos; if (!me) return null
    for (const m of bot.state.mobs.values()) {
      if (!m.pos || m.tamed || m.owned || m.named) continue // (someone's already: as !watch)
      const d = bot.dist3d(m.pos, me); if (d > radius) continue
      const id = bot.shortName(m.type); const v = bot.mobVariant(m)
      const it = { id, base: bot.mobLabel(id), ko: v?.ko || bot.mobLabel(id) }
      if (MobWatch.matches(term, it) && bot.canSeeMob(m)) return { ko: it.ko, d }
    }
    return null
  }

  // (every 5 ticks) the running step: has it ended? — and plans that are due
  function planTick () {
    const R = bot.state.plan
    if (R) {
      if (bot.state.dead) { R.S.died = true; return }
      const seen = R.plan.until && untilSeen(R.plan.until)
      if (seen) {
        bot.gotoTarget = null; bot.followTarget = ''; bot.state.nav = null; bot.cancelTasks()
        bot.state.stayCooldownUntil = Date.now() + 30 * 60000 // (not straight back to its !stay spot: away from that mob)
        return endPlan('found', `${bot.withI(seen.ko)} 보여요 (${Math.round(seen.d)}블록)`)
      }
      const s = R.plan.steps[R.i]
      let r = null
      try { r = STEPS[s.type].poll(s, R.S) } catch (err) { r = { ok: false, msg: err.message } }
      if (!r) return
      R.done.push({ i: R.i, ok: r.ok, msg: r.msg })
      bot.log(r.ok ? 'info' : 'warn', `[계획 ${R.plan.name}] ${R.i + 1}/${R.plan.steps.length} ${r.ok ? '끝' : '실패'}: ${stepText(s)}${r.msg ? ` — ${r.msg}` : ''}`)
      if (!r.ok && R.plan.onFail !== 'skip') return endPlan('failed', r.msg)
      return nextStep()
    }
    const now = Date.now()
    const due = list().find(p => p.every && p.next <= now)
    if (!due || !free()) return
    due.next = now + due.every; bot.saveData()
    runPlan(due, () => {}, { auto: 'schedule' })
  }

  // ---- commands ----
  const findPlan = text => { const l = list(); const n = Number(text); return (Number.isInteger(n) && l[n - 1]) || l.find(p => p.name.toLowerCase() === String(text || '').trim().toLowerCase()) || null }
  const planLine = (p, i) => `${i + 1}) ${p.name} (블록 ${p.steps.length}개${p.every ? `, ${bot.formatDuration(p.every)}마다 · 다음 ${bot.formatDuration(p.next - Date.now())} 뒤` : ''})`
  function listReply (reply) {
    const l = list()
    reply(l.length ? `계획 ${l.length}개: ${l.map(planLine).join(' / ')}`.slice(0, 480) : `계획이 없어요. 웹 페이지의 '블록 계획' 칸에서 만들거나 ${bot.PREFIX}every 1h <명령> 으로 예약해요`)
  }
  // !plan [run|stop|show|del <이름|번호>]
  function planCmd (args, from, reply) {
    const [sub, ...rest] = args; const arg = rest.join(' ')
    switch ((sub || '').toLowerCase()) {
      case '': case 'list': case '목록': return listReply(reply)
      case 'run': case '시작': case '하기': {
        const p = findPlan(arg); if (!p) { reply(`'${arg}' 계획이 없어요 (${bot.PREFIX}plan 으로 목록)`); return }
        runPlan(p, reply); return
      }
      case 'stop': case '멈춤': reply(stopPlan(`${bot.withI(from || '터미널')} 멈춤`) ? '계획을 멈췄어요' : '하는 중인 계획이 없어요'); return
      case 'show': case '보기': {
        const p = findPlan(arg); if (!p) { reply(`'${arg}' 계획이 없어요`); return }
        reply(`'${p.name}': ${p.steps.map((s, i) => `${i + 1}. ${stepText(s)}`).join(' → ')}${p.every ? ` · ${bot.formatDuration(p.every)}마다` : ''}${p.until ? ` · ${p.until.radius}블록 안에 ${bot.withI(p.until.mob)} 보일 때까지 반복` : ''} · 실패하면 ${p.onFail === 'skip' ? '건너뛰기' : '멈추기'}`.slice(0, 480)); return
      }
      case 'del': case 'off': case '지우기': {
        if (/^(all|전부)$/i.test(arg)) { setList([]); reply('계획을 모두 지웠어요'); return }
        const p = findPlan(arg); if (!p) { reply(`'${arg}' 계획이 없어요`); return }
        setList(list().filter(x => x !== p)); reply(`'${p.name}' 계획을 지웠어요`); return
      }
      default: reply(`사용법: ${bot.PREFIX}plan (목록), ${bot.PREFIX}plan run|show|del <이름|번호>, ${bot.PREFIX}plan stop · 만들기는 웹 페이지의 '블록 계획' 칸에서`)
    }
  }
  // !every <간격> <명령>: a plan of one !command block, run every so often; !every off <번호|all>
  function everyCmd (args, from, reply) {
    const [first, ...rest] = args
    if (!first) return listReply(reply)
    if (/^(off|del|remove|끄기)$/i.test(first)) return planCmd(['del', ...rest], from, reply)
    const ms = bot.parseDuration(first)
    const line = rest.join(' ')
    if (!ms || !line.trim()) { reply(`사용법: ${bot.PREFIX}every <30m|1h|1h30m> <명령> (예: ${bot.PREFIX}every 1h route a, b)`); return }
    if (ms < 60000) { reply('간격은 1분 이상으로 해 주세요'); return }
    let p
    try { p = cleanPlan({ name: line.replace(new RegExp(`^${bot.PREFIX.replace(/\W/g, '\\$&')}`), '').trim(), every: ms, steps: [{ type: 'cmd', line }] }) } catch (err) { reply(err.message.replace(/^'[^']*' 1번째 블록: /, '')); return }
    p.who = from || ''
    const l = list().filter(x => x.name !== p.name); l.push(p); setList(l)
    reply(`${bot.formatDuration(ms)}마다 ${bot.PREFIX}${p.steps[0].line} 할게요 (첫 번째는 ${bot.formatDuration(ms)} 뒤). 끄려면 ${bot.PREFIX}every off ${l.length}`)
    bot.log('info', `예약 추가: ${bot.formatDuration(ms)}마다 ${p.steps[0].line}`)
  }

  // for the web page: the plans, the one running, and the block kinds
  function planStatus () {
    const R = bot.state.plan
    return {
      plans: list(),
      running: R ? { id: R.plan.id, name: R.plan.name, i: R.i, of: R.plan.steps.length, round: R.round, until: R.plan.until || null, step: stepText(R.plan.steps[R.i] || {}), since: Date.now() - R.startedAt } : null,
      profs: bot.PROFS
    }
  }
  const planText = () => { const R = bot.state.plan; return R ? `'${R.plan.name}' 계획${R.plan.until ? ` ${R.round}바퀴째` : ''} ${R.i + 1}/${R.plan.steps.length}: ${stepText(R.plan.steps[R.i] || {})}` : '' }
  function planWeb (body) {
    switch (body.action) {
      case 'save': { const out = savePlans(body.plans); return { ok: true, message: `계획 ${out.length}개를 저장했어요`, plans: out } }
      case 'run': { const p = list().find(x => x.id === String(body.id)); if (!p) throw new Error('그 계획이 없어요 (저장했나요?)'); let m = ''; if (!runPlan(p, t => { m = t })) throw new Error(m); return { ok: true, message: m } }
      case 'stop': return { ok: true, message: stopPlan('웹에서 멈춤') ? '계획을 멈췄어요' : '하는 중인 계획이 없어요' }
      default: throw new Error('모르는 동작이에요')
    }
  }

  return { everyCmd, planCmd, planStatus, planText, planTick, planWeb, stopPlan }
}
