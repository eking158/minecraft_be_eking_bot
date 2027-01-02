// core/movement: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const path = require('path')
const fs = require('fs')
const { Pathfinder } = require('../pathfinder')
const { WorldMap } = require('../worldmap')
const { roadRoute } = require('../roadroute')

// the whole-world map file of a world, read again only when it changed on disk (the manager / mapper saves it)
const mapCache = new Map() // file → { mtime, map }
function savedMap (worldKey) {
  const m0 = WorldMap.load(worldKey, process.env.BOT_MAP_DIR || path.join(__dirname, '..', 'worldmaps'))
  let mtime = 0; try { mtime = fs.statSync(m0.file).mtimeMs } catch { return null }
  const c = mapCache.get(m0.file); if (c && c.mtime === mtime) return c.map
  mapCache.set(m0.file, { mtime, map: m0 }); return m0
}

module.exports = function install (bot) {
  // ---- navigation (pathfinder.js) ----
  // Plans a path over the known blocks and returns the next point to walk to. Re-plans when the goal moves, when
  // we're stuck, at the end of a partial path, and every few seconds. Returns null when there's no terrain data
  // (then the caller walks straight, like before), or { blocked } when no way was found.
  bot.state.nav = null
  // is our body (0.3 each side) in a door's cell? Then only straight on, clear of its open panel
  const inDoor = feet => !!bot.state.pf && [-0.3, 0.3].some(a => [-0.3, 0.3].some(b => bot.state.pf.doorway(Math.floor(feet.x + a), feet.y, Math.floor(feet.z + b))))
  // the furthest waypoint (up to 8 ahead) we can walk straight to: same floor all the way, nothing special (ladder,
  // door, water) in between, and every cell our body (0.3 each side) crosses is open with solid ground under it
  function straightAhead (nav, feet) {
    let best = nav.i
    const F = nav.path[nav.i]?.F
    if (F == null || Math.abs(F - feet.y) > 0.05 || !bot.state.pf) return best
    if (inDoor(feet) || bot.state.pf.doorway(nav.path[best].x, F, nav.path[best].z)) return best
    for (let k = nav.i + 1; k < Math.min(nav.path.length, nav.i + 9); k++) {
      const w = nav.path[k]; const prev = nav.path[k - 1]
      if (w.climb || w.door || w.swim || prev.door || Math.abs(w.F - F) > 0.05 || bot.state.pf.doorway(w.x, w.F, w.z)) break
      if (!lineClear(feet, w, F)) break
      best = k
    }
    return best
  }
  // can we walk straight from `feet` to the waypoint `w`, both on floor F?
  function lineClear (feet, w, F) {
    const pf = bot.state.pf
    const fy = Math.floor(F + 0.01)
    const walkable = (x, z) => {
      const bx = Math.floor(x); const bz = Math.floor(z)
      const c = pf.cell(bx, fy, bz); const hd = pf.cell(bx, fy + 1, bz); const g = pf.cell(bx, fy - 1, bz)
      if (pf.avoid.size && pf.avoid.has(`${bx},${fy},${bz}`)) return false // we got stuck there before (something the map doesn't show)
      return c && hd && g && !c.collide && !c.bad && !c.water && !c.climb && !c.door && !hd.collide && !hd.bad && g.collide && !g.bad && Math.abs((pf.floorAt(bx, fy, bz) ?? -999) - F) < 0.05 &&
        !pf.nearCliff(bx, F, bz) // never cut a corner along a drop (that's how we'd slip into a pit)
    }
    const tx = w.x + 0.5; const tz = w.z + 0.5
    const len = Math.hypot(tx - feet.x, tz - feet.z)
    const nx = -(tz - feet.z) / (len || 1) * 0.3; const nz = (tx - feet.x) / (len || 1) * 0.3
    for (let t = 0; t <= len; t += 0.25) {
      const x = feet.x + (tx - feet.x) * t / (len || 1); const z = feet.z + (tz - feet.z) * t / (len || 1)
      if (!(walkable(x, z) && walkable(x + nx, z + nz) && walkable(x - nx, z - nz))) return false
    }
    return true
  }
  // hanging on a ladder: letting go now (a walk called done, or cut short) slides us down it
  function onLadder () {
    const f = bot.toFeet(bot.state.me.pos)
    return !!bot.state.pf?.hanging({ x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) })
  }
  // the server put us back a bit: can we get straight back onto the path from there? Then keep it (true) and plan again
  // while walking: a far goal's search takes seconds, and without a path we stand still for all of it
  function keepPath (feet) {
    const nav = bot.state.nav
    if (!nav?.path.length || !bot.state.pf) return false
    // (where we were heading, else the part of the path nearest to us)
    const far = w => Math.hypot(w.x + 0.5 - feet.x, w.z + 0.5 - feet.z)
    const near = nav.path.reduce((b, w, k) => (far(w) < far(nav.path[b]) ? k : b), 0)
    for (const k of [Math.min(nav.i, nav.path.length - 1), near]) {
      const w = nav.path[k]
      if (w.climb || w.door || w.swim || Math.abs(w.F - feet.y) > 0.05 || !lineClear(feet, w, w.F)) continue
      Object.assign(nav, { i: k, plannedAt: 0, bestDist: Infinity, progressAt: Date.now(), stuckSince: 0 })
      return true
    }
    return false
  }
  const NAV_MAX_NODES = 80000 // ~0.8s of searching in all
  const NAV_SLICE = 2500 // nodes per tick (~25ms)
  function navigate (goal, radius, me) {
    const now = Date.now()
    const feet = bot.toFeet(me.pos)
    let nav = bot.state.nav
    const goalMoved = nav && Math.hypot(nav.goal.x - goal.x, nav.goal.z - goal.z) > 1.5
    const stuck = nav && nav.stuckSince && now - nav.stuckSince > 1500
    const ended = nav && nav.path.length && nav.i >= nav.path.length
    // mobs move: re-plan often near them; a whole path to the goal stays good for a while, a partial one less so
    const stale = nav && now - nav.plannedAt > (nearbyDanger(12) ? 1500 : nav.complete ? 15000 : 5000)
    // re-plan at most every 0.3s; when nothing was found, wait 1s between tries (terrain may still be loading)
    const wantPlan = (!nav || goalMoved || stuck || ended || stale || !nav.path.length) && (!nav || now - nav.plannedAt > (nav.path.length ? 300 : 1000))
    let job = bot.state.navJob
    if (job && Math.hypot(job.goal.x - goal.x, job.goal.z - goal.z) > 1.5) job = bot.state.navJob = null // the goal changed: start over
    if (wantPlan && !job) {
      bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
      bot.state.pf.swim = bot.data.settings.move.swim || (bot.data.settings.move.boat && bot.boatSlot() >= 0) // a boat crosses water too
      // the map is known: search far (up to NAV_MAX_NODES), a slice per tick so walking doesn't freeze
      // no going down into caves unless the goal itself is in one (someone sent us there: !goto to a spot underground,
      // following a player down a cave); already in a cave, the path heads for the way out
      const caves = goal.y != null && bot.state.pf.underground(Math.floor(goal.x), goal.y, Math.floor(goal.z))
      job = bot.state.navJob = { it: bot.state.pf.search(feet, goal, { radius, danger: dangerZones(), maxNodes: NAV_MAX_NODES, slice: NAV_SLICE, caves }), goal: { ...goal }, startedAt: now }
    }
    if (job) {
      const step = job.it.next()
      if (step.done) {
        bot.state.navJob = null
        const r = step.value
        if (!r) { bot.state.nav = null; return null }
        const failed = r.path.length || r.complete ? 0 : (nav?.failed || 0) + 1 // "already there" isn't a failure
        // we kept walking while it searched: start from the waypoint nearest to where we are now
        const away = w => Math.hypot(w.x + 0.5 - feet.x, w.F - feet.y, w.z + 0.5 - feet.z) // (height too: on a ladder they are all right above each other)
        let i0 = 0
        for (let i = 1; i < Math.min(r.path.length, 16); i++) if (away(r.path[i]) < away(r.path[i0])) i0 = i
        nav = bot.state.nav = { goal: { ...goal }, path: r.path, i: i0, plannedAt: now, complete: r.complete, failed, bestDist: Infinity, progressAt: now, stuckSince: 0 }
        if (r.path.length) bot.log('move', `경로: ${r.path.length}칸${r.complete ? '' : ' (일부만, 가서 다시 찾아요)'} (탐색 ${r.expanded}칸${now - job.startedAt > 60 ? `, ${((now - job.startedAt) / 1000).toFixed(1)}초` : ''})`)
      } else if (!nav || goalMoved || !nav.path.length) return { searching: true } // nothing to follow meanwhile: wait
    }
    if (!nav) return { searching: true }
    if (!nav.path.length) return nav.complete ? { pathEnd: true, complete: true } : { blocked: true, failed: nav.failed }
    // move on to the next waypoint once we're on this one
    let wp = nav.path[nav.i]
    while (wp) {
      const d = Math.hypot(wp.x + 0.5 - feet.x, wp.z + 0.5 - feet.z)
      const last = nav.i === nav.path.length - 1
      const dy = Math.abs(wp.F - feet.y)
      const near = last ? 0.3 : inDoor(feet) && !bot.state.pf.doorway(wp.x, wp.F, wp.z) ? 0.2 : 0.5 // (just out of a door: all of us out before we turn)
      if (d < near && dy < (wp.climb ? 0.35 : 0.9)) {
        nav.i++; if (!wp.climb) me.pos.y = wp.F + bot.EYE_HEIGHT // our height estimate follows the path (on a ladder it climbs at its own pace: each rung's 0.35 ran us ahead of the server)
        wp = nav.path[nav.i]; nav.bestDist = Infinity; nav.progressAt = now; nav.stuckSince = 0
      } else break
    }
    if (!wp) return { pathEnd: true, complete: nav.complete }
    // cut corners: on flat ground, head straight for a waypoint further on when the straight line there is clear
    const far = straightAhead(nav, feet)
    if (far > nav.i) { nav.i = far; wp = nav.path[far]; nav.bestDist = Infinity; nav.progressAt = now; nav.stuckSince = 0 }
    const d = Math.hypot(wp.x + 0.5 - feet.x, wp.z + 0.5 - feet.z, wp.F - feet.y) // 3D: climbing counts as progress
    if (d < nav.bestDist - 0.05) { nav.bestDist = d; nav.progressAt = now; nav.stuckSince = 0 } else if (now - nav.progressAt > 1000 && !nav.stuckSince) nav.stuckSince = now
    // leaves in the way to this waypoint: break them first (still there, and in reach)
    if (wp.leaves) {
      const lf = wp.leaves.find(c => /leaves\d?$/.test(bot.blockInfo(c.x, c.y, c.z)?.name || ''))
      if (lf && bot.dist3d(me.pos, { x: lf.x + 0.5, y: lf.y + 0.5, z: lf.z + 0.5 }) <= 4.5) return { dig: lf, wp }
    }
    const door = wp.door || bot.state.pf.doorIn(wp.x, wp.F, wp.z) // a closed door/hatch on the way: open it first
    // ladder in our column (to know which wall to push against while climbing)
    const ladder = bot.state.pf.cell(wp.x, Math.floor(feet.y + 0.01), wp.z)?.climb ? bot.state.pf.cell(wp.x, Math.floor(feet.y + 0.01), wp.z) : bot.state.pf.cell(wp.x, wp.y, wp.z)
    // into a doorway: first in line with its middle, then straight on (live 2027-01-01: 0.2 beside it we ran into the open
    // door's panel, the server put us back each time and the door shut again)
    const point = { x: wp.x + 0.5, y: wp.F + bot.EYE_HEIGHT, z: wp.z + 0.5 }
    if (bot.state.pf.doorway(wp.x, wp.F, wp.z)) {
      const dx = Math.abs(point.x - feet.x); const dz = Math.abs(point.z - feet.z)
      if (Math.min(dx, dz) > 0.1) { if (dx > dz) point.x = feet.x; else point.z = feet.z }
    }
    return {
      point,
      jump: wp.F - feet.y > 0.55 && d < 1.8,
      stuck: !door && !!nav.stuckSince,
      door,
      climb: wp.climb,
      push: ladder?.push || null,
      swim: wp.swim,
      left: nav.path.length - nav.i // waypoints still ahead (to know when to stop sprinting)
    }
  }

  // ---- dangerous mobs ----
  // Paths keep a distance from hostile mobs (a creeper much more), and a creeper that comes close makes us run.
  // hostile mobs worth walking away from when we can't fight (not the flying / water / stuck-in-place ones)
  const SHOOTERS = new Set(['skeleton', 'stray', 'bogged', 'parched', 'pillager', 'piglin', 'witch'])
  const RUN_FROM = new Set(bot.HOSTILE_IDS.filter(t => !['phantom', 'ghast', 'guardian', 'elder_guardian', 'shulker', 'wither', 'ender_dragon', 'vex', 'blaze'].includes(t)))
  // can we deal with a hostile mob where we stand? combat mode with a diamond+ melee weapon or a bow with arrows (at 1
  // heart it still hits back what's in reach), or a shield in the left hand to block with
  const canFightBack = () => (bot.combatOn() && ((bot.bestWeapon()?.tier || 0) >= 4 || bot.hasBow())) || (bot.data.settings.combat?.shield !== false && bot.hasShieldOff())
  // anyHostile: every hostile mob we'd run from (idle with nothing to fight with), not just creepers / named ones
  const dangerMobs = (radius, onlyCreepers, runOnly = false, anyHostile = false) => {
    if (!bot.data.settings.move.avoidMobs || !bot.state.me.pos) return []
    const feet = bot.toFeet(bot.state.me.pos)
    const out = []
    for (const [id, mob] of bot.state.mobs) {
      if (mob.diedAt) continue // (falling over: nothing to run from any more)
      const t = bot.shortName(mob.type)
      // "only creepers" = the ones we run from / always keep away from: creepers. (Named hostile mobs are only kept
      // away from in paths: running from them made the bot stop dead whenever its way passed one.)
      if (onlyCreepers ? !(t === 'creeper' || (mob.named && bot.HOSTILE_IDS.includes(t) && !runOnly) || (anyHostile && RUN_FROM.has(t))) : !bot.HOSTILE_IDS.includes(t)) continue
      // (already running from one: 2 more up or down, or on a slope at just 4 we start and stop ten times a second — live 2026-12-29)
      if (Math.abs(mob.pos.y - feet.y) > (bot.state.flee ? 6 : 4) || bot.dist2d(mob.pos, feet) > radius) continue
      if (!bot.canSeeMob(mob)) continue // behind a wall / under the ground: we don't know it's there
      out.push({ id, type: t, pos: mob.pos, d: bot.dist2d(mob.pos, feet), named: !!mob.named })
    }
    return out.sort((a, b) => a.d - b.d)
  }
  const nearbyDanger = r => dangerMobs(r).length > 0
  // for the pathfinder: stay this far away, and how much each block closer costs
  // in combat mode with a proper weapon we go for hostile mobs instead of round them (creepers still kept away from)
  const dangerZones = () => dangerMobs(32, bot.combatOn() && (bot.bestWeapon()?.tier || 0) >= 4).map(m => m.type === 'creeper' ? { x: m.pos.x, z: m.pos.z, r: 7, w: 6 } : { x: m.pos.x, z: m.pos.z, r: 4, w: 2 })
  // creeper within 5 blocks → pick a spot ~10 blocks away from it and go there; done once it's 9+ blocks away
  bot.state.flee = null
  function checkFlee () {
    // named hostile mobs (never hit back): stepped away from only while standing about — on the way somewhere we
    // just pass them (running made the bot stop dead), but standing still next to one it would kill us
    const idle = !(bot.gotoTarget && !bot.gotoTarget.hunt) && !bot.followTarget && !bot.state.route && !bot.state.explore // (wandering about in combat mode counts as idle)
    // standing about with nothing to fight with (or 1 heart left): walk away from any hostile mob coming at us — live:
    // unarmed bots respawned among the zombies at the spawn point and died there hundreds of times a night
    const weak = idle && !canFightBack()
    // archers shoot from ~15 blocks: from them, unarmed, we keep going until 20 away (live: shot dead by a skeleton)
    const archer = weak ? dangerMobs(bot.state.flee ? 20 : 14, true, !idle, true).find(o => SHOOTERS.has(o.type)) : null
    const c = dangerMobs(bot.state.flee ? 9 : 5, true, !idle, weak).find(o => Date.now() - (bot.state.mobs.get(o.id)?.duelAt || 0) > 400) || archer // (one we stand and fight: combat.js creeperDuel)
    if (!c) {
      if (bot.state.flee) { bot.log('move', `${bot.state.flee.what || '크리퍼'}에게서 멀어졌어요`); bot.state.flee = null; bot.state.nav = null }
      return null
    }
    const me = bot.state.me.pos
    const f = bot.state.flee
    // (re)pick the spot when starting, when we got there but it's still close, or when it now stands near the spot
    if (!f || bot.dist2d(me, f) < 1.5 || bot.dist2d(c.pos, f) < 6) {
      const dx = me.x - c.pos.x; const dz = me.z - c.pos.z; const len = Math.hypot(dx, dz) || 1
      // where we were going: flee to the side of the creeper that keeps us closest to it (not straight back)
      const goal = bot.gotoTarget && !bot.gotoTarget.hunt ? { x: bot.gotoTarget.x, z: bot.gotoTarget.z } : bot.followTarget ? bot.findPlayer(bot.followTarget)?.pos : null
      // a crowd (the spawn point at night): away from all of them, not into the next one
      const crowd = weak ? dangerMobs(20, true, !idle, true) : []
      let best = null
      for (const turn of [0, 30, -30, 60, -60, 90, -90, 120, -120]) {
        if (f && f.tried?.includes(turn)) continue
        const a = Math.atan2(dz, dx) + turn * Math.PI / 180
        const p = { x: me.x + Math.cos(a) * 9, z: me.z + Math.sin(a) * 9 }
        if (bot.dist2d(p, c.pos) < 8) continue // must really get away from it
        const nearest = crowd.length ? Math.min(...crowd.map(o => bot.dist2d(p, o.pos))) : 99
        if (crowd.length > 1 && nearest < 6) continue
        const score = goal ? bot.dist2d(p, goal) : crowd.length > 1 ? -nearest * 10 + Math.abs(turn) / 30 : Math.abs(turn) // no goal: straight away is best
        if (!best || score < best.score) best = { ...p, turn, score }
      }
      if (!best) best = { x: me.x + dx / len * 10, z: me.z + dz / len * 10, turn: 0 }
      const what = c.type === 'creeper' ? '크리퍼' : c.named ? `이름표 붙은 ${bot.mobLabel(c.type)}` : bot.mobLabel(c.type)
      bot.state.flee = { x: best.x, z: best.z, tried: [...(f?.tried || []), best.turn].slice(-6), what }
      bot.state.nav = null
      if (!f) {
        bot.log('alert', `${bot.withI(what)} ${c.d.toFixed(1)}블록 앞에 있어서 피해요${c.type !== 'creeper' && !c.named ? ' (싸울 수 없어요)' : ''}`)
        const plain = c.type !== 'creeper' && !c.named
        const key = plain ? 'weakFleeSaidAt' : 'fleeSaidAt'
        if (Date.now() - (bot.state[key] || 0) > (plain ? 120000 : 20000)) {
          bot.state[key] = Date.now()
          bot.notify(c.type === 'creeper' ? '크리퍼다! 잠깐 피할게요' : c.named ? `${bot.withI(what)} 다가와요. 때릴 수 없어서 피할게요` : `${bot.withI(what)} 다가와요. 싸울 무기가 없어서 피할게요`)
        }
      }
    }
    return bot.state.flee
  }

  // ---- stuck in one place for a long time (30s, 10s in water) while walking somewhere: re-route ----
  // The waypoint we keep failing to reach gets avoided for 2 minutes and a new path is planned; after 4 tries
  // around the same spot a !goto gives up and says where we are. Logs the blocks there to help find out why.
  bot.state.stuckWatch = null
  // in water by what the server says: head under (not breathing) or its last correction (2s) has our feet in water
  function underWaterByServer () {
    if (bot.state.me.breathing === false) return true
    const ls = bot.state.moveDiag.lastServer
    if (!ls || Date.now() - ls.at > 2000 || !bot.state.pf) return false
    const f = bot.toFeet(ls.pos)
    return bot.state.pf.isWater(Math.floor(f.x), Math.floor(f.y + 0.05), Math.floor(f.z))
  }
  // under water with rock over our head: the first block of the shortest swim to where it's open straight above, or null
  // (rising alone pressed a bot against the rock for 60 s, live 2026-12-27: drowned)
  function waterWayOut () {
    const pf = bot.state.pf; const f = bot.toFeet(bot.state.me.pos)
    if (!pf) return null
    const wet = (x, y, z) => pf.isWater(x, y, z)
    const body = (x, y, z) => wet(x, y, z) && (c => !!c && !c.collide)(pf.cell(x, y + 1, z))
    const start = { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z), from: null }
    const seen = new Set([`${start.x},${start.y},${start.z}`]); const q = [start]
    for (let i = 0; i < q.length && i < 1500; i++) {
      const c = q[i]
      if (c.from && !wet(c.x, c.y + 1, c.z)) { let n = c; while (n.from !== start) n = n.from; return n } // (head out here)
      for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz, from: c }; const k = `${n.x},${n.y},${n.z}`
        if (!seen.has(k) && body(n.x, n.y, n.z)) { seen.add(k); q.push(n) }
      }
    }
    return null
  }
  // head under water for a while: say so in the log (once per dive), with our air, so a drowning can be traced
  function watchAir () {
    if (bot.state.me.breathing !== false || bot.state.dead) { bot.state.airWarned = false; return }
    const under = Date.now() - (bot.state.me.airLostAt || Date.now())
    if (under > 4000 && !bot.state.airWarned && bot.state.suicide?.phase !== 'drown') {
      bot.state.airWarned = true
      const ls = bot.state.moveDiag.lastServer
      bot.log('warn', `물속에서 숨을 못 쉬고 있어요 (${(under / 1000).toFixed(0)}초째, 공기 ${bot.state.me.air ?? '?'}): 위로 헤엄쳐요. 예측 ${bot.fmt(bot.toFeet(bot.state.me.pos))}, 서버 ${ls ? bot.fmt(bot.toFeet(ls.pos)) : '?'}`)
    }
  }
  // moving: pushing toward a waypoint right now; walking: there's still a walk/follow on. A moment without moving
  // (re-planning after a correction, eating) pauses the watch instead of starting it over — live (bot_test
  // 2026-12-12): the server pulled us back to one spot for 3.5 minutes, each big pull-back re-planned the path and
  // the watch restarted every time, so it never got to 30s. A long pause (over 10s, e.g. following someone who stands
  // still) does start it over.
  function checkStuck (moving, walking = moving) {
    const now = Date.now()
    const me = bot.state.me.pos
    if (!walking || !me) { bot.state.stuckWatch = null; return }
    const w0 = bot.state.stuckWatch
    if (!moving) { if (w0 && !w0.pausedAt) w0.pausedAt = now; return }
    if (w0?.pausedAt) { if (now - w0.pausedAt > 10000) bot.state.stuckWatch = null; else w0.pausedAt = 0 } // (a short pause counts: being pulled back is being stuck)
    // judge by where the server last put us when it's been correcting us: our own guess runs ahead (up to ~2 blocks)
    // before each correction pulls it back, which would keep restarting the watch while we really stand still
    const ls = bot.state.moveDiag.lastServer
    const here = ls && now - ls.at < 3000 ? ls.pos : me
    const w = bot.state.stuckWatch
    // moved on: 2 blocks sideways, or 3 up/down (bobbing in water or being pushed back up and down isn't progress)
    const movedOn = (a, b) => bot.dist2d(a, b) > 2 || Math.abs(a.y - b.y) > 3
    if (!w || movedOn(w.pos, here)) { bot.state.stuckWatch = { pos: { ...here }, at: now, tries: w && bot.dist3d(w.pos, here) < 6 ? w.tries : 0 }; return }
    const feet = bot.toFeet(me)
    const wet = !!bot.state.pf?.isWater(Math.floor(me.x), Math.floor(feet.y + 0.05), Math.floor(me.z))
    if (now - w.at < (wet ? 5000 : 30000)) return
    w.at = now; w.tries++
    // the waypoint we head for may be several ahead (corner cutting): blame the path cell right in front of us
    let wp = bot.state.nav?.path?.[bot.state.nav.i]
    if (wp && bot.state.nav.i > 0) {
      const dl = Math.hypot(wp.x + 0.5 - me.x, wp.z + 0.5 - me.z) || 1
      const probe = { x: me.x + (wp.x + 0.5 - me.x) / dl * 0.5, z: me.z + (wp.z + 0.5 - me.z) / dl * 0.5 }
      let bestD = Infinity
      for (const n of bot.state.nav.path.slice(0, bot.state.nav.i + 1)) { const d = Math.hypot(n.x + 0.5 - probe.x, n.z + 0.5 - probe.z); if (d < bestD) { bestD = d; wp = n } }
    }
    const around = wp ? [-1, 0, 1, 2].map(dy => `${Math.floor(wp.F) + dy}:${bot.state.world.blockAt(wp.x, Math.floor(wp.F) + dy, wp.z)?.name || '?'}`).join(' ') : ''
    bot.log('move', `${wet ? '물속에서 5' : '30'}초 동안 거의 못 움직였어요 (${bot.fmt(feet)}, ${w.tries}번째). ${wp ? `막힌 지점 (${wp.x}, ${wp.F}, ${wp.z}) [${around}] 을 피해서 ` : ''}다른 길을 찾아요`)
    if (wp) bot.state.pf.avoidNode(wp.x, wp.y, wp.z)
    // stuck in water below a bank: this server doesn't lift us up high banks, so stop planning those for 5 minutes
    if (wet && wp && wp.F - feet.y > 0.9 && bot.state.pf.highWaterExit) {
      bot.state.pf.highWaterExit = false
      bot.log('move', '물에서 높은 둑으로는 못 올라가요. 5분 동안 낮은 물가로만 나가요')
      setTimeout(() => { if (bot.state.pf) bot.state.pf.highWaterExit = true }, 5 * 60000)
    }
    bot.state.nav = null
    if (w.tries === 1 && bot.gotoTarget && !bot.gotoTarget.silent) bot.notify(`여기서 막혔어요 (${bot.fmt(feet)}). 다른 길을 찾아볼게요`)
    if (w.tries >= 4) {
      bot.state.stuckWatch = null
      if (bot.gotoTarget && bot.escapeThenResume()) return
      if (bot.gotoTarget) {
        if (!bot.gotoTarget.silent) bot.say(`계속 막혀서 포기할게요. 지금 위치: ${bot.fmt(feet)} (${bot.PREFIX}tp 를 써보세요)`)
        bot.log('warn', `계속 막혀서 이동 포기: ${bot.fmt(feet)}`)
        endGoto('noway')
      }
    }
  }

  // ---- biomes ----
  // biome of a player/bot position (eye position → feet), or null when that chunk isn't loaded
  const biomeOf = pos => (pos ? bot.state.world.biomeAt(pos.x, pos.y - bot.EYE_HEIGHT, pos.z) : null)
  // announce when the bot or a nearby player walks into another biome: only once the new biome has held for
  // 2 checks (2s, so walking along a border doesn't spam) and at most every 30s per person
  bot.state.biomeSeen = new Map() // who -> { biome, pending, pendingCount, saidAt }
  function checkBiomes () {
    const now = Date.now()
    const people = [{ name: bot.myName(), pos: bot.state.me.pos, self: true }, ...[...bot.state.entities.values()].map(e => ({ name: e.name, pos: e.pos }))]
    for (const p of people) {
      const b = biomeOf(p.pos)
      if (!b) continue
      let seen = bot.state.biomeSeen.get(p.name)
      if (!seen) { bot.state.biomeSeen.set(p.name, { biome: b.name, ko: b.ko, pending: null, pendingCount: 0, saidAt: 0 }); continue }
      if (b.name === seen.biome) { seen.pending = null; continue }
      if (seen.pending !== b.name) { seen.pending = b.name; seen.pendingCount = 1; continue }
      if (++seen.pendingCount < 2) continue
      const from = seen.ko
      seen.biome = b.name; seen.ko = b.ko; seen.pending = null
      bot.log('biome', `${p.name}: ${from} → ${b.ko}`)
      if (!bot.data.settings.biomeAlerts || now - seen.saidAt < 30000) continue
      if (!p.self && (bot.isSibling(p.name) || !bot.closestBotTo(p.pos))) continue // that bot says it / a closer bot of ours does
      seen.saidAt = now
      bot.notify(p.self ? `저는 ${b.ko}에 들어왔어요` : `${p.name}님이 ${b.ko}에 들어왔어요`)
    }
  }

  // ---- doors ----
  // When the path goes through a closed door: stop next to it, face it and "right-click" it. Once we're out of the
  // doorway we always close it again.
  bot.state.doorTry = null
  bot.state.openedDoors = []
  bot.state.closedDoors = [] // (just closed: { key, door, at } — opened again if the server puts us back in it)
  function faceToward (b) { // the face of block b that points at us, and where on that face we click
    const dx = bot.state.me.pos.x - (b.x + 0.5); const dz = bot.state.me.pos.z - (b.z + 0.5)
    if (Math.abs(dx) < 0.7 && Math.abs(dz) < 0.7) { // a hatch right above or below us
      const feetY = bot.state.me.pos.y - bot.EYE_HEIGHT
      return b.y >= feetY + 0.5 ? [0, { x: 0.5, y: 0, z: 0.5 }] : [1, { x: 0.5, y: 0.18, z: 0.5 }]
    }
    if (Math.abs(dx) > Math.abs(dz)) return dx > 0 ? [5, { x: 1, y: 0.5, z: 0.5 }] : [4, { x: 0, y: 0.5, z: 0.5 }]
    return dz > 0 ? [3, { x: 0.5, y: 0.5, z: 1 }] : [2, { x: 0.5, y: 0.5, z: 0 }]
  }
  function useDoor (d) {
    const [face, pos] = faceToward(d)
    bot.state.me.yaw = bot.yawTo(bot.state.me.pos, { x: d.x + 0.5, z: d.z + 0.5 })
    bot.clickBlock(d, face, pos)
  }
  // called when the next waypoint has a closed door; returns true while we're busy with it (stand still)
  function handleDoor (d) {
    const key = `${d.x},${d.y},${d.z}`
    const cur = bot.state.world.registry.blockStates[bot.state.world.stateIdAt(d.x, d.y, d.z)]?.states
    if (cur?.open_bit?.value) { // already open: go on (and start counting afresh next time we meet a door)
      if (bot.state.doorTry?.key === key) bot.state.doorTry = null
      return false
    }
    if (bot.dist2d(bot.state.me.pos, { x: d.x + 0.5, z: d.z + 0.5 }) > 2.2) return false // walk closer first
    const now = Date.now()
    let t = bot.state.doorTry
    if (!t || t.key !== key) t = bot.state.doorTry = { key, door: d, tries: 0, lastAt: 0 }
    if (now - t.lastAt < 800) return true // wait for the server to open it
    if (t.tries >= 4) { // won't open (locked / needs redstone): treat it as a wall and find another way
      bot.state.pf.lockDoor(key); bot.state.doorTry = null; bot.state.nav = null
      bot.log('move', `문이 안 열려요 (${key}) → 다른 길을 찾아요`)
      return true
    }
    t.tries++; t.lastAt = now
    useDoor(d)
    const o = bot.state.openedDoors.find(o => o.key === key)
    if (o) { o.at = now; o.tries = 0; o.closedAt = 0; o.outAt = 0; o.entered = false } else bot.state.openedDoors.push({ key, door: d, at: now })
    bot.log('move', `문 열기 (${key})${t.tries > 1 ? ` ${t.tries}번째` : ''}`)
    return true
  }
  // any open door / fence gate / trapdoor we walk through (opened by us or by someone else) is closed behind us too
  const OPENABLE = /(_door$|fence_gate$|trapdoor$)/
  function noteDoorsWeAreIn () {
    if (!bot.state.me.pos) return
    const fx = Math.floor(bot.state.me.pos.x); const fz = Math.floor(bot.state.me.pos.z); const fy = Math.floor(bot.state.me.pos.y - bot.EYE_HEIGHT + 0.05)
    for (const y of [fy - 1, fy, fy + 1, fy + 2]) {
      const b = bot.state.world.blockAt(fx, y, fz)
      if (!b || !OPENABLE.test(b.name) || /iron/.test(b.name)) continue
      const d = { x: fx, y: b.properties?.upper_block_bit ? y - 1 : y, z: fz }
      const key = `${d.x},${d.y},${d.z}`
      const known = bot.state.openedDoors.find(o => o.key === key)
      if (known) { known.entered = true; continue }
      if (!bot.state.world.registry.blockStates[bot.state.world.stateIdAt(d.x, d.y, d.z)]?.states?.open_bit?.value) continue
      bot.state.openedDoors.push({ key, door: d, at: Date.now(), entered: true })
    }
  }
  // always close those doors as soon as we're out of the doorway (even when we stopped right next to it).
  // Stopped inside a door/gate for 2s: close it anyway (we stay put); a trapdoor only once we're out from under it.
  // The click is checked: still open a second later → try again.
  function closeDoorsBehind () {
    if (!bot.state.me.pos) return
    const now = Date.now()
    // (0.8: the panel sits on an edge of the door's cell and we're 0.6 wide — nearer than that our body still crosses
    //  its line; live 2026-12-20: closed at ~0.75, the panel caught us half in the doorway and 30s later the way in was
    //  marked blocked)
    const inDoorway = (pos, feetY, d) => Math.abs(pos.x - (d.x + 0.5)) < 0.79 && Math.abs(pos.z - (d.z + 0.5)) < 0.79 && feetY > d.y - 2.2 && feetY < d.y + 2
    // closed it, then the server put us back in its doorway (we were further on in our own reckoning than on the
    // server — live 2026-12-20: 2.5 blocks, the fence gate shut on us, 30s stuck and "no way"): open it again
    const feet = bot.state.me.pos.y - bot.EYE_HEIGHT
    for (const c of bot.state.closedDoors) {
      if (now - c.at > 10000 || c.reopened >= 2 || now - (c.reopenAt || 0) < 1500 || !inDoorway(bot.state.me.pos, feet, c.door)) continue
      if (bot.state.world.registry.blockStates[bot.state.world.stateIdAt(c.door.x, c.door.y, c.door.z)]?.states?.open_bit?.value) continue
      c.reopened = (c.reopened || 0) + 1; c.reopenAt = now
      useDoor(c.door); bot.log('move', `닫은 문 칸에 서버가 우리를 되돌려 놨어요 → 다시 열어요 (${c.key})`)
    }
    bot.state.closedDoors = bot.state.closedDoors.filter(c => now - c.at < 10000)
    if (!bot.state.openedDoors.length) return
    // the server just told us we're somewhere else by a block or more: where we think we are isn't sure yet
    const ls = bot.state.moveDiag?.lastServer
    const unsure = ls && ls.off >= 1 && now - ls.at < 2000
    bot.state.openedDoors = bot.state.openedDoors.filter(o => {
      const d = o.door
      const dist = bot.dist2d(bot.state.me.pos, { x: d.x + 0.5, z: d.z + 0.5 })
      const open = !!bot.state.world.registry.blockStates[bot.state.world.stateIdAt(d.x, d.y, d.z)]?.states?.open_bit?.value
      if (open && bot.state.doorTry?.key === o.key) bot.state.doorTry = null // it did open: the next time counts afresh
      if (!open) {
        if (o.tries) { bot.log('move', `문 닫힘 (${o.key})`); bot.state.closedDoors = [...bot.state.closedDoors.filter(c => c.key !== o.key), { key: o.key, door: d, at: now }]; return false } // (one a door: two would click it twice, open and shut again)
        return now - o.at < 3000 // the server hasn't shown it open yet: wait a little
      }
      // (out of reach; just clicked, the answer is still on its way)
      if ((dist > 5 && !(o.tries && now - o.closedAt < 1000)) || now - o.at > 300000) { bot.log('move', `문을 못 닫고 지나왔어요 (${o.key}, ${dist.toFixed(1)}블록)`); return false }
      if (inDoorway(bot.state.me.pos, bot.state.me.pos.y - bot.EYE_HEIGHT, d)) { // still in it: wait, unless we've stopped here for good
        o.outAt = 0
        const still = o.lastPos && bot.dist3d(o.lastPos, bot.state.me.pos) < 0.1
        o.lastPos = { ...bot.state.me.pos }; o.stillChecks = still ? (o.stillChecks || 0) + 1 : 0
        const hatch = /trapdoor$/.test(bot.state.world.blockAt(d.x, d.y, d.z)?.name || '')
        const walking = bot.gotoTarget || bot.state.nav || bot.followTarget // (a pause on the way isn't stopping here)
        if (hatch || walking || o.stillChecks < 8) { o.at = Math.max(o.at, now - 240000); return true } // (waiting in it doesn't use up the 5 minutes)
        // stopped in the doorway (a goal just behind it): a step out on the side we're on first, then it's closed
        if ((o.stepOuts || 0) < 2) {
          o.stepOuts = (o.stepOuts || 0) + 1; o.stillChecks = 0
          const me = bot.state.me.pos; const dx = me.x - (d.x + 0.5); const dz = me.z - (d.z + 0.5)
          const alongX = Math.abs(dx) >= Math.abs(dz)
          const side = Math.sign(alongX ? dx : dz) || 1
          // (2 out: a walk counts as arrived within 1 block, and that still has to be clear of the doorway)
          const out = { x: d.x + 0.5 + (alongX ? 2 * side : 0), y: Math.floor(me.y - bot.EYE_HEIGHT + 0.01), z: d.z + 0.5 + (alongX ? 0 : 2 * side) }
          bot.log('move', `문 칸에 멈춰서 한 칸 비켜서 닫을게요 (${o.key})`)
          startGoto(out, { silent: true, task: true, timeoutSec: 10 })
          return true
        }
      }
      // just opened and not through it yet (live 2027-01-01: shut again in front of us, the server kept us in and we thought
      // we were out); 3 s on we aren't coming through any more: shut it
      if (!o.entered && now - o.at < 3000) return true
      // through: the server is a little behind us (up to 0.5 s), or it shuts on us there. At a run 3 blocks on will do, or
      // we're out of its reach (live 2027-01-01: 2 of 3 doors left open)
      o.outAt = o.outAt || now
      if (now - o.outAt < 450 && dist < 3) return true
      if (o.tries >= 3) { bot.log('move', `문이 안 닫혀요 (${o.key})`); return false }
      if (now - (o.closedAt || 0) < 1000 || unsure) return true // wait for the server
      o.tries = (o.tries || 0) + 1; o.closedAt = now
      useDoor(d); bot.log('move', `문 닫기 (${o.key})${o.tries > 1 ? ` ${o.tries}번째` : ''}`)
      return true
    })
  }

  // air bubbles: 10 when full; counts down while the head is under water
  const airBubbles = () => (bot.state.me.air == null ? null : Math.max(0, Math.min(10, Math.ceil(bot.state.me.air / (bot.state.me.maxAir || 300) * 10))))
  const airText = () => { const n = airBubbles(); return n == null ? '?' : `${n}/10${n < 10 ? ' (물속이에요!)' : ''}` }

  // ---- movement helpers ----
  // onDone('arrived' | 'timeout' | 'noway') is called when this walk ends by itself (not when it's cancelled);
  // without `task` a new walk also ends a running route / exploration
  // keepFollow: a short detour (going for the mob the followed player hit) — following carries on after it
  function startGoto (pos, { silent = false, onDone = null, timeoutSec, task = false, yTol, within = 1, keepFollow = false } = {}) { // (within: this close, in blocks, counts as there)
    if (bot.state.sleeping) bot.wake()
    if (!task) bot.cancelTasks()
    bot.log('move', `이동 시작 위치(예측): ${bot.state.me.pos ? bot.fmt(bot.toFeet(bot.state.me.pos)) : '?'}`)
    bot.gotoTarget = { x: pos.x, y: pos.y ?? null, z: pos.z, silent, onDone, timeoutSec, yTol, within }
    // far in the nether: along the road (the whole-world map's road layer), then the last bit as usual
    const me = bot.state.me.pos
    if (me && bot.state.world?.dimension === 'nether' && bot.shared.worldKey && bot.dist2d(me, pos) > 64) {
      try {
        const r = roadRoute(savedMap(bot.shared.worldKey), bot.toFeet(me), pos)
        if (r) { bot.gotoTarget.route = { name: '지옥 도로', points: r.points, i: 0 }; bot.log('move', `지옥 도로를 따라가요: 도로 ${r.length}블록, 경유지 ${r.points.length}곳 → 마지막 (${Math.round(r.points.at(-1).x)}, ${Math.round(r.points.at(-1).z)})부터는 바로`) }
      } catch (err) { bot.log('warn', `지옥 도로 경로를 못 짰어요: ${err.message}`) }
    }
    // from down in the mine: out by the way we made (live 2027-01-01: up and down the lanes for 12 minutes, each time to the
    // dead end nearest the goal; the stairs were 100 blocks the other way, past the terrain the server had sent)
    const out = me && bot.state.world && !bot.gotoTarget.route ? bot.wayOut(pos) : null
    if (out) {
      const points = out.filter((c, i) => i === out.length - 1 || (i && i % 24 === 0)).map(c => ({ x: c.x + 0.5, y: c.y, z: c.z + 0.5 }))
      bot.gotoTarget.route = { name: '광산 발자취', points, i: 0 }
      bot.log('move', `광산 발자취를 따라 나가요: ${out.length}칸, 경유지 ${points.length}곳`)
    }
    if (!keepFollow) bot.followTarget = ''
    bot.state.gotoStartedAt = Date.now()
  }

  function endGoto (result) {
    const done = bot.gotoTarget?.onDone
    bot.gotoTarget = null
    bot.state.nav = null; bot.state.navJob = null
    if (done) done(result)
  }

  // look at it first (the server checks the hit against where we look); keep looking for a moment so the
  // idle "look at players" doesn't turn us away
  function aimAt (pos, ms = 1500) {
    bot.state.me.yaw = bot.yawTo(bot.state.me.pos, pos); bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, pos)
    bot.state.faceUntil = Date.now() + ms
  }

  return { aimAt, airBubbles, airText, biomeOf, checkBiomes, checkFlee, checkStuck, closeDoorsBehind, endGoto, handleDoor, keepPath, navigate, noteDoorsWeAreIn, onLadder, startGoto, underWaterByServer, watchAir, waterWayOut }
}
