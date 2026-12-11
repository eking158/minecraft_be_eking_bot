// escape: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Pathfinder } = require('../pathfinder')
const { Job } = require('../brain')

module.exports = function install (bot) {
  // ---- getting out of a pit ----
  // "Trapped": the walkable area around us is closed all round (pathfinder.reach). Then, one action at a time:
  //  1. with a block in the hotbar: jump and put it under our feet (pillar up), digging the block over our head
  //     first when it's in the way
  //  2. without one: dig dirt out of the pit wall (it drops and we pick it up) and pillar with that
  //  3. walls that drop nothing (stone): dig a staircase up the wall and climb it
  // Only natural blocks are dug (never next to water/lava, never under a sand/gravel block, never under our
  // feet, never ones taking over 10s by hand). Gives up after 40 dug / 30 placed blocks or 5 minutes, asks for
  // a /tp and doesn't try again at the same spot for 10 minutes.
  // deep pits by hand: stone takes ~8s a block and a step up needs up to 3, so a 30-block climb is ~90 blocks / ~13 min
  const ESCAPE_MAX_DIG = 200
  const ESCAPE_MAX_PLACE = 64
  const ESCAPE_MAX_MS = 30 * 60000
  const ESCAPE_MAX_MOVES = 100
  const TRAP_AREA = 1500 // a walkable area closed all round, up to this many cells, is a pit (bigger: probably fine)
  const NATURAL = /^(\w*leaves\d?|\w+_ore|\w+_log|\w+_stem|soul_sand|gravel|sand|red_sand|dirt|grass_block|coarse_dirt|podzol|rooted_dirt|dirt_with_roots|mud|clay|mycelium|moss_block|stone|andesite|diorite|granite|tuff|calcite|deepslate|cobbled_deepslate|sandstone|red_sandstone|netherrack|soul_soil|dripstone_block|snow_block|(\w+_)?terracotta)$/
  const FALLING = /(^|_)sand$|gravel|concrete_powder|anvil|pointed_dripstone|scaffolding/
  const DIRS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  bot.state.escape = null
  bot.state.escapeFailed = null // { pos, at }: gave up here; don't keep trying (and announcing) at the same spot

  function trappedHere () {
    if (!bot.state.me.pos) return false
    bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
    // in water we swim (up, and out) rather than dig; the walkable-area check doesn't work from under the surface
    const f = bot.toFeet(bot.state.me.pos); const bx = Math.floor(f.x); const bz = Math.floor(f.z)
    if (bot.state.pf.isWater(bx, Math.floor(f.y + 0.05), bz) || bot.state.pf.isWater(bx, Math.floor(bot.state.me.pos.y), bz)) return false
    const f0 = bot.toFeet(bot.state.me.pos)
    const r = bot.state.pf.reach(f0, TRAP_AREA)
    if (!r || r.capped) return false
    if (!r.climb) return true
    // a ladder or vine inside: closed only if a real search (which climbs) also runs out of places to go
    const far = { x: f0.x + 1000, y: f0.y, z: f0.z }
    const s = bot.state.pf.find(f0, far, { maxNodes: TRAP_AREA * 3 })
    return !!s && !s.complete && s.expanded < TRAP_AREA * 3
  }
  // may we dig this block? true, 'air' (nothing to dig) or false
  // 'air' (nothing to dig), true (ok to dig), or why not (a short Korean reason)
  function digVerdict (x, y, z, maxSec = 10, below = false) {
    const info = bot.blockInfo(x, y, z)
    if (!info) return '모름'
    if (info.air) return 'air'
    if (!NATURAL.test(info.name)) return `${info.name}(자연 블록 아님)`
    if (!info.diggable || !(info.hardness >= 0) || bot.digSec(info) > maxSec) return `${info.name}(${bot.bestToolFor(info.name) ? '도구로' : '맨손으로'} ${bot.digSec(info).toFixed(0)}초)`
    if (y < bot.feetCell().y && !below) return `${info.name}(발밑)`
    // getting out is moving, and for moving the map is known: never open a block onto water or lava behind it
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const n = bot.blockInfo(x + dx, y + dy, z + dz)
      if (!n) return `${info.name}(옆 블록 모름)`
      if (/water|lava/.test(n.name)) return `${info.name}(옆에 ${n.name})`
    }
    // sand/gravel on top falls into the hole: fine beside us (we just dig it again), not over our own head
    const above = bot.blockInfo(x, y + 1, z); const f = bot.feetCell()
    if (above && FALLING.test(above.name) && x === f.x && z === f.z) return `${info.name}(위에 ${above.name})`
    return true
  }
  function safeToDig (x, y, z, maxSec) {
    const v = digVerdict(x, y, z, maxSec)
    return v === 'air' || v === true ? v : false
  }
  // why no stair step works from c (for the log)
  function stairWhyNot (c, maxSec) {
    return DIRS4.map(([dx, dz]) => {
      const n = { x: c.x + dx, z: c.z + dz }
      const step = bot.blockInfo(n.x, c.y, n.z)
      const where = `${dx > 0 ? '동' : dx < 0 ? '서' : dz > 0 ? '남' : '북'}`
      if (!step?.solid) return `${where}: 디딜 블록 없음(${step?.name || '모름'})`
      const bad = [{ x: c.x, y: c.y + 2, z: c.z }, { x: n.x, y: c.y + 1, z: n.z }, { x: n.x, y: c.y + 2, z: n.z }]
        .map(p => [p, digVerdict(p.x, p.y, p.z, maxSec)]).filter(([, v]) => v !== true && v !== 'air')
      return `${where}: ${bad.map(([p, v]) => `(${p.x},${p.y},${p.z}) ${v}`).join(', ')}`
    }).join(' / ')
  }
  // a block right next to us (at our feet or head height) that drops itself when dug by hand, to build with:
  // dirt-like ground, sand, gravel, logs. Only these two levels beside us, so the item drops where we pick it up
  // (dug higher or further out, it stays in the wall). Never a block with open air on top: that's the ground at
  // the rim (or a step) we'd walk out on, and digging it widens the pit instead. Beside us before diagonal,
  // lower before higher; we must be able to reach and see it
  const DROPS_ITSELF = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|dirt_with_roots|mud|mycelium|moss_block|sand|red_sand|gravel|soul_sand|soul_soil|\w+_log|\w+_stem)$/
  function wallBlockToCollect (c) {
    let best = null
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 0; dy <= 1; dy++) {
      if (dx === 0 && dz === 0) continue // our own column: over our head is the pillar's job
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      const info = bot.blockInfo(p.x, p.y, p.z)
      if (!info || info.air || !DROPS_ITSELF.test(info.name) || safeToDig(p.x, p.y, p.z) !== true) continue
      if (!bot.blockInfo(p.x, p.y + 1, p.z)?.solid) continue // the top of the ground: what we'd climb out onto
      const reach = bot.dist3d(bot.state.me.pos, { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 })
      if (reach > 4.5 || !bot.canSeeBlock(p)) continue
      const rank = (dx && dz ? 10 : 0) + dy * 2 + reach / 10
      if (!best || rank < best.rank) best = { ...p, name: info.name, reach, rank }
    }
    return best
  }
  // a building block we dug that's lying in the cell right beside us (not picked up from where we stand):
  // step into that cell to pick it up ({ x, y, z } to move to), or null. Each item once
  function dropToFetch (c, e) {
    e.fetched = e.fetched || new Set()
    let best = null
    for (const [id, it] of bot.state.droppedItems) {
      if (e.fetched.has(id) || !DROPS_ITSELF.test(bot.shortName(it.name || ''))) continue
      const p = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.1), z: Math.floor(it.pos.z) }
      if (Math.abs(p.x - c.x) + Math.abs(p.z - c.z) !== 1 || p.y < c.y || p.y > c.y + 1) continue
      const clear = y => { const b = bot.blockInfo(p.x, y, p.z); return b && !b.solid && !/water|lava/.test(b.name) }
      if (!bot.blockInfo(p.x, p.y - 1, p.z)?.solid || !clear(p.y) || !clear(p.y + 1)) continue
      if (p.y > c.y && !bot.blockInfo(c.x, c.y + 2, c.z)?.air) continue // a step up needs room over our head
      if (!best || p.y < best.y) best = { ...p, id }
    }
    if (best) e.fetched.add(best.id)
    return best
  }
  // a sideways step on the same level (dig the 2-high gap next to us, then walk into it), to a column we haven't
  // been in during this escape: { dig } or { go }, or null
  function sideStep (c, e) {
    e.sideSeen = e.sideSeen || new Set([`${c.x},${c.z}`])
    const dirs = [...DIRS4]
    if (e.toward) dirs.sort(([ax, az], [bx, bz]) => bot.dist2d({ x: c.x + ax, z: c.z + az }, e.toward) - bot.dist2d({ x: c.x + bx, z: c.z + bz }, e.toward))
    for (const [dx, dz] of dirs) {
      const n = { x: c.x + dx, z: c.z + dz }
      if (e.sideSeen.has(`${n.x},${n.z}`) || !bot.blockInfo(n.x, c.y - 1, n.z)?.solid) continue // been there / nothing to stand on
      const cells = [{ x: n.x, y: c.y + 1, z: n.z }, { x: n.x, y: c.y, z: n.z }]
      const v = cells.map(p => safeToDig(p.x, p.y, p.z, 40))
      if (v.some(x => x === false)) continue
      const i = v.findIndex(x => x === true)
      return i >= 0 ? { dig: cells[i] } : { go: { x: n.x, y: c.y, z: n.z } }
    }
    // stuck on top of a column with air all round (e.g. our own pillar, the walls dug away): climb down beside it
    // (up to 4 blocks, onto solid ground, no water/lava) and try again from there
    for (const [dx, dz] of dirs) {
      const n = { x: c.x + dx, z: c.z + dz }
      if (e.sideSeen.has(`${n.x},${n.z}`) || bot.blockInfo(n.x, c.y - 1, n.z)?.solid) continue
      const open = y => { const b = bot.blockInfo(n.x, y, n.z); return b && !b.solid && !/water|lava/.test(b.name) }
      if (!open(c.y) || !open(c.y + 1)) continue
      for (let y = c.y - 1; y >= c.y - 4; y--) {
        if (!open(y)) break
        const floor = bot.blockInfo(n.x, y - 1, n.z)
        if (!floor) break
        if (/water|lava/.test(floor.name)) break
        if (floor.solid) return { go: { x: n.x, y, z: n.z }, down: true }
      }
    }
    return null
  }
  function stairStep (c, toward, maxSec) {
    const dirs = [...DIRS4]
    if (toward) dirs.sort(([ax, az], [bx, bz]) => bot.dist2d({ x: c.x + ax, z: c.z + az }, toward) - bot.dist2d({ x: c.x + bx, z: c.z + bz }, toward)) // toward where we were going first
    for (const [dx, dz] of dirs) {
      const n = { x: c.x + dx, z: c.z + dz }
      if (!bot.blockInfo(n.x, c.y, n.z)?.solid) continue // nothing to step up onto that way
      const cells = [{ x: c.x, y: c.y + 2, z: c.z }, { x: n.x, y: c.y + 1, z: n.z }, { x: n.x, y: c.y + 2, z: n.z }]
      const verdicts = cells.map(p => safeToDig(p.x, p.y, p.z, maxSec))
      if (verdicts.some(v => v === false)) continue
      const i = verdicts.findIndex(v => v === true)
      return i >= 0 ? { dig: cells[i] } : { up: { x: n.x, y: c.y + 1, z: n.z } }
    }
    return null
  }

  // walk: the walk that got stuck — carried on when we're out (EscapeJob.exit)
  function startEscape ({ walk = null, toward = null } = {}) {
    const f = bot.toFeet(bot.state.me.pos)
    const e = bot.state.escape = { walk, toward, startedAt: Date.now(), from: { ...f }, dug: 0, placed: 0, fails: 0 }
    // on top of the job whose walk got stuck (it waits, then carries on with the same walk), or on its own
    const top = bot.brain.stack.at(-1)
    bot.brain.start(new EscapeJob(e), { parent: top || null })
    bot.log('move', `구덩이에 갇혔어요 (${bot.fmt(f)}). 빠져나가 볼게요`)
    bot.notify(`구덩이에 갇혔어요 (${bot.fmt(f)}). 블록을 쌓거나 계단을 파서 나가 볼게요`)
    escapeStep()
  }
  // getting out of a pit as a Brain job (docs/statemachine-plan.md, step 5). The steps are still driven by the
  // dig/place/move callbacks (escapeStep) and the BODY table moves us; state.escape is the job's data.
  class EscapeJob extends Job {
    constructor (e) { super('구덩이 탈출'); this.e = e; e.job = this; this.order = 5 }
    tick () { return bot.state.escape === this.e ? 'running' : { result: this.e.result || 'failed', why: this.e.why } }
    exit (result) {
      const e = this.e; const g = e.walk; e.walk = null
      if (result === 'cancelled') { // !stop / a new order
        if (bot.state.escape === e) { bot.log('move', '구덩이 탈출 중지'); bot.state.escape = null; bot.state.dig = null; bot.state.place = null }
        return
      }
      if (!g || bot.state.dead || e.why === '죽음') return
      // out: the same walk again (the job below it, if any, goes on with it) / not out: that walk can't go on
      if (result === 'done') { bot.gotoTarget = g; bot.state.gotoStartedAt = Date.now(); bot.log('move', '하던 이동을 계속해요') } else g.onDone?.('trapped')
    }

    status () { return '구덩이에서 빠져나가는 중' }
  }
  function endEscape (why) {
    const e = bot.state.escape
    if (!e) return
    bot.state.escape = null; bot.state.dig = null; bot.state.place = null
    e.result = why ? 'failed' : 'done'; e.why = why
    const f = bot.toFeet(bot.state.me.pos)
    if (!why) {
      bot.log('move', `구덩이에서 나왔어요 (${bot.fmt(f)}, 캔 블록 ${e.dug}개, 쌓은 블록 ${e.placed}개)`)
      bot.notify(`구덩이에서 나왔어요 (캔 블록 ${e.dug}개, 쌓은 블록 ${e.placed}개)`)
    } else {
      bot.state.escapeFailed = { pos: { ...f }, at: Date.now() }
      bot.log('warn', `구덩이 탈출 실패 (${bot.fmt(f)}): ${why}`)
      bot.say(`구덩이에서 못 나가요 (${bot.fmt(f)}): ${why}. ${bot.PREFIX}tp 로 꺼내 주세요`)
    }
    if (e.job) bot.brain.end(e.job, e.result, why) // (its exit carries on with the walk, or tells it it can't)
  }
  // the nearest water/lava we can see right around us (not in our own feet/head cells), or null
  function liquidNear (c) {
    let best = null
    for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0 && (dy === 0 || dy === 1)) continue
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      const info = bot.blockInfo(p.x, p.y, p.z)
      if (!info || !/water|lava/.test(info.name) || !bot.canSeeBlock(p)) continue
      const d = Math.abs(dx) + Math.abs(dy - 0.5) + Math.abs(dz) - (/lava/.test(info.name) ? 10 : 0) // lava first
      if (!best || d < best.d) best = { ...p, name: info.name, d }
    }
    return best
  }
  function escapeStep () {
    const e = bot.state.escape
    if (!e || bot.state.dead) return
    if (!trappedHere()) return endEscape()
    if (Date.now() - e.startedAt > ESCAPE_MAX_MS) return endEscape(`${ESCAPE_MAX_MS / 60000}분 동안 못 나왔어요`)
    if (e.dug >= ESCAPE_MAX_DIG || e.placed >= ESCAPE_MAX_PLACE) return endEscape(`블록을 ${e.dug}개 캐고 ${e.placed}개 쌓았는데도 못 나왔어요`)
    if (e.fails >= 4) return endEscape(e.lastWhy === 'refused' ? '서버가 캐기나 쌓기를 계속 받아주지 않아요' : `계속 안 돼요 (${e.lastWhy})`)
    if ((e.moves || 0) >= ESCAPE_MAX_MOVES) return endEscape(`계단을 ${ESCAPE_MAX_MOVES}번 올라가려 했는데도 못 나왔어요`)
    const c = bot.feetCell()
    const after = (count, wait = 300) => r => {
      if (bot.state.escape !== e) return
      if (r === 'ok') { e.fails = 0; count() } else { e.fails++; e.lastWhy = r; bot.log('move', `탈출: ${r}`) }
      setTimeout(escapeStep, r === 'ok' ? wait : 1000)
    }
    // digging opened onto water or lava (now in sight): wall it off with a block if we have one; lava and nothing to block it: stop
    const leak = liquidNear(c)
    if (leak) {
      if (bot.placeableSlot() && (e.sealed || 0) < 12) {
        if (!e.sealedSaid) { e.sealedSaid = true; bot.notify(`파다가 ${/lava/.test(leak.name) ? '용암' : '물'}이 나와서 블록으로 막을게요`) }
        bot.log('move', `탈출: ${leak.name} (${leak.x}, ${leak.y}, ${leak.z}) 막기`)
        return bot.placeAt(leak, after(() => { e.sealed = (e.sealed || 0) + 1; e.placed++ }))
      }
      if (/lava/.test(leak.name)) return endEscape('파다 보니 바로 옆에 용암이 있는데 막을 블록이 없어서 멈췄어요')
    }
    // standing on the edge of a block next to our column (the centre is over air): get onto that block properly
    if (!bot.blockInfo(c.x, c.y - 1, c.z)?.solid && !/water/.test(bot.blockInfo(c.x, c.y, c.z)?.name || '')) {
      const sup = supportCell()
      if (sup) return escapeMove({ x: sup.x, y: c.y, z: sup.z })
    }
    const dug = () => e.dug++
    // sand/gravel fell into our head space: dig it out first (it's choking us)
    const headNow = bot.blockInfo(c.x, c.y + 1, c.z)
    if (headNow?.solid && FALLING.test(headNow.name)) return bot.digBlock({ x: c.x, y: c.y + 1, z: c.z }, after(dug, 1000))
    // climbing down our own column (nothing to stand on beside it): don't build it straight back up
    const aloneHere = DIRS4.every(([dx, dz]) => !bot.blockInfo(c.x + dx, c.y - 1, c.z + dz)?.solid)
    if (e.descending && !aloneHere) e.descending = false
    const item = e.descending ? null : bot.placeableSlot()
    // a pillar only gets us out next to a wall we can step off onto: never build a tower in the open (that just
    // strands us up in the air). No wall beside us: first step over to a spot next to one
    const wallAt = (x, z) => DIRS4.some(([dx, dz]) => bot.blockInfo(x + dx, c.y, z + dz)?.solid)
    const wallBeside = wallAt(c.x, c.z)
    if (item && !wallBeside) {
      for (const [dx, dz] of DIRS4) {
        const n = { x: c.x + dx, y: c.y, z: c.z + dz }
        const open = y => { const b = bot.blockInfo(n.x, y, n.z); return b && !b.solid && !/water|lava/.test(b.name) }
        if (bot.blockInfo(n.x, c.y - 1, n.z)?.solid && open(c.y) && open(c.y + 1) && wallAt(n.x, n.z) && !(e.wallSteps || new Set()).has(`${n.x},${n.z}`)) {
          e.wallSteps = e.wallSteps || new Set(); e.wallSteps.add(`${n.x},${n.z}`)
          bot.log('move', `탈출: 벽 옆으로 가서 쌓을게요 (${n.x}, ${n.y}, ${n.z})`)
          return escapeMove(n)
        }
      }
    }
    if (item && wallBeside) { // 1. pillar straight up: dig what's over our head, jump and put a block under us
      const head = { x: c.x, y: c.y + 2, z: c.z }
      const v = safeToDig(head.x, head.y, head.z, e.hard ? 40 : 10)
      if (v === 'air') return bot.placeUnderFeet(after(() => e.placed++))
      if (v === true) return bot.digBlock(head, after(dug))
    }
    if (!item) { // 2. no blocks: pick up ones we dug that landed beside us, else dig ones that drop themselves (dirt, sand, gravel, logs)
      const fetch = dropToFetch(c, e)
      if (fetch) { bot.log('move', `탈출: 떨어진 블록을 주우러 가요 (${fetch.x}, ${fetch.y}, ${fetch.z})`); return escapeMove({ x: fetch.x, y: fetch.y, z: fetch.z }) }
      const w = wallBlockToCollect(c)
      if (w) { bot.log('move', `탈출: 쌓을 블록을 모아요 (${w.name} ${w.x}, ${w.y}, ${w.z})`); return bot.digBlock(w, after(dug, 1500)) }
    }
    let s = stairStep(c, e.toward) // 3. staircase
    if (!s && !e.hard) { // 4. nothing else works: also dig the slow ones (ores, deepslate… up to 40s each by hand)
      e.hard = true
      bot.log('move', `탈출: 다른 방법이 없어서 오래 걸리는 블록도 캘게요 (계단 못 만드는 이유: ${stairWhyNot(c)})`)
      if (item && wallBeside) return setTimeout(escapeStep, 100) // the pillar may work now
      s = stairStep(c, e.toward, 40)
    } else if (!s) s = stairStep(c, e.toward, 40)
    if (!s) { // 5. no way up from this column (e.g. sand/gravel over our head): tunnel sideways a block and try from there
      const side = sideStep(c, e)
      if (side?.dig) return bot.digBlock(side.dig, after(dug, FALLING.test(bot.blockInfo(side.dig.x, side.dig.y + 1, side.dig.z)?.name || '') ? 1500 : 300))
      if (side?.go) {
        e.sideSeen.add(`${side.go.x},${side.go.z}`)
        if (side.down) bot.log('move', `탈출: 사방이 비어서 옆으로 내려가서 다시 해 볼게요 (${side.go.x}, ${side.go.y}, ${side.go.z})`)
        return escapeMove(side.go)
      }
    }
    // 6. nothing beside us to stand on, nothing to dig or build with (on top of a tall column, e.g. our own pillar
    // with the walls dug away): dig down through the block we stand on (we drop a block onto the one below and
    // pick up what we dug), so we get back down to where there are walls again
    if (!s) {
      const under = { x: c.x, y: c.y - 1, z: c.z }
      const floor2 = bot.blockInfo(c.x, c.y - 2, c.z)
      const alone = DIRS4.every(([dx, dz]) => !bot.blockInfo(c.x + dx, c.y - 1, c.z + dz)?.solid) // a column on its own, not a pit floor
      if (alone && (e.downs || 0) < 40 && floor2?.solid && !/water|lava/.test(floor2.name) && digVerdict(under.x, under.y, under.z, 40, true) === true) {
        e.downs = (e.downs || 0) + 1; e.descending = true
        bot.log('move', `탈출: 디딜 곳이 없어서 발밑을 파고 한 칸 내려가요 (${under.x}, ${under.y}, ${under.z})`)
        return bot.digBlock(under, after(() => { dug(); bot.state.me.pos = { ...bot.state.me.pos, y: under.y + bot.EYE_HEIGHT } }, 800)) // we drop onto the block below
      }
    }
    // sand/gravel above it will drop into the hole: give it time to land before we look again
    if (s?.dig) return bot.digBlock(s.dig, after(dug, FALLING.test(bot.blockInfo(s.dig.x, s.dig.y + 1, s.dig.z)?.name || '') ? 1500 : 300))
    if (s?.up) return escapeMove(s.up)
    bot.log('move', `탈출 계단을 못 만드는 이유 (${c.x},${c.y},${c.z}): ${stairWhyNot(c, e.hard ? 40 : 10)}`)
    endEscape('캘 수 있는 블록도, 쌓을 블록도 없어요')
  }
  // the block next to our column that we're actually standing on (our 0.6-wide body can rest on its edge)
  function supportCell () {
    const f = bot.toFeet(bot.state.me.pos); const y = Math.floor(f.y + 0.05)
    const out = []
    for (const x of new Set([Math.floor(f.x - 0.3), Math.floor(f.x + 0.3)])) {
      for (const z of new Set([Math.floor(f.z - 0.3), Math.floor(f.z + 0.3)])) {
        if (bot.blockInfo(x, y - 1, z)?.solid && bot.blockInfo(x, y, z)?.air && bot.blockInfo(x, y + 1, z)?.air) out.push({ x, z, d: bot.dist2d(f, { x: x + 0.5, z: z + 0.5 }) })
      }
    }
    return out.sort((a, b) => a.d - b.d)[0] || null
  }
  // move ourselves exactly onto the middle of cell `to` (feet at to.y), jumping up a step if it's higher.
  // (walking with goto would stop as soon as we're within a block of it — often still at the bottom of the step)
  function escapeMove (to) {
    const e = bot.state.escape
    e.moves = (e.moves || 0) + 1
    e.move = { to, since: Date.now(), vy: null }
    bot.log('move', `탈출: (${to.x}, ${to.y}, ${to.z}) 로 올라서요`)
  }
  // returns true when we're walking forward this tick (the caller sends the forward input: the server moves us
  // by our inputs, the position we send alone isn't enough)
  function escapeMoveTick (e, inputs) {
    const mv = e.move; const me = bot.state.me
    const c = { x: mv.to.x + 0.5, z: mv.to.z + 0.5 }
    let feetY = me.pos.y - bot.EYE_HEIGHT
    if (mv.y0 == null) mv.y0 = feetY
    if (mv.to.y > feetY + 0.05 && mv.vy == null) { mv.vy = 0.42; inputs.push('start_jumping') }
    if (mv.vy != null) { // our jump arc, capped at the step's top; back down where we started if we didn't make it
      inputs.push('jump_down', 'jumping', 'want_up')
      me.pos.y = Math.min(mv.to.y + bot.EYE_HEIGHT, me.pos.y + mv.vy); mv.vy = (mv.vy - 0.08) * 0.98
      feetY = me.pos.y - bot.EYE_HEIGHT
      if (feetY >= mv.to.y - 0.001) mv.vy = null
      else if (mv.vy < 0 && feetY <= mv.y0) { me.pos.y = mv.y0 + bot.EYE_HEIGHT; feetY = mv.y0; mv.vy = null }
    }
    const d = bot.dist2d(me.pos, c)
    me.yaw = bot.yawTo(me.pos, c); me.pitch = 0; bot.state.faceUntil = Date.now() + 1000
    let walking = false
    if (d > 0.08) { // push toward it the whole time (the server stops us at the step's face until we're up)
      walking = true
      if (feetY >= mv.to.y - 0.4) {
        const step = Math.min(0.2, d)
        me.pos = { x: me.pos.x + (c.x - me.pos.x) / d * step, y: me.pos.y, z: me.pos.z + (c.z - me.pos.z) / d * step }
      }
    }
    if (mv.to.y < feetY - 0.001 && bot.dist2d(me.pos, c) < 0.5) { // stepping down: fall once we're over the cell
      me.pos.y = Math.max(mv.to.y, feetY - 0.5) + bot.EYE_HEIGHT; feetY = me.pos.y - bot.EYE_HEIGHT
    }
    if (bot.dist2d(me.pos, c) <= 0.08 && Math.abs(feetY - mv.to.y) < 0.01) {
      e.move = null
      setTimeout(escapeStep, 400) // the server corrects us within that time if it didn't go through
    } else if (Date.now() - mv.since > 4000) {
      e.move = null; e.fails++; e.lastWhy = `(${mv.to.x}, ${mv.to.y}, ${mv.to.z}) 로 못 올라갔어요`
      bot.log('move', `탈출: ${e.lastWhy}`)
      setTimeout(escapeStep, 1000)
    }
    return walking
  }
  // a walk can't go on: if we're shut in a pit, get out first, then carry on with the same walk
  function escapeThenResume () {
    const g = bot.gotoTarget
    if (!g || bot.state.escape || (g.escapes || 0) >= 2 || !bot.state.me.pos || bot.data.settings.move.escape === false) return false
    // the road digs its own stairs, also while it's paused (live: the pit escape pillared three bots up to the nether
    // roof, and later, with the road paused for a moment, dug one from y15 up to y51)
    if (bot.state.road || (bot.data.road && bot.data.road.worldKey === bot.shared.worldKey && !bot.data.road.finishedAt)) return false
    const ef = bot.state.escapeFailed
    if (ef && Date.now() - ef.at < 10 * 60000 && bot.dist3d(ef.pos, bot.toFeet(bot.state.me.pos)) < 3) return false
    if (!trappedHere()) return false
    g.escapes = (g.escapes || 0) + 1
    bot.gotoTarget = null; bot.state.nav = null; bot.state.stuckWatch = null
    startEscape({ walk: g, toward: { x: g.x, z: g.z } })
    return true
  }
  if (process.env.BOT_TEST) global.__botBlocks.trappedHere = trappedHere

  return { DIRS4, NATURAL, escapeMoveTick, escapeThenResume, trappedHere }
}
