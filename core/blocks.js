// core/blocks: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.

module.exports = function install (bot) {
  // ---- digging / placing single blocks (for getting out of pits) ----
  // Live-verified on the 1.26.65 server (2026-12-03):
  //  - breaking: player_auth_input carries block_action entries: start_break, continue_break every tick for the
  //    block's bare-hand break time, then predict_break + stop_break; the server answers with update_block.
  //    After that, abort_break on the next input (2026-12-11: without it the server kept mining the last cell)
  //  - placing under our feet: jump holding the jump input, and at the top of the jump send an
  //    inventory_transaction click_block on the top face of the block we stood on (placing too early, while
  //    the server still has us in that spot, makes it take the item and drop it back)
  function blockInfo (x, y, z) {
    const b = bot.state.world.blockAt(x, y, z)
    if (!b) return null
    const name = bot.shortName(b.name); const def = bot.state.world.registry.blocksByName[name] || {}
    return { name, hardness: def.hardness, diggable: !!def.diggable, needsTool: !!(def.harvestTools && Object.keys(def.harvestTools).length), solid: def.boundingBox === 'block', air: /^(air|cave_air|void_air)$/.test(name) }
  }
  // ---- what we can actually see (no x-ray) ----
  // A full, non-see-through block stops the view (glass, leaves, fences, water... don't). Unloaded terrain: can't see.
  const opaqueCache = new Map()
  function opaqueAt (x, y, z) {
    const sid = bot.state.world.stateIdAt(x, y, z)
    if (sid === null) return true
    let v = opaqueCache.get(sid)
    if (v === undefined) {
      const st = bot.state.world.registry.blockStates[sid]
      const def = st && bot.state.world.registry.blocksByName[bot.shortName(st.name)]
      v = !!def && def.boundingBox === 'block' && !def.transparent
      opaqueCache.set(sid, v)
    }
    return v
  }
  // ... and what stops an arrow: anything with a body, see-through or not (leaves, mangrove roots, glass)
  const bodyCache = new Map()
  function bodyAt (x, y, z) {
    const sid = bot.state.world.stateIdAt(x, y, z)
    if (sid === null) return true
    let v = bodyCache.get(sid)
    if (v === undefined) { const st = bot.state.world.registry.blockStates[sid]; v = bot.state.world.registry.blocksByName[bot.shortName(st?.name || '')]?.boundingBox === 'block' && !/bamboo$/.test(st?.name || ''); bodyCache.set(sid, v) } // (a bamboo stem is 3 pixels thick: live 2026-12-27, 3 minutes without a shot in a bamboo wood)
    return v
  }
  const clearShot = (a, b, maxDist = 64) => clearLine(a, b, maxDist, bodyAt)
  // nothing opaque between a and b (cells of a and b themselves don't count); walks the cells the line crosses
  function clearLine (a, b, maxDist = 64, stops = opaqueAt) {
    const dx = b.x - a.x; const dy = b.y - a.y; const dz = b.z - a.z
    const len = Math.hypot(dx, dy, dz)
    if (len > maxDist) return false
    let x = Math.floor(a.x); let y = Math.floor(a.y); let z = Math.floor(a.z)
    const ex = Math.floor(b.x); const ey = Math.floor(b.y); const ez = Math.floor(b.z)
    const sx = Math.sign(dx); const sy = Math.sign(dy); const sz = Math.sign(dz)
    const tdx = sx ? Math.abs(1 / dx) : Infinity; const tdy = sy ? Math.abs(1 / dy) : Infinity; const tdz = sz ? Math.abs(1 / dz) : Infinity
    let tx = sx ? (sx > 0 ? x + 1 - a.x : a.x - x) * tdx : Infinity
    let ty = sy ? (sy > 0 ? y + 1 - a.y : a.y - y) * tdy : Infinity
    let tz = sz ? (sz > 0 ? z + 1 - a.z : a.z - z) * tdz : Infinity
    for (let i = 0; i < 400; i++) {
      if (tx <= ty && tx <= tz) { if (tx > 1) break; x += sx; tx += tdx } else if (ty <= tz) { if (ty > 1) break; y += sy; ty += tdy } else { if (tz > 1) break; z += sz; tz += tdz }
      if (x === ex && y === ey && z === ez) return true
      if (stops(x, y, z)) return false
    }
    return true
  }
  const eyes = () => bot.state.me.pos // our position is at eye level
  // we can see block b: one of its faces that isn't covered has a clear line from our eyes
  function canSeeBlock (b, maxDist = 64, e = eyes()) { // (e: from there instead)
    if (!e) return false
    for (const [fx, fy, fz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
      if (opaqueAt(b.x + fx, b.y + fy, b.z + fz)) continue // that face is covered
      const p = { x: b.x + 0.5 + fx * 0.52, y: b.y + 0.5 + fy * 0.52, z: b.z + 0.5 + fz * 0.52 } // just outside that face
      if ((p.x - e.x) * fx + (p.y - e.y) * fy + (p.z - e.z) * fz > 0) continue // face points away from us
      if (Math.floor(p.x) === Math.floor(e.x) && Math.floor(p.y) === Math.floor(e.y) && Math.floor(p.z) === Math.floor(e.z)) return true
      if (clearLine(e, p, maxDist)) return true
    }
    return false
  }
  // blocks of these names around us that we can actually see, nearest first (world.find knows everything: filter it)
  function findVisible (names, radius, max = 50) {
    const out = []
    for (const b of bot.state.world.find(names, bot.toFeet(bot.state.me.pos), radius)) {
      if (canSeeBlock(b, radius + 2)) out.push(b)
      if (out.length >= max) break
    }
    return out
  }
  // a mob we can see (its feet or head in view), or saw a moment ago; mob.pos is at its feet
  const MOB_MEMORY_MS = 5000
  function canSeeMob (mob, maxDist = 64) {
    if (!bot.state.me.pos || !mob?.pos) return false
    const now = Date.now()
    if (mob.seenCheck && now - mob.seenCheck < 500) return now - (mob.seenAt || 0) < MOB_MEMORY_MS
    mob.seenCheck = now
    const e = eyes()
    if (clearLine(e, { x: mob.pos.x, y: mob.pos.y + 0.3, z: mob.pos.z }, maxDist) || clearLine(e, { x: mob.pos.x, y: mob.pos.y + 1.4, z: mob.pos.z }, maxDist)) mob.seenAt = now
    return now - (mob.seenAt || 0) < MOB_MEMORY_MS
  }
  // bare-hand break time (vanilla: hardness × 1.5, × 5 for blocks that need a tool to drop anything)
  const handBreakSec = info => info.hardness * (info.needsTool ? 5 : 1.5)
  // ---- tools ----
  // A block's data says which tool kind mines it (material "mineable/pickaxe", "leaves;mineable/hoe"...) and, for
  // blocks that drop nothing by hand, which tools do. We dig with the fastest fitting tool we have.
  const TOOL_SPEED = { wooden: 2, stone: 4, copper: 5, iron: 6, diamond: 8, netherite: 9, golden: 12 }
  function bestToolFor (blockName) {
    const def = bot.state.world?.registry?.blocksByName?.[blockName]
    if (!def) return null
    const kinds = String(def.material || '').split(';').map(m => (/^mineable\/(\w+)$/.exec(m) || [])[1]).filter(Boolean)
    const shears = /leaves|wool|cobweb|vine/.test(blockName)
    const reg = bot.state.world.registry
    const harvest = def.harvestTools ? new Set(Object.keys(def.harvestTools).map(id => reg.items[id]?.name).filter(Boolean)) : null
    let best = null
    bot.state.inventory.forEach((it, i) => {
      if (!it) return
      let speed = 0
      const m = /^([a-z]+)_(pickaxe|axe|shovel|hoe|sword)$/.exec(it.name)
      if (m && kinds.includes(m[2])) {
        speed = TOOL_SPEED[m[1]] || 1
        const eff = bot.armorEnchants(it.raw).find(e => e.id === 15)?.lvl || 0 // efficiency: + level² + 1 (vanilla)
        if (eff) speed += eff * eff + 1
      }
      else if (it.name === 'shears' && shears) speed = 5
      if (!speed) return
      const canHarvest = !harvest || harvest.has(it.name)
      const left = toolLeft(it)
      const rank = (canHarvest ? 100 : 0) + speed - (left != null && left <= 0.10 ? 50 : 0) // a nearly broken one last
      if (!best || rank > best.rank) best = { slot: i, it, speed, canHarvest, rank }
    })
    return best
  }
  // seconds to break `info` holding `tool` (vanilla: hardness × 1.5 ÷ speed with a tool that harvests it, × 5 without)
  const breakSec = (info, tool) => (tool ? info.hardness * ((info.needsTool && !tool.canHarvest) ? 5 : 1.5) / tool.speed : handBreakSec(info))
  const digSec = info => breakSec(info, bestToolFor(info.name))
  // which face of block b the bot's eyes look at
  function digFace (b) {
    const e = bot.state.me.pos; const d = { x: e.x - (b.x + 0.5), y: e.y - (b.y + 0.5), z: e.z - (b.z + 0.5) }
    const ax = Math.abs(d.x); const ay = Math.abs(d.y); const az = Math.abs(d.z)
    if (ay >= ax && ay >= az) return d.y > 0 ? 1 : 0
    if (ax >= az) return d.x > 0 ? 5 : 4
    return d.z > 0 ? 3 : 2
  }
  const feetCell = () => { const f = bot.toFeet(bot.state.me.pos); return { x: Math.floor(f.x), y: Math.floor(f.y + 0.05), z: Math.floor(f.z) } }
  const swingArm = () => (bot.state.swungAt = Date.now()) && bot.client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: BigInt(bot.state.me.runtimeId), data: 0, has_swing_source: false, hand: 'main_hand' })
  function selectSlot (slot) {
    const it = bot.state.inventory[slot]
    if (bot.state.selectedSlot === slot || !it) return
    bot.client.queue('mob_equipment', { runtime_entity_id: BigInt(bot.state.me.runtimeId), item: it.raw, slot, selected_slot: slot, window_id: 'inventory' })
    bot.state.selectedSlot = slot
  }

  // break the block at pos with bare hands; done('ok' | 'refused' | reason text)
  function digBlock (pos, done = () => {}, waited = 0) {
    if (!bot.state.me.pos) return done('아직 위치를 몰라요')
    const info = blockInfo(pos.x, pos.y, pos.z)
    if (!info) return done('그 블록 정보를 아직 몰라요')
    if (info.air) return done('비어 있어요')
    if (!info.diggable || !(info.hardness >= 0)) return done(`${info.name} 은(는) 캘 수 없어요`)
    const reach = bot.dist3d(bot.state.me.pos, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
    if (reach > 5.5) return done(`너무 멀어요 (${reach.toFixed(1)}블록)`)
    if (bot.state.eat) { setTimeout(() => digBlock(pos, done, waited), 300); return } // (eating/drinking: the pickaxe after)
    // the fitting tool in hand first (it may have to come into the hotbar: try again in a moment)
    const tool = bestToolFor(info.name)
    if (tool && !bot.holdWeapon(tool)) {
      if (waited < 5) { setTimeout(() => digBlock(pos, done, waited + 1), 300); return }
    }
    const usable = tool && bot.state.selectedSlot === tool.slot
    const sec = breakSec(info, usable ? tool : null)
    if (usable) {
      bot.log('dig', `${bot.withRo(bot.itemLabel(tool.it.name))} 캐요`)
    }
    bot.state.place = null
    bot.state.dig = { pos: { ...pos }, face: digFace(pos), name: info.name, needTicks: Math.max(1, Math.ceil(sec * 20 * 1.1)), ticks: 0, phase: 'start', done }
    bot.log('dig', `캐기 시작: ${info.name} (${pos.x}, ${pos.y}, ${pos.z}), ${usable ? bot.itemLabel(tool.it.name) : '맨손'} ${sec.toFixed(2)}초`)
  }
  // one tick of digging; returns the block_action list for this player_auth_input (or undefined)
  function digTick (d) {
    const c = { x: d.pos.x + 0.5, y: d.pos.y + 0.5, z: d.pos.z + 0.5 }
    bot.state.me.yaw = bot.yawTo(bot.state.me.pos, c); bot.state.me.pitch = bot.pitchTo(bot.state.me.pos, c); bot.state.faceUntil = Date.now() + 1000
    const act = action => ({ action, position: { ...d.pos }, face: d.face })
    // a block that breaks at once (efficiency pickaxe on netherrack): start, done and stop in the same input
    if (d.phase === 'start' && d.needTicks <= 1) { d.phase = 'wait'; d.startedAt = d.sentAt = Date.now(); swingArm(); return [act('start_break'), act('predict_break'), act('stop_break')] }
    if (d.phase === 'start') { d.phase = 'breaking'; d.startedAt = Date.now(); swingArm(); return [act('start_break')] }
    if (d.phase === 'breaking') {
      d.ticks++
      if (d.ticks % 4 === 0) swingArm()
      if (d.ticks < d.needTicks) return [act('continue_break')]
      d.phase = 'wait'; d.sentAt = Date.now()
      return [act('predict_break'), act('stop_break')]
    }
  }
  // did the server take it? (the world copy changes when the server sends update_block)
  function checkDig () {
    const d = bot.state.dig
    if (!d || d.phase !== 'wait') return
    const now = blockInfo(d.pos.x, d.pos.y, d.pos.z)
    if (now && now.name !== d.name) {
      bot.state.dig = null
      bot.log('dig', `캐기 성공: ${d.name} → ${now.name} (${((Date.now() - d.startedAt) / 1000).toFixed(1)}초)`)
      const f = feetCell()
      if (d.pos.x === f.x && d.pos.z === f.z && d.pos.y === f.y - 1) { // dug out what we stood on: we fall onto what's below
        const g = bot.state.world.groundBelow(f.x + 0.5, d.pos.y, f.z + 0.5, 30)
        if (g && g.name !== 'air') bot.state.me.pos.y = g.y + 1 + bot.EYE_HEIGHT
      }
      d.done('ok')
    } else if (Date.now() - d.sentAt > 3000) {
      bot.state.dig = null
      bot.log('dig', `캐기 실패: 3초 기다려도 ${d.name} 그대로예요`)
      d.done('refused')
    }
  }

  // a block item in the hotbar to build with (plain building blocks first)
  function placeableSlot (only) {
    let best = null
    for (let s = 0; s < 9; s++) {
      const it = bot.state.inventory[s]
      if (!it || !(it.count > 0)) continue
      const n = bot.shortName(it.name); const def = bot.state.world.registry.blocksByName[n]
      if (only) { if (only instanceof RegExp ? only.test(n) : n === only) return { slot: s, name: n, pref: 0 }; continue } // (a name, or a pattern: any stone)
      if (!def || def.boundingBox !== 'block' || /powder|anvil|tnt|bed$|chest|door|leaves|shulker|barrel|furnace|table|_ore$/.test(n)) continue
      // sand/gravel fall, so only when nothing else: fine under our feet (there's a block below)
      const pref = /^(dirt|cobblestone|stone|cobbled_deepslate|netherrack|grass_block|coarse_dirt)$/.test(n) ? 0 : /sand|gravel/.test(n) ? 2 : 1
      if (!best || pref < best.pref) best = { slot: s, name: n, pref }
    }
    return best
  }
  // jump and put a block under our feet (one step of a pillar); done('ok' | 'refused' | reason text)
  function placeUnderFeet (done = () => {}, { block } = {}) {
    if (!bot.state.me.pos) return done('아직 위치를 몰라요')
    const item = placeableSlot(block) || placeableSlot()
    if (!item) return done('단축바에 놓을 블록(흙, 돌 등)이 없어요')
    const c = feetCell()
    if (!blockInfo(c.x, c.y + 2, c.z)?.air) return done('머리 위가 막혀 있어요')
    if (!blockInfo(c.x, c.y - 1, c.z)?.solid) return done('발밑에 받침 블록이 없어요')
    bot.state.dig = null
    bot.state.place = { slot: item.slot, name: item.name, spot: c, click: { x: c.x, y: c.y - 1, z: c.z }, phase: 'start', done, y0: bot.state.me.pos.y }
    bot.log('dig', `발밑에 블록 놓기 시작: ${item.name} (단축바 ${item.slot}) → (${c.x}, ${c.y}, ${c.z})`)
  }
  // put a block into cell `spot` (air or water/lava) by clicking the side of a solid neighbour facing it, standing still
  const FACE_DIRS = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]] // face index → direction
  // quick: no answer in 0.7s counts as refused (lava runs a block every 0.5s in the nether; an answer takes 0.1s)
  // a click on one of these opens or works it, nothing is placed against it (live: a barrel's window opened, the block was refused,
  // and with that window open the next chest didn't open either)
  const takesUse = name => /chest|barrel|shulker_box|furnace|smoker|hopper|dispenser|dropper|crafter|brewing_stand|_table$|stonecutter|^loom$|grindstone|anvil|beacon|door|fence_gate|button|lever|^bed$|cake|noteblock|jukebox|repeater|comparator|daylight_detector|lectern|^bell$|composter|respawn_anchor|command_block|_sign|flower_pot|decorated_pot|chiseled_bookshelf|campfire/.test(name)
  function placeAt (spot, done = () => {}, { block, quick = false, only = null } = {}) { // (only: this face of its neighbour, no other: seeds go on top of farmland)
    if (!bot.state.me.pos) return done('아직 위치를 몰라요')
    const item = placeableSlot(block)
    if (!item) return done(block ? `단축바에 ${bot.withI(block instanceof RegExp ? '돌 블록' : bot.itemLabel(block))} 없어요` : '단축바에 놓을 블록(흙, 돌 등)이 없어요')
    const e = bot.state.me.pos
    let best = null
    FACE_DIRS.forEach(([dx, dy, dz], face) => { // the support sits at spot - dir, and we click its face pointing at spot
      if (only != null && face !== only) return
      const sup = { x: spot.x - dx, y: spot.y - dy, z: spot.z - dz }
      const info = blockInfo(sup.x, sup.y, sup.z)
      if (!info?.solid || /water|lava/.test(info.name) || takesUse(info.name)) return
      const d = bot.dist3d(e, { x: spot.x + 0.5 - dx * 0.5, y: spot.y + 0.5 - dy * 0.5, z: spot.z + 0.5 - dz * 0.5 })
      if (d <= 4.5 && (!best || d < best.d)) best = { sup, face, d, clickPos: { x: 0.5 + dx * 0.5, y: 0.5 + dy * 0.5, z: 0.5 + dz * 0.5 } }
    })
    if (!best) return done('붙일 블록이 옆에 없거나 너무 멀어요')
    bot.state.dig = null
    bot.state.place = { slot: item.slot, name: item.name, spot: { ...spot }, click: best.sup, face: best.face, clickPos: best.clickPos, still: true, waitMs: quick ? 700 : 3000, phase: 'start', done }
    bot.log('dig', `블록 놓기 시작: ${item.name} → (${spot.x}, ${spot.y}, ${spot.z}) 자리 (${blockInfo(spot.x, spot.y, spot.z)?.name || '?'})`)
  }
  function sendPlace (p) {
    const it = bot.state.inventory[p.slot]
    if (!it) return
    selectSlot(p.slot); swingArm()
    const tx = { ...bot.useItemData(p.slot, it.raw, true), action_type: 'click_block', block_position: { ...p.click }, face: p.face ?? 1, click_pos: p.clickPos || { x: 0.5, y: 1, z: 0.5 }, block_runtime_id: bot.state.world.runtimeIdAt(p.click.x, p.click.y, p.click.z) ?? 0 }
    p.sentAt = Date.now(); p.phase = 'wait'
    bot.log('dig', `블록 놓기 보냄: (${p.click.x}, ${p.click.y}, ${p.click.z}) ${p.face ?? 1}번 면, 내 위치 ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
    bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: tx } })
  }
  // one tick of placing; returns the jump input for this player_auth_input: 'start' | 'hold' | undefined
  function placeTick (p) {
    const me = bot.state.me
    if (p.still) { // look at the spot and click once
      const c = { x: p.spot.x + 0.5, y: p.spot.y + 0.5, z: p.spot.z + 0.5 }
      me.yaw = bot.yawTo(me.pos, c); me.pitch = Math.max(-89, Math.min(89, -Math.atan2(c.y - me.pos.y, Math.hypot(c.x - me.pos.x, c.z - me.pos.z)) * 180 / Math.PI))
      bot.state.faceUntil = Date.now() + 1000
      if (p.phase === 'start') sendPlace(p)
      return undefined
    }
    me.pitch = 89; bot.state.faceUntil = Date.now() + 1000
    let jump
    // our own jump arc (vanilla: 0.42 up, gravity 0.08, drag 0.98), holding jump the whole way up
    if (p.phase === 'start') { p.vy = 0.42; p.phase = 'rising'; jump = 'start' } else if (p.phase === 'rising') jump = 'hold'
    if (p.vy != null) {
      me.pos.y += p.vy; p.vy = (p.vy - 0.08) * 0.98
      const placed = !blockInfo(p.spot.x, p.spot.y, p.spot.z)?.air
      const floor = p.y0 + (placed ? 1 : 0)
      if (p.vy < 0 && me.pos.y <= floor) { me.pos.y = floor; p.vy = null }
    }
    // place at the top of the jump (~1.25 up), so the server also has our feet clear of the spot
    if (p.phase === 'rising' && me.pos.y - p.y0 >= 1.05 && p.vy <= 0.05) sendPlace(p)
    return jump
  }
  function checkPlace () {
    const p = bot.state.place
    if (!p) return
    p.startedAt = p.startedAt || Date.now()
    // never got as far as clicking (live: a jump that never got high enough left the bot standing there 6+ minutes)
    if (p.phase !== 'wait' && Date.now() - p.startedAt > 6000) { bot.state.place = null; bot.log('dig', '블록 놓기 실패: 6초 안에 놓지 못했어요'); p.done('timeout'); return }
    if (p.phase !== 'wait') return
    const now = blockInfo(p.spot.x, p.spot.y, p.spot.z)
    if (now && !now.air && !/water|lava/.test(now.name) && p.vy == null) {
      bot.state.place = null
      const it = bot.state.inventory[p.slot]
      // the server often doesn't tell us; when it did (live, placing cobblestone: the whole inventory right after),
      // taking one off again put us one short and the next placement was refused
      if (it && !(bot.state.invAt >= p.sentAt)) bot.state.inventory[p.slot] = it.count > 1 ? { ...it, count: it.count - 1, raw: { ...it.raw, count: it.count - 1 } } : null
      bot.log('dig', `블록 놓기 성공: ${now.name} (${p.spot.x}, ${p.spot.y}, ${p.spot.z}), 내 위치 ${bot.fmt(bot.toFeet(bot.state.me.pos))}`)
      p.done('ok')
    } else if (Date.now() - p.sentAt > (p.waitMs || 3000)) {
      bot.state.place = null
      bot.log('dig', `블록 놓기 실패: ${(p.waitMs || 3000) / 1000}초 기다려도 (${p.spot.x}, ${p.spot.y}, ${p.spot.z}) 그대로예요`)
      bot.askInventory() // (often the held stack we sent no longer matched the server's: get the real inventory before the next try)
      p.done('refused')
    }
  }
  if (process.env.BOT_TEST) global.__botBlocks = { digBlock, placeUnderFeet, placeAt }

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

  // durability left (0..1) of a tool/weapon/armor piece, or null for things that don't wear
  function toolLeft (it) {
    const max = it && bot.state.world.registry.itemsByName[it.name]?.maxDurability
    if (!max) return null
    return (max - (Number(bot.nbtVal(bot.itemNbt(it.raw).Damage)) || 0)) / max
  }

 // a walkable area closed all round, up to this many cells, is a pit (bigger: probably fine)
  const NATURAL = /^(\w*leaves\d?|\w+_ore|\w+_log|\w+_stem|soul_sand|gravel|sand|red_sand|dirt|grass_block|coarse_dirt|podzol|rooted_dirt|dirt_with_roots|mud|clay|mycelium|moss_block|stone|andesite|diorite|granite|tuff|calcite|deepslate|cobbled_deepslate|sandstone|red_sandstone|netherrack|soul_soil|dripstone_block|snow_block|(\w+_)?terracotta)$/
  const DIRS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]]

  return { DIRS4, FACE_DIRS, NATURAL, bestToolFor, blockInfo, canSeeBlock, canSeeMob, checkDig, checkPlace, clearLine, clearShot, clickBlock, digBlock, digFace, digSec, digTick, feetCell, findVisible, placeAt, placeTick, placeUnderFeet, placeableSlot, selectSlot, toolLeft, takesUse }
}
