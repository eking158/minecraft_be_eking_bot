// sleep: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Pathfinder } = require('../pathfinder')
const { Job } = require('../brain')

module.exports = function install (bot) {
  // ---- sleeping ----
  // !sleep: find the nearest bed, walk within reach, then "right-click" it (an item_use click_block transaction on the
  // bed). The server answers with the 'sleeping' flag (success) or a tile.bed.* message (why not).
  const BED_MESSAGES = {
    'tile.bed.noSleep': '밤이나 뇌우가 칠 때만 잘 수 있어요',
    'tile.bed.notSafe': '근처에 몬스터가 있어서 잘 수 없어요',
    'tile.bed.tooFar': '침대가 너무 멀어요',
    'tile.bed.occupied': '이 침대는 다른 사람이 쓰고 있어요',
    'tile.bed.obstructed': '침대 위가 막혀 있어요',
    'tile.bed.notValid': '이 침대는 쓸 수 없어요',
    'tile.bed.respawnSet': '리스폰 위치를 이 침대로 정했어요'
  }
  bot.state.sleeping = false
  bot.state.sleepTask = null
  const BED_REACH = 1.6 // horizontal distance (feet to bed centre) before we use it; the server says "too far" beyond ~3

  function bedCenter (b) { return { x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 } }

  function clickBlock (b, face = 1, clickPos = { x: 0.5, y: 0.5625, z: 0.5 }) {
    const slot = bot.state.selectedSlot ?? 0
    const held = bot.state.inventory[slot]?.raw || { network_id: 0 }
    bot.client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use',
        actions: [],
        transaction_data: {
          action_type: 'click_block',
          trigger_type: 'player_input',
          block_position: { x: b.x, y: b.y, z: b.z },
          face, // 0 down, 1 up, 2 north(-z), 3 south(+z), 4 west(-x), 5 east(+x)
          hotbar_slot: slot,
          hand: 'main_hand',
          held_item: held,
          player_pos: bot.state.me.pos,
          click_pos: clickPos, // where on the block, relative to its corner
          block_runtime_id: bot.state.world.runtimeIdAt(b.x, b.y, b.z) ?? 0,
          client_prediction: 'success',
          client_cooldown_state: 'off'
        }
      }
    })
  }

  // No x-ray: we only go for things next to ground we can actually walk to from here (not a lake inside the rock, a bed
  // behind a wall). The walkable cells around us (worked out when asked: it's only for one-off choices).
  function walkableArea (maxNodes = 8000) {
    bot.state.pf = bot.state.pf || Object.assign(new Pathfinder(bot.state.world), { breakLeaves: true })
    const r = bot.state.pf.reach(bot.toFeet(bot.state.me.pos), maxNodes, { full: true })
    return new Set((r?.nodes || []).map(n => `${n.x},${n.y},${n.z}`))
  }
  // block b touches a walkable cell (beside it or in it, at its level or one up/down): we could walk up to it
  function nextToWalkable (b, set) {
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [-1, 0, 1]) if (set.has(`${b.x + dx},${b.y + dy},${b.z + dz}`)) return true
    }
    return false
  }

  // going to bed as a Brain job (docs/statemachine-plan.md, step 5): put our own bed down first when there's none
  // around (bedTick: place → placing, or break → pickup → move → place when monsters keep us awake), then walk to
  // the bed and use it (checkSleep). state.bedTask / state.sleepTask stay the job's data and hand over to each other
  // inside it; the job ends once we're asleep, or failed when they gave up (their last reply says why).
  class SleepJob extends Job {
    constructor () {
      super('잠자기')
      this.order = 7
      this.last = ''
    }

    tick () {
      if (bot.state.sleeping) return 'done'
      if (!bot.state.sleepTask && !bot.state.bedTask) return { result: 'failed', why: this.last || '그만둠' }
      if (bot.state.dead) return 'running'
      if (bot.state.sleepTask) checkSleep() // (every tick)
      if (bot.state.bedTask && this.brain.tickNo % 5 === 2) bedTick() // (the old bedTick's cadence)
      return 'running'
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || (!bot.state.sleepTask && !bot.state.bedTask)) return
      bot.log('info', bot.state.bedTask ? '침대 놓기 중지' : '침대로 가기 중지')
      bot.state.sleepTask = null; bot.state.bedTask = null
    }

    status () { return bot.state.bedTask ? '침대 놓는/옮기는 중' : '자러 침대로 가는 중' }
  }

  function startSleep (radius, reply0) {
    if (bot.state.sleeping) { reply0('이미 자고 있어요'); return }
    if (!bot.state.me.pos) { reply0('아직 위치를 몰라요'); return }
    bot.cancelTasks() // a new order: whatever else was going on stops (walking to the bed used to do this)
    const job = new SleepJob()
    const reply = msg => { job.last = msg; reply0(msg) }
    bot.brain.start(job)
    const area = walkableArea()
    const beds = bot.state.world.find(bot.state.world.matchNames('bed').filter(n => n === 'bed' || n.endsWith('_bed')), bot.toFeet(bot.state.me.pos), radius).filter(b => nextToWalkable(b, area) && bot.canSeeBlock(b))
    if (!beds.length) {
      if (bedItemSlot() >= 0) { startBedPlace(reply); return } // no bed around: put down our own
      reply(`주변 ${radius}블록 안에 보이고 걸어갈 수 있는 침대가 없어요 (침대를 주면 직접 놓고 잘게요)`); bot.brain.end(job, 'failed', '침대 없음'); return
    }
    useBed(beds[0], reply)
  }
  function useBed (bed, reply, extra = {}) {
    // a bed we put down earlier counts as ours (we may pick it up again)
    if (!extra.placed) {
      const mine = (bot.data.ownBeds || []).find(o => o.cells.some(c => c.x === bed.x && c.y === bed.y && c.z === bed.z))
      if (mine) extra = { ...extra, placed: mine }
    }
    bot.followTarget = ''
    bot.state.sleepTask = { bed, reply, startedAt: Date.now(), clickedAt: 0, ...extra }
    const d = bot.dist2d(bedCenter(bed), bot.state.me.pos)
    if (d > BED_REACH) {
      bot.startGoto({ x: bed.x + 0.5, z: bed.z + 0.5 }, { silent: true, task: true }) // (task: part of the sleep job, doesn't cancel it)
      reply(`침대(${bed.x}, ${bed.y}, ${bed.z})까지 ${d.toFixed(0)}블록, 가서 잘게요`)
    }
    bot.log('info', `잠자기: 침대 (${bed.x}, ${bed.y}, ${bed.z}), ${d.toFixed(1)}블록`)
  }

  function wake (reply) {
    bot.state.sleepTask = null
    if (!bot.state.sleeping) { reply?.('자고 있지 않아요'); return }
    const zero = { x: 0, y: 0, z: 0 }
    bot.client.queue('player_action', { runtime_entity_id: BigInt(bot.state.me.runtimeId), action: 'stop_sleeping', position: zero, result_position: zero, face: 0 })
    reply?.('일어날게요')
  }

  function onSleepingFlag (on) {
    if (on === bot.state.sleeping) return
    bot.state.sleeping = on
    if (on) {
      const t = bot.state.sleepTask
      bot.state.sleepTask = null; bot.state.bedTask = null
      const job = bot.brain.stack.find(j => j instanceof SleepJob)
      if (job) bot.brain.end(job, 'done')
      bot.gotoTarget = null
      bot.log('info', '침대에서 잠들었어요')
      if (t) t.reply('잘 자요... (일어나려면 ' + bot.PREFIX + 'wake)') // only when we went to bed ourselves
    } else {
      bot.log('info', '잠에서 깼어요')
    }
  }

  function onBedMessage (key) {
    const t = bot.state.sleepTask
    const msg = BED_MESSAGES[key] || key
    bot.log('info', `침대: ${msg}`)
    if (key === 'tile.bed.respawnSet') return // also sent on success; not a failure
    if (!t) return
    // monsters about: pick up our own bed, move away from them and put it down there (a while, then give up)
    if (key === 'tile.bed.notSafe' && (t.placed || bedItemSlot() >= 0) && (t.moves || 0) < 3) {
      bot.state.sleepTask = null; bot.gotoTarget = null
      bot.notify(`근처에 몬스터가 있어서 못 자요. ${t.placed ? '침대를 챙겨서 ' : ''}다른 곳으로 옮겨서 잘게요`)
      relocateBed(t)
      return
    }
    if (key === 'tile.bed.tooFar' && (t.retries || 0) < 2) { // our position guess was off: walk closer and try again
      t.retries = (t.retries || 0) + 1
      t.clickedAt = 0; t.arrivedAt = 0
      bot.startGoto({ x: t.bed.x + 0.5, z: t.bed.z + 0.5 }, { silent: true, task: true })
      bot.log('info', `침대가 멀다고 해서 더 가까이 가요 (${t.retries}번째)`)
      return
    }
    bot.state.sleepTask = null; bot.gotoTarget = null; t.reply(`못 자요: ${msg}`)
  }

  // ---- our own bed: put it down when there's none around, take it along when monsters keep us awake ----
  const isBedItem = name => /(^|_)bed$/.test(name || '')
  const bedItemSlot = () => bot.state.inventory.findIndex(it => it && isBedItem(it.name))
  bot.state.bedTask = null // { phase: 'place' | 'break' | 'pickup' | 'move', reply, moves, ... }
  // a spot for a bed next to us: foot cell A (beside us) and head cell B one further the same way; both open (2
  // high) on full solid ground. Returns { foot, head, dir: [dx, dz], yaw } or null
  // blocks a bed can be put over (anything else not solid, like a bush or a flower, makes the server refuse it)
  const BED_REPLACEABLE = /^(air|short_grass|tall_grass|grass|fern|large_fern|snow_layer|dead_bush|seagrass|vine)$/
  function bedSpot (avoid = new Set()) {
    const f = bot.feetCell()
    const open = (x, y, z) => { const b = bot.blockInfo(x, y, z); return b && (b.air || BED_REPLACEABLE.test(b.name)) }
    const out = []
    for (const [dx, dz] of bot.DIRS4) {
      for (const k of [1, 2]) {
        for (const dy of [0, -1, 1]) {
          const foot = { x: f.x + dx * k, y: f.y + dy, z: f.z + dz * k }; const head = { x: foot.x + dx, y: foot.y, z: foot.z + dz }
          if (avoid.has(`${foot.x},${foot.z}`)) continue
          if (![foot, head].every(c => open(c.x, c.y, c.z) && open(c.x, c.y + 1, c.z) && bot.blockInfo(c.x, c.y - 1, c.z)?.solid)) continue
          if (!bot.canSeeBlock({ x: foot.x, y: foot.y - 1, z: foot.z })) continue
          out.push({ foot, head, dir: [dx, dz], yaw: bot.yawTo({ x: 0, z: 0 }, { x: dx, z: dz }), d: k + Math.abs(dy) })
        }
      }
    }
    return out.sort((a, b) => a.d - b.d)[0] || null
  }
  function startBedPlace (reply, prev = {}) {
    const night = bot.isNight(bot.state.time) || bot.state.weather?.thunder
    if (!night) { reply('밤이나 뇌우가 칠 때만 잘 수 있어요 (침대는 안 놓았어요)'); return } // (the job ends next tick)
    bot.followTarget = ''; bot.gotoTarget = null; bot.state.nav = null
    bot.state.bedTask = { phase: 'place', reply, startedAt: Date.now(), tries: 0, moves: prev.moves || 0, avoid: prev.avoid || new Set() }
    bot.log('info', '근처에 침대가 없어서 가진 침대를 놓고 잘게요')
  }
  // every 5 ticks
  function bedTick () {
    const T = bot.state.bedTask
    if (!T || bot.state.dead) return
    const now = Date.now()
    if (now - T.startedAt > 60000) { bot.state.bedTask = null; T.reply('침대를 놓지 못했어요 (시간이 너무 걸려요)'); return }
    if (T.phase === 'place') {
      if (bot.state.dig || bot.state.place) return
      const slot = bedItemSlot()
      if (slot < 0) { bot.state.bedTask = null; T.reply('가진 침대가 없어요'); return }
      if (!bot.holdWeapon({ slot, it: bot.state.inventory[slot] })) return // into the hotbar and in hand first
      const spot = bedSpot(T.avoid)
      if (!spot) {
        if ((T.walks = (T.walks || 0) + 1) > 3) { bot.state.bedTask = null; T.reply('침대를 놓을 평평한 자리(2칸)가 근처에 없어요'); return }
        const ang = Math.random() * Math.PI * 2 // look a few blocks off for flatter ground
        bot.startGoto({ x: bot.state.me.pos.x + Math.cos(ang) * 5, z: bot.state.me.pos.z + Math.sin(ang) * 5 }, { silent: true, task: true, timeoutSec: 10 })
        T.phase = 'walk'; return
      }
      if (now - (T.clickedAt || 0) < 1500) return
      if (T.tries >= 6) { bot.state.bedTask = null; T.reply('침대를 놓지 못했어요 (서버가 받아주지 않았어요)'); return }
      T.tries++; T.clickedAt = now; T.spot = spot
      const ground = { x: spot.foot.x, y: spot.foot.y - 1, z: spot.foot.z }
      bot.state.me.yaw = spot.yaw; bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, { x: ground.x + 0.5, y: ground.y + 1, z: ground.z + 0.5 }); bot.state.faceUntil = now + 1500
      clickBlock(ground, 1, { x: 0.5, y: 1, z: 0.5 })
      bot.log('info', `침대 놓기 시도 ${T.tries}: (${spot.foot.x}, ${spot.foot.y}, ${spot.foot.z}) → (${spot.head.x}, ${spot.head.z}) 쪽`)
      T.phase = 'placing'
      return
    }
    if (T.phase === 'walk') { if (!bot.gotoTarget) T.phase = 'place'; return }
    if (T.phase === 'placing') {
      const sp = T.spot
      const at = [sp.foot, sp.head].find(c => /bed$/.test(bot.blockInfo(c.x, c.y, c.z)?.name || ''))
      if (at) {
        bot.state.bedTask = null
        const pos = { x: at.x, y: at.y, z: at.z }
        bot.log('info', `침대를 놓았어요: (${pos.x}, ${pos.y}, ${pos.z})`)
        const own = { cells: [sp.foot, sp.head] }
        bot.data.ownBeds = [...(bot.data.ownBeds || []), own].slice(-5); bot.saveData() // remembered across restarts
        useBed(pos, T.reply, { placed: own, moves: T.moves, avoid: T.avoid })
        return
      }
      if (now - T.clickedAt > 1500) { // not there: try another spot next time
        T.avoid.add(`${sp.foot.x},${sp.foot.z}`)
        bot.log('info', `침대가 안 놓였어요 (${sp.foot.x}, ${sp.foot.y}, ${sp.foot.z}: ${bot.blockInfo(sp.foot.x, sp.foot.y, sp.foot.z)?.name}), 다른 자리로 해요`)
        T.phase = 'place'
      }
      return
    }
    if (T.phase === 'break') { // dig our bed up (it drops as an item)
      if (bot.state.dig) return
      const cell = T.cells.find(c => /bed$/.test(bot.blockInfo(c.x, c.y, c.z)?.name || ''))
      if (!cell) { T.phase = 'pickup'; T.pickupUntil = now + 6000; return }
      if ((T.digs = (T.digs || 0) + 1) > 4) { bot.state.bedTask = null; T.reply('침대를 못 부쉈어요'); return }
      bot.digBlock(cell, () => {})
      return
    }
    if (T.phase === 'pickup') { // walk onto the dropped bed
      if (bedItemSlot() >= 0 && !bot.state.droppedItems.size) { T.phase = 'move'; return }
      const drop = [...bot.state.droppedItems.values()].find(it => isBedItem(it.name) && bot.dist2d(it.pos, T.cells[0]) < 4)
      if (!drop || now > T.pickupUntil) { if (bedItemSlot() < 0) { bot.state.bedTask = null; T.reply('부순 침대를 못 주웠어요'); return } T.phase = 'move'; return }
      if (!bot.gotoTarget) bot.startGoto({ x: drop.pos.x, z: drop.pos.z }, { silent: true, task: true, timeoutSec: 6 })
      return
    }
    if (T.phase === 'move') { // away from the monsters we can see (or anywhere ~20 blocks off), then put it down again
      if (bot.gotoTarget) return
      if (T.movedAt) { startBedPlace(T.reply, { moves: T.moves, avoid: T.avoid }); return }
      const me = bot.toFeet(bot.state.me.pos)
      const mobs = [...bot.state.mobs.values()].filter(m => bot.HOSTILE_IDS.includes(bot.shortName(m.type)) && bot.dist3d(m.pos, me) < 24 && bot.canSeeMob(m))
      let ang
      if (mobs.length) {
        const c = mobs.reduce((a, m) => ({ x: a.x + m.pos.x / mobs.length, z: a.z + m.pos.z / mobs.length }), { x: 0, z: 0 })
        ang = Math.atan2(me.z - c.z, me.x - c.x)
      } else ang = Math.random() * Math.PI * 2
      const to = { x: me.x + Math.cos(ang) * 20, z: me.z + Math.sin(ang) * 20 }
      bot.log('info', `몬스터를 피해 침대 놓을 곳으로 이동: (${to.x.toFixed(0)}, ${to.z.toFixed(0)})${mobs.length ? `, 보이는 몬스터 ${mobs.length}마리 반대쪽` : ''}`)
      bot.startGoto(to, { silent: true, task: true, timeoutSec: 30 })
      T.movedAt = now
    }
  }
  // the server said monsters are near: take our bed (if it's ours) and move on
  function relocateBed (t) {
    const moves = (t.moves || 0) + 1
    const avoid = t.avoid || new Set()
    if (t.placed) {
      bot.data.ownBeds = (bot.data.ownBeds || []).filter(o => JSON.stringify(o.cells) !== JSON.stringify(t.placed.cells)); bot.saveData()
      for (const c of t.placed.cells) avoid.add(`${c.x},${c.z}`)
      bot.state.bedTask = { phase: 'break', cells: t.placed.cells, reply: t.reply, startedAt: Date.now(), moves, avoid }
    } else bot.state.bedTask = { phase: 'move', reply: t.reply, startedAt: Date.now(), moves, avoid } // someone else's bed: leave it, use ours elsewhere
  }

  // called every tick while a sleep task is pending
  function checkSleep () {
    const t = bot.state.sleepTask
    if (!t) return
    const now = Date.now()
    if (now - t.startedAt > 45000) { bot.state.sleepTask = null; bot.gotoTarget = null; t.reply('침대까지 가지 못했어요 (길이 막혔을 수 있어요)'); return }
    if (t.clickedAt) {
      if (now - t.clickedAt > 3000) { bot.state.sleepTask = null; t.reply('침대를 눌렀는데 반응이 없어요') }
      return
    }
    if (bot.gotoTarget) return // still walking
    const c = bedCenter(t.bed)
    if (bot.dist2d(c, bot.state.me.pos) > BED_REACH) { // not close enough yet (or the walk stopped short): walk again
      if ((t.walks = (t.walks || 0) + 1) > 4) { bot.state.sleepTask = null; t.reply('침대 가까이 가지 못했어요 (길이 막혔을 수 있어요)'); return }
      bot.startGoto({ x: c.x, z: c.z }, { silent: true, task: true })
      return
    }
    // close: face the bed, give server corrections a moment to settle, then use it
    bot.state.me.yaw = bot.yawTo(bot.state.me.pos, c); bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, c)
    if (!t.arrivedAt) { t.arrivedAt = now; return }
    if (now - t.arrivedAt < 600) return
    t.clickedAt = now
    clickBlock(t.bed)
    bot.log('info', `침대 사용 (${t.bed.x}, ${t.bed.y}, ${t.bed.z}), 거리 ${bot.dist2d(c, bot.state.me.pos).toFixed(1)}블록`)
  }

  return { clickBlock, nextToWalkable, onBedMessage, onSleepingFlag, startSleep, wake, walkableArea }
}
