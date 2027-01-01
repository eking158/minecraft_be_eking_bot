// mending worn pickaxes at an XP farm (asked for 2026-12-31: the road and the mines stopped once every pickaxe was worn).
// The worn ones with Mending come out of the supply chests; at the farm the lever goes up (the zombified piglins survive
// their fall), each pickaxe is held while killing them until it's whole, the lever goes down again, and the pickaxes go
// back into the supply chest. Starts by itself when a supply trip finds no good pickaxe (mendForWork), or with !mend.
// Where to stand is a saved place (PLACE, shared by the world's bots); the lever is the nearest one in reach from there.
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job, Phases } = require('../brain')

module.exports = function install (bot) {
  const PLACE = '수선장'
  const MOB = 'zombie_pigman'
  const MENDING = 26 // enchantment id
  const HIT_GAP_MS = 150 // between two hits (each on another mob)
  // … with the last 20 uses to go: one hit, its experience, then what the server has. It sends a hit's wear but not what the
  // experience mends (live: whole already, it showed 2 worn after every hit, for ever)
  const LAST_GAP_MS = 2500; const LAST_ASK_MS = 1000
  const SAME_MOB_MS = 1500 // the same mob again (they land with 2 health and die at the first hit, but the server says so up to a second later: live, every second hit went into a dead one and cost 2 durability)
  const LEVER_REACH = 4.5
  const STALL_MS = 5 * 60000 // no durability won for this long: give up
  const RETRY_MS = 30 * 60000 // after giving up, the work asks for a pickaxe as before; we try again after this
  const LOW_HEALTH = 8 // no hitting until it's back up; at half of it we leave
  const SPOT_TOL = 0.3 // (live: 0.7 blocks behind the spot the hits still landed but no experience came, and a pickaxe broke)
  const MIN_LEFT = 25 // uses left below which a pickaxe is never hit with: it could break before the next experience

  const supplyChests = () => [...new Set([...bot.jobChests('road'), ...bot.jobChests('mine')])]
  const pickNamed = () => supplyChests().filter(n => /곡괭이|pickaxe/i.test(n))
  const slots = () => bot.state.inventory.slice(0, 36)
  const mends = it => /_pickaxe$/.test(it?.name || '') && bot.armorEnchants(it.raw).some(e => e.id === MENDING)
  const usesLeft = it => bot.toolLeft(it) * (bot.state.world?.registry?.itemsByName?.[it.name]?.maxDurability || 0)
  const mendable = it => mends(it) && bot.toolLeft(it) < 1 && usesLeft(it) >= MIN_LEFT
  const withSlot = test => slots().flatMap((it, slot) => (it && test(it) ? [{ it, slot }] : []))
  const mendPlace = () => { const n = bot.findPlaceName(PLACE); const p = n && bot.data.bookmarks[n]; return p ? { x: Math.floor(p.x), y: Math.floor(p.y + 0.05), z: Math.floor(p.z), dim: bot.placeDim(p), exact: true } : null }
  const tell = msg => { bot.log('info', `[곡괭이 수선] ${msg}`); bot.notify(`곡괭이 수선: ${msg}`) }
  // the lever in reach of someone standing at `at` (the nearest), with its state
  function leverNear (at) {
    const eye = { x: at.x + 0.5, y: at.y + bot.EYE_HEIGHT, z: at.z + 0.5 }
    const far = b => bot.dist3d(eye, { x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 })
    const b = bot.state.world.find(['lever'], at, 6).filter(b => far(b) <= LEVER_REACH).sort((a, b) => far(a) - far(b))[0]
    return b ? { x: b.x, y: b.y, z: b.z, on: !!Number(bot.state.world.blockAt(b.x, b.y, b.z)?.properties?.open_bit) } : null
  }
  // the point of a mob level with our eyes, or as near to that as its body goes: farms leave a gap at that height
  const aimPoint = mob => ({ x: mob.pos.x, y: Math.min(Math.max(bot.state.me.pos.y, mob.pos.y + 0.2), mob.pos.y + (mob.height || 1.9) - 0.1), z: mob.pos.z })
  function target (now) {
    const me = bot.state.me.pos; let best = null
    for (const [id, mob] of bot.state.mobs) {
      if (bot.shortName(mob.type) !== MOB || mob.named || mob.health <= 0 || now - (mob.ourHitAt || 0) < SAME_MOB_MS) continue
      const at = aimPoint(mob); const d = bot.dist3d(me, at)
      if (d <= bot.REACH && (!best || d < best.d) && bot.clearLine(me, at, 8)) best = { id, mob, at, d }
    }
    return best
  }
  // something else that wants to kill us close by: the usual fighting takes over (tasks/combat.js)
  const enemyNear = () => [...bot.state.mobs.values()].some(m => bot.HOSTILE_IDS.includes(bot.shortName(m.type)) && !m.named && bot.dist3d(m.pos, bot.toFeet(bot.state.me.pos)) < 5 && bot.canSeeMob(m))

  class MendJob extends Job {
    constructor ({ names, work = null }) { // (work: the road's / mine's run that waits for this)
      super('곡괭이 수선')
      this.order = 1.6
      this.names = names // supply chests to take worn pickaxes from
      this.work = work
      this.keep = work ? 1 : withSlot(mends).length // how many stay with us at the end
      this.i = 0; this.from = []; this.walks = 0; this.again = 0
      this.raised = false; this.clicks = 0; this.clickAt = 0
      this.hitAt = 0; this.best = Infinity; this.wonAt = 0; this.sureAt = 0
      this.total = 0; this.failed = null; this.result = null
      this.ph = new Phases({
        chests: { tick: () => this.nextChest() },
        trip: { enter: () => this.trip() }, // (resume moves on)
        walk: { enter: () => { this.walks = 0; this.walk() }, tick: () => this.walkOn() },
        take: { enter: () => this.openChest({ takeIf: mendable, stray: pickNamed().length > 0 && !pickNamed().includes(this.cur) }) }, // (resume moves on)
        up: { enter: () => { this.clicks = 0 }, tick: () => this.lever(true) },
        mend: { enter: () => { this.wonAt = this.wonAt || Date.now() }, tick: () => this.mend() },
        down: { enter: () => { this.clicks = 0 }, tick: () => this.lever(false) },
        back: { tick: () => this.nextBack() },
        put: { enter: () => this.openChest({ putSlots: this.forHere() }) } // (resume moves on)
      }, 'chests', { log: msg => bot.log('brain', `곡괭이 수선 단계: ${msg}`) })
    }

    tick () {
      if (this.work && bot.state.road !== this.work) return { result: 'failed', why: this.failed = '하던 작업이 멈춰서 그만뒀어요' } // (!road stop, !mine stop)
      bot.state.stayCooldownUntil = Date.now() + 5000 // (!stay: back to the spot after this)
      if (!bot.state.dead && !bot.state.dimChange && !this.result) this.ph.tick()
      return this.result || 'running'
    }

    end () { this.result = this.failed ? { result: 'failed', why: this.failed } : 'done' }

    // it doesn't work out: tidy up as far as we can (the lever, the pickaxes back), then end
    giveUp (why) {
      const wayBack = this.ph.name === 'back' || this.ph.name === 'put' || this.then === 'put'
      this.failed = this.failed || why
      bot.log('warn', `[곡괭이 수선] ${why}`)
      if (this.raised && this.ph.name !== 'down') return this.ph.go('down')
      if (wayBack || !this.from.length) return this.end()
      this.ph.go('back')
    }

    // ---- getting about: other dimension if need be → walk → the step `then` ----
    goTo (to, then) { this.to = to; this.then = then; return 'trip' }

    trip () {
      const r = bot.travelDim(this.to.dim, null, { parent: this, near: this.to })
      if (r === 'ok') this.ph.go('walk')
      else if (r !== null) this.giveUp(r)
    }

    walk () {
      this.again = 0; this.stillAt = 0
      const to = this.to
      const done = r => {
        if (!bot.brain.isRunning(this) || this.ph.name !== 'walk') return
        if (r === 'arrived') return this.ph.go(this.then)
        if (++this.walks >= 4) return this.giveUp(`(${to.x}, ${to.y}, ${to.z}) 까지 못 갔어요`)
        this.again = Date.now() + 2000
      }
      if (to.exact) return bot.walkOnto(to, done, { quick: true })
      // right to the cell beside the chest (live: "close enough" was the floor above it, and the chest job found no way down)
      const cell = bot.chestStandCell(to) || { x: to.x + 0.5, y: to.y, z: to.z + 0.5 }
      bot.startGoto(cell, { silent: true, task: true, yTol: 1, onDone: done })
    }

    // (a fight or a flight clears the walk without a word: set off again)
    walkOn () {
      const now = Date.now(); const s = bot.state
      if (this.again) { if (now >= this.again) this.walk(); return }
      if (bot.gotoTarget || s.stepIn || s.flee || s.guard || s.eat) { this.stillAt = now; return }
      if (now - (this.stillAt = this.stillAt || now) > 5000) this.walk()
    }

    resume (ctx, child) {
      if (!child || this.result) return
      if (child.job instanceof bot.TravelJob && this.ph.name === 'trip') return child.result === 'done' ? this.ph.go('walk') : this.giveUp(child.why || '다른 차원으로 못 넘어갔어요')
      if (!(child.job instanceof bot.ChestJob)) return
      if (this.ph.name === 'put') return this.ph.go('back')
      if (this.ph.name !== 'take') return
      if (Object.keys(child.job.T.took).length) this.from.push(this.cur)
      this.ph.go('chests')
    }

    // ---- the chests ----
    nextChest () {
      while (this.i < this.names.length) {
        const c = bot.data.chests[this.cur = this.names[this.i++]]
        if (c) return this.goTo({ x: c.x, y: c.y, z: c.z, dim: c.dim || 'overworld' }, 'take')
      }
      this.total = withSlot(mendable).length; this.count = withSlot(mends).length
      if (!this.total) return this.giveUp('수선이 붙은 닳은 곡괭이가 없어요')
      tell(`닳은 곡괭이 ${this.total}개를 고치러 가요`)
      return this.goTo(this.place = mendPlace(), 'up')
    }

    openChest (what) {
      const c = bot.data.chests[this.cur]
      bot.startChestJob({ name: this.cur, pos: { x: c.x, y: c.y, z: c.z }, c: { ...c, put: [], take: {}, ...what }, reply: msg => bot.log('info', `[곡괭이 수선] ${msg}`) }, { parent: this })
    }

    // the pickaxes that go back into a chest: all but the ones we keep (the best of them)
    spare () { return withSlot(mends).sort((a, b) => /^(netherite|diamond)_/.test(b.it.name) - /^(netherite|diamond)_/.test(a.it.name) || bot.toolLeft(b.it) - bot.toolLeft(a.it)).slice(this.keep).map(p => p.slot) }

    // … that go into this.cur: the others wait for the chest they came out of, still to come
    forHere () { const homes = bot.toolHomes(this.names); return this.spare().filter(i => homes.get(i) === this.cur || !this.backTo.includes(homes.get(i))) }

    // where they came from; out of a chest not called pickaxe though one is (put into the wrong one before): into that one
    nextBack () {
      if (!this.backTo) this.backTo = [...new Set([...pickNamed(), ...bot.toolHomes(this.names).values(), ...this.from, ...this.names])]
      while (this.spare().length && this.backTo.length) {
        const c = bot.data.chests[this.cur = this.backTo.shift()]
        if (c && this.forHere().length) return this.goTo({ x: c.x, y: c.y, z: c.z, dim: c.dim || 'overworld' }, 'put')
      }
      if (this.spare().length) bot.log('warn', `[곡괭이 수선] 상자에 못 넣은 곡괭이 ${this.spare().length}개는 들고 있어요`)
      this.end()
    }

    // ---- at the farm ----
    lever (on) {
      const now = Date.now(); const next = on ? 'mend' : 'back'
      const L = leverNear(this.place)
      if (!L) { if (on) return void this.giveUp('수선장에서 손이 닿는 레버가 없어요'); return next }
      if (on) this.raised = true // (also when it was up already: down at the end, as asked)
      if (!on && [...bot.state.entities.values()].some(e => bot.isSibling(e.name) && bot.dist2d(e.pos, { x: this.place.x + 0.5, z: this.place.z + 0.5 }) < 1.5)) { bot.log('info', '[곡괭이 수선] 다른 봇이 아직 수선 중이라 레버는 그대로 둬요'); this.raised = false; return next }
      if (L.on === on) { if (!on) this.raised = false; return next }
      if (now - this.clickAt < 1500) return
      if (this.clicks++ >= 5) {
        if (on) return void this.giveUp('레버가 안 올라가요')
        this.raised = false; tell('레버를 못 내렸어요. 직접 내려 주세요'); return next
      }
      this.clickAt = now
      this.flip(L)
    }

    flip (L) {
      bot.aimAt({ x: L.x + 0.5, y: L.y + 0.3, z: L.z + 0.5 })
      bot.clickBlock(L, bot.digFace(L), { x: 0.5, y: 0.3, z: 0.5 })
      bot.log('info', `[곡괭이 수선] 레버 (${L.x}, ${L.y}, ${L.z}) ${L.on ? '내리기' : '올리기'}`)
    }

    mend () {
      const s = bot.state; const now = Date.now()
      if (s.eat || s.flee || s.weaponMove || enemyNear()) return
      s.guard = null // (one begun on the way here: its own tick, which would end it, is off now)
      if (s.me.health != null && s.me.health <= LOW_HEALTH / 2) return void this.giveUp('체력이 낮아서 그만뒀어요')
      if (bot.dist2d(s.me.pos, { x: this.place.x + 0.5, z: this.place.z + 0.5 }) > SPOT_TOL) return this.goTo(this.place, 'up') // (pushed off the spot)
      if (leverNear(this.place)?.on === false) return 'up' // (another bot was done before us)
      const held = this.using != null && s.inventory[this.using]
      if (held && mends(held) && usesLeft(held) < MIN_LEFT) return void this.giveUp('내구도가 안 오르고 닳기만 해서, 부러지기 전에 그만뒀어요')
      const worn = withSlot(mendable)
      if (!worn.length) { // (sure of it: with the real inventory)
        if (!this.sureAt) { this.sureAt = now + 1500; bot.askInventory() }
        if (now < this.sureAt) return
        const lost = this.count - withSlot(mends).length // (died on the way, or it broke)
        return lost > 0 ? void this.giveUp(`곡괭이 ${lost}개가 없어졌어요`) : 'down'
      }
      this.sureAt = 0
      const wear = worn.reduce((n, p) => n + 1 - bot.toolLeft(p.it), 0)
      if (wear < this.best) { this.best = wear; this.wonAt = now }
      if (now - this.wonAt > STALL_MS) return void this.giveUp(`${STALL_MS / 60000}분 동안 내구도가 안 올라서 그만뒀어요`)
      if (s.me.health != null && s.me.health <= LOW_HEALTH) return // (getting better first)
      if (!bot.holdWeapon(worn.find(p => p.slot === s.selectedSlot) || worn[0])) return
      const t = target(now)
      const it = s.inventory[s.selectedSlot]; const toGo = usesLeft(it) / bot.toolLeft(it) - usesLeft(it)
      if (toGo <= 20 && !this.asked && now - this.hitAt > LAST_ASK_MS) { this.asked = true; bot.askInventory() }
      if (!t || now - this.hitAt < (toGo <= 20 ? LAST_GAP_MS : HIT_GAP_MS)) return
      this.hitAt = t.mob.ourHitAt = now; this.using = s.selectedSlot; this.asked = false
      bot.hitEntity(t.id, t.at)
    }

    exit (result) {
      if (this.raised) { // (!stop, or died there)
        const L = this.place && !bot.state.dead && leverNear(this.place)
        if (L && bot.dist3d(bot.state.me.pos, { x: L.x + 0.5, y: L.y + 0.5, z: L.z + 0.5 }) <= LEVER_REACH) { if (L.on) this.flip(L) } else tell('수선장 레버가 올라간 채예요. 내려 주세요')
      }
      if (result === 'cancelled') return
      const left = withSlot(mendable).length
      tell(result === 'done' ? `곡괭이 ${this.total}개를 다 고쳤어요 (${Math.max(1, Math.round(this.elapsed() / 60000))}분)` : `${this.failed}${left ? ` (안 고쳐진 곡괭이 ${left}개는 들고 있어요)` : ''}`)
    }

    status () {
      if (this.ph.name !== 'mend') return '곡괭이 수선하러 다녀오는 중'
      const worn = withSlot(mendable); const now = worn.find(p => p.slot === bot.state.selectedSlot) || worn[0]
      return `곡괭이 수선 중 (${this.total - worn.length}/${this.total}개${now ? `, 지금 것 ${Math.floor(bot.toolLeft(now.it) * 100)}%` : ''})`
    }
  }

  const job = () => bot.brain.stack.find(j => j instanceof MendJob) || null
  // the task table (bot.js): round the farm no fighting of our own, unless something hostile comes (live: on the way out it
  // stood shooting at the piglins behind the slab)
  function mendHolds () {
    const at = job()?.place
    return !!at && !!bot.state.me.pos && at.dim === bot.state.world.dimension && bot.dist3d(bot.toFeet(bot.state.me.pos), at) < 12 && !enemyNear()
  }

  // the work found no good pickaxe in its supply chests (tasks/road.js): true when we're off to mend the worn ones
  // (names: the chests that have some). The work waits (R.why 'mend') until this ends, however it ends.
  function mendForWork (R, names, parent) {
    if (!mendPlace() || Date.now() - (R.mendFailAt || 0) < RETRY_MS || !(names.length || withSlot(mendable).length)) return false
    bot.roadBusy(R, 'mend')
    bot.brain.start(new MendJob({ names: [...names], work: R }), { parent, onEnd: ({ result }) => { if (result === 'failed') R.mendFailAt = Date.now(); bot.roadFree(R) } })
    return true
  }

  // !mend | !mend here [x y z]
  function mendCommand (args, reply) {
    if (!bot.state.me.pos || !bot.state.spawned) return reply('아직 월드에 다 들어오지 않았어요')
    if (/^(here|여기)$/i.test(args[0] || '')) {
      const at = args.slice(1).map(Number)
      if (at.length && (at.length !== 3 || !at.every(Number.isFinite))) return reply(`사용법: ${bot.PREFIX}mend here [x y z] (농장에서 몹을 때릴 자리, 비우면 봇이 선 자리)`)
      const c = at.length ? { x: Math.floor(at[0]), y: Math.floor(at[1]), z: Math.floor(at[2]) } : bot.feetCell()
      const L = leverNear(c)
      if (!at.length && !L) return reply('이 자리에서 손이 닿는 레버가 없어요. 레버 옆, 몹을 때리는 자리에 세워 주세요')
      try { bot.places.save(PLACE, { x: c.x + 0.5, y: c.y, z: c.z + 0.5, dim: bot.state.world.dimension }, '!mend') } catch (err) { return reply(err.message) }
      return reply(`곡괭이를 고칠 자리를 정했어요: (${c.x}, ${c.y}, ${c.z})${L ? `, 레버 (${L.x}, ${L.y}, ${L.z})` : ', 레버는 가서 찾을게요'}. 지우려면 ${bot.PREFIX}delplace ${PLACE}`)
    }
    if (args.length) return reply(`사용법: ${bot.PREFIX}mend (닳은 곡괭이 고치기) / ${bot.PREFIX}mend here [x y z] (고칠 자리 정하기) / 그만두기는 ${bot.PREFIX}stop`)
    if (job()) return reply(job().status())
    if (!mendPlace()) return reply(`고칠 자리가 아직 없어요. 경험치 농장에서 몹을 때리는 자리에 봇을 세우고 ${bot.PREFIX}mend here 로 정해 주세요`)
    const names = supplyChests()
    if (!names.length && !withSlot(mendable).length) return reply(`보급 상자도, 가진 닳은 곡괭이도 없어요 (보급 상자: ${bot.PREFIX}road chest <상자 이름>)`)
    bot.cancelTasks(); bot.followTarget = ''; bot.gotoTarget = null
    bot.brain.start(new MendJob({ names }))
    reply(`수선이 붙은 닳은 곡괭이를 모아서 고치고 올게요${names.length ? ` (보급 상자 ${names.length}개 확인)` : ''}`)
  }

  return { mendCommand, mendForWork, mendHolds, mendable }
}
