// suicide: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Pathfinder } = require('../pathfinder')
const { Job } = require('../brain')

module.exports = function install (bot) {
  // ---- !suicide: die on purpose (to respawn) without cheats ----
  // /kill needs cheats, so we get ourselves killed the survival way, whichever works here first:
  //  1. drown: walk/swim to deep water nearby (2+ blocks deep), sink to the bottom and stay there
  //  2. fall: walk to a cliff edge we can reach whose drop is deadly (health + 4 blocks, onto something solid)
  //  3. pillar: with that many blocks in the hotbar, stack them under our feet, then step off
  // Never lava (it burns the items we drop). Asks for "!suicide yes" first since we drop everything.
  bot.state.suicide = null
  const deadlyDrop = () => Math.ceil(bot.state.me.health ?? 20) + 4 // fall damage is (blocks fallen - 3)
  // deep water within reach: still water (not flowing) 3+ blocks deep with air above, so that standing on the
  // bottom our eyes are a whole block under the surface (2 deep left our eyes at the surface: no drowning)
  const stillWater = (x, y, z) => { const b = bot.state.world.blockAt(x, y, z); return !!b && /water/.test(b.name) && !(Number(b.properties?.liquid_depth) > 0) }
  function suicideWater (skip = new Set()) {
    const f = bot.toFeet(bot.state.me.pos)
    const area = bot.walkableArea()
    for (const w of bot.state.world.find(['water', 'flowing_water'], f, 32, 4000)) {
      if (!bot.nextToWalkable(w, area)) continue // water we can't walk to (inside the rock, behind a wall)
      if (!bot.canSeeBlock(w)) continue // no x-ray: only water we can see from here
      if (skip.has(`${w.x},${w.z}`)) continue
      if (w.y < f.y - 6 || w.y > f.y + 3) continue // far above or below us (a lake deep underground): can't walk there
      if (stillWater(w.x, w.y, w.z) && stillWater(w.x, w.y - 1, w.z) && stillWater(w.x, w.y - 2, w.z) && bot.blockInfo(w.x, w.y + 1, w.z)?.air) return { x: w.x, y: w.y, z: w.z }
    }
    return null
  }
  // a spot we can walk to next to a deadly drop: { stand: node, edge: {x, z}, land: feet y at the bottom }
  function suicideCliff () {
    bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
    const r = bot.state.pf.reach(bot.toFeet(bot.state.me.pos), 3000)
    if (!r) return null
    const need = deadlyDrop()
    const me = bot.toFeet(bot.state.me.pos)
    const nodes = [...r.nodes].sort((a, b) => bot.dist2d(a, me) - bot.dist2d(b, me))
    for (const n of nodes) {
      for (const [dx, dz] of bot.DIRS4) {
        const x = n.x + dx; const z = n.z + dz
        let y = n.y; let ok = true
        for (const cy of [n.y, n.y + 1]) { const c = bot.state.pf.cell(x, cy, z); if (!c || c.collide || c.water || c.bad) ok = false }
        if (!ok) continue
        while (y > n.y - 80) { // fall until something solid (water or unknown: no good)
          const c = bot.state.pf.cell(x, y - 1, z)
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
    const w = suicideWater(new Set([...(bot.state.badWater || new Map())].filter(([, until]) => until > Date.now()).map(([k]) => k)))
    if (w) return { method: 'drown', water: w, text: `물에 빠지기 (${w.x}, ${w.y}, ${w.z})` }
    const c = suicideCliff()
    if (c) return { method: 'fall', cliff: c, text: `낭떠러지에서 떨어지기 (${c.edge.x}, ${c.stand.y}, ${c.edge.z}, ${Math.round(c.stand.F - c.land)}칸)` }
    const item = bot.placeableSlot(); const need = deadlyDrop()
    const have = item ? bot.state.inventory.slice(0, 9).reduce((n, it) => n + (it && bot.shortName(it.name) === item.name ? it.count : 0), 0) : 0
    if (item && have >= need) return { method: 'pillar', need, text: `블록 ${need}개 쌓고 떨어지기` }
    return null
  }
  function startSuicide (reply, tries = 0) {
    const plan = suicidePlan()
    if (!plan) return reply(`스스로 죽을 방법이 없어요: 근처(32칸)에 깊은 물도, 걸어갈 수 있는 ${deadlyDrop()}칸 넘는 낭떠러지도 없고, 단축바에 블록이 ${deadlyDrop()}개도 없어요 (용암은 아이템이 타서 안 써요)`)
    bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks()
    const s = bot.state.suicide = { ...plan, phase: 'walk', reply, tries, startedAt: Date.now(), placed: 0 }
    bot.brain.start(new SuicideJob(s))
    bot.log('info', `스스로 죽기 시작: ${plan.text}`)
    reply(`${bot.withRo(plan.text)} 죽을게요. 리스폰하면 거기서부터 다시 시작해요`)
    const fail = why => { if (bot.state.suicide !== s) return; bot.state.suicide = null; bot.gotoTarget = null; s.result = 'failed'; bot.brain.end(s.job, 'failed', why); bot.log('warn', `스스로 죽기 실패: ${why}`); reply(`죽지 못했어요: ${why}`) }
    s.fail = fail
    if (plan.method === 'drown') {
      bot.startGoto({ x: plan.water.x + 0.5, z: plan.water.z + 0.5 }, { silent: true, task: true, timeoutSec: 90, onDone: r => {
        if (bot.state.suicide !== s) return
        // already in the water next to the spot (the path search can't start from under the surface): good enough
        const f = bot.toFeet(bot.state.me.pos)
        const inWater = bot.state.pf?.isWater(Math.floor(f.x), Math.floor(f.y + 0.05), Math.floor(f.z)) && bot.dist2d(f, { x: plan.water.x + 0.5, z: plan.water.z + 0.5 }) <= 3
        if (r !== 'arrived' && !inWater) return fail(`물까지 못 갔어요 (${r})`)
        if (f.y > plan.water.y + 2) return fail(`물 위쪽(높이 ${Math.round(f.y)})에 서 있어요. 물은 y=${plan.water.y} 에 있어요`) // standing over it (a lake under the ground)
        s.phase = 'drown'; s.since = Date.now()
      } })
    } else if (plan.method === 'fall') {
      const n = plan.cliff.stand
      bot.startGoto({ x: n.x + 0.5, y: n.F, z: n.z + 0.5 }, { silent: true, task: true, timeoutSec: 90, onDone: r => {
        if (bot.state.suicide !== s) return
        if (r !== 'arrived') return fail(`낭떠러지까지 못 갔어요 (${r})`)
        s.phase = 'fall'; s.edge = plan.cliff.edge; s.land = plan.cliff.land; s.vy = 0
      } })
    } else {
      s.phase = 'pillar'; s.base = bot.toFeet(bot.state.me.pos).y
      const up = () => {
        if (bot.state.suicide !== s) return
        if (bot.toFeet(bot.state.me.pos).y - s.base >= s.need) { // high enough: step off the side with room
          const c = bot.feetCell()
          for (const [dx, dz] of bot.DIRS4) {
            if (!bot.blockInfo(c.x + dx, c.y, c.z + dz)?.air || !bot.blockInfo(c.x + dx, c.y + 1, c.z + dz)?.air) continue
            const g = bot.state.world.groundBelow(c.x + dx + 0.5, c.y, c.z + dz + 0.5, 80)
            if (!g || g.name === 'air' || /water/.test(g.name)) continue
            s.phase = 'fall'; s.edge = { x: c.x + dx, z: c.z + dz }; s.land = g.y + 1; s.vy = 0
            return
          }
          return fail('기둥 옆으로 떨어질 곳이 없어요')
        }
        bot.placeUnderFeet(r => {
          if (bot.state.suicide !== s) return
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
    tick () { return bot.state.suicide === this.s ? 'running' : (this.s.result || 'failed') }
    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || bot.state.suicide !== this.s) return
      bot.log('info', '스스로 죽기 중지'); bot.state.suicide = null; bot.state.place = null
    }

    status () { return `스스로 죽기 중 (${this.s.text})` }
  }
  // drown / fall: we move ourselves (called from tick instead of walking)
  function suicideTick (s, inputs) {
    const me = bot.state.me
    if (s.phase === 'drown') {
      // let go of the surface and sink to the bottom (sneak = swim down)
      // "arrived" may be on the bank next to it: step into the middle of the water first
      const w = s.water; const c = { x: w.x + 0.5, z: w.z + 0.5 }
      const d = bot.dist2d(me.pos, c)
      let walking = false
      if (d > 0.15) {
        const step = Math.min(0.2, d); me.yaw = bot.yawTo(me.pos, c); walking = true
        me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
      }
      inputs.push('sneak_down', 'sneaking', 'want_down')
      if (Math.floor(me.pos.x) === w.x && Math.floor(me.pos.z) === w.z) {
        let bottom = w.y
        while (bottom > -64 && /water/.test(bot.blockInfo(w.x, bottom - 1, w.z)?.name || '')) bottom--
        me.pos.y = Math.max(bottom + bot.EYE_HEIGHT, me.pos.y - 0.1)
      }
      me.pitch = 60; bot.state.faceUntil = Date.now() + 1000
      // our air should be going down once we're under: if it isn't after 20s, we aren't really under water
      if (s.air0 == null && Math.floor(me.pos.x) === w.x && Math.floor(me.pos.z) === w.z) {
        s.air0 = bot.state.me.air ?? null; s.underAt = Date.now()
        const col = [0, 1, 2, 3].map(d => `y${w.y - d}=${(bot.state.world.layersAt(w.x, w.y - d, w.z) || ['?']).join('/')}`).join(' ')
        bot.log('info', `물속으로 들어갔어요 (${bot.fmt(bot.toFeet(me.pos))}, 공기 ${s.air0 ?? '?'}) 물기둥: ${col}`)
      }
      // the server keeps us standing on top of it (not sinking): it isn't water we can sink in. Avoid it and try another
      const ls = bot.state.moveDiag.lastServer
      if (s.underAt && Date.now() - s.underAt > 4000 && ls && Date.now() - ls.at < 1500 && bot.toFeet(ls.pos).y > w.y + 0.5) {
        // the whole pool, not just this column (its neighbours behave the same; the next try picked the one beside it)
        bot.state.badWater = bot.state.badWater || new Map()
        const seen = new Set([`${w.x},${w.z}`]); const todo = [[w.x, w.z]]
        while (todo.length && seen.size < 400) {
          const [x, z] = todo.pop()
          for (const [dx, dz] of bot.DIRS4) {
            const k = `${x + dx},${z + dz}`
            if (seen.has(k) || !/water/.test(bot.blockInfo(x + dx, w.y, z + dz)?.name || '')) continue
            seen.add(k); todo.push([x + dx, z + dz])
          }
        }
        for (const k of seen) bot.state.badWater.set(k, Date.now() + 30 * 60000)
        bot.log('warn', `물에 안 가라앉아요: 서버에서는 (${w.x}, ${w.z}) 위 y=${bot.toFeet(ls.pos).y.toFixed(1)} 에 서 있어요 → 30분 동안 이 물(${seen.size}칸)은 안 써요`)
        const reply = s.reply; const tries = (s.tries || 0) + 1
        s.fail(`(${w.x}, ${w.y}, ${w.z}) 물에 가라앉지 않아요 (서버에서는 그 위에 서 있어요)`)
        if (tries < 3) setTimeout(() => { if (!bot.state.suicide && !bot.state.dead) startSuicide(reply, tries) }, 500)
        return false
      }
      if (s.underAt && Date.now() - s.underAt > 20000 && s.air0 != null && bot.state.me.air != null && bot.state.me.air >= s.air0) {
        s.fail(`물속인데 숨(공기 ${bot.state.me.air})이 줄지 않아요. 물이 얕은 것 같아요`)
        return false
      }
      if (!s.diagAt || Date.now() - s.diagAt > 5000) { // where we think we are vs what the server last said, and our air
        s.diagAt = Date.now()
        const ls = bot.state.moveDiag.lastServer
        const eye = bot.blockInfo(Math.floor(me.pos.x), Math.floor(me.pos.y), Math.floor(me.pos.z))?.name
        bot.log('info', `물속 상태: 예측 ${bot.fmt(bot.toFeet(me.pos))}, 눈 칸 ${eye || '?'}, 공기 ${bot.state.me.air ?? '?'}, 서버 마지막 보정 ${ls ? `${bot.fmt(bot.toFeet(ls.pos))} (${((Date.now() - ls.at) / 1000).toFixed(0)}초 전, ${ls.off.toFixed(1)}블록 차이)` : '없음'}, 보정 누적 ${bot.state.moveDiag.corrections}회`)
      }
      if (Date.now() - s.since > 90000) s.fail(`물속에 90초 있었는데 안 죽었어요 (공기 ${bot.state.me.air ?? '?'})`)
      return walking
    }
    if (s.phase === 'fall') {
      const c = { x: s.edge.x + 0.5, z: s.edge.z + 0.5 }
      let walking = false
      me.pitch = 0; bot.state.faceUntil = Date.now() + 1000
      if (bot.dist2d(me.pos, c) > 0.15) { // walk over the edge
        const d = bot.dist2d(me.pos, c); const step = Math.min(0.2, d)
        me.yaw = bot.yawTo(me.pos, c); walking = true
        me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
      }
      const f = bot.toFeet(me.pos)
      if (Math.floor(f.x) === s.edge.x && Math.floor(f.z) === s.edge.z && f.y > s.land) { // falling
        me.pos.y += s.vy; s.vy = Math.max(-3.9, (s.vy - 0.08) * 0.98)
        if (me.pos.y - bot.EYE_HEIGHT <= s.land) { me.pos.y = s.land + bot.EYE_HEIGHT; s.phase = 'wait'; s.since = Date.now() }
      }
      return walking
    }
    if (s.phase === 'wait' && Date.now() - s.since > 5000) s.fail('떨어졌는데 안 죽었어요')
  }

  return { deadlyDrop, startSuicide, suicidePlan, suicideTick }
}
