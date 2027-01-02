// stock: keeps the supply chests in armour (asked for 2027-01-02: the bots stood waiting in front of empty ones). A look into the
// chests → emeralds from the shop's chest (too few: rotten flesh and gold blocks sold to the clerics first) → what's short bought from the
// villagers that ask the least → the emeralds left back → each thing into its own chest. Starts by itself when a supply trip
// finds such a chest empty (stockForWork), or with !stock now.
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job } = require('../brain')

module.exports = function install (bot) {
  const SELLER = { helmet: 'armorer', chestplate: 'armorer', leggings: 'armorer', boots: 'armorer', shield: 'armorer', pickaxe: 'toolsmith', axe: 'toolsmith', shovel: 'toolsmith', hoe: 'toolsmith', sword: 'weaponsmith' }
  const WORDS = { helmet: /투구|헬멧|helmet/i, chestplate: /흉갑|chestplate/i, leggings: /레깅스|leggings/i, boots: /부츠|신발|boots/i, shield: /방패|shield/i, pickaxe: /곡괭이|pickaxe/i, axe: /도끼|(?<!pick)axe/i, shovel: /삽|shovel/i, hoe: /괭이(?<!곡괭이)|hoe/i, sword: /칼|검|sword/i }
  const MATERIALS = { diamond: /다이아|diamond/i, iron: /철|iron/i }
  const RETRY_MS = 30 * 60000
  const kindOf = item => item.split('_').pop()
  const S = () => (bot.data.settings.stock = { auto: true, count: 3, items: ['helmet', 'chestplate', 'leggings', 'boots'].map(k => `diamond_${k}`), ...bot.data.settings.stock })
  const count = name => bot.state.inventory.slice(0, 36).reduce((n, it) => n + (it?.name === name ? it.count : 0), 0)
  const worth = () => count('emerald') + 9 * count('emerald_block')
  const list = o => Object.entries(o).map(([n, c]) => `${bot.itemLabel(n)} ${c}개`).join(', ')
  const log = msg => bot.log('info', `[보급품 사기] ${msg}`)

  // the supply chest an item belongs in: one that is told to take it in, or one called after it. null: none
  function chestOf (item) {
    const names = [...new Set(['mine', 'road', 'dig', 'fill', 'chop'].flatMap(j => bot.jobChests(j)))]; const k = kindOf(item); const mat = MATERIALS[item.split('_')[0]]
    return names.find(n => bot.data.chests[n].put.includes(item)) || names.find(n => WORDS[k].test(n) && mat?.test(n)) || names.find(n => WORDS[k].test(n) && !Object.values(MATERIALS).some(w => w.test(n))) || null
  }
  const goodIn = (box, item) => (box || []).filter(it => it?.name === item && (bot.toolLeft(it) ?? 1) > 0.10).length
  // what the chests of a supply trip had (tasks/road.js)
  const seen = new Map()
  function noteStock (name, T) { if (T.left) for (const item of S().items) if (chestOf(item) === name) seen.set(item, goodIn(T.left, item)) }

  class StockJob extends Job {
    constructor (items, want) { super('보급품 사기'); this.items = items; this.want = want; this.order = 1.4; this.say = '상자 확인하는 중' }

    tick () {
      if (bot.state.dead) return 'running'
      if (!this.gen) { this.gen = this.run(); this.step() }
      return this.result || 'running'
    }

    // (run() gives way while a job it started is going on, and carries on with how that one went)
    step (child) {
      try { const r = this.gen.next(child); if (r.done) this.result = r.value } catch (err) { bot.log('warn', `보급품 사기 오류: ${err.stack}`); this.result = { result: 'failed', why: err.message } }
    }

    resume (ctx, child) { if (child && !this.result) this.step(child) }
    status () { return `보급품 사기: ${this.say}` }

    // a chest job: its T, or null when it didn't work out
    * chest (name, c) {
      const at = bot.data.chests[name]; if (!at) return null
      const r = bot.travelDim(at.dim || 'overworld', null, { parent: this, near: at })
      if (r === null) { if ((yield).result !== 'done') return null } else if (r !== 'ok') return null
      const child = (bot.startChestJob({ name, pos: { x: at.x, y: at.y, z: at.z }, c: { ...at, exact: true, put: [], take: {}, ...c }, reply: log }, { parent: this }), yield)
      return child.result === 'done' ? child.job.T : null
    }

    // a trading round: its R
    * trade (opts) {
      bot.startTradeRun(log, { opts, parent: this })
      const child = yield; this.why = child.why
      return child.job.R
    }

    // emeralds out of the shop's chests until we hold `need`, in blocks too
    * cash (need) {
      for (const name of bot.jobChests('tradeTo')) {
        if (worth() >= need) return
        const T = yield * this.chest(name, { take: { emerald: need - 9 * count('emerald_block') } }); if (!T || worth() >= need) continue
        if (T.left.some(it => it?.name === 'emerald_block')) yield * this.chest(name, { take: { emerald_block: Math.ceil((need - count('emerald')) / 9) } })
      }
    }

    * run () {
      const have = {}
      for (const item of this.items) {
        const T = yield * this.chest(chestOf(item), {})
        if (T) have[item] = goodIn(T.left, item)
      }
      const short = this.items.filter(i => have[i] < this.want)
      if (!Object.keys(have).length) return { result: 'failed', why: '보급 상자를 하나도 열지 못했어요' }
      if (!short.length) return { result: 'done', why: '보급 상자에 이미 다 있어요' }
      // (a slot for each thing, and some for the emeralds)
      const free = bot.state.inventory.slice(0, 36).filter(it => it).length; let room = 36 - free - 7; const need = {}
      for (let n = 1; n <= this.want; n++) for (const i of short) if (have[i] + n <= this.want && room-- > 0) need[i] = (need[i] || 0) + 1
      if (!Object.keys(need).length) return { result: 'failed', why: '가방에 빈칸이 모자라요 (8칸 이상 비워 주세요)' }
      const had = Object.fromEntries(short.map(i => [i, count(i)]))
      const cost = Math.ceil(Object.entries(need).reduce((n, [i, k]) => n + bot.buyCost(i, k), 0) * 1.2) // (prices go up as we buy)
      log(`살 것: ${list(need)} (에메랄드 ${cost}개쯤)`)

      this.say = '에메랄드 챙기는 중'; yield * this.cash(cost)
      if (worth() < cost) { this.say = '에메랄드를 벌러 가는 중'; yield * this.earn(cost - worth()) }
      if (!worth()) return { result: 'failed', why: '에메랄드가 없고, 팔 좀비 고기와 금 블록도 없어요' }

      this.say = '주민에게 사는 중'
      const R = yield * this.trade({ buy: true, deals: Object.entries(need).map(([get, want]) => ({ prof: SELLER[kindOf(get)], give: 'emerald', get, count: Infinity, want })) })
      this.say = '남은 에메랄드 넣는 중'
      for (const name of bot.jobChests('tradeTo')) if (count('emerald') || count('emerald_block')) yield * this.chest(name, { put: ['emerald', 'emerald_block'] })

      this.say = '산 것을 보급 상자에 넣는 중'
      for (const i of Object.keys(need)) {
        // (the best of them: what we wore before may have gone into the bag for a new one)
        const putSlots = bot.state.inventory.slice(0, 36).flatMap((it, s) => (it?.name === i ? [s] : [])).sort((a, b) => bot.toolLeft(bot.state.inventory[b]) - bot.toolLeft(bot.state.inventory[a])).slice(0, Math.max(0, count(i) - had[i]))
        if (putSlots.length) yield * this.chest(chestOf(i), { putSlots })
      }
      const got = Object.fromEntries(Object.keys(need).filter(i => R.got[i]).map(i => [i, R.got[i]])); const less = Object.fromEntries(Object.keys(need).filter(i => (R.got[i] || 0) < need[i]).map(i => [i, need[i] - (R.got[i] || 0)]))
      const text = `${list(got) || '산 것 없음'} (에메랄드 ${R.used.emerald || 0}개 씀)${Object.keys(less).length ? ` · 못 산 것: ${list(less)}${this.why ? ` (${this.why})` : ''}` : ''}`
      return { result: Object.keys(got).length ? 'done' : 'failed', why: text }
    }

    // `short` emeralds: gold blocks (3 ingots an emerald, 2026-12-31) and rotten flesh to the clerics. What they give stays with us
    * earn (short) {
      const own = (bot.data.settings.trade?.deals || []).filter(D => D.get === 'emerald')
      const from = (give, word) => [...new Set([...Object.keys(bot.data.chests).filter(n => word.test(n)), ...own.filter(D => D.give === give).flatMap(D => D.from || [])])].filter(n => bot.findChestName(n))
      const deals = [
        { prof: 'cleric', give: 'gold_block', get: 'emerald', count: Math.min(64, Math.ceil(short / 3 * 1.3)), from: from('gold_block', /금\s*_?\s*블[록럭]|gold_?block/i) },
        { prof: 'cleric', give: 'rotten_flesh', get: 'emerald', count: 640, from: from('rotten_flesh', /좀비\s*_?\s*고기|썩은|rotten/i) }
      ].filter(D => D.from.length)
      log(`에메랄드가 ${short}개쯤 모자라서 ${deals.length ? `${bot.withEul(deals.map(D => bot.itemLabel(D.give)).join(', '))} 성직자에게 팔고 올게요` : '가진 만큼만 사요 (좀비 고기·금 블록 상자가 없어요)'}`)
      if (deals.length) yield * this.trade({ fetch: true, craft: true, deals })
    }
  }

  // why it can't be done now, or null
  function cannot (items) {
    const t = bot.tradeSettings()
    if (!items.length) return '살 것이 들어갈 보급 상자가 없어요 (이름에 "투구"처럼 들어 있거나 넣을 것으로 정한 작업 보급 상자)'
    if (!bot.findPlaceName(t.area)) return `상점 장소 '${t.area}'가 저장돼 있지 않아요 (${bot.PREFIX}save ${t.area})`
    if (!bot.jobChests('tradeTo').length) return `에메랄드 상자가 정해지지 않았어요 (${bot.PREFIX}trade to <상자>)`
    return null
  }
  const known = () => S().items.filter(chestOf)
  function start (o) {
    const job = bot.state.stockRun = new StockJob(known(), S().count)
    bot.brain.start(job, { parent: o.parent, onEnd: ({ result, why }) => { bot.state.stockRun = null; seen.clear(); o.onEnd?.(result); if (result === 'cancelled') return; const msg = `보급품 사기 ${result === 'done' ? '끝' : '실패'}: ${why}`; log(msg); if (o.reply) o.reply(msg); else bot.notify(msg) } })
  }
  // a supply trip ended (tasks/road.js): true when a chest was out of something and we're off to buy more. The work waits (R.why
  // 'stock') until this ends, however it ends. Not at night (the villagers are in bed), nor with things of ours lying where we died
  function stockForWork (R, parent) {
    if (!S().auto || bot.state.stockRun || !known().some(i => seen.get(i) === 0) || cannot(known()) || bot.isNight(bot.state.time) || (bot.state.recoverAfterSupply && bot.state.deathLoot) || Date.now() - (bot.state.stockFailAt || 0) < RETRY_MS) return false
    bot.roadBusy(R, 'stock')
    bot.notify(`보급 상자에 ${bot.withI(known().filter(i => seen.get(i) === 0).map(i => bot.itemLabel(i)).join(', '))} 없어서 상점에서 사 올게요`)
    start({ parent, onEnd: result => { if (result !== 'done') bot.state.stockFailAt = Date.now(); bot.roadFree(R) } })
    return true
  }

  // !stock | now | on | off | count <n> | add <item> | del <item>
  function stockCommand (args, reply) {
    const s = S(); const a = (args[0] || '').toLowerCase(); const P = bot.PREFIX
    const show = () => `보급품 사기 ${s.auto ? '켜짐 (보급 상자에 떨어지면 알아서 사 와요)' : '꺼짐'} · 종류마다 ${s.count}개까지 · ${s.items.map(i => `${bot.itemLabel(i)} → ${chestOf(i) ? `'${chestOf(i)}'` : '상자 없음'}`).join(', ') || '살 것 없음'}`
    if (['now', '지금'].includes(a)) {
      if (bot.state.stockRun) return reply(bot.state.stockRun.status())
      const why = cannot(known()); if (why) return reply(why)
      bot.cancelTasks(); bot.followTarget = ''; bot.gotoTarget = null
      start({ reply }); return reply(`보급 상자를 보고 모자란 것을 사 올게요 (종류마다 ${s.count}개까지)`)
    }
    if (['on', 'off', '켜기', '끄기'].includes(a)) { s.auto = ['on', '켜기'].includes(a); bot.saveData(); return reply(show()) }
    if (['count', '개수'].includes(a)) {
      const n = Number(args[1]); if (!Number.isInteger(n) || n < 1 || n > 9) return reply(`사용법: ${P}stock count <1~9> (종류마다 보급 상자에 채워 둘 개수, 지금 ${s.count}개)`)
      s.count = n; bot.saveData(); return reply(show())
    }
    if (['add', 'del', '추가', '삭제'].includes(a)) {
      const item = bot.itemIdOf(args.slice(1).join(' ')); const add = ['add', '추가'].includes(a)
      if (!item || !SELLER[kindOf(item)]) return reply(`사용법: ${P}stock ${a} <방어구·방패·도구·검> (예: ${P}stock add 방패)`)
      s.items = [...s.items.filter(i => i !== item), ...(add ? [item] : [])]; bot.saveData(); return reply(show())
    }
    reply(`${show()}\n명령: ${P}stock now|on|off · count <개수> · add|del <아이템>`)
  }
  return { noteStock, stockCommand, stockForWork }
}
