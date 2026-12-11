// boat: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job } = require('../brain')

module.exports = function install (bot) {
  // ---- boats ----
  // !boat ride: board a boat next to us, or put one from the hotbar on nearby water and board it.
  // !boat go x z: paddle straight there over water (stops at the shore). !boat leave: get out. !boat take: break it
  // (it drops as an item and we pick it up). Boats are steered by the rider in Bedrock: every tick we send our
  // inputs and where we think the boat is; everything is logged ('boat') so we can see what the server accepts.
  bot.state.boat = null // { phase, boatId, reply, ... }
  const isBoatType = t => /(boat|raft)$/.test(String(t || '')) // minecraft:boat, minecraft:chest_boat (wood type is in its data)
  const isBoatItem = name => /(_boat|_raft|^boat)$/.test(String(name || ''))
  const BOAT_SPEED = 0.25 // blocks per tick we predict while paddling (a real boat on water tops out ~0.4)
  function nearestBoat (r = 5) {
    let best = null
    for (const [id, m] of bot.state.mobs) {
      if (!isBoatType(m.type)) continue
      const d = bot.dist3d(m.pos, bot.toFeet(bot.state.me.pos))
      if (d <= r && (!best || d < best.d)) best = { id, m, d }
    }
    return best
  }
  function waterSpotNear () { return waterSpots()[0] || null }
  // open water cells (air right above) around us, best first: not right under our feet, close, at about our level
  function waterSpots (max = 4) {
    const f = bot.toFeet(bot.state.me.pos); const all = []
    const w = bot.state.world; const reg = w.registry
    const isWater = (x, y, z) => /water/.test(reg.blocksByStateId[w.stateIdAt(x, y, z)]?.name || '')
    for (let dx = -12; dx <= 12; dx++) {
      for (let dz = -12; dz <= 12; dz++) {
        for (let dy = -3; dy <= 1; dy++) {
          const x = Math.floor(f.x) + dx; const y = Math.floor(f.y) + dy; const z = Math.floor(f.z) + dz
          // open water only: air right above (water under grass / ice / a floor can't be reached)
          if (!isWater(x, y, z) || !/air/.test(reg.blocksByStateId[w.stateIdAt(x, y + 1, z)]?.name || '')) continue
          const d = Math.hypot(x + 0.5 - f.x, y + 1 - (f.y + bot.EYE_HEIGHT), z + 0.5 - f.z)
          const flat = Math.hypot(x + 0.5 - f.x, z + 0.5 - f.z)
          if (d > 13 || flat < 1.5) continue // not straight down: the boat would land on us
          all.push({ x, y, z, d: d + Math.max(0, f.y - (y + 1) - 1) * 2 }) // a long way down counts extra
        }
      }
    }
    return all.sort((a, b) => a.d - b.d).slice(0, max)
  }
  const isOpenWater = (x, y, z) => {
    const reg = bot.state.world.registry
    return /water/.test(reg.blocksByStateId[bot.state.world.stateIdAt(x, y, z)]?.name || '') && /air/.test(reg.blocksByStateId[bot.state.world.stateIdAt(x, y + 1, z)]?.name || '')
  }
  // things the bot can ride besides boats: !ride <이름>. [entity types, Korean name, needs a saddle?]
  const RIDEABLES = [
    [['minecart'], '마인카트'], [['horse'], '말'], [['donkey'], '당나귀'], [['mule'], '노새'], [['pig'], '돼지', true],
    [['strider'], '스트라이더', true], [['camel'], '낙타'], [['llama', 'trader_llama'], '라마'], [['skeleton_horse'], '해골 말'],
    [['zombie_horse'], '좀비 말'], [['happy_ghast'], '행복한 가스트']
  ]
  const RIDE_ALIAS = { 카트: 'minecart', 광산수레: 'minecart', 마인카트: 'minecart', 해골말: 'skeleton_horse', 좀비말: 'zombie_horse', 가스트: 'happy_ghast' }
  // "말" / "horse" / "마인카트" → that RIDEABLES entry, or 'boat', or null
  function resolveRide (text) {
    const t = String(text || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '')
    if (!t || ['boat', '보트', '배'].includes(t)) return 'boat'
    const id = RIDE_ALIAS[t] || t
    return RIDEABLES.find(([ids, ko]) => ids.includes(id) || ko.replace(/\s+/g, '') === t) || null
  }
  const rideLabel = b => (b?.label || '보트')
  // !ride <이름>: walk up to the nearest one of those we can see (24 blocks) and get on (boats: !boat ride)
  function startRide (what, reply) {
    const r = resolveRide(what)
    if (r === 'boat') return startBoatRide(reply)
    if (!r) { reply(`'${what}'은(는) 탈 수 없어요. 탈 수 있는 것: 보트, ${RIDEABLES.map(x => x[1]).join(', ')}`); return }
    const [ids, ko, needSaddle] = r
    if (bot.state.boat?.riding) { reply(`이미 ${rideLabel(bot.state.boat)}에 타 있어요 (${bot.PREFIX}ride leave 로 내려요)`); return }
    const feet = bot.toFeet(bot.state.me.pos)
    let best = null
    for (const [id, m] of bot.state.mobs) {
      if (!ids.includes(bot.shortName(m.type))) continue
      const d = bot.dist3d(m.pos, feet)
      if (d > 24 || !bot.canSeeMob(m) || (needSaddle && !m.saddled)) continue
      if (!best || d < best.d) best = { id, m, d }
    }
    if (!best) {
      const any = [...bot.state.mobs.values()].some(m => ids.includes(bot.shortName(m.type)) && bot.dist3d(m.pos, feet) <= 24)
      reply(any && needSaddle ? `근처 ${ko}에 안장이 없어요. 안장을 얹어 주세요` : `근처(24블록 안)에 보이는 ${bot.withI(ko)} 없어요`)
      return
    }
    bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks(); bot.state.nav = null
    bot.state.boat = { phase: 'mount', boatId: best.id, kind: bot.shortName(best.m.type), label: ko, reply, since: Date.now(), tries: 0 }
    bot.brain.start(new BoardJob(bot.state.boat))
    reply(`${best.d.toFixed(0)}블록 떨어진 ${ko}에 탈게요${/horse|donkey|mule|camel|llama/.test(bot.shortName(best.m.type)) && !best.m.tamed ? ' (길들이지 않았으면 떨어뜨릴 수 있어요)' : ''}`)
  }
  // ---- steering what we ride (not boats: those have their own code) ----
  // A saddled (and tamed) horse, donkey, mule, camel, skeleton/zombie horse; a saddled pig with a carrot on a stick
  // in the hotbar; a saddled strider with a warped fungus on a stick. Asked to go somewhere (!goto, !go, !follow,
  // a route...) while riding one, we ride there instead of getting off: along the bot's own path, the way the
  // boat works on this server (live test: inputs plus our own positions): we send forward + look direction, and
  // move the animal ourselves (our guess, corrected by the server's positions of it).
  const MOUNT_SPEED = { horse: 0.3, donkey: 0.22, mule: 0.22, camel: 0.2, skeleton_horse: 0.3, zombie_horse: 0.25, pig: 0.12, strider: 0.1 }
  const STICK = { pig: 'carrot_on_a_stick', strider: 'warped_fungus_on_a_stick' }
  // can we steer what we're on? null = yes, else why not
  function cantSteer (b) {
    const v = bot.state.mobs.get(b.boatId)
    if (!v || !MOUNT_SPEED[b.kind]) return `${rideLabel(b)}은(는) 조종할 수 없어요`
    if (/horse|donkey|mule|camel/.test(b.kind) && b.kind !== 'zombie_horse' && !v.saddled) return `${rideLabel(b)}에 안장이 없어요`
    if (/^(horse|donkey|mule|skeleton_horse)$/.test(b.kind) && v.tamed === false) return `길들이지 않은 ${rideLabel(b)}이에요`
    if (STICK[b.kind] && bot.state.inventory.slice(0, 9).findIndex(it => it?.name === STICK[b.kind]) < 0) return `${bot.withI(bot.itemLabel(STICK[b.kind]))} 단축바에 없어요`
    return null
  }
  function mountTick () {
    const b = bot.state.boat; const me = bot.state.me; const now = Date.now()
    const v = bot.state.mobs.get(b.boatId)
    if (!v) return rideTick()
    if (STICK[b.kind]) bot.selectSlot(bot.state.inventory.slice(0, 9).findIndex(it => it?.name === STICK[b.kind])) // hold the stick
    // where the animal is: our guess, pulled back to the server's word when they drift apart
    if (!b.pred || bot.dist3d(b.pred, v.pos) > 2.5) b.pred = { ...v.pos }
    const follow = !bot.gotoTarget && bot.followTarget ? bot.findPlayer(bot.followTarget) : null
    const goal = bot.gotoTarget ? { x: bot.gotoTarget.x, y: bot.gotoTarget.y ?? undefined, z: bot.gotoTarget.z } : follow ? { x: follow.pos.x, y: follow.pos.y - bot.EYE_HEIGHT, z: follow.pos.z } : null
    const stopAt = bot.gotoTarget ? 1.5 : (bot.config.followDistance || 3)
    let move = { x: 0, z: 0 }; const inputs = ['client_predicted_vehicle']
    if (goal && bot.dist2d(b.pred, goal) > stopAt) {
      // plan from where the animal stands (the pathfinder doesn't know it's wider; good enough in the open)
      const proxy = { pos: { x: b.pred.x, y: b.pred.y + bot.EYE_HEIGHT, z: b.pred.z } }
      const nav = bot.navigate({ x: goal.x, y: goal.y, z: goal.z, yTolerance: bot.gotoTarget ? (bot.gotoTarget.yTol ?? 1) : 1.6 }, bot.gotoTarget ? 1 : stopAt - 1, proxy)
      const aim = nav?.point || (!nav ? { x: goal.x, z: goal.z } : null)
      if (nav?.blocked) { b.stuckWhy = '길이 없어요' } else if (aim) {
        me.yaw = bot.yawTo(b.pred, aim); me.pitch = 0
        move = { x: 0, z: 1 }; inputs.push('up')
        const step = Math.min(MOUNT_SPEED[b.kind] || 0.2, bot.dist2d(b.pred, aim))
        const rad = -me.yaw * Math.PI / 180
        b.pred = { x: b.pred.x + Math.sin(rad) * step, y: b.pred.y, z: b.pred.z + Math.cos(rad) * step }
        if (aim.y !== undefined) { // follow the ground: up a step with a jump, down as it drops
          const want = aim.y - bot.EYE_HEIGHT
          if (want > b.pred.y + 0.5 && bot.dist2d(b.pred, aim) < 1.5) { inputs.push('jump_down', 'jumping', 'want_up'); b.pred.y = Math.min(want, b.pred.y + 0.5) } else if (want < b.pred.y - 0.05) b.pred.y = Math.max(want, b.pred.y - 0.5)
        }
      }
      // progress check: no closer for 6s → get off and walk the rest
      const d = bot.dist2d(v.pos, goal)
      if (b.bestD == null || d < b.bestD - 0.5) { b.bestD = d; b.closerAt = now }
      if (now - (b.closerAt || now) > 6000 || b.stuckWhy) {
        bot.log('boat', `${rideLabel(b)}로는 더 못 가요 (${b.stuckWhy || '6초 동안 가까워지지 않음'}): 내려서 걸어가요`)
        b.leaving = true; b.stuckWhy = null
        leaveBoat(msg => bot.log('boat', msg))
        return
      }
      if (now - (b.diagAt || 0) > 3000) { b.diagAt = now; bot.log('boat', `${rideLabel(b)} 타고 가는 중: 서버 위치 ${bot.fmt(v.pos)} / 예측 ${bot.fmt(b.pred)}, 목표까지 ${d.toFixed(1)}블록`) }
    } else if (goal && bot.gotoTarget) { // there
      if (!bot.gotoTarget.silent) bot.say(`${rideLabel(b)} 타고 도착했어요: ${bot.fmt(v.pos)}`)
      bot.log('info', `${rideLabel(b)} 타고 좌표 도착: ${bot.fmt(v.pos)}`)
      b.bestD = null; bot.endGoto('arrived')
    } else { b.bestD = null; b.pred = { ...v.pos } }
    me.pos = { x: b.pred.x, y: b.pred.y + 1 + bot.EYE_HEIGHT, z: b.pred.z }
    bot.client.queue('player_auth_input', {
      pitch: me.pitch, yaw: me.yaw, position: me.pos, move_vector: move, head_yaw: me.yaw, input_data: inputs,
      input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: me.pitch, z: me.yaw },
      tick: bot.state.tick, delta: { x: 0, y: 0, z: 0 }, transaction: undefined, item_stack_request: undefined, block_action: undefined,
      vehicle_rotation: { x: 0, z: me.yaw }, predicted_vehicle: BigInt(b.boatUid || 0),
      analogue_move_vector: move, camera_orientation: { x: 0, y: 0, z: 1 }, raw_move_vector: move
    })
    if (move.z) {
      const rot = (Math.round((((me.yaw % 360) + 360) % 360) / 1.40625) % 256) * 1.40625
      bot.client.queue('move_entity', { runtime_entity_id: BigInt(b.boatId), flags: 1, position: b.pred, rotation: { yaw: rot, pitch: 0, head_yaw: rot } })
    }
  }
  // riding something that isn't a boat: we're a passenger (no steering); keep telling the server where we sit
  function rideTick () {
    const b = bot.state.boat; const me = bot.state.me
    const v = bot.state.mobs.get(b.boatId)
    if (v) me.pos = { x: v.pos.x, y: v.pos.y + 1 + bot.EYE_HEIGHT, z: v.pos.z } // roughly where we sit (the server places us)
    bot.client.queue('player_auth_input', {
      pitch: me.pitch, yaw: me.yaw, position: me.pos, move_vector: { x: 0, z: 0 }, head_yaw: me.yaw, input_data: [],
      input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: me.pitch, z: me.yaw },
      tick: bot.state.tick, delta: { x: 0, y: 0, z: 0 }, transaction: undefined, item_stack_request: undefined, block_action: undefined,
      vehicle_rotation: { x: 0, z: v?.yaw ?? me.yaw }, predicted_vehicle: BigInt(b.boatUid || 0),
      analogue_move_vector: { x: 0, z: 0 }, camera_orientation: { x: 0, y: 0, z: 1 }, raw_move_vector: { x: 0, z: 0 }
    })
  }
  function boatReply (msg) { bot.log('boat', msg); bot.state.boat?.reply?.(msg) }
  function boatFail (msg) { if (!tripFailed(msg)) { boatReply(msg); bot.state.boat = null } }
  function startBoatRide (reply) {
    if (bot.state.boat?.riding) { reply('이미 보트에 타 있어요'); return }
    bot.gotoTarget = null; bot.followTarget = ''; bot.cancelTasks(); bot.state.nav = null
    const near = nearestBoat(4)
    if (near) { bot.state.boat = { phase: 'mount', boatId: near.id, reply, since: Date.now(), tries: 0 }; bot.brain.start(new BoardJob(bot.state.boat)); reply('옆에 있는 보트에 탈게요'); return }
    const slot = bot.state.inventory.slice(0, 9).findIndex(it => it && isBoatItem(it.name))
    if (slot < 0) { reply(bot.state.inventory.some(it => it && isBoatItem(it.name)) ? '보트가 가방에만 있어요. 단축바(1~9칸)로 옮겨 주세요' : '근처에 보트가 없고, 가진 보트도 없어요'); return }
    const spots = waterSpots()
    const spot = spots[0]
    if (!spot) { reply('보트를 놓을 물이 가까이(12칸 안) 없어요. 물가로 데려가 주세요'); return }
    bot.state.boat = { phase: 'place', slot, spot, spots, reply, since: Date.now(), tries: 0, method: null, at: 0 }
    bot.brain.start(new BoardJob(bot.state.boat))
    reply(`단축바 ${slot + 1}칸의 ${bot.state.inventory[slot].name} 을(를) (${spot.x}, ${spot.y}, ${spot.z}) 물에 놓고 탈게요`)
  }
  // getting on a boat / something to ride as a Brain job (docs/statemachine-plan.md, step 5): put the boat on the
  // water (place) → walk up and board it (mount); checkBoat every tick. Done once we sit in it (sitting in it is then
  // a state of the body, the '타고 있음' row), failed when boatFail gave up. A crossing has its own job (BoatTripJob).
  class BoardJob extends Job {
    constructor (b) { super('탈것 타기'); this.b = b; b.job = this; this.order = 12 }
    tick () {
      if (bot.state.boat?.riding) return 'done'
      if (bot.state.boat !== this.b) return { result: 'failed', why: '그만둠' }
      if (bot.state.dead) return 'running'
      checkBoat()
      return bot.state.boat?.riding ? 'done' : bot.state.boat === this.b ? 'running' : 'failed'
    }

    exit (result) { // !stop / a new order: not getting on after all
      if (result !== 'cancelled' || bot.state.boat !== this.b || this.b.riding) return
      bot.log('boat', `${rideLabel(this.b)} 타기 중지`); bot.state.boat = null
    }

    status () { return this.b.phase === 'place' ? '보트를 물에 놓는 중' : `${rideLabel(this.b)}에 타러 가는 중` }
  }
  function onBoatAdded (id, p) {
    const b = bot.state.boat
    bot.log('boat', `보트 등장: id ${id} (${p.entity_type}) ${bot.fmt(p.position)}`)
    if (b?.phase === 'place' && bot.state.me.pos && bot.dist3d(p.position, bot.toFeet(bot.state.me.pos)) < 7) {
      bot.log('boat', `보트 놓기 성공 (방식 ${b.method})`)
      if (bot.data.boatPlaceMethod !== b.method) { bot.data.boatPlaceMethod = b.method; bot.saveData() }
      Object.assign(b, { phase: 'mount', boatId: id, since: Date.now(), tries: 0, at: 0 })
    }
  }
  function onEntityLink (link) {
    const me = String(bot.state.me.uniqueId)
    bot.log('boat', `탑승 링크: 탈것 ${link.ridden_entity_id} / 탄 것 ${link.rider_entity_id} / 종류 ${link.type}`)
    if (String(link.rider_entity_id) !== me) return
    const rid = bot.state.uniqueToRuntime.get(String(link.ridden_entity_id)) || null
    const b = bot.state.boat
    if (link.type === 0) { // got off
      if (b?.riding && !b.trip) boatReply(`${rideLabel(b)}에서 내렸어요: ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
      const t = bot.state.boatTrip
      if (t && b?.riding && t.step !== 'leaving') { // thrown out mid-crossing: carry on from here
        bot.log('boat', `건너는 중에 보트에서 내려졌어요: ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
        Object.assign(t, { step: 'breaking', boatId: b.boatId, at: Date.now(), hits: 0 })
      }
      bot.state.boat = null
      return
    }
    const boat = rid && bot.state.mobs.get(rid)
    // got on: the BoardJob is done now (while we ride, tick() steers and returns before the Brain's tick)
    if (b?.job instanceof BoardJob) bot.brain.end(b.job, 'done')
    bot.state.boat = { ...(b || {}), phase: 'ride', riding: true, boatId: rid, boatUid: String(link.ridden_entity_id), pos: boat ? { ...boat.pos } : null, target: null, since: Date.now(), diagAt: 0 }
    bot.gotoTarget = null; bot.state.nav = null // the walk to the boat is over
    if (b?.kind) {
      const why = cantSteer(bot.state.boat)
      boatReply(`${rideLabel(b)}에 탔어요${boat ? ': ' + bot.fmt(boat.pos) : ''}. ${why ? `조종은 못 해요 (${why}), ${bot.PREFIX}goto 등을 시키면 내려서 걸어가요` : `${bot.PREFIX}goto·${bot.PREFIX}follow 등을 시키면 타고 가요`}. 내리려면 ${bot.PREFIX}ride leave`)
      return
    }
    if (bot.state.boat.trip) { tripBoarded(bot.state.boat); bot.log('boat', `보트에 탔어요. 물 건너편까지 ${bot.state.boat.waypoints.length}칸 노를 저어요`); return }
    boatReply(`보트에 탔어요${boat ? ': ' + bot.fmt(boat.pos) : ''}. ${bot.PREFIX}boat go <x> <z> 로 노를 저어요`)
  }
  // called every tick while placing / boarding (from tick() housekeeping)
  function checkBoat () {
    const b = bot.state.boat
    if (!b || b.riding) return
    const now = Date.now()
    if (now - b.since > 16000) { boatFail(b.phase === 'place' ? '보트를 놓지 못했어요 (서버가 받아주지 않았어요)' : `${rideLabel(b)}에 타지 못했어요`); return }
    if (b.phase === 'place') {
      const c = { x: b.spot.x + 0.5, y: b.spot.y + 0.9, z: b.spot.z + 0.5 }
      if (bot.dist3d(c, bot.state.me.pos) > 4) { // walk to the shore first (the clock starts once we're there)
        b.since = now
        if (!bot.gotoTarget) {
          if ((b.walks = (b.walks || 0) + 1) > 3) { boatFail('물가까지 가지 못했어요'); return }
          bot.startGoto({ x: c.x, z: c.z }, { silent: true, task: true, timeoutSec: 20 })
        }
        return
      }
      if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } // close enough: stop here
      bot.state.me.yaw = bot.yawTo(bot.state.me.pos, c); bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, c) // look at the water first
      if (now - b.since < 300 || now - b.at < 1500) return
      if (b.tries >= 8) return // wait for the timeout message
      // try each spot with both ways of placing (the one that worked before first)
      const methods = bot.data.boatPlaceMethod === 'air' ? ['air', 'block'] : ['block', 'air']
      const spots = b.spots?.length ? b.spots : [b.spot]
      const spot = spots[Math.floor(b.tries / 2) % spots.length]
      if (spot !== b.spot) { b.spot = spot; b.at = now; return } // look at the new spot first (walk over if needed)
      b.method = methods[b.tries % 2]; b.tries++; b.at = now
      const it = bot.state.inventory[b.slot]
      if (!it || !isBoatItem(it.name)) { boatFail('단축바에서 보트가 없어졌어요'); return }
      if (bot.state.selectedSlot !== b.slot) {
        bot.client.queue('mob_equipment', { runtime_entity_id: BigInt(bot.state.me.runtimeId), item: it.raw, slot: b.slot, selected_slot: b.slot, window_id: 'inventory' })
        bot.state.selectedSlot = b.slot
      }
      const base = bot.useItemData(b.slot, it.raw, true)
      const tx = b.method === 'air'
        ? base
        : { ...base, action_type: 'click_block', block_position: { x: b.spot.x, y: b.spot.y, z: b.spot.z }, face: 1, click_pos: { x: 0.5, y: 0.9, z: 0.5 }, block_runtime_id: bot.state.world.runtimeIdAt(b.spot.x, b.spot.y, b.spot.z) ?? 0 }
      bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: tx } })
      bot.log('boat', `보트 놓기 시도 ${b.tries} (방식 ${b.method}, 물 ${b.spot.x} ${b.spot.y} ${b.spot.z})`)
      return
    }
    if (b.phase === 'mount') {
      const boat = bot.state.mobs.get(b.boatId)
      if (!boat) { boatFail(`${bot.withI(rideLabel(b))} 사라졌어요`); return }
      bot.state.me.yaw = bot.yawTo(bot.state.me.pos, boat.pos); bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, { ...boat.pos, y: boat.pos.y + 0.3 })
      if (bot.dist2d(boat.pos, bot.state.me.pos) > 3.5) { // a bit far: step closer (animals walk about: follow it)
        b.since = Math.max(b.since, now - 8000) // walking there doesn't use up the boarding time
        if (!bot.gotoTarget) bot.startGoto({ x: boat.pos.x, z: boat.pos.z }, { silent: true, task: true, timeoutSec: b.kind ? 30 : 10 })
        else if (b.kind) { bot.gotoTarget.x = boat.pos.x; bot.gotoTarget.z = boat.pos.z }
        return
      }
      if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null }
      if (now - b.at < 1000 || b.tries >= 5) return
      b.tries++; b.at = now
      const slot = bot.state.selectedSlot ?? 0
      bot.client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use_on_entity',
          actions: [],
          transaction_data: { entity_runtime_id: BigInt(b.boatId), action_type: 'interact', hotbar_slot: slot, hand: 'main_hand', held_item: bot.state.inventory[slot]?.raw || { network_id: 0 }, player_pos: bot.state.me.pos, click_pos: { x: 0, y: 0.3, z: 0 } }
        }
      })
      bot.log('boat', `보트 타기 시도 ${b.tries} (id ${b.boatId}, 거리 ${bot.dist2d(boat.pos, bot.state.me.pos).toFixed(1)})`)
    }
  }
  function leaveBoat (reply) {
    const b = bot.state.boat
    if (!b?.riding) { bot.state.boat = null; if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null } reply(b ? `${rideLabel(b)}에 타려던 걸 그만뒀어요` : '아무것도 안 타 있어요'); return }
    b.reply = reply; b.target = null
    bot.client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(b.boatId), has_position: false })
    bot.log('boat', `${rideLabel(b)}에서 내리기 요청`)
    setTimeout(() => { // no unlink from the server: assume we're off anyway
      if (bot.state.boat === b) { bot.state.boat = null; boatReply(`내렸어요 (서버 확인 없음): ${bot.fmt(bot.toFeet(bot.state.me.pos))}`) }
    }, 3000)
  }
  // look at it first (the server checks the hit against where we look); keep looking for a moment so the
  // idle "look at players" doesn't turn us away
  function aimAt (pos, ms = 1500) {
    bot.state.me.yaw = bot.yawTo(bot.state.me.pos, pos); bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, pos)
    bot.state.faceUntil = Date.now() + ms
  }
  // a ghast's fireball coming at us: hit it back (bare hands do; it flies back at the ghast) — before anything else,
  // weapon or not (asked for: the bots kept dying to ghasts). Checked every tick; each fireball hit every 250ms.
  function fireballTick () {
    if (bot.state.dead || !bot.state.me.pos) return
    const now = Date.now()
    for (const [id, m] of bot.state.mobs) {
      if (!/^(minecraft:)?fireball$/.test(m.type || '')) continue
      const d = bot.dist3d(bot.state.me.pos, m.pos)
      if (d > 4.2 || now - (m.hitAt || 0) < 250) continue
      m.hitAt = now
      if (!m.toldHit) { m.toldHit = true; bot.log('info', `가스트 화염구를 쳐서 돌려보내요 (${d.toFixed(1)}블록)`) }
      bot.state.faceUntil = now + 500
      hitEntity(id, m.pos)
    }
  }
  function hitEntity (runtimeId, pos) {
    aimAt(pos)
    bot.client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: BigInt(bot.state.me.runtimeId), data: 0, has_swing_source: false, hand: 'main_hand' })
    const slot = bot.state.selectedSlot ?? 0
    bot.client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use_on_entity',
        actions: [],
        transaction_data: { entity_runtime_id: BigInt(runtimeId), action_type: 'attack', hotbar_slot: slot, hand: 'main_hand', held_item: bot.state.inventory[slot]?.raw || { network_id: 0 }, player_pos: bot.state.me.pos, click_pos: { x: 0, y: 0, z: 0 } }
      }
    })
  }
  function takeBoat (reply) {
    if (bot.state.boat?.riding) { reply(`먼저 내려야 해요 (${bot.PREFIX}boat leave)`); return }
    const near = nearestBoat(4.5)
    if (!near) { reply('가까이(4칸 안)에 보트가 없어요'); return }
    reply('보트를 부숴서 주울게요')
    let n = 0
    const hit = () => {
      if (!bot.state.mobs.has(near.id) || n++ >= 24) { bot.log('boat', `보트 부수기: ${bot.state.mobs.has(near.id) ? '안 부서져요' : '부서졌어요'}`); return }
      hitEntity(near.id, { ...near.m.pos, y: near.m.pos.y + 0.3 })
      setTimeout(hit, n === 1 ? 300 : 150) // fast, like clicking (a boat heals between slow hits)
    }
    hit()
  }
  // ---- steering ----
  // How this server wants a rider to drive a boat isn't known for sure (live tests: inputs alone didn't move it;
  // inputs + our own boat positions moved it, but the wrong way). So when we get in, we try a few ways for ~1.5s
  // each, watch where the server says the boat went, and keep the way that moved it the most (remembered in
  // data.json). Ways: 'input' = paddle inputs only; 'entity' = + move_entity with where we think the boat is;
  // 'pos' = inputs with our predicted boat position in player_auth_input; 'both' = pos + entity.
  // On top of that, heading = s × (yaw we send) + off is learned from where the boat actually goes.
  const BOAT_MODES = ['both', 'entity', 'pos', 'input'] // live test: inputs alone didn't move it, inputs + positions did
  const norm180 = a => ((((a + 180) % 360) + 360) % 360) - 180
  function boatModel () {
    const m = bot.data.boatSteer
    return m && m.v === 2 && (m.s === 1 || m.s === -1) && Number.isFinite(m.off) ? m : { v: 2, s: 1, off: 0, mode: null, turn: 1 }
  }
  function saveBoatModel (m, why) {
    bot.data.boatSteer = { v: 2, s: m.s, off: m.off, mode: m.mode || null, turn: m.turn === -1 ? -1 : 1, rotOff: Number.isFinite(m.rotOff) ? m.rotOff : undefined }; bot.saveData()
    bot.log('boat', `보트 조종 방식: ${bot.data.boatSteer.mode || '?'}, 좌우 입력 ${bot.data.boatSteer.turn === 1 ? '그대로' : '반대로'} (${why})`)
  }
  function learnSteering (b, sample) {
    // a sample right after boarding / a mode switch can be the server settling the boat: ignore those
    if (Date.now() - (b.steerSince || 0) < 1200) return
    b.samples = [...(b.samples || []), sample].slice(-8)
    const cur = { ...boatModel() }
    const before = { ...cur }
    const res = norm180(sample.actual - (cur.s * sample.cmd + cur.off))
    if (Math.abs(res) > 60) return // a big surprise: if it's real we'll stall and re-test properly
    if (Math.abs(res) > 6) cur.off = Math.round(norm180(cur.off + res * 0.5))
    const spread = Math.max(...b.samples.map(p => Math.abs(norm180(p.cmd - b.samples[0].cmd))))
    if (b.samples.length >= 3 && spread > 25) {
      const fit = sgn => {
        let sx = 0; let sz = 0
        for (const p of b.samples) { const r = (p.actual - sgn * p.cmd) * Math.PI / 180; sx += Math.cos(r); sz += Math.sin(r) }
        const off = Math.atan2(sz, sx) * 180 / Math.PI
        return { s: sgn, off: Math.round(off), err: b.samples.reduce((t, p) => t + Math.abs(norm180(p.actual - sgn * p.cmd - off)), 0) / b.samples.length }
      }
      const a1 = fit(cur.s); const a2 = fit(-cur.s)
      const best = a2.err < a1.err * 0.5 && a2.err < 20 ? a2 : a1
      if (best.err < 20) { cur.s = best.s; cur.off = best.off }
      if (best === a2) b.samples = b.samples.slice(-2)
    }
    if (cur.s !== before.s || Math.abs(norm180(cur.off - before.off)) > 4) saveBoatModel(cur, '움직임을 보고 학습')
  }
  // the next point to paddle to (manual target, or the planned water crossing)
  // a boat turns in a wide circle, so aim a few blocks ahead along the route (never at a point right next to us)
  function boatGoal (b) {
    if (b.waypoints) {
      const wp = b.waypoints
      let near = b.wi || 0 // the route point closest to us (only moving forward along the route)
      for (let k = near; k < Math.min(wp.length, near + 12); k++) if (bot.dist2d(b.pos, wp[k]) < bot.dist2d(b.pos, wp[near])) near = k
      b.wi = near
      let k = near
      while (k < wp.length - 1 && bot.dist2d(b.pos, wp[k]) < 6) k++
      b.aimLast = k === wp.length - 1
      return wp[k]
    }
    return b.target
  }
  function waterAhead (pos, yaw, dist = 1.2) {
    const w = bot.state.world; const rad = -yaw * Math.PI / 180
    const ax = Math.floor(pos.x + Math.sin(rad) * dist); const az = Math.floor(pos.z + Math.cos(rad) * dist)
    for (let y = Math.floor(pos.y + 0.5); y >= Math.floor(pos.y) - 2; y--) {
      const name = w.registry.blocksByStateId[w.stateIdAt(ax, y, az)]?.name || ''
      if (/air/.test(name)) continue
      return /water/.test(name)
    }
    return false
  }
  function boatArrived (b, msg, reached = false) {
    b.target = null
    const trip = b.trip
    if (trip && reached && extendCrossing(b)) return // more water ahead: keep paddling
    b.waypoints = null
    if (trip) { tripLanded(msg); return }
    boatReply(msg)
  }
  // at the end of the planned water part: plan again from here toward where the walk is going; when the way on
  // starts with more water, paddle on instead of getting out (the first plan may have stopped short)
  function extendCrossing (b) {
    const t = b.trip
    const goal = t.saved ? { x: t.saved.x, y: t.saved.y ?? undefined, z: t.saved.z } : t.follow ? bot.findPlayer(t.follow)?.pos : null
    if (!goal || !bot.state.pf || (t.extends || 0) >= 20) return false
    bot.state.pf.swim = true
    const r = bot.state.pf.find({ x: b.pos.x, y: b.pos.y - 0.4, z: b.pos.z }, goal, { radius: 1 })
    if (!r?.path?.length) return false
    let n = 0
    while (n < r.path.length && r.path[n].swim) n++
    if (n < 6) return false
    t.extends = (t.extends || 0) + 1
    b.waypoints = r.path.slice(0, n).map(p => ({ x: p.x + 0.5, z: p.z + 0.5 })); b.wi = 0; b.bestLeft = null
    bot.log('boat', `앞에 물이 더 있어서 계속 노를 저어요 (${n}칸 더)`)
    return true
  }
  // calibration: returns the mode to use this tick (and advances through the trial modes). Each mode gets 1.5s,
  // split into 3 headings 120° apart (one of them points away from any shore), and we add up how far the server
  // says the boat went in each.
  function boatMode (b, now) {
    const m = boatModel()
    if (m.mode && !b.calib) return m.mode
    if (!b.calib) {
      b.calib = { i: 0, at: now, results: [], parts: [], part: null }
      bot.log('boat', '보트 조종 방식을 시험해요 (방식마다 1.5초)')
    }
    const c = b.calib
    const k = Math.min(2, Math.floor((now - c.at) / 500))
    if (!c.part || c.part.k !== k) { c.part = { k, start: { ...b.pos }, last: { ...b.pos }, moved: 0, cmd: null }; c.parts.push(c.part) }
    c.part.moved += bot.dist2d(c.part.last, b.pos); c.part.last = { ...b.pos }
    if (now - c.at >= 1500) {
      const mode = BOAT_MODES[c.i]
      const moved = c.parts.reduce((t, p) => t + p.moved, 0)
      const best = c.parts.reduce((a, p) => (p.moved > a.moved ? p : a))
      const heading = best.moved > 0.3 ? bot.yawTo(best.start, best.last) : null
      c.results.push({ mode, moved, heading, cmd: best.cmd })
      bot.log('boat', `시험 ${mode}: ${moved.toFixed(1)}블록 움직임${heading != null ? `, 실제 방향 ${heading.toFixed(0)}° / 보낸 방향 ${(best.cmd ?? 0).toFixed(0)}°` : ''}`)
      if (moved >= 2) { // this way works: keep it, and work out the heading mapping from the headings we tried
        const parts = c.parts.filter(p => p.moved > 0.4 && p.cmd != null).map(p => ({ cmd: p.cmd, actual: bot.yawTo(p.start, p.last) }))
        const fit = sgn => {
          let sx = 0; let sz = 0
          for (const p of parts) { const r = (p.actual - sgn * p.cmd) * Math.PI / 180; sx += Math.cos(r); sz += Math.sin(r) }
          const off = Math.atan2(sz, sx) * 180 / Math.PI
          return { s: sgn, off: Math.round(off), err: parts.reduce((t, p) => t + Math.abs(norm180(p.actual - sgn * p.cmd - off)), 0) / parts.length }
        }
        const next = { ...m, mode }
        if (parts.length >= 2) { const f1 = fit(1); const f2 = fit(-1); const f = f2.err < f1.err ? f2 : f1; next.s = f.s; next.off = f.off } else if (parts.length === 1) { next.s = m.s; next.off = Math.round(norm180(parts[0].actual - m.s * parts[0].cmd)) }
        b.calib = null; b.steerSince = now; b.recal = 0; b.progressAt = now; b.sample = null
        saveBoatModel(next, `시험 결과 ${moved.toFixed(1)}블록`)
        return mode
      }
      if (c.only) { // re-test of the current way didn't move us
        b.calib = null
        if ((b.recal = (b.recal || 0) + 1) >= 3) { bot.log('boat', '다시 시험해도 보트가 안 움직여요'); b.dead = true }
        return mode
      }
      c.i++; c.at = now; c.parts = []; c.part = null; b.steerSince = now
      if (c.i >= BOAT_MODES.length) {
        const top = c.results.reduce((a, r) => (r.moved > a.moved ? r : a))
        b.calib = null
        if (top.moved < 1) {
          bot.log('boat', '어떤 방식으로도 보트가 움직이지 않았어요')
          b.dead = true
          return 'input'
        }
        const next = { ...m, mode: top.mode }
        if (top.heading != null && top.cmd != null) { next.s = 1; next.off = Math.round(norm180(top.heading - top.cmd)) }
        saveBoatModel(next, `시험 결과 ${top.moved.toFixed(1)}블록`)
        return top.mode
      }
    }
    return BOAT_MODES[c.i]
  }
  // one tick in a boat. Live test: the server moves the boat by its own physics along the way the BOAT faces;
  // our look direction doesn't turn it. So we steer like a player: forward + left/right to rotate the boat,
  // judging the boat's heading from how the server says it moves. Which input turns which way is learned
  // (data.boatSteer.turn). Gives up when the crossing keeps getting longer instead of shorter.
  function boatTick () {
    const b = bot.state.boat; const me = bot.state.me
    const boat = bot.state.mobs.get(b.boatId)
    const now = Date.now()
    if (boat) {
      if (!b.serverPos || bot.dist3d(b.serverPos, boat.pos) > 0.01) { b.serverPos = { ...boat.pos }; b.pred = { ...boat.pos } }
      b.pos = { ...boat.pos }
    } else if (!b.pos) b.pos = { ...bot.toFeet(me.pos) }
    if (!b.pred) b.pred = { ...b.pos }
    // the boat's heading and speed from the last ~0.5s of server positions
    b.hist = [...(b.hist || []), { t: now, pos: { ...b.pos } }].filter(h => now - h.t <= 500)
    const h0 = b.hist[0]
    const span = bot.dist2d(h0.pos, b.pos)
    const speed = (now - h0.t) > 150 ? span / ((now - h0.t) / 50) : 0 // blocks per tick
    const moveHeading = span > 0.3 ? bot.yawTo(h0.pos, b.pos) : null
    // the boat's own facing from the server (rotation), turned into a travel direction with an offset learned
    // while moving; works when the boat stands still too (turning on the spot)
    const rotYaw = Number.isFinite(boat?.yaw) ? boat.yaw : null
    const sm0 = boatModel()
    // learn the offset only while going straight (no turning for 0.5s): while turning, the travel direction lags
    // behind the boat's nose
    const straight = !b.turnedAt || now - b.turnedAt > 500
    if (rotYaw != null && moveHeading != null && speed > 0.12 && straight) {
      const o = norm180(moveHeading - rotYaw)
      b.rotOff = b.rotOff == null ? (Number.isFinite(sm0.rotOff) ? sm0.rotOff : o) : norm180(b.rotOff + norm180(o - b.rotOff) * 0.15)
      b.rotOffN = (b.rotOffN || 0) + 1
      if (b.rotOffN === 30 && (!Number.isFinite(sm0.rotOff) || Math.abs(norm180(b.rotOff - sm0.rotOff)) > 10)) saveBoatModel({ ...sm0, rotOff: Math.round(b.rotOff) }, `보트 방향값과 실제 진행 방향 차이 ${Math.round(b.rotOff)}°`)
    }
    const rotOff = b.rotOff ?? (Number.isFinite(sm0.rotOff) ? sm0.rotOff : null)
    const rotHeading = rotYaw != null && rotOff != null && (b.rotOffN >= 10 || Number.isFinite(sm0.rotOff)) ? norm180(rotYaw + rotOff) : null
    // steer by the boat's nose (instant) once we know how it relates to travel; the travel direction lags
    const heading = rotHeading ?? moveHeading
    const inputs = ['client_predicted_vehicle']
    let move = { x: 0, z: 0 }
    const goal = boatGoal(b)
    let mode = 'input'
    if (goal) {
      mode = boatMode(b, now)
      const d = bot.dist2d(b.pos, goal)
      const want = bot.yawTo(b.pos, goal)
      const last = b.waypoints && b.aimLast
      const calibrating = !!b.calib
      // how far is the whole crossing still? (the last waypoint, not just the next one)
      const end = b.waypoints ? b.waypoints.at(-1) : goal
      const left = bot.dist2d(b.pos, end)
      if (b.bestLeft == null || left < b.bestLeft) { b.bestLeft = left; b.closerAt = now }
      if (b.dead) {
        b.dead = false
        boatArrived(b, `보트가 앞으로 나가지 않아요 (서버가 조종을 안 받아줘요): ${bot.fmt(b.pos)}`)
        if (b.trip) b.trip.failed = true
      } else if (!calibrating && (b.waypoints ? (last && d < 2.5) : d < 1.5)) boatArrived(b, `보트로 도착했어요: ${bot.fmt(b.pos)}`, true)
      else if (!calibrating && left > b.bestLeft + 12 && now - b.closerAt > 4000) {
        boatArrived(b, `보트가 엉뚱한 쪽으로 가요 (목표까지 ${left.toFixed(0)}블록, 가장 가까웠을 때 ${b.bestLeft.toFixed(0)}블록). 내려서 다른 방법으로 가요: ${bot.fmt(b.pos)}`)
        if (b.trip) b.trip.failed = true
      } else if (!calibrating && !b.waypoints && !waterAhead(b.pos, heading ?? want)) boatArrived(b, `물이 끝나서 멈췄어요 (물가): ${bot.fmt(b.pos)}. ${bot.PREFIX}boat leave 로 내려요`)
      else {
        // not moving for 6s even while spinning around: test this way again
        if (!calibrating && speed < 0.03 && now - (b.progressAt || (b.progressAt = now)) > 6000) {
          b.progressAt = now
          b.calib = { i: Math.max(0, BOAT_MODES.indexOf(mode)), only: true, at: now, results: [], parts: [], part: null }
          bot.log('boat', `안 움직여서 조종 방식을 다시 시험해요 (${mode})`)
        }
        if (speed >= 0.03) b.progressAt = now
        const cal = !!b.calib
        const sm = boatModel()
        let turn = 0
        if (cal) turn = 1 // turn while testing: if it faces the shore it swings round and starts moving
        else if (heading == null) {
          // not moving (facing the bank?): paddle on one side to spin round, switching sides every 2s
          if (!b.spinAt || now - b.spinAt > 5000) { b.spin = -(b.spin || -1); b.spinAt = now }
          turn = b.spin
        } else {
          const err = norm180(want - heading)
          b.err = err
          // gentle: no turn within 10°, short taps (1 tick in 3) up to 35°, full turn beyond
          const ae = Math.abs(err)
          if (ae > 35 || (ae > 10 && bot.state.tick % 3n === 0n)) turn = Math.sign(err) * (sm.turn || 1)
          // learn: we've been turning one way for a bit; did the heading turn the way we asked? (twice in a row
          // before we believe it: circling and waves make single readings noisy)
          const tr = b.turnRec
          const facing = rotYaw ?? heading
          if (turn && tr && tr.turn === turn && now - tr.at > 400) {
            const dh = norm180(facing - tr.heading)
            if (Math.abs(dh) > 10) {
              const wrong = Math.sign(dh) !== tr.wantSign
              b.turnWrong = wrong ? (b.turnWrong || 0) + 1 : 0
              if (b.turnWrong >= 2) {
                saveBoatModel({ ...sm, turn: -(sm.turn || 1) }, `좌우 입력이 반대였어요 (방향 ${tr.heading.toFixed(0)}° → ${heading.toFixed(0)}°)`)
                turn = -turn; b.turnWrong = 0
              }
              b.turnRec = { turn, at: now, heading: facing, wantSign: Math.sign(err) }
            }
          } else if (turn && (!tr || tr.turn !== turn)) b.turnRec = { turn, at: now, heading: facing, wantSign: Math.sign(err) }
          else if (!turn) b.turnRec = null
        }
        const cmd = cal ? norm180(want + 120 * (b.calib.part?.k || 0)) : want
        if (cal && b.calib.part) b.calib.part.cmd = cmd
        me.yaw = cmd; me.pitch = 0
        // far off course: stop paddling forward and turn on the spot first (tighter than a moving turn)
        const forward = cal || heading == null || Math.abs(b.err ?? 0) <= 50
        move = { x: turn, z: forward ? 1 : 0 }
        if (forward) inputs.push('up')
        if (turn > 0) inputs.push('left', 'paddling_right') // x > 0 is "left" on Bedrock
        else if (turn < 0) inputs.push('right', 'paddling_left')
        else inputs.push('paddling_left', 'paddling_right')
        b.cmd = cmd; b.turn = turn
        if (turn) b.turnedAt = now
        // our guess of where the boat goes next (for the 'pos' / 'entity' ways): along its real heading
        const dir = cal ? cmd : (heading ?? want)
        const step = cal ? 0.25 : Math.max(0.1, Math.min(0.45, speed || 0.25))
        const rad = -dir * Math.PI / 180
        b.pred = { x: b.pred.x + Math.sin(rad) * step, y: b.pos.y, z: b.pred.z + Math.cos(rad) * step }
        if (bot.dist2d(b.pred, b.pos) > 3) b.pred = { ...b.pos }
      }
      if (!b.calib && now - (b.diagAt || 0) > 2000) {
        b.diagAt = now
        bot.log('boat', `노 젓는 중 (${mode}): 보트 ${bot.fmt(b.pos)}, 1초에 ${(speed * 20).toFixed(1)}블록, 보트 방향 ${heading != null ? heading.toFixed(0) + '°' : '?'} / 가려는 방향 ${want.toFixed(0)}°, 회전 ${b.turn > 0 ? '왼쪽 입력' : b.turn < 0 ? '오른쪽 입력' : '없음'}, 목표까지 ${d.toFixed(1)}블록`)
      }
    } else { b.progressAt = 0; b.pred = { ...b.pos }; b.bestLeft = null }
    const usePred = goal && (mode === 'pos' || mode === 'both')
    const at = usePred ? b.pred : b.pos
    me.pos = { x: at.x, y: at.y + 0.4 + bot.EYE_HEIGHT, z: at.z } // sitting in it
    bot.client.queue('player_auth_input', {
      pitch: me.pitch,
      yaw: me.yaw,
      position: me.pos,
      move_vector: move,
      head_yaw: me.yaw,
      input_data: inputs,
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: me.pitch, z: me.yaw },
      tick: bot.state.tick,
      delta: { x: 0, y: 0, z: 0 },
      transaction: undefined,
      item_stack_request: undefined,
      block_action: undefined,
      vehicle_rotation: { x: 0, z: heading ?? me.yaw },
      predicted_vehicle: BigInt(b.boatUid || 0),
      analogue_move_vector: move,
      camera_orientation: { x: 0, y: 0, z: 1 },
      raw_move_vector: move
    })
    if (goal && (mode === 'entity' || mode === 'both') && b.boatId) {
      const r = heading ?? me.yaw
      const rot = (Math.round((((r % 360) + 360) % 360) / 1.40625) % 256) * 1.40625
      bot.client.queue('move_entity', { runtime_entity_id: BigInt(b.boatId), flags: 1, position: b.pred, rotation: { yaw: rot, pitch: 0, head_yaw: rot } })
    }
  }

  // ---- automatic boat trips: a walk whose path crosses wide water takes the boat from the inventory ----
  // walk to the water's edge → put the boat down → paddle along the planned water part → get out at the far
  // side → break the boat and pick it up → carry on with the walk. Any failure: carry on swimming instead.
  const BOAT_MIN_WATER = 8 // swim waypoints in a row that make a boat worth it
  bot.state.boatTripBlockedUntil = 0
  const boatSlot = () => bot.state.inventory.slice(0, 9).findIndex(it => it && isBoatItem(it.name))
  const hasBoat = () => bot.state.inventory.some(it => it && isBoatItem(it.name))
  function maybeBoatTrip () {
    if (!bot.data.settings.move.boat || bot.state.boat || bot.state.flee || bot.state.suicide || Date.now() < bot.state.boatTripBlockedUntil) return false
    const nav = bot.state.nav
    if (!nav?.path?.length) return false
    // a long run of swim waypoints starting within the next few steps
    let i = nav.i
    while (i < nav.path.length && i < nav.i + 4 && !nav.path[i].swim) i++
    if (i >= nav.path.length || !nav.path[i].swim) return false
    let j = i
    while (j < nav.path.length && nav.path[j].swim) j++
    if (j - i < BOAT_MIN_WATER) return false
    const slot = boatSlot()
    if (slot < 0) {
      if (hasBoat() && !bot.state.boatTripToldAt) { bot.state.boatTripToldAt = Date.now(); bot.log('boat', '보트가 가방에만 있어서 못 써요 (단축바 1~9칸에 있어야 해요)') }
      return false
    }
    const seg = nav.path.slice(i, j)
    const first = seg[0]
    // where the walk will pick up again: the first land waypoint after the water (or the last water one)
    const exit = nav.path[j] || seg.at(-1)
    const me = bot.toFeet(bot.state.me.pos)
    const fromPath = seg.slice(0, 6).map(n => ({ x: n.x, y: Math.floor(n.F - 0.5), z: n.z }))
      .filter(p => isOpenWater(p.x, p.y, p.z) && Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) >= 1.5)
    const spots = [...fromPath.slice(0, 2), ...waterSpots(3)].slice(0, 4)
    if (!spots.length) { bot.log('boat', '보트를 놓을 만한 물칸이 없어서 헤엄쳐 가요'); bot.state.boatTripBlockedUntil = Date.now() + 60000; return false }
    bot.state.boatTrip = {
      saved: bot.gotoTarget, follow: bot.followTarget, startedAt: Date.now(),
      waypoints: seg.map(n => ({ x: n.x + 0.5, z: n.z + 0.5 })),
      exit: { x: exit.x + 0.5, z: exit.z + 0.5 }
    }
    bot.gotoTarget = null; bot.followTarget = ''; bot.state.nav = null
    bot.state.boat = { phase: 'place', slot, spot: spots[0], spots, reply: msg => bot.log('boat', msg), since: Date.now(), tries: 0, method: null, at: 0, trip: bot.state.boatTrip }
    // on top of the job whose walk this is (it waits, then carries on with the same walk), or on its own
    bot.brain.start(new BoatTripJob(bot.state.boatTrip), { parent: bot.brain.stack.at(-1) || null })
    bot.log('boat', `넓은 물(${seg.length}칸)을 건너려고 보트를 꺼내요: (${first.x}, ${first.z}) → (${seg.at(-1).x}, ${seg.at(-1).z})`)
    return true
  }
  // crossing wide water by boat as a Brain job (docs/statemachine-plan.md, step 5): get the boat out and on (checkBoat),
  // paddle across (the body: boatTick), get out, break the boat and pick it up (checkBoatTrip), then the walk it
  // interrupted carries on (endBoatTrip). Every tick, like the old checks.
  class BoatTripJob extends Job {
    constructor (t) { super('보트로 물 건너기'); this.t = t; t.job = this; this.order = 12 }
    tick () {
      const t = this.t
      if (bot.state.boatTrip !== t) return t.ok ? 'done' : { result: 'failed', why: t.why }
      if (bot.state.dead) return 'running'
      if (bot.state.boat && !bot.state.boat.riding) checkBoat()
      if (bot.state.boatTrip === t) checkBoatTrip()
      return bot.state.boatTrip === t ? 'running' : t.ok ? 'done' : { result: 'failed', why: t.why }
    }

    exit (result) { // !stop / a new order: get out where we are
      if (result !== 'cancelled' || bot.state.boatTrip !== this.t) return
      bot.log('boat', '보트로 물 건너기 중지')
      bot.state.boatTrip = null
      if (bot.state.boat?.riding) bot.client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(bot.state.boat.boatId), has_position: false })
      bot.state.boat = null
    }

    status () { return bot.state.boat?.riding ? '보트로 물 건너는 중' : '보트 꺼내는/줍는 중' }
  }
  // called once we're in the boat for a trip
  function tripBoarded (b) {
    b.waypoints = b.trip.waypoints; b.wi = 0
    // start from the water waypoint nearest to where the boat actually is
    let best = 0
    b.waypoints.forEach((p, k) => { if (bot.dist2d(p, b.pos || bot.toFeet(bot.state.me.pos)) < bot.dist2d(b.waypoints[best], b.pos || bot.toFeet(bot.state.me.pos))) best = k })
    b.wi = best
  }
  function tripLanded (msg) {
    const b = bot.state.boat; const trip = b?.trip
    bot.log('boat', msg)
    if (!trip) return
    bot.client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(b.boatId), has_position: false })
    trip.step = 'leaving'; trip.boatId = b.boatId; trip.at = Date.now()
  }
  // after getting out: break the boat, walk over the dropped item, then resume. Called every tick.
  function checkBoatTrip () {
    const t = bot.state.boatTrip
    if (!t) return
    const now = Date.now()
    if (now - t.startedAt > 120000) { endBoatTrip(false, '보트로 건너는 데 너무 오래 걸려요'); return }
    if (t.step === 'leaving') {
      if (bot.state.boat?.riding && now - t.at < 3000) return
      if (bot.state.boat?.riding) { bot.client.queue('interact', { action_id: 'leave_vehicle', target_entity_id: BigInt(t.boatId), has_position: false }); t.at = now; return }
      bot.state.boat = null
      t.step = 'breaking'; t.at = now; t.hits = 0
      return
    }
    if (t.step === 'breaking') {
      const boat = bot.state.mobs.get(t.boatId)
      if (!boat) { bot.log('boat', `보트가 부서졌어요 (${t.hits}번 때림)`); t.step = 'pickup'; t.at = now; return }
      if (t.hits >= 24) { bot.log('boat', '보트가 잘 안 부서져요. 떨어진 게 있으면 주우러 가요'); t.step = 'pickup'; t.at = now; return }
      // right after getting out the server is still placing us: give it a second (our position must be right
      // or the hits don't count), then stand close to the boat
      if (!t.settledAt) t.settledAt = now
      if (now - t.settledAt < 1000) return
      const dist = bot.dist3d({ ...boat.pos, y: boat.pos.y + 0.3 }, bot.state.me.pos)
      if (dist > 2.8) { if (!bot.gotoTarget) bot.startGoto({ x: boat.pos.x, z: boat.pos.z }, { silent: true, task: true, timeoutSec: 6 }); return }
      aimAt({ ...boat.pos, y: boat.pos.y + 0.3 }) // face it every tick, hit only after we've sent that look to the server
      if (!t.aimedAt) { t.aimedAt = now; return }
      // fast hits like a player clicking: a boat heals 1 damage per tick and needs 40+ (10 per hit) to break,
      // so hits half a second apart never add up
      if (now - t.aimedAt < 250 || now - t.at < 150) return
      if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null }
      t.at = now; t.hits++
      hitEntity(t.boatId, { ...boat.pos, y: boat.pos.y + 0.3 })
      if (t.hits === 1 || t.hits % 8 === 0) bot.log('boat', `보트 때리기 ${t.hits}번째 (눈에서 거리 ${dist.toFixed(1)}블록, 내 위치 ${bot.fmt(bot.toFeet(bot.state.me.pos))}, 보트 ${bot.fmt(boat.pos)})`)
      return
    }
    if (t.step === 'pickup') {
      if (hasBoat()) { endBoatTrip(true, '보트를 다시 주웠어요'); return }
      // the dropped boat floats and drifts: keep walking/swimming to where it is now
      const item = [...bot.state.droppedItems.values()].filter(it => isBoatItem(it.name) && bot.dist2d(it.pos, bot.state.me.pos) < 16).sort((a, b) => bot.dist2d(a.pos, bot.state.me.pos) - bot.dist2d(b.pos, bot.state.me.pos))[0]
      if (item && (!bot.gotoTarget || bot.dist2d(bot.gotoTarget, item.pos) > 1)) bot.startGoto({ x: item.pos.x, z: item.pos.z }, { silent: true, task: true, timeoutSec: 15 })
      if (!item && now - t.at > 4000) { endBoatTrip(true, '떨어진 보트가 안 보여요 (못 주웠어요)'); return }
      if (now - t.at > 20000) endBoatTrip(true, '떨어진 보트를 못 주웠어요')
    }
  }
  function endBoatTrip (ok, msg) {
    const t = bot.state.boatTrip
    bot.state.boatTrip = null
    bot.gotoTarget = null
    if (bot.state.boat && !bot.state.boat.riding) bot.state.boat = null
    bot.log('boat', `보트 이동 ${ok ? '끝' : '실패'}: ${msg}`)
    t.ok = ok; t.why = ok ? undefined : msg
    if (t.job) bot.brain.end(t.job, ok ? 'done' : 'failed', ok ? undefined : msg) // first: the job below carries on with the walk
    if (!ok || t.failed) bot.state.boatTripBlockedUntil = Date.now() + 60000 // swim for a while instead of retrying
    // carry on with what we were doing (its clock restarts: the crossing shouldn't eat its time limit)
    if (t.saved) { bot.gotoTarget = t.saved; bot.state.gotoStartedAt = Date.now() }
    if (t.follow) bot.followTarget = t.follow
    bot.state.nav = null
  }
  // a boat step went wrong (couldn't place / board): give up on the trip, walk/swim instead
  function tripFailed (msg) {
    if (!bot.state.boatTrip) return false
    bot.state.boat = null
    endBoatTrip(false, msg)
    return true
  }

  return { aimAt, boatSlot, boatTick, cantSteer, checkBoatTrip, fireballTick, hitEntity, isBoatType, leaveBoat, maybeBoatTrip, mountTick, onBoatAdded, onEntityLink, rideLabel, rideTick, startBoatRide, startRide, takeBoat }
}
