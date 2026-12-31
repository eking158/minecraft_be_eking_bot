// farming (asked for 2027-01-01, docs/farm-plan.md): a saved field (!field: a box between two corners), a crop and a chest
// (!farm). Ripe cells are cut as soon as they're ripe and planted again; what's left over goes into the chest, seeds we're
// short of come out of it. A second chest can be given for the seeds alone (F.seedChest). Runs alongside like the road (tasks/road.js): it goes on by itself after a death, a reconnect or
// an automatic trading round, until !farm stop, !stop or a new order.
// It keeps no step: every tick looks at the field and picks what to do next (FarmJob.next).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job } = require('../brain')

const CROPS = {
  wheat: { ko: '밀', block: 'wheat', seed: 'wheat_seeds', gives: ['wheat', 'wheat_seeds'], words: /^(밀|wheat)$/i },
  carrot: { ko: '당근', block: 'carrots', seed: 'carrot', gives: ['carrot'], words: /^(당근|carrots?)$/i },
  potato: { ko: '감자', block: 'potatoes', seed: 'potato', gives: ['potato', 'poisonous_potato'], words: /^(감자|potato(es)?)$/i },
  beetroot: { ko: '비트', block: 'beetroot', seed: 'beetroot_seeds', gives: ['beetroot', 'beetroot_seeds'], words: /^(비트|beetroots?)$/i }
}
const OF_BLOCK = Object.fromEntries(Object.values(CROPS).map(c => [c.block, c]))
const cropOf = w => Object.keys(CROPS).find(k => CROPS[k].words.test(w)) || null

