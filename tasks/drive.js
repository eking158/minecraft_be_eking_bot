// Driving the bot by hand from the web page's 3D map (WASD / a joystick, space to jump): POST /api/drive says which way,
// a few times a second, and driveTick (the first row of BODY) walks that way. Whatever the bot was doing waits and goes on
// a moment after the last order. The planned walking (core/movement.js) doesn't fit here — there is no goal — so this one
// moves the body itself: walls, half steps, jumps, falls, water and ladders, from the same block facts (pathfinder.js).
const { Pathfinder } = require('../pathfinder')

module.exports = function install (bot) {
  const HALF = 0.3; const TALL = 1.8; const STEP = 0.5625; const EPS = 0.01
  const FRESH = 700 // ms an order holds without the next one (a lost connection: we stop)
  const HOLD = 3000 // ms our own work waits after the last order
  const SAFE_DROP = 3 // blocks we step down without being told to jump (further hurts)
  const harmful = c => c.bad && !c.water && !c.portal

  const driving = () => !!bot.state.drive && !bot.state.dead && Date.now() - bot.state.drive.at < HOLD

  // one order: { x, z } which way in the world (0, 0: stand still), jump → { ok } or { error }
  function driveOrder ({ x, z, jump } = {}) {
    if (![x, z].every(n => typeof n === 'number' && Number.isFinite(n))) return { error: '방향 x, z 를 숫자로 보내주세요' }
    const s = bot.state
    if (!s.spawned || !s.me.pos || s.dimChange) return { error: '봇이 아직 월드에 들어가는 중이에요' }
    if (s.dead) return { error: '봇이 죽어 있어요' }
    if (s.sleeping) return { error: '봇이 자는 중이에요' }
    if (s.boat?.riding) return { error: '봇이 무언가에 타고 있어서 직접 조종할 수 없어요' }
    const len = Math.hypot(x, z); const k = len > 1 ? 1 / len : 1
    if (!driving()) {
      if (!len && !jump) return { ok: true }
      bot.log('info', `웹에서 직접 조종 시작: ${bot.fmt(bot.toFeet(s.me.pos))}`)
      s.drive = { vy: 0 }; s.stepIn = null; s.hop = null; s.shieldUp = false
    }
    if (len || jump || s.drive.x || s.drive.z) s.drive.at = Date.now()
    s.drive.x = x * k; s.drive.z = z * k
    if (jump) s.drive.jumpAt = Date.now()
    s.stayCooldownUntil = Math.max(s.stayCooldownUntil || 0, Date.now() + 60000) // (!stay: not straight back to its spot)
    return { ok: true }
  }

  // the boxes in the cells round a body with its feet at (x, y, z), from `down` blocks under them: [{ x, y, z, lo, hi, cell }]
  function boxes (x, y, z, down = 1) {
    const out = []; const pf = bot.state.pf
    const e = HALF - EPS
    for (let bx = Math.floor(x - e); bx <= Math.floor(x + e); bx++) {
      for (let bz = Math.floor(z - e); bz <= Math.floor(z + e); bz++) {
        for (let by = Math.floor(y) - down; by <= Math.floor(y + TALL); by++) {
          const cell = pf.cell(bx, by, bz)
          if (!cell) { out.push({ lo: by, hi: by + 1, cell: { unknown: true } }); continue } // (not received yet: a wall)
          if (cell.door || harmful(cell)) { out.push({ x: bx, y: by, z: bz, lo: by, hi: by + 1, cell }); continue }
          if (!cell.collide || cell.water) continue
          for (const b of cell.boxes || [[0, 0, 0, 1, cell.top, 1]]) {
            if (bx + b[0] < x + e && bx + b[3] > x - e && bz + b[2] < z + e && bz + b[5] > z - e) out.push({ x: bx, y: by, z: bz, lo: by + b[1], hi: by + b[4], cell })
          }
        }
      }
    }
    return out
  }
  const inside = (list, y) => list.filter(b => b.lo < y + TALL - EPS && b.hi > y + EPS)
  // what is under the feet: { y, bad } of the highest thing no higher than them, or null within `down` blocks
  function under (x, y, z, down) {
    let best = null
    for (const b of boxes(x, y, z, down)) {
      if (b.hi > y + EPS || b.cell.door || b.cell.unknown) continue
      const bad = harmful(b.cell)
      if (!best || b.hi > best.y || (b.hi === best.y && !bad)) best = { y: b.hi, bad }
    }
    return best
  }

  // one tick: walk the way we're told (inputs and out as for the other BODY rows)
  function driveTick (inputs, out) {
    bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true }) // (none yet right after joining)
    const D = bot.state.drive; const me = bot.state.me; const now = Date.now()
    bot.state.faceUntil = now + 1000
    if (bot.gotoTarget) bot.state.gotoStartedAt += 50 // (its time limit waits too)
    const going = now - D.at < FRESH && (D.x || D.z)
    if (!bot.state.pf.cell(Math.floor(me.pos.x), Math.floor(me.pos.y), Math.floor(me.pos.z))) return // (the ground here hasn't arrived)
    let { x, z } = me.pos; let y = me.pos.y - bot.EYE_HEIGHT
    const wet = !!bot.state.pf.isWater(Math.floor(x), Math.floor(y + 0.05), Math.floor(z))
    const cell = bot.state.pf.cell(Math.floor(x), Math.floor(y + 0.05), Math.floor(z))
    const floor = under(x, y, z, 4)
    const onGround = !!floor && y - floor.y < 0.02 && D.vy <= 0
    const jump = now - (D.jumpAt || 0) < 500

    let bumped = false
    if (going) {
      me.yaw = -Math.atan2(D.x, D.z) * 180 / Math.PI; me.pitch = 0
      out.forward = true
      const speed = (wet ? 0.1 : bot.state.eat || bot.state.sneaking ? 0.065 : 0.215) * Math.hypot(D.x, D.z)
      const len = Math.hypot(D.x, D.z)
      const stuckIn = new Set(inside(boxes(x, y, z), y).map(b => `${b.x},${b.y},${b.z}`)) // (the server has us in a block's edge: out of it is fine)
      const slide = (nx, nz) => { // one axis at a time, so we slide along walls
        const list = boxes(nx, y, nz); const hit = inside(list, y).filter(b => b.cell.unknown || !stuckIn.has(`${b.x},${b.y},${b.z}`))
        let ny = y
        if (hit.length) {
          const door = hit.find(b => b.cell.door)
          if (door) bot.handleDoor(bot.state.pf.doorIn(door.x, y, door.z) || door)
          ny = Math.max(...hit.map(b => b.hi))
          if (!(onGround || wet) || ny > y + STEP || hit.some(b => b.cell.door || b.cell.unknown || harmful(b.cell)) || inside(boxes(nx, ny, nz), ny).length) { bumped = true; return }
        }
        if (onGround && !jump && !wet) { // over an edge: not into lava or fire, and not down further than doesn't hurt (jump to go anyway)
          const f = under(nx, ny, nz, SAFE_DROP + 1)
          const water = [1, 2, 3].some(d => bot.state.pf.isWater(Math.floor(nx), Math.floor(ny + EPS) - d, Math.floor(nz)))
          if (f ? f.bad || (ny - f.y > SAFE_DROP + EPS && !water) : !water) return
        }
        x = nx; z = nz; y = ny
      }
      slide(x + D.x / len * speed, z); slide(x, z + D.z / len * speed)
    }

    if (wet) { // (the tick itself keeps us at the surface; against a bank: up and out, as the planned swimming does)
      D.vy = 0
      if (bumped) { inputs.push('horizontal_collision', 'auto_jumping_in_water', 'jump_down', 'jumping', 'want_up'); if (!inside(boxes(x, y + 0.1, z), y + 0.1).length) y += 0.1 }
    } else if (cell?.climb) { // on a ladder: up while pushing against it or jumping, else slowly down
      D.vy = 0
      if (bumped || jump) { inputs.push('jump_down', 'jumping', 'want_up'); if (!inside(boxes(x, y + 0.2, z), y + 0.2).length) y += 0.2 } else y = Math.max(y - 0.15, floor?.y ?? -Infinity)
    } else {
      const f = under(x, y, z, 4)
      if (f && y - f.y < 0.02 && D.vy <= 0) {
        y = f.y; D.vy = 0
        if (jump) { D.vy = 0.42; D.jumpAt = 0; inputs.push('start_jumping') }
      }
      if (D.vy > 0 || !f || y > f.y) {
        if (D.vy > 0) inputs.push('jump_down', 'jumping', 'want_up')
        let ny = y + D.vy
        if (D.vy > 0 && inside(boxes(x, ny, z), ny).some(b => b.lo >= y + TALL - 0.05)) { ny = y; D.vy = 0 } // (the ceiling)
        if (f && !f.bad && D.vy <= 0 && ny <= f.y) { ny = f.y; D.vy = 0 } else D.vy = (D.vy - 0.08) * 0.98
        y = ny
      }
    }
    me.pos = { x, y: y + bot.EYE_HEIGHT, z }
  }

  return { driveOrder, driveTick, driving }
}
