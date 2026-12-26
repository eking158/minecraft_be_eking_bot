// explore: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job } = require('../brain')

module.exports = function install (bot) {
  // ---- routes: several places / coordinates one after another ----
  // stops: [{ name, pos }]
  bot.state.route = null
  function startRoute (stops, reply, loop = false) {
    bot.cancelTasks()
    bot.state.route = { stops, i: 0, reply, loop, laps: 0 }
    bot.brain.start(new RouteJob(bot.state.route))
    routeLeg()
  }
  // a route as a Brain job (docs/statemachine-plan.md, step 5): each leg is a walk whose onDone starts the next one
  // (routeLeg); state.route stays the job's data, and the job ends when the route does.
  class RouteJob extends Job {
    constructor (r) { super('경로 이동'); this.r = r; r.job = this; this.order = 10 }
    tick () { return bot.state.route === this.r ? 'running' : (this.r.result || 'done') }
    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || bot.state.route !== this.r) return
      bot.log('info', '경로 이동 중지'); bot.state.route = null
    }

    status () { const r = this.r; return `경로 이동 중 ${r.i + 1}/${r.stops.length}: ${r.stops[r.i]?.name ?? ''}${r.loop ? ' (반복)' : ''}` }
  }
  function routeLeg () {
    const r = bot.state.route
    if (!r) return
    const s = r.stops[r.i]
    bot.startGoto(s.pos, {
      silent: true,
      task: true,
      onDone: result => {
        if (bot.state.route !== r) return
        const where = `${r.i + 1}/${r.stops.length} ${s.name}`
        if (result !== 'arrived') {
          const why = result === 'timeout' ? `${bot.fmtTimeout(bot.data.settings.move.timeoutSec)} 안에 못 갔어요` : '길을 못 찾았어요'
          r.reply(`경로 중단: ${where} 까지 ${why}. 지금 위치: ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
          bot.state.route = null; r.result = 'failed'; bot.brain.end(r.job, 'failed', why)
          return
        }
        if (r.i + 1 < r.stops.length) {
          r.reply(`경유지 도착 (${where})`)
          r.i++; routeLeg(); return
        }
        if (r.loop && r.stops.length > 1) {
          r.laps++
          r.reply(`한 바퀴 돌았어요 (${r.laps}바퀴). 다시 처음으로`)
          r.i = 0; routeLeg(); return
        }
        r.reply(`경로 끝까지 도착했어요 (${where}): ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
        bot.state.route = null; bot.brain.end(r.job, 'done')
      }
    })
  }
  // "집, 100 64 -20, 광산" → stops, or a string error
  function parseStops (text) {
    const parts = text.split(/\s*(?:,|->|→|>)\s*/).map(p => p.trim()).filter(Boolean)
    if (!parts.length) return '경유지를 적어주세요'
    const stops = []
    for (const p of parts) {
      const nums = p.split(/\s+/)
      if ((nums.length === 2 || nums.length === 3) && nums.every(a => Number.isFinite(Number(a)))) {
        const n = nums.map(Number)
        stops.push({ name: `(${nums.join(', ')})`, pos: n.length === 2 ? { x: n[0], z: n[1] } : { x: n[0], y: n[1], z: n[2] } })
        continue
      }
      const name = bot.findPlaceName(p)
      if (!name) return `'${p}' 장소가 없어요 (장소 이름이나 x y z 좌표를 쉼표로 나눠 적어주세요)`
      stops.push({ name, pos: bot.data.bookmarks[name] })
    }
    return stops
  }

  // ---- exploring: wander off toward chunks we haven't been to ----
  bot.state.explore = null
  const chunkKey = (x, z) => `${Math.floor(x / 16)},${Math.floor(z / 16)}`
  // radius: null = no limit. trail: the spots we got to, so a dead end (3 tries that go nowhere) walks back along it
  // until somewhere new can be reached from there.
  const EXPLORE_TRIES = 3; const TRAIL_MAX = 1000
  function startExplore (radius, reply) {
    bot.cancelTasks()
    const c = bot.toFeet(bot.state.me.pos)
    bot.state.explore = { center: { x: c.x, z: c.z }, radius, visited: new Set([chunkKey(c.x, c.z)]), blocked: new Set(), reply, startedAt: Date.now(), heading: null, legs: 0, fails: 0, trail: [{ x: c.x, z: c.z }], backtracking: false, backtracks: 0 }
    bot.brain.start(new ExploreJob(bot.state.explore))
    exploreLeg()
  }
  // exploring as a Brain job (docs/statemachine-plan.md, step 5): legs and backtracking are walks whose onDone
  // picks the next one (exploreLeg / exploreBacktrack); the job's tick is the old once-a-second exploreTick. The
  // state.explore object is the job's data. Dying keeps it (e.dead) on the stack: after the respawn it carries on
  // from there (carryOn), straight away or once going back for our things — a job on top of it — is over.
  class ExploreJob extends Job {
    constructor (e) { super('탐험', { everyTicks: 20, offset: 10 }); this.e = e; e.job = this; this.order = 9 }
    tick () {
      const e = this.e
      if (bot.state.explore !== e) return e.result || 'done'
      if (!bot.state.dead && !e.dead) exploreTick()
      return bot.state.explore === e ? 'running' : (e.result || 'done')
    }

    resume (ctx, child) { if (this.e.dead && child?.job instanceof bot.RecoverJob && !bot.state.dead) this.carryOn() }
    // after dying: carry on from the spawn point, remembering where we've been (the old trail is far away now)
    carryOn () {
      const e = this.e
      if (bot.state.explore !== e || !e.dead) return
      const c = bot.toFeet(bot.state.me.pos)
      e.dead = false; e.visited.add(chunkKey(c.x, c.z))
      Object.assign(e, { heading: null, fails: 0, trail: [{ x: c.x, z: c.z }], backtracking: false, waiting: null, deaths: (e.deaths || 0) + 1 })
      e.reply(`다시 탐험할게요 (지금까지 ${e.visited.size}개 청크, 리스폰 위치 ${bot.fmt(c)})`)
      bot.log('info', `리스폰 후 탐험 다시 시작 (${e.deaths}번째)`)
      exploreLeg()
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || bot.state.explore !== this.e) return
      bot.log('info', '탐험 중지'); bot.state.explore = null
    }

    status () { const e = this.e; return e.dead ? `탐험 중 (죽어서 리스폰 기다리는 중, ${e.visited.size}개 청크)` : `탐험 중 (${e.visited.size}개 청크${e.radius ? ', 반경 ' + e.radius : ''}${e.waiting ? ', 갇혀서 기다리는 중' : e.backtracking ? ', 막혀서 되돌아가는 중' : ''})` }
  }
  // the explore job ended by itself (it may be inside a walk's onDone, not its own tick)
  function endExplore (e, result, why) { if (bot.state.explore === e) bot.state.explore = null; e.result = result; if (e.job) bot.brain.end(e.job, result, why) }
  // can't move on: stay put (keeping the trail) until someone gets us out, then carry on
  function exploreWait (e, why) {
    const f = bot.toFeet(bot.state.me.pos)
    e.waiting = { pos: { ...f }, since: Date.now(), checkedAt: Date.now() }
    e.backtracking = false; e.stillFails = 0
    bot.log('info', `탐험: 갇혀서 기다려요 (${bot.fmt(f)})${why ? `: ${why}` : ''}`)
    if (why) e.reply(`탐험 중에 갇혔어요 (${bot.fmt(f)}): ${why}. ${bot.PREFIX}tp 로 꺼내 주면 이어서 탐험할게요`)
  }
  function exploreTick () { // every second: note where we've been, stop when it's getting dangerous
    const e = bot.state.explore
    if (!e || !bot.state.me.pos) return
    if (e.waiting) {
      const f = bot.toFeet(bot.state.me.pos)
      const moved = bot.dist3d(f, e.waiting.pos) > 3
      // every minute: maybe someone dug us a way out
      const opened = !moved && Date.now() - e.waiting.checkedAt > 60000 && (e.waiting.checkedAt = Date.now()) && !bot.trappedHere()
      if (moved || opened) {
        e.waiting = null; e.fails = 0; e.heading = null; bot.state.escapeFailed = null
        bot.log('info', `탐험: ${moved ? '다른 곳으로 옮겨졌어요' : '길이 생겼어요'}. 탐험을 이어가요 (${bot.fmt(f)})`)
        e.reply(`다시 움직일 수 있어서 탐험을 이어가요 (${bot.fmt(f)})`)
        e.trail.push({ x: f.x, z: f.z })
        exploreLeg()
      }
      return
    }
    const k = chunkKey(bot.state.me.pos.x, bot.state.me.pos.z)
    if (!e.visited.has(k)) {
      e.visited.add(k)
      if (e.visited.size % 10 === 0) bot.log('info', `탐험 중: ${e.visited.size}개 청크 둘러봤어요`)
    }
    if (bot.state.me.health != null && bot.state.me.health <= 8) {
      e.reply(`체력이 낮아서(${bot.state.me.health}) 탐험을 멈춰요. 지금 위치: ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
      endExplore(e, 'failed', '체력 낮음'); bot.gotoTarget = null
      bot.state.lowHpExplore = { e, at: Date.now() } // dying anyway soon after: carry on after respawn
    }
  }
  // feet height of the open ground at x,z (the highest solid block that isn't a tree, or the top of water), or null
  function surfaceFeet (x, z) {
    const col = bot.state.world.columns?.get(`${x >> 4},${z >> 4}`)
    if (!col) return null
    for (let y = (col.maxY ?? 320) - 1; y > (col.minY ?? -64); y--) {
      const b = bot.blockInfo(x, y, z)
      if (!b || b.air) continue
      if (/leaves|log$|wood$|vine|snow_layer|tallgrass|short_grass|flower/.test(b.name)) continue
      if (/water/.test(b.name) || b.solid) return y + 1
    }
    return null
  }
  function exploreTarget (e) { // the best unvisited spot around here, or null
    const me = bot.toFeet(bot.state.me.pos)
    let best = null
    for (let a = 0; a < 16; a++) {
      const ang = a * Math.PI / 8
      for (const d of [24, 40]) {
        const p = { x: me.x + Math.cos(ang) * d, z: me.z + Math.sin(ang) * d }
        if (e.radius && Math.hypot(p.x - e.center.x, p.z - e.center.z) > e.radius) continue
        const k = chunkKey(p.x, p.z)
        if (e.visited.has(k) || e.blocked.has(k)) continue
        let seen = 0 // visited chunks around it: fewer = more unexplored
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (e.visited.has(chunkKey(p.x + dx * 16, p.z + dz * 16))) seen++
        const turn = e.heading == null ? 0 : Math.abs(((ang - e.heading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI)
        const score = seen * 20 + turn * 8 + d * 0.3 + Math.random() * 4 // keep going roughly the same way
        if (!best || score < best.score) best = { ...p, ang, score }
      }
    }
    return best
  }
  function exploreLeg () {
    const e = bot.state.explore
    if (!e) return
    const best = exploreTarget(e)
    if (!best) return exploreBacktrack(e, '근처에 안 가본 곳이 없어요')
    e.heading = best.ang; e.legs++
    // stay on the surface (the map is known for moving): aim at the ground under the open sky there, not a cave below
    const sx = Math.round(best.x); const sz = Math.round(best.z)
    const surf = surfaceFeet(sx, sz)
    bot.startGoto({ x: sx + 0.5, y: surf ?? undefined, z: sz + 0.5 }, {
      yTol: 3,
      silent: true,
      task: true,
      timeoutSec: 90,
      onDone: result => {
        if (bot.state.explore !== e) return
        if (result === 'trapped') return exploreWait(e, null) // stuck in a pit and couldn't get out (already said)
        if (result === 'arrived') {
          e.fails = 0
          const me = bot.toFeet(bot.state.me.pos)
          e.trail.push({ x: me.x, z: me.z })
          if (e.trail.length > TRAIL_MAX) e.trail.shift()
        } else {
          e.blocked.add(chunkKey(best.x, best.z)); e.heading = null; e.fails++
          if (e.fails >= EXPLORE_TRIES) return exploreBacktrack(e, `${EXPLORE_TRIES}번 시도했는데 길이 없어요`)
        }
        exploreLeg()
      }
    })
  }
  // walk back to the previous spot on the trail, then look for a new way from there
  function exploreBacktrack (e, why) {
    const me = bot.toFeet(bot.state.me.pos)
    while (e.trail.length && bot.dist2d(e.trail.at(-1), me) < 8) e.trail.pop() // where we are now
    const back = e.trail.pop()
    if (!back) {
      e.reply(`${why}. 되돌아갈 길도 없어서 탐험을 멈춰요 (${e.visited.size}개 청크, 지금 위치 ${bot.fmt(me)})`)
      endExplore(e, 'done', why)
      return
    }
    if (!e.backtracking) bot.log('info', `탐험: ${why}. 왔던 길로 되돌아가요`)
    e.backtracking = true; e.backtracks++; e.heading = null; e.fails = 0
    const from = { ...me }
    bot.startGoto({ x: Math.round(back.x) + 0.5, z: Math.round(back.z) + 0.5 }, {
      silent: true,
      task: true,
      timeoutSec: 90,
      onDone: result => {
        if (bot.state.explore !== e) return
        if (result === 'trapped') { e.trail.push(back); return exploreWait(e, null) }
        if (result !== 'arrived') {
          // didn't even get going: going further back won't work any better, so keep the trail and wait for help
          if (bot.dist2d(bot.toFeet(bot.state.me.pos), from) < 2) {
            e.stillFails = (e.stillFails || 0) + 1
            if (e.stillFails >= 3) { e.trail.push(back); return exploreWait(e, '되돌아갈 길로도 한 걸음도 못 움직여요') }
          } else e.stillFails = 0
          return exploreBacktrack(e, why) // can't get there: one more step back
        }
        e.stillFails = 0
        e.trail.push({ x: back.x, z: back.z })
        const next = exploreTarget(e)
        if (!next) return exploreBacktrack(e, why)
        e.backtracking = false
        bot.log('info', `탐험: 되돌아가다가 새 길을 찾았어요 (${bot.fmt(bot.toFeet(bot.state.me.pos))})`)
        exploreLeg()
      }
    })
  }

  // a saved place in another dimension (pos.dim): /execute in <that dimension> run tp (Bedrock's ids: the end is the_end)
  function teleportTo (pos, reply) {
    bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks()
    const dim = bot.placeDim(pos)
    if (dim !== bot.state.world.dimension) return bot.runCommand(`/execute in ${dim === 'end' ? 'the_end' : dim} run tp @s ${pos.x} ${pos.y} ${pos.z}`, reply)
    bot.runCommand(`/tp @s ${pos.x} ${pos.y} ${pos.z}`, reply)
  }

  return { ExploreJob, parseStops, startExplore, startRoute, surfaceFeet, teleportTo }
}