module.exports = function install (bot) {
  const RIPE = 7 // Bedrock: growth 0..7 for all four
  const REACH = 4.2 // from our eyes to the crop
  const SPARE = 16 // seeds that stay with us beyond what the empty cells need: a cut crop doesn't always give one back
  const FREE = 2 // bag slots free below which nothing more is cut (its drops would stay on the ground and be gone in 5 minutes)
  const LOAD = 64 // so many to put away: worth a trip; fewer go every PUT_MS
  const PUT_MS = 5 * 60000
  const RETRY_MS = 5 * 60000 // the chest full, without seeds or out of reach: look again after this
  const SKIP_MS = 60000 // a cell we couldn't get to or that the server refused
  const NONE_MS = 30000 // no farmland for this long: there really is none (right after joining the ground still comes in, as air until then: live 2027-01-01)
  const AWAY = 8 // blocks outside the field where we still count as at it

  const S = () => bot.data.farm
  const here = () => { const F = S(); return !!F && F.worldKey === bot.shared.worldKey }
  const slots = () => bot.state.inventory.slice(0, 36)
  const count = name => slots().reduce((n, it) => n + (it?.name === name ? it.count : 0), 0)
  const free = () => slots().concat(Array(36)).slice(0, 36).filter(it => !it).length
  const crop = () => CROPS[S().crop]
  const dimOf = o => o.dim || 'overworld'
  const homeOf = name => (S().seedChest && /_seeds$/.test(name) ? S().seedChest : S().chest) // the chest it's kept in
  const key = c => `${c.x},${c.y},${c.z}`
  const boxText = f => `(${f.x1}, ${f.y1}, ${f.z1}) ~ (${f.x2}, ${f.y2}, ${f.z2})`
  const feet = () => bot.toFeet(bot.state.me.pos)
  const toCell = c => bot.dist3d(feet(), { x: c.x + 0.5, y: c.y + 1, z: c.z + 0.5 })
  const inReach = c => bot.dist3d(bot.state.me.pos, { x: c.x + 0.5, y: c.y + 1, z: c.z + 0.5 }) <= REACH
  const nearest = list => list.reduce((b, c) => { const d = toCell(c); return !b || d < b.d ? { c, d } : b }, null)?.c || null
  // how far outside the field we are, sideways
  const away = f => { const p = feet(); return Math.hypot(Math.max(f.x1 - p.x, 0, p.x - f.x2 - 1), Math.max(f.z1 - p.z, 0, p.z - f.z2 - 1)) }

  // what's in a cell, by its block state (null: not received yet)
  const kinds = new Map()
  function kindAt (x, y, z) {
    const sid = bot.state.world.stateIdAt(x, y, z)
    if (sid === null) return null
    let k = kinds.get(sid)
    if (!k) { const b = bot.state.world.registry.blockStates[sid]; const name = bot.shortName(b?.name || ''); kinds.set(sid, k = { name, air: /^(air|cave_air|void_air)$/.test(name), crop: OF_BLOCK[name] || null, ripe: !!OF_BLOCK[name] && Number(b.states?.growth?.value) >= RIPE }) }
    return k
  }
  // the field's farmland (y: the farmland's; one lower and higher than the corners too: they may have been taken on the crop
  // or on the path beside it), how much of it isn't received yet, and the bare dirt lying level with it
  function findCells (f) {
    const cells = []; const dirt = []; const levels = new Set(); let unseen = 0
    for (let x = f.x1; x <= f.x2; x++) for (let z = f.z1; z <= f.z2; z++) for (let y = f.y1 - 1; y <= f.y2 + 1; y++) {
      const k = kindAt(x, y, z)
      if (!k) { unseen++; break }
      if (k.name === 'farmland') { cells.push({ x, y, z }); levels.add(y) } else if (k.name === 'dirt' && kindAt(x, y + 1, z)?.air) dirt.push(y)
    }
    return { cells, unseen, dirt: dirt.filter(y => levels.has(y)).length }
  }

  class FarmJob extends Job {
    constructor () {
      super('농사', { everyTicks: 4, offset: 2 })
      this.order = 1
      this.tags = new Set(['work'])
    }

    on () { return here() && !!S().active }

    // !stop / a new order (an automatic trading round: only waits for it)
    cancel () { if (!bot.state.tradeRun?.auto) stop() }

    // told once, until it's over (clear)
    say (what, msg) { if (this.R.said.has(what)) return; this.R.said.add(what); bot.log('info', `[농사] ${msg}`); bot.notify(`농사: ${msg}`) }
    clear (...what) { for (const w of what) this.R.said.delete(w) }

    tick () {
      const s = bot.state; const F = S(); const now = Date.now()
      if (!this.on()) { this.R = null; return }
      if (!s.spawned || s.dead || s.dimChange || !s.me.pos || !s.inventory.length) return
      s.stayCooldownUntil = now + 5000 // (!stay: back to the spot after this)
      const R = this.R = this.R?.F === F ? this.R : { F, said: new Set(), skip: new Map(), tries: new Map(), at: 0, putAt: now, chestAt: 0, seedAt: 0, fails: 0 }
      if (now < (R.until || 0) || s.sleeping || bot.brain.stack.length || bot.followTarget || bot.brain.any('roadWaits')) return
      const f = bot.data.fields[F.field]; const chests = [F.chest, F.seedChest].filter(Boolean); const lost = chests.find(n => !bot.data.chests[n])
      if (!f || lost) return stop(`${f ? `상자 '${lost}'` : `농경지 '${F.field}'`}의 저장 정보가 없어져서 멈췄어요`)
      if (chests.some(n => dimOf(bot.data.chests[n]) !== dimOf(f))) return stop('농경지와 상자가 서로 다른 차원에 있어서 멈췄어요')
      if (s.world.dimension !== dimOf(f)) {
        const r = bot.travelDim(dimOf(f), null, { parent: this, near: { x: f.x1, y: f.y1, z: f.z1 } })
        if (r && r !== 'ok') this.noWay(r)
        return
      }
      this.next(R, f, now)
    }

    // the counts, so a restart doesn't lose them
    save () { const n = S().stats.cut + S().stats.planted; if (n !== this.R.saved) { this.R.saved = n; bot.saveData() } }

    noWay (why) { this.say('way', `농경지로 가지 못해서 5분 뒤에 다시 해 볼게요 (${why})`); this.R.until = Date.now() + RETRY_MS }

    next (R, f, now) {
      if (R.trip) return this.toChest(R)
      if (now - R.at > 10000 || !R.found?.cells.length) { R.at = now; R.found = findCells(f); this.save() }
      const { cells, unseen, dirt } = R.found
      if (away(f) > AWAY) return this.walk(nearest(cells) || { x: Math.floor(Math.min(Math.max(feet().x, f.x1), f.x2)), z: Math.floor(Math.min(Math.max(feet().z, f.z1), f.z2)) })
      if (cells.length) R.noneAt = 0; else {
        R.noneAt = R.noneAt || now; R.until = now + 1000
        if (unseen || now - R.noneAt < NONE_MS) return
        return stop(`'${S().field}' 농경지에 경작지(괭이로 간 땅)가 하나도 없어서 멈췄어요`)
      }
      if (!dirt) this.clear('dirt'); else if (!unseen) this.say('dirt', `흙으로 된 칸이 ${dirt}개 있어요. 괭이로 갈아 주면 거기에도 심을게요`)
      for (const [k, until] of R.skip) if (now >= until) R.skip.delete(k)

      const seed = crop().seed; const ripe = []; const empty = []; let growing = 0
      for (const q of cells) {
        const k = kindAt(q.x, q.y + 1, q.z)
        if (k?.ripe) ripe.push(q); else if (k?.air) empty.push(q); else if (k?.crop) growing++
      }
      R.view = { ripe: ripe.length, empty: empty.length, growing }
      const can = list => list.filter(q => !R.skip.has(key(q)))
      const seeds = count(seed); const room = free() >= FREE
      if (room) this.clear('bag')
      const plant = seeds ? can(empty) : []; const cut = room ? can(ripe) : []

      const p = nearest(plant.filter(inReach))
      if (p) { R.idleAt = 0; return this.plant(R, p, seed) }
      const h = nearest(cut.filter(inReach))
      if (h) { R.idleAt = 0; return this.cut(R, h) }
      const drop = room && this.drop(R, f)
      if (drop) { R.idleAt = 0; return this.pick(R, drop) }
      const far = nearest([...plant, ...cut])
      if (far) { R.idleAt = 0; return this.walk(far) }

      // nothing to do in the field: away with what's left over, or for more seeds
      R.idleAt = R.idleAt || now
      R.until = now + 500
      if (now - R.idleAt < 1500 || now < R.chestAt) return // (a cut crop's drops take a moment to appear)
      const n = this.leftOver(empty.length).n
      const short = empty.length > seeds && now >= R.seedAt
      if (short || (n && (!room || n >= LOAD || now - R.putAt >= PUT_MS))) { R.trip = [...new Set([homeOf(seed), S().chest, S().seedChest].filter(Boolean))]; R.missed = false; R.empty = empty.length; R.until = 0 }
    }

    plant (R, q, seed) {
      if (!bot.toHotbar(seed)) return
      const at = { x: q.x, y: q.y + 1, z: q.z }
      bot.placeAt(at, r => { if (r === 'ok') { S().stats.planted++ } else R.skip.set(key(q), Date.now() + SKIP_MS) }, { block: seed, only: 1 })
    }

    cut (R, q) {
      const at = { x: q.x, y: q.y + 1, z: q.z }; const what = kindAt(at.x, at.y, at.z).crop
      bot.digBlock(at, r => {
        if (r !== 'ok') return R.skip.set(key(q), Date.now() + SKIP_MS)
        S().stats.cut++; for (const n of what.gives) if (!S().gives.includes(n)) S().gives.push(n)
      })
    }

    // the nearest of our crops' drops lying in the field or right beside it
    drop (R, f) {
      const mine = [...bot.state.droppedItems].filter(([id, it]) => S().gives.includes(it.name) && (R.tries.get(id) || 0) < 3 &&
        it.pos.x > f.x1 - 2 && it.pos.x < f.x2 + 3 && it.pos.z > f.z1 - 2 && it.pos.z < f.z2 + 3 && it.pos.y > f.y1 - 2 && it.pos.y < f.y2 + 4)
      return mine.map(([id, it]) => ({ id, pos: it.pos, d: bot.dist3d(it.pos, feet()) })).sort((a, b) => a.d - b.d)[0] || null
    }

    pick (R, it) {
      R.tries.set(it.id, (R.tries.get(it.id) || 0) + 1)
      bot.startGoto({ x: it.pos.x, y: Math.round(it.pos.y), z: it.pos.z }, { silent: true, task: true, yTol: 1.5, timeoutSec: 15, onDone: () => { R.until = Date.now() + 600 } })
    }

    // to a cell of the field (without y: only its direction, nothing of it received yet)
    walk (q) {
      const R = this.R
      bot.startGoto({ x: q.x + 0.5, ...(q.y == null ? {} : { y: q.y + 1 }), z: q.z + 0.5 }, {
        silent: true, task: true, yTol: 1, timeoutSec: q.y == null ? 1800 : 300,
        onDone: r => {
          if (r === 'arrived') { R.fails = 0; return this.clear('way') }
          if (q.y != null) R.skip.set(key(q), Date.now() + SKIP_MS)
          R.until = Date.now() + 1000
          if (++R.fails >= 3) { R.fails = 0; this.noWay(r) }
        }
      })
    }

    // what goes into the chests (one: only into that one): all our crops but the seeds the empty cells need and a few spare (whole stacks of them)
    leftOver (empty, one) {
      const mine = n => !one || homeOf(n) === one
      const seed = crop().seed; const names = S().gives.filter(n => n !== seed && mine(n)); let have = count(seed); const put = []
      if (mine(seed)) slots().map((it, i) => ({ it, i })).filter(({ it }) => it?.name === seed).sort((a, b) => a.it.count - b.it.count)
        .forEach(({ it, i }) => { if (have - it.count >= empty + SPARE) { have -= it.count; put.push(i) } })
      return { names, putSlots: put, n: names.reduce((n, x) => n + count(x), 0) + count(seed) - have }
    }

    // the chests of this trip (R.trip), one after the other; one with nothing to do in it is left out
    toChest (R) {
      const name = R.trip[0]; const seed = crop().seed
      if (!name) return this.tripDone(R)
      const { names, putSlots, n } = this.leftOver(R.empty, name)
      // (seeds: out of the chest they're kept in, and only when that wasn't enough out of the other one)
      const take = R.empty && (homeOf(seed) === name || (name === S().chest && count(seed) < R.empty)) ? { [seed]: R.empty + SPARE } : {}
      if (!n && !(count(seed) < take[seed])) { R.trip.shift(); return }
      const c = bot.data.chests[name]
      if (bot.dist2d(feet(), { x: c.x + 0.5, z: c.z + 0.5 }) > 24) { // (the chest job allows itself 2 minutes)
        const at = bot.chestStandCell(c) || { x: c.x + 0.5, y: c.y, z: c.z + 0.5 }
        return bot.startGoto(at, { silent: true, task: true, yTol: 2, timeoutSec: 600, onDone: r => { if (r !== 'arrived') this.noChest(R, `상자까지 가지 못했어요 (${r})`) } })
      }
      bot.startChestJob({ name, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, exact: true, put: names, putSlots, take }, reply: msg => bot.log('info', `[농사] ${msg}`) }, { parent: this })
    }

    noChest (R, why) { const name = R.trip.shift(); R.missed = true; R.chestAt = Date.now() + RETRY_MS; this.say(`chest ${name}`, `상자 '${name}' 정리에 실패해서 5분 뒤에 다시 해 볼게요 (${why})`) }

    // the chest trip or the way through a portal is over
    resume (ctx, child) {
      const R = this.R; if (!R || !this.on()) return
      if (child.job instanceof bot.TravelJob) { if (child.result === 'failed') this.noWay(child.why || '다른 차원으로 못 넘어갔어요'); else this.clear('way'); return }
      if (!(child.job instanceof bot.ChestJob) || child.result === 'cancelled' || !R.trip) return
      const T = child.job.T; const st = S().stats
      for (const [n, k] of Object.entries(T.put)) st.stored[n] = (st.stored[n] || 0) + k
      for (const [n, k] of Object.entries(T.took)) st.stored[n] = (st.stored[n] || 0) - k
      bot.saveData()
      if (child.result === 'failed') return this.noChest(R, child.why)
      const name = R.trip.shift(); this.clear(`chest ${name}`)
      if (T.full) { R.chestAt = Date.now() + RETRY_MS; this.say(`full ${name}`, `${name === S().seedChest ? '씨앗' : '보관'} 상자('${name}')가 꽉 찼어요. 가방이 찰 때까지 계속할게요`) } else this.clear(`full ${name}`)
    }

    tripDone (R) {
      const now = Date.now(); const seed = crop().seed; R.trip = null
      if (!R.missed) R.putAt = now
      if (free() < FREE) this.say('bag', '가방이 꽉 차서 자리가 날 때까지 수확을 쉴게요')
      const short = R.empty - count(seed)
      if (short <= 0) return this.clear('seed')
      R.seedAt = now + RETRY_MS
      if (!R.missed) this.say('seed', `심을 ${bot.withI(bot.itemLabel(seed))} ${short}개 모자라요. ${homeOf(seed) === S().chest ? '' : '씨앗 상자에도 '}보관 상자에도 없어서 있는 만큼만 심고 계속할게요`)
    }

    text () { const v = this.R?.view; return `농사 중 ('${S().field}' ${crop().ko}${v ? `, 익은 것 ${v.ripe} · 자라는 중 ${v.growing} · 빈칸 ${v.empty}` : ''})` }
  }
  const job = bot.brain.alongside(new FarmJob())
  if (process.env.BOT_TEST) global.__botFarm = job

  // why: it ended by itself (told on Discord); none: asked to
  function stop (why) {
    S().active = false; bot.saveData(); job.R = null
    bot.state.dig = null; bot.state.place = null; if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null }
    bot.log('info', `[농사] ${why || '멈춤'}`); if (why) bot.notify(`농사: ${why}`)
  }

  function summary () {
    const F = S(); const st = F.stats; const kept = Object.entries(st.stored).filter(([, n]) => n > 0).map(([n, k]) => `${bot.itemLabel(n)} ${k}개`).join(', ')
    return `'${F.field}'에서 ${CROPS[F.crop].ko}, 상자 '${F.chest}'${F.seedChest ? `, 씨앗 상자 '${F.seedChest}'` : ''} / 수확 ${st.cut}칸, 심기 ${st.planted}칸${kept ? `, 상자에 넣은 것: ${kept}` : ''}`
  }
  // for !farm status and the web page (can: there's one to go on with)
  function farmStatus () {
    if (!here()) return { text: '농사 작업이 없어요', on: false, can: false }
    const F = S(); const v = F.active && job.R?.view
    return { text: `${F.active ? '농사 중' : '멈춤'}: ${summary()}${v ? ` / 지금 익은 것 ${v.ripe}, 자라는 중 ${v.growing}, 빈칸 ${v.empty}` : ''}`, on: !!F.active, can: true, field: F.field, crop: F.crop, chest: F.chest, seedChest: F.seedChest || '' }
  }

  // the chests asked for: <chest> [씨앗 <seed chest>]. A chest's own name may hold the word too, so names we know go first
  function chestsOf (words) {
    const all = [{ chest: words.join(' ') }, ...words.map((w, i) => (/^(씨앗|seeds?)$/i.test(w) ? { chest: words.slice(0, i).join(' '), seeds: words.slice(i + 1).join(' ') } : {})).filter(s => s.chest && s.seeds)]
    const known = s => bot.findChestName(s.chest) && (!s.seeds || bot.findChestName(s.seeds))
    return all.find(known) || all[1] || all[0]
  }

  // !farm <field> <crop> <chest> [씨앗 <seed chest>] | (nothing: go on) | stop | status. Names may have spaces: the crop word in between tells them apart
  function farmCommand (args, reply) {
    const usage = `사용법: ${bot.PREFIX}farm <농경지> <밀|당근|감자|비트> <보관 상자> [씨앗 <씨앗 상자>] / ${bot.PREFIX}farm stop|status (농경지 저장: ${bot.PREFIX}field)`
    const sub = args.length === 1 ? args[0].toLowerCase() : ''
    if (['stop', '멈춰', '정지', '그만'].includes(sub)) { if (!job.on()) return reply('농사 중이 아니에요'); stop(); return reply(`농사를 멈췄어요: ${summary()}. ${bot.PREFIX}farm 으로 이어서 해요`) }
    if (['status', '상태'].includes(sub)) return reply(farmStatus().text)
    if (!bot.state.me.pos || !bot.state.spawned) return reply('아직 월드에 다 들어오지 않았어요')
    if (!args.length) {
      if (!here()) return reply(usage)
      if (job.on()) return reply(farmStatus().text)
      const F = S(); bot.cancelTasks(); bot.pauseWork(); bot.followTarget = ''; bot.gotoTarget = null
      F.active = true; bot.saveData(); return reply(`농사를 이어서 할게요: ${summary()}`)
    }
    const splits = args.map((w, i) => ({ crop: cropOf(w), field: args.slice(0, i).join(' '), ...chestsOf(args.slice(i + 1)) })).filter(s => s.crop && s.field && s.chest)
    if (!splits.length) return reply(usage)
    const pick = splits.find(s => bot.findFieldName(s.field) && bot.findChestName(s.chest)) || splits[0]
    const field = bot.findFieldName(pick.field); const chest = bot.findChestName(pick.chest)
    if (!field) return reply(`'${pick.field}' 농경지가 없어요 (${bot.PREFIX}field 로 저장해요)`)
    const seeds = pick.seeds && bot.findChestName(pick.seeds)
    if (!chest || (pick.seeds && !seeds)) return reply(`'${chest ? pick.seeds : pick.chest}' 상자가 없어요 (${bot.PREFIX}chest add <이름> 으로 먼저 정해요)`)
    const seedChest = seeds && seeds !== chest ? seeds : null
    const f = bot.data.fields[field]; const far = [chest, seedChest].find(n => n && dimOf(bot.data.chests[n]) !== dimOf(f))
    if (far) return reply(`농경지는 ${bot.DIM_KO[dimOf(f)]}, '${far}' 상자는 ${bot.DIM_KO[dimOf(bot.data.chests[far])]}에 있어요. 같은 차원의 상자를 골라 주세요`)
    bot.cancelTasks(); bot.pauseWork(); bot.followTarget = ''; bot.gotoTarget = null
    bot.data.farm = { worldKey: bot.shared.worldKey, field, crop: pick.crop, chest, seedChest, active: true, startedAt: Date.now(), gives: [...CROPS[pick.crop].gives], stats: { cut: 0, planted: 0, stored: {} } }
    bot.saveData()
    reply(`'${field}' 농경지에서 ${CROPS[pick.crop].ko} 농사를 시작해요. 다 자란 칸부터 수확하고 다시 심고, 남은 것은 '${chest}' 상자에${seedChest ? `, 씨앗은 '${seedChest}' 상자에` : ''} 넣을게요`)
  }

  // !field | start | end <name> | add <name> <x1 y1 z1 x2 y2 z2> | rename <old> <new> | del <name>
  let corner = null // the one !field start took
  function fieldCommand (args, from, reply) {
    const sub = (args[0] || '').toLowerCase(); const rest = args.slice(1); const by = from || '터미널'; const cmd = `${bot.PREFIX}field`
    // where the one who says it stands, else the bot (as !save)
    const spot = () => { const p = (from && bot.findPlayer(from)?.pos) || bot.state.me.pos; if (!p) throw new Error('아직 위치를 몰라요'); const at = bot.toFeet(p); return { x: Math.floor(at.x), y: Math.floor(at.y + 0.1), z: Math.floor(at.z), dim: bot.state.world.dimension, worldKey: bot.shared.worldKey } }
    const saved = r => reply(`'${r.name}' 농경지를 ${r.overwritten ? '바꿨어요' : '저장했어요'}: ${boxText(r.field)}, 가로 ${r.w} × 세로 ${r.l}`)
    try {
      switch (sub) {
        case '': case 'list': case '목록': {
          const all = Object.entries(bot.data.fields)
          if (!all.length) return reply(`저장된 농경지가 없어요. 한 모서리에서 ${cmd} start, 반대쪽 모서리에서 ${cmd} end <이름> 으로 저장해요`)
          return reply(`농경지 ${all.length}곳: ${all.map(([n, f]) => `${n} ${boxText(f)}${f.dim ? ` (${bot.DIM_KO[f.dim]})` : ''}`).join(' / ')}`.slice(0, 480))
        }
        case 'start': case '시작': corner = spot(); return reply(`시작점: (${corner.x}, ${corner.y}, ${corner.z}). 반대쪽 모서리에서 ${cmd} end <이름>`)
        case 'end': case '끝': {
          if (!rest.length) return reply(`사용법: ${cmd} end <이름>`)
          const at = spot()
          if (!corner || corner.dim !== at.dim || corner.worldKey !== at.worldKey) return reply(`먼저 한 모서리에서 ${cmd} start 를 해 주세요`)
          saved(bot.fields.save(rest.join(' '), corner, at, at.dim, by)); corner = null; return
        }
        case 'add': case 'save': case '추가': {
          const n = rest.slice(-6).map(Number)
          if (rest.length < 7 || !n.every(Number.isFinite)) return reply(`사용법: ${cmd} add <이름> <x1> <y1> <z1> <x2> <y2> <z2>`)
          return saved(bot.fields.save(rest.slice(0, -6).join(' '), { x: n[0], y: n[1], z: n[2] }, { x: n[3], y: n[4], z: n[5] }, bot.state.world.dimension, by))
        }
        case 'del': case 'remove': case '삭제': return reply(`'${bot.fields.remove(rest.join(' '), by)}' 농경지를 지웠어요`)
        case 'rename': case '이름': {
          const text = rest.join(' '); const old = Object.keys(bot.data.fields).filter(n => text.toLowerCase().startsWith(n.toLowerCase() + ' ')).sort((a, b) => b.length - a.length)[0]
          if (!old) return reply(`사용법: ${cmd} rename <옛 이름> <새 이름>`)
          const r = bot.fields.rename(old, text.slice(old.length + 1), by); return reply(`농경지 이름: '${r.from}' → '${r.to}'`)
        }
        default: return reply(`사용법: ${cmd} [list | start | end <이름> | add <이름> <x1> <y1> <z1> <x2> <y2> <z2> | rename <옛 이름> <새 이름> | del <이름>]`)
      }
    } catch (err) { reply(err.message) }
  }

  return { farmCommand, farmStatus, fieldCommand }
}
