// portal: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Pathfinder } = require('../pathfinder')
const { Job, Phases } = require('../brain')

module.exports = function install (bot) {
  // ---- portals: going between the overworld and the nether ----
  // Live (bot_test, 2026-12-05): standing in a nether portal for ~4s gets change_dimension; checkDimChange then
  // acks it. The pathfinder never walks into portal blocks, so we walk to the cell in front of one and step in
  // by hand (state.stepIn), wait there, and step out on the other side so we don't go straight back.
  bot.state.portalTrip = null // { want, entry, cell, phase: 'walk' | 'in' | 'out', since, tries, done }
  bot.state.stepIn = null // { to: {x, y, z}, since, done }: walk ourselves onto the middle of one cell next to us
  const otherDim = d => (d === 'nether' ? 'overworld' : 'nether')
  // `near`: where we're going on the other side ({ x, z }), when we know. A portal is then as far as the way to it and on
  // from where it comes out (8 blocks there are 1 in the nether). Live: the nearest one, and 1300 blocks to the chests
  const beyond = (p, near) => { if (!near) return 0; const k = bot.state.world.dimension === 'nether' ? 8 : 1 / 8; return Math.hypot(p.x * k - near.x, p.z * k - near.z) }
  // portal cells we could step into (the bottom ones: something else below) with a cell in front to stand on: level
  // with it, or one lower (live, 2026-12-22: Main Base's frame sits a block above the floor; stepInTick jumps up)
  function portalEntries (near = null, radius = 48, around = bot.toFeet(bot.state.me.pos)) {
    const pf = bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
    const out = []
    for (const b of bot.state.world.find(['portal'], around, radius, 400)) {
      if (bot.shortName(bot.state.world.blockAt(b.x, b.y - 1, b.z)?.name || '') === 'portal') continue
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const x = b.x + dx; const z = b.z + dz
        for (const dy of [0, -1]) {
          const F = pf.floorAt(x, b.y + dy, z)
          if (F == null || Math.abs(F - (b.y + dy)) > 0.6) continue
          if (dy && [0, 1].some(h => pf.cell(x, b.y + h, z)?.collide)) break // (no room to jump up into it)
          out.push({ cell: { x: b.x, y: b.y, z: b.z }, entry: { x, y: b.y + dy, z }, d: bot.dist3d(around, { x: b.x + 0.5, y: b.y, z: b.z + 0.5 }) + (dy ? 1 : 0) })
          break
        }
      }
    }
    for (const e of out) e.way = e.d + beyond(e.cell, near)
    return out.sort((a, b) => a.way - b.way)
  }
  // a job's end for a callback outside the Brain's stack (a command's reply, the road running alongside):
  // done('ok' | why); not when it was cancelled (!stop / a new order says so itself)
  const doneOnEnd = done => done ? ({ result, why }) => { if (result !== 'cancelled') done(result === 'done' ? 'ok' : why || '실패했어요') } : null
  // go to dimension `want` through the nearest portal (within 48 blocks; `near`: see beyond). On top of `parent` (which hears how it
  // went in resume()), or with done('ok' | why) when it ends. Returns the outcome when there's nothing to do or it
  // can't start ('ok' / why, also passed to done), else null (started)
  function startPortalTrip (want, done = null, { task = false, parent = null, near = null } = {}) {
    const now = r => { if (done) done(r); return r }
    if (!bot.state.me.pos) return now('아직 위치를 몰라요')
    if (bot.state.world.dimension === want && !bot.state.dimChange) return now('ok')
    if (!task) bot.cancelTasks()
    const list = portalEntries(near)
    if (!list.length) return now('근처(48블록)에 들어갈 수 있는 지옥문이 없어요')
    const t = bot.state.portalTrip = { want, ...list[0], phase: 'walk', since: Date.now(), startedAt: Date.now(), tries: 0 }
    bot.log('move', `지옥문으로 가요: (${list[0].cell.x}, ${list[0].cell.y}, ${list[0].cell.z}) → ${bot.DIM_KO[want]}`)
    bot.brain.start(new PortalJob(t), { parent: bot.brain.canParent(parent) ? parent : null, onEnd: doneOnEnd(done) }) // (on top of the job that wants it)
    t.job.ph.start() // walk now (as before), not on the Brain's next tick
    return null
  }
  // How long to stand in the portal before stepping out and in again, which starts the server's count anew. Live, 2026-12-31: the
  // host's world ran at 10 ticks a second, half speed: 12-13 s to be sent, and with 12 s here we gave up 1 s too early
  const PORTAL_MS = 30000
  // the portal trip as a Brain job (docs/statemachine-plan.md, step 5): walk (to the cell in front) → in (step into
  // the portal, wait to be sent; PORTAL_MS without → walk again, 3 times) → out (arrived: step out of the portal there).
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
            bot.state.stepIn = { to: { ...t.cell }, since: Date.now(), portal: true }
            bot.log('move', `지옥문 안으로 들어가요 (${t.cell.x}, ${t.cell.y}, ${t.cell.z})`)
          },
          tick: () => {
            if (Date.now() - t.since <= PORTAL_MS) return
            t.tries++
            if (t.tries >= 3) return endPortalTrip('지옥문 안에 서 있어도 넘어가지지 않아요')
            bot.log('move', `지옥문에서 ${PORTAL_MS / 1000}초 기다려도 안 넘어가서 다시 들어가요 (${t.tries}번째)`)
            bot.state.stepIn = null
            return 'walk'
          }
        },
        out: { enter: () => { t.phase = 'out' } }
      }, 'walk', { log: msg => bot.log('brain', `지옥문 이동 단계: ${msg}`) })
    }

    tick () {
      const t = this.t
      if (bot.state.portalTrip !== t) return t.result || 'done'
      if (bot.state.dimChange) return 'running'
      this.ph.tick()
      return bot.state.portalTrip === t ? 'running' : t.result
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || bot.state.portalTrip !== this.t) return
      bot.log('info', '지옥문 이동 중지'); bot.state.portalTrip = null; bot.state.stepIn = null
    }

    status () { return `지옥문으로 ${this.t.want === 'nether' ? '지옥에' : '지상으로'} 가는 중` }
  }
  function portalWalk (t) {
    t.phase = 'walk'
    // standing in the portal already (trying again, or pulled back in after arriving): out onto the cell in front first
    // — walking "to" it counted as there from inside (within a block), so we never left, and a portal sends us only
    // after we've left it (live, 2026-12-22: Ancient City 2, again and again)
    if (bot.state.me.pos && inPortalAt(feetCell())) {
      bot.log('move', `지옥문 밖 (${t.entry.x}, ${t.entry.y}, ${t.entry.z})으로 한 번 나갔다가 들어가요`)
      return walkOnto(t.entry, r => {
        if (bot.state.portalTrip !== t) return
        if (r !== 'arrived') return endPortalTrip(`지옥문 밖으로 못 나갔어요 (${r})`)
        setTimeout(() => { if (bot.state.portalTrip === t) t.job.ph.go('in') }, 500)
      })
    }
    bot.startGoto({ x: t.entry.x + 0.5, y: t.entry.y, z: t.entry.z + 0.5 }, {
      silent: true,
      task: true,
      yTol: 1,
      onDone: r => {
        if (bot.state.portalTrip !== t) return
        if (r !== 'arrived') return endPortalTrip(`지옥문 앞까지 못 갔어요 (${r})`)
        t.job.ph.go('in')
      }
    })
  }
  function endPortalTrip (result) {
    const t = bot.state.portalTrip
    if (!t) return
    bot.state.portalTrip = null; bot.state.stepIn = null
    t.result = result === 'ok' ? 'done' : 'failed'
    bot.log('move', `지옥문 이동 ${result === 'ok' ? '성공' : '실패: ' + result}`)
    bot.brain.end(t.job, t.result, result === 'ok' ? undefined : result) // (whoever wanted it hears it: resume / onEnd)
  }
  // arrived in another dimension (portal or respawn). Standing in a portal there (always after a portal trip;
  // also after reconnecting where we left off in one): step out of it, or it sends us back
  function onDimensionArrived (c) {
    const t = bot.state.portalTrip && c.at >= bot.state.portalTrip.startedAt ? bot.state.portalTrip : null
    if (t && c.dim !== t.want) return endPortalTrip(`엉뚱한 곳(${bot.DIM_KO[c.dim] || c.dim})에 왔어요`)
    if (t) { t.job.ph.go('out'); if (c.from) notePortal(c.from, t.cell) }
    const live = () => !t || bot.state.portalTrip === t
    const finish = () => { if (t && bot.state.portalTrip === t) endPortalTrip('ok') }
    // step out onto a cell round us. The next cell first, even a block lower: one two away across a dip got us pulled
    // back into the portal by the server 5 s later (live, 2026-12-22, Ancient City 2) — and a portal doesn't send us
    // again until we've left it. So: watch 6 s, and when we're back in it step out again elsewhere (3 times)
    const stepOut = (skip, tries) => {
      if (!live()) return
      const here = feetCell()
      if (!inPortalAt(here)) return finish()
      notePortal(bot.state.world.dimension, here)
      const pf = bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
      let best = null
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          for (const dy of [0, -1, 1]) {
            const x = here.x + dx; const y = here.y + dy; const z = here.z + dz
            if (skip.has(`${x},${z}`) || inPortalAt({ x, y, z })) continue
            const F = pf.floorAt(x, y, z)
            if (F == null) continue
            const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy) * 0.5
            if (!best || d < best.d) best = { x, y, z, d }
          }
        }
      }
      if (!best || tries >= 3) return finish() // nowhere (else) to step: stay (the portal won't send us back until we leave it)
      bot.log('move', `지옥문에서 나와요 → (${best.x}, ${best.y}, ${best.z})${tries ? ` (${tries + 1}번째)` : ''}`)
      walkOnto(best, () => {
        const until = Date.now() + 6000
        const watch = setInterval(() => {
          if (!live()) return clearInterval(watch)
          if (inPortalAt(feetCell())) { clearInterval(watch); bot.log('move', '서버가 지옥문 안으로 되돌려 놨어요: 다른 칸으로 다시 나가요'); return stepOut(skip.add(`${best.x},${best.z}`), tries + 1) }
          if (Date.now() >= until) { clearInterval(watch); finish() }
        }, 500)
      })
    }
    setTimeout(() => stepOut(new Set(), 0), 1000)
  }
  const feetCell = () => { const f = bot.toFeet(bot.state.me.pos); return { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) } }
  const inPortalAt = c => [0, 1].some(dy => bot.shortName(bot.state.world.blockAt(c.x, c.y + dy, c.z)?.name || '') === 'portal')
  // walk onto the middle of cell `to` exactly (goto stops within a block): goto when it's further, then step
  function walkOnto (to, done = () => {}, { quick = false } = {}) {
    const step = () => { bot.state.stepIn = { to: { ...to }, since: Date.now(), done, quick } }
    if (bot.dist2d(bot.state.me.pos, { x: to.x + 0.5, z: to.z + 0.5 }) <= 1.5) return step()
    bot.startGoto({ x: to.x + 0.5, y: to.y, z: to.z + 0.5 }, { silent: true, task: true, yTol: 1, onDone: r => { if (r === 'arrived') step(); else done(r) } })
  }
  // one tick of stepping onto the middle of cell `to` (pushing forward the whole time, like escapeMoveTick)
  function stepInTick (inputs) {
    const st = bot.state.stepIn; const me = bot.state.me
    const c = { x: st.to.x + 0.5, z: st.to.z + 0.5 }
    let feetY = me.pos.y - bot.EYE_HEIGHT
    if (st.y0 == null) st.y0 = feetY
    // a step up: our own jump arc, capped at the step's top (as in escapeMoveTick)
    // (put back on the ground by the server after the jump: jump again. Live: every fourth step up the mine's stairs it stood
    // there until the 5s were over)
    if (st.jumped && st.vy == null && feetY <= st.y0 + 0.01 && st.to.y > feetY + 0.4) st.jumped = false
    if (st.to.y > feetY + 0.05 && st.vy == null && !st.jumped) { st.vy = 0.42; st.jumped = true; inputs.push('start_jumping') }
    if (st.vy != null) {
      inputs.push('jump_down', 'jumping', 'want_up')
      me.pos.y = Math.min(st.to.y + bot.EYE_HEIGHT, me.pos.y + st.vy); st.vy = (st.vy - 0.08) * 0.98
      feetY = me.pos.y - bot.EYE_HEIGHT
      if (feetY >= st.to.y - 0.001) st.vy = null
      else if (st.vy < 0 && feetY <= st.y0) { me.pos.y = st.y0 + bot.EYE_HEIGHT; st.vy = null; st.jumped = false }
    }
    const d = bot.dist2d(me.pos, c)
    // in the portal: stand, anywhere in it. A slow server's corrections come late, and walking back at once after each one carried us
    // out the other side, over and over (live, 2026-12-31) — put out of it, wait for them to stop first
    if (st.portal && st.vy == null && feetY >= st.to.y - 0.1) {
      if ((st.been || d <= 0.3) && inPortalAt(feetCell())) { st.been = true; return false }
      const s = bot.state.moveDiag.lastServer
      if (st.been && s?.off > 0.3 && Date.now() - s.at < 1000) return false
    }
    me.yaw = bot.yawTo(me.pos, c); me.pitch = 0; bot.state.faceUntil = Date.now() + 1000
    if (st.to.y < feetY - 0.001 && d < 0.5) { me.pos.y = Math.max(st.to.y, feetY - 0.5) + bot.EYE_HEIGHT } // stepping down
    if (d <= 0.1 && Math.abs(me.pos.y - bot.EYE_HEIGHT - st.to.y) < 0.6) {
      if (st.done) { bot.state.stepIn = null; setTimeout(() => st.done('arrived'), st.quick ? 30 : 300) }
      return false
    }
    if (st.done && Date.now() - st.since > 5000) { bot.state.stepIn = null; st.done('stuck'); return false }
    if (d <= 0.1) return false
    if (feetY < st.to.y - 0.4) return true // still below the step: keep pushing, the jump lifts us
    // going somewhere (trail, our own way): sprint like the normal walk does (asked for: it walked the whole way)
    const run = st.quick && bot.data.settings.move.sprint !== false && (bot.state.me.hunger == null || bot.state.me.hunger > 6) && st.vy == null
    if (run) { if (!bot.state.sprinting) inputs.push('start_sprinting'); inputs.push('sprint_down', 'sprinting'); bot.state.sprinting = true }
    const step = Math.min(run ? 0.28 : 0.2, d)
    me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
    return true
  }
  // standing still while the server loads us into another dimension
  function sendStillInput () {
    const me = bot.state.me
    bot.client.queue('player_auth_input', {
      pitch: me.pitch, yaw: me.yaw, position: me.pos, move_vector: { x: 0, z: 0 }, head_yaw: me.yaw, input_data: [], input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: me.pitch, z: me.yaw }, tick: bot.state.tick, delta: { x: 0, y: 0, z: 0 }, transaction: undefined, item_stack_request: undefined, block_action: undefined, vehicle_rotation: undefined, predicted_vehicle: undefined, analogue_move_vector: { x: 0, z: 0 }, camera_orientation: { x: 0, y: 0, z: 1 }, raw_move_vector: { x: 0, z: 0 }
    })
  }

  // go to another dimension: through a portal within 48 blocks, else walk to the nearest one we've used first.
  // A job (docs/statemachine-plan.md, step 6): on top of `parent` (it hears how it went in resume()), or done('ok' |
  // why) when it ends. Returns the outcome right away when there's nothing to do or no way ('ok' / why, also passed to
  // done), else null (on its way). `near`: where we're going there, for the portal that comes out closest to it
  // (the ones we've been through, and the ones saved as places: !portal save)
  const savedPortals = () => Object.values(bot.data.bookmarks || {}).filter(p => p?.portal && Number.isFinite(p.x)).map(p => ({ dim: bot.placeDim(p), x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }))
  const knownPortal = (near = null, gone = []) => {
    const me = bot.toFeet(bot.state.me.pos)
    return [...portalsHere(), ...savedPortals()].filter(p => p.dim === bot.state.world.dimension && !gone.some(g => bot.dist3d(g, p) < 6))
      .map(p => ({ ...p, way: bot.dist3d(p, me) + beyond(p, near) })).sort((a, b) => a.way - b.way)[0]
  }
  function travelDim (dim, done = null, { parent = null, near = null } = {}) {
    const now = r => { if (done) done(r); return r }
    if (bot.state.world.dimension === dim && !bot.state.dimChange) return now('ok')
    if (!bot.state.me.pos) return now('아직 위치를 몰라요')
    if (!bot.state.dimChange && !portalEntries().length && !knownPortal()) return now(`${bot.DIM_KO[bot.state.world.dimension]}에서 지옥문 위치를 몰라요`)
    const job = new TravelJob(dim, near)
    bot.brain.start(job, { parent: bot.brain.canParent(parent) ? parent : null, onEnd: doneOnEnd(done) })
    job.begin()
    return null
  }
  const cellOf = p => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
  // walk (to a portal we've used, when none is close) → the portal trip on top → done
  class TravelJob extends Job {
    constructor (dim, near = null) {
      super('다른 차원으로 가기', { everyTicks: 10, offset: 8 })
      this.near = near; this.gone = [] // (portals we wanted for `near` and couldn't take)
      this.dim = dim; this.order = 1.8; this.phase = 'start'; this.result = null; this.why = null; this.checks = 0
    }

    wanted () { return knownPortal(this.near, this.gone) }
    // one to step into from here, unless walking on to one we know is a shorter way to `near`
    entry () { const e = portalEntries(this.near)[0]; const k = this.near && this.wanted(); return e && !(k && k.way + 48 < e.way) ? e : null }
    // the portal chosen for `near` didn't work out: once more with the nearest one. false: that was it already
    anyPortal () {
      if (!this.near || !this.known) return false
      this.gone.push(this.known); this.near = null; this.trailed = false; this.digs = 0
      if (!portalEntries().length && !this.wanted()) return false
      bot.log('move', `지옥문 (${this.known.x}, ${this.known.y}, ${this.known.z}) 으로는 못 가서 가까운 지옥문으로 가요`)
      this.begin(); return true
    }

    begin (afterWalk = false) {
      if (this.result) return
      if (bot.state.dimChange) { this.phase = 'loading'; return } // still loading in: tick tries again
      if (bot.state.world.dimension === this.dim) return this.end('done')
      if (!this.trailed && this.mining() && this.wanted() && bot.trailRoute(cellOf(this.wanted()))) { this.trailed = true; if (this.digBack()) return }
      if (afterWalk ? portalEntries().length : this.entry()) {
        this.phase = 'portal'
        const r = startPortalTrip(this.dim, null, { task: true, parent: this, near: this.near })
        if (r) this.end(r === 'ok' ? 'done' : 'failed', r === 'ok' ? null : r)
        return
      }
      // walked all the way to the one we used and still no portal to step into there (broken, or never loaded): don't
      // walk to the same spot again (it did, forever)
      if (afterWalk && this.anyPortal()) return
      if (afterWalk) return this.end('failed', `지옥문이 있던 자리 (${this.known.x}, ${this.known.y}, ${this.known.z}) 근처에 들어갈 지옥문이 없어요`)
      const known = this.wanted()
      if (!known) return this.end('failed', `${bot.DIM_KO[bot.state.world.dimension]}에서 지옥문 위치를 몰라요`)
      this.phase = 'walk'; this.known = known
      bot.startGoto({ x: known.x + 0.5, y: known.y, z: known.z + 0.5 }, {
        silent: true,
        task: true,
        yTol: 3,
        timeoutSec: 1800,
        onDone: r => {
          if (!bot.brain.isRunning(this) || this.phase !== 'walk') return
          if (r === 'arrived' || bot.dist3d(known, bot.toFeet(bot.state.me.pos)) < 30) return this.begin(true) // (a portal within 48 now)
          if (this.digBack() || this.anyPortal()) return
          this.end('failed', `지옥문까지 못 갔어요 (${r})`)
        }
      })
    }

    // from down in the mine: our own trail back to the portal, else dig our way (live: no path out of the stairs it had
    // come down by). Only what the mine may break. false: not mining
    mining () { const D = bot.workData(); return !!(D?.kind && D.active && bot.state.road && bot.workDim() === 'nether' && bot.state.world.dimension === 'nether') }
    digBack () {
      const known = this.wanted()
      if (!known || !this.mining() || (this.digs = (this.digs || 0) + 1) > 2) return false
      this.phase = 'dig'; this.known = known
      const on = () => bot.brain.isRunning(this) && this.phase === 'dig'
      bot.digWalkTo(cellOf(known), () => { if (on()) this.begin(true) }, { keepOn: on })
      return true
    }

    end (result, why = null) { this.result = result; this.why = why; bot.brain.end(this, result, why || undefined) }
    tick () {
      if (this.result) return { result: this.result, why: this.why }
      if (this.phase === 'loading' && !bot.state.dimChange) this.begin()
      // walking to a portal we've used: one we can step into came within 48 blocks on the way (live, bot_test
      // 2026-12-12: the one picked at the start was 20 blocks up and the walk stalled 5 blocks from another) → take it
      if (this.phase === 'walk' && ++this.checks % 4 === 0 && this.entry()) {
        bot.log('move', '가는 길에 들어갈 수 있는 지옥문이 보여서 그쪽으로 가요')
        bot.gotoTarget = null; bot.state.nav = null
        this.begin()
      }
      return 'running'
    }

    resume (ctx, child) { // the portal trip on top of us ended
      if (!(child?.job instanceof PortalJob) || this.result) return
      if (child.result === 'failed' && this.digBack()) return
      this.end(child.result === 'done' ? 'done' : 'failed', child.result === 'done' ? null : child.why || child.result)
    }

    exit (result) { if (result === 'cancelled' && this.phase === 'walk' && bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } }
    get show () { return this.phase === 'walk' ? 'job' : 'hidden' } // (the portal trip on top says it while it runs)
    set show (v) {}
    status () { return `${bot.DIM_KO[this.dim]}에 가려고 지옥문 (${this.known?.x}, ${this.known?.y}, ${this.known?.z}) 으로 걸어가는 중` }
  }

  // the portals we've been through, per world (to find our way back from far away)
  function portalsHere () { bot.data.portalWorlds = bot.data.portalWorlds || {}; return bot.data.portalWorlds[bot.shared.worldKey || '?'] || [] }
  function notePortal (dim, pos) {
    const list = portalsHere()
    const p = { dim, x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
    if (list.some(q => q.dim === dim && bot.dist3d(q, p) < 6)) return
    list.push(p); while (list.length > 20) list.shift()
    bot.data.portalWorlds[bot.shared.worldKey || '?'] = list; bot.saveData()
  }

  // the nether portal next to us (within r blocks): its bottom cell (where one steps in), or null — for !portal save
  function nearestPortal (r = 8) {
    if (!bot.state.me.pos) return null
    const me = bot.toFeet(bot.state.me.pos)
    const b = bot.state.world.find(['portal'], me, r, 50).sort((p, q) => bot.dist3d(p, me) - bot.dist3d(q, me))[0]
    if (!b) return null
    let y = b.y; while (bot.shortName(bot.state.world.blockAt(b.x, y - 1, b.z)?.name || '') === 'portal') y--
    return { x: b.x, y, z: b.z }
  }

  return { TravelJob, nearestPortal, onDimensionArrived, otherDim, sendStillInput, stepInTick, travelDim, walkOnto }
}
