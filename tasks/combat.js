// combat: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job } = require('../brain')

module.exports = function install (bot) {
  // ---- bow ----
  // Hold the bow and "use" it (the way eating works on this server: click_air + start_using_item), keep aiming at
  // the target for a full draw (1s), then let go (item_release 'release'). The arrow's drop is aimed for.
  const ARROW_SPEED = 3 // blocks per tick at a full draw
  const ARROW_GRAVITY = 0.05
  const bowSlot = () => bot.state.inventory.findIndex(it => it?.name === 'bow')
  const arrowCount = () => bot.state.inventory.reduce((n, it) => n + (it && /^arrow$|_arrow$/.test(it.name) ? it.count : 0), 0)
  const hasBow = () => bowSlot() >= 0 && arrowCount() > 0
  // pitch (Bedrock: negative = up) to hit a point dx away horizontally and dy higher, or null when out of range
  // the flatter of the two angles that put the arrow at (dx across, dy up), flown tick by tick as the game does: move,
  // slow by 1%, fall 0.05 (live 2026-12-25: the drag-free sum aimed long shots a little high and short — misses grew with distance)
  function arrowHeight (deg, dx) {
    const a = deg * Math.PI / 180; let vx = ARROW_SPEED * Math.cos(a); let vy = ARROW_SPEED * Math.sin(a); let x = 0; let y = 0
    for (let t = 0; t < 120 && x < dx; t++) { const nx = x + vx; const ny = y + vy; if (nx >= dx) return y + (ny - y) * (dx - x) / (nx - x); x = nx; y = ny; vx *= 0.99; vy = vy * 0.99 - ARROW_GRAVITY }
    return -Infinity
  }
  function arrowPitch (dx, dy) {
    let lo = Math.atan2(dy, dx) * 180 / Math.PI - 1; let hi = null // (up from the straight line: the flatter way)
    for (let d = Math.max(lo + 1, -85); d <= 85; d += 5) if (arrowHeight(d, dx) >= dy) { hi = d; break } // (a steep one never gets that far)
    if (hi == null) return null
    if (arrowHeight(lo, dx) > dy) lo = -89
    for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (arrowHeight(mid, dx) < dy) lo = mid; else hi = mid }
    return -(lo + hi) / 2
  }
  bot.state.bow = null // { slot, startedAt, flagSent, targetId }
  // one step of shooting at mob `id` (call every few ticks while it's the target); true while busy with the bow
  // a player (or one of our bots) near the line from us to the target, closer than it: don't shoot
  function someoneInTheWay (target) {
    const a = bot.state.me.pos; const d = bot.dist3d(a, target)
    for (const [, e] of bot.state.entities) {
      if (!e.pos || !e.name || e.name === bot.myName()) continue
      const p = { x: e.pos.x, y: e.pos.y - 0.8, z: e.pos.z } // their middle (entity pos is at the eyes for players)
      const t = ((p.x - a.x) * (target.x - a.x) + (p.y - a.y) * (target.y - a.y) + (p.z - a.z) * (target.z - a.z)) / (d * d)
      if (t < -0.05 || t > 1.05) continue
      const q = { x: a.x + (target.x - a.x) * t, y: a.y + (target.y - a.y) * t, z: a.z + (target.z - a.z) * t }
      if (bot.dist3d(p, q) < 1.5) return e.name
    }
    return null
  }
  function bowStep (id, mob) {
    const now = Date.now()
    const center = { x: mob.pos.x, y: mob.pos.y + 1.0, z: mob.pos.z }
    const blocker = someoneInTheWay(center)
    if (blocker) { // hold the shot (keep drawing if we are) until they're out of the way
      if (now - (bot.state.bowBlockedSaidAt || 0) > 5000) { bot.state.bowBlockedSaidAt = now; bot.log('info', `${blocker} 님이 앞에 있어서 활을 안 쏴요`) }
      if (!bot.state.bow) return true
      bot.state.bow.startedAt = Math.min(bot.state.bow.startedAt, now - 1100) // fully drawn: shoot as soon as it's clear
      return true
    }
    const dx = bot.dist2d(bot.state.me.pos, center); const dy = center.y - bot.state.me.pos.y
    const pitch = arrowPitch(Math.max(0.5, dx), dy)
    if (pitch == null) { cancelBow(); return false }
    const B = bot.state.bow
    const fy = bot.yawTo(bot.state.me.pos, center)
    // the lock (held still for the server to catch up) goes once the target has moved off it: kept, it froze the aim
    // for the whole wait for a good moment and arrows flew 5–140° off (live 2026-12-26: 82 misses, most aimed right)
    if (B?.lock && (Math.abs(((B.lock.yaw - fy) % 360 + 540) % 360 - 180) > 1 || Math.abs(B.lock.pitch - pitch) > 1) && now - B.lock.at > 150) B.lock = null
    if (B?.lock) { bot.state.me.yaw = B.lock.yaw; bot.state.me.pitch = B.lock.pitch } else { bot.state.me.yaw = fy; bot.state.me.pitch = pitch }
    bot.state.faceUntil = now + 800
    if (!B) {
      if (now - (bot.state.bowLastAt || 0) < 400) return true
      const slot = bowSlot()
      if (slot < 0 || !arrowCount()) return false
      if (!holdWeapon({ slot, it: bot.state.inventory[slot] })) return true // into the hotbar first
      bot.state.bow = { slot: bot.state.selectedSlot, startedAt: now, flagSent: false, targetId: id }
      bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: bot.useItemData(bot.state.selectedSlot, bot.state.inventory[bot.state.selectedSlot].raw, false) } })
      return true
    }
    if (now - B.startedAt < 1100) return true // still drawing
    // let go only once the server has this aim: the release goes out before this tick's own rotation, so the arrow flew
    // where we faced a tick ago — while walking, the way we walked (live 2026-12-24: 134 arrows, ~29 hits on a wither)
    const R = bot.state.sentRot
    // (within 1° — 2.5 was 1.2 blocks off at 28. Walking or tracking, the aim moves every tick: it's held still for a
    //  moment so the server catches up, then out it goes)
    if (R && (Math.abs(((R.yaw - bot.state.me.yaw) % 360 + 540) % 360 - 180) > 1 || Math.abs(R.pitch - bot.state.me.pitch) > 1) && now - B.startedAt < 4000) {
      if (!B.lock) B.lock = { yaw: bot.state.me.yaw, pitch: bot.state.me.pitch, at: now }; else if (now - B.lock.at > 300) B.lock = null
      return true
    }
    if (mob.hold) return true // (not now, however long we've held it: witherAim)
    // the target darting about: hold the full draw (it keeps) for a moment it's slow — live 2026-12-25, 256 arrows at
    // withers: 44% hit while it hung still, 10–16% while it moved 3+ blocks in the last 0.4 s
    if (mob.steady === false && now - B.startedAt < (mob.patience || 5000)) return true
    bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_release', actions: [], transaction_data: { action_type: 'release', hotbar_slot: B.slot, held_item: bot.state.inventory[B.slot]?.raw || { network_id: 0 }, head_pos: bot.state.me.pos, hand: 'main_hand' } } })
    bot.log('info', `활을 쐈어요: ${bot.mobLabel(bot.shortName(mob.type))} (${dx.toFixed(1)}블록, 각도 ${(-pitch).toFixed(1)}°)`)
    bot.state.bow = null; bot.state.bowLastAt = now
    if (bot.state.hunt) bot.state.hunt.shots = (bot.state.hunt.shots || 0) + 1
    return true
  }
  // stop drawing without shooting: put something else in hand (letting go would fire the arrow at whatever pull it had —
  // live: the draw was cut off every 0.25s and weak arrows dropped short of the wither, asked to fix)
  function cancelBow () {
    const B = bot.state.bow
    if (!B) return
    bot.state.bow = null
    const inv = bot.state.inventory
    let k = inv.findIndex((it, i) => i < 9 && i !== B.slot && it && /_(sword|axe)$/.test(it.name))
    if (k < 0) k = inv.findIndex((it, i) => i < 9 && i !== B.slot && it)
    if (k < 0) k = (B.slot + 1) % 9
    bot.client.queue('mob_equipment', { runtime_entity_id: BigInt(bot.state.me.runtimeId), item: inv[k]?.raw || { network_id: 0 }, slot: k, selected_slot: k, window_id: 'inventory' })
    bot.state.selectedSlot = k
  }
  // ---- shield ----
  // A shield goes in the left hand (offhand). Like a player we open our inventory screen first and move it there with
  // an inventory request (the server refused moving armor without the screen open). It's raised by sneaking when a
  // hostile mob is close (and between our own hits) or a skeleton-type mob has us in sight.
  const hasShieldOff = () => bot.state.windows?.offhand?.[0]?.name === 'shield'
  function shieldTick () {
    if (bot.data.settings.combat?.shield === false || bot.state.dead || !bot.state.spawned) { bot.state.shieldUp = false; bot.state.hadShield = false; return } // (hadShield: not "broke" while the offhand isn't known yet after joining)
    if (bot.state.hadShield && !hasShieldOff() && !bot.state.offhandMove && !bot.state.inventory.some(it => it?.name === 'shield')) {
      bot.log('warn', '방패가 부서졌어요'); bot.notify('방패가 부서졌어요. 새 방패를 주세요')
    }
    bot.state.hadShield = hasShieldOff()
    if (!hasShieldOff()) {
      bot.state.shieldUp = false
      const i = bot.state.inventory.findIndex(it => it?.name === 'shield')
      if (i >= 0 && !bot.state.offhandMove && !bot.state.chestTask && Date.now() - (bot.state.offhandFailAt || 0) > 60000) moveToOffhand(i) // (with a chest open the server refuses it)
      return
    }
    // only when standing about: not while using something (sneaking + a chest / bed doesn't open it), and not while
    // walking anywhere (sneaking slows us to a crawl) — the shield never holds up anything else we're doing
    if (bot.brain.any('holdsShield')) { bot.state.shieldUp = false; return }
    if (bot.state.boss?.alone && !bot.state.boss.half) { bot.state.shieldUp = false; return } // (alone against a wither: on our feet — raised we crawl, and its skulls hit)
    const feet = bot.toFeet(bot.state.me.pos)
    let threat = null
    for (const mob of bot.state.mobs.values()) {
      const t = bot.shortName(mob.type)
      if (!bot.HOSTILE_IDS.includes(t) || !bot.canSeeMob(mob)) continue
      const d = bot.dist3d(mob.pos, feet)
      if ((d < 4 || (/skeleton|stray|bogged|parched|pillager|^piglin$/.test(t) && d < 16)) && (!threat || d < threat.d)) threat = { mob, d }
    }
    let up = !!threat
    // attacking comes first: something to hit within reach (or being walked up to) → shield down, hit it
    const h = bot.state.hunt
    // (fighting what's round us: shield down while something's in reach — hits first)
    if (up && bot.state.guard && bot.data.settings.combat?.shieldHit === false && threatsNear(bot.REACH + 0.5).some(n => n.reach <= bot.REACH + 0.3)) up = false
    if (up && h) {
      const tm = bot.state.mobs.get(h.id)
      if (tm && (bot.gotoTarget?.hunt || bot.dist3d(bot.state.me.pos, { x: tm.pos.x, y: tm.pos.y + 0.8, z: tm.pos.z }) <= bot.REACH + 0.5)) up = false
    }
    // (a wither fight, on our way somewhere: at a run — live 2026-12-24: a skeleton in sight, shield up, 12 s for the 14
    //  blocks to a wither that stood still, and no faster away from it)
    if (up && bot.state.boss && bot.gotoTarget) up = false
    // a shield only stops what comes from the front: face the closest threat while it's up
    if (up && threat && !bot.gotoTarget && !bot.followTarget) { bot.state.me.yaw = bot.yawTo(bot.state.me.pos, threat.mob.pos); bot.state.me.pitch = 0; bot.state.faceUntil = Date.now() + 500 }
    bot.state.shieldUp = up
  }
  // ways to name our own slots in an inventory request; which one this server takes is learned (data.invSlotStyle)
  // live (1.26.65): 'combined' → 49 (bad source slot), 'split' with offhand slot 0 → 50 (bad destination slot)
  const INV_STYLES = ['split1', 'split1_screen', 'split', 'split_screen']
  function invSlotRef (slot, stackId, style) {
    const cid = style.startsWith('split') ? (slot < 9 ? 'hotbar' : 'inventory') : 'hotbar_and_inventory'
    return { slot_type: { container_id: cid, dynamic_container_id: undefined }, slot, stack_id: stackId ?? 0 }
  }
  function moveToOffhand (slot, tryNo = 0) {
    const it = bot.state.inventory[slot]
    if (!it) { bot.state.offhandMove = null; return }
    // just picked up (the server didn't tell us the slot / stack id): ask for the real inventory first
    if (it.guessed) {
      bot.askInventory()
      bot.state.offhandFailAt = Date.now() - 59000 // look again in ~1s (the inventory comes right back)
      bot.log('inv', '방패를 방금 주워서 서버 확인을 기다려요')
      return
    }
    const styles = bot.data.invSlotStyle ? [bot.data.invSlotStyle, ...INV_STYLES.filter(x => x !== bot.data.invSlotStyle)] : INV_STYLES
    const style = styles[tryNo]
    if (!style) { bot.state.offhandMove = null; bot.state.offhandFailAt = Date.now(); bot.log('warn', '방패를 왼손에 들지 못했어요 (어떤 방식도 서버가 받아주지 않았어요)'); closeInvScreen(); return }
    bot.state.offhandMove = { slot, at: Date.now(), tryNo }
    if (tryNo === 0) bot.log('info', `방패를 왼손에 들게요 (${slot + 1}번 칸)`)
    const go = () => {
      const id = bot.state.nextRequestId; bot.state.nextRequestId -= 2
      const source = invSlotRef(slot, it.raw.stack_id, style)
      const destination = { slot_type: { container_id: 'offhand', dynamic_container_id: undefined }, slot: style.startsWith('split1') ? 1 : 0, stack_id: 0 }
      const request = { request_id: id, actions: [{ type_id: 'place', legacy_type_id: 1, count: 1, source, destination }], custom_names: [], cause: 'chat_public' }
      const entry = { offhand: true, slot, style, tryNo, method: bot.data.dropMethod === 'auth' ? 'auth' : 'packet', request }
      bot.state.pendingStacks.set(id, entry)
      bot.log('inv', `왼손 옮기기 시도 ${tryNo + 1}: 방식 ${style}`)
      bot.sendStackRequest(entry)
    }
    // some styles with our inventory screen open (like a player does it)
    if (style.endsWith('_screen') && bot.state.invScreen == null) {
      bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false })
      setTimeout(go, 300)
    } else go()
    setTimeout(() => { if (bot.state.offhandMove?.tryNo === tryNo && bot.state.offhandMove?.slot === slot) moveToOffhand(slot, tryNo + 1) }, 3000)
  }
  function closeInvScreen () {
    if (bot.state.invScreen == null) return
    bot.client.queue('container_close', { window_id: bot.state.invScreen, window_type: 'inventory', server: false })
    bot.state.invScreen = null
  }
  function finishOffhand (entry, r) {
    if (r.status !== 'ok') { bot.log('inv', `왼손 옮기기 거절 (${entry.style}, ${r.status})`); bot.state.offhandMove = null; moveToOffhand(entry.slot, entry.tryNo + 1); return }
    bot.state.offhandMove = null
    if (bot.data.invSlotStyle !== entry.style) { bot.data.invSlotStyle = entry.style; bot.saveData(); bot.log('info', `인벤토리 요청 방식: ${entry.style} (서버가 받아줬어요)`) }
    if (r.status === 'ok') {
      const it = bot.state.inventory[entry.slot]
      bot.state.windows.offhand = [it ? { ...it, count: 1 } : null]
      bot.state.inventory[entry.slot] = it && it.count > 1 ? { ...it, count: it.count - 1 } : null
      bot.log('info', '방패를 왼손에 들었어요'); bot.notify('방패를 왼손에 들었어요')
    } else { bot.state.offhandFailAt = Date.now(); bot.log('warn', `방패를 왼손에 들지 못했어요 (서버가 거절, ${r.status})`) }
    closeInvScreen()
  }
  // move the weapon into the hotbar (it may be in the backpack) and hold it; true when it's in hand
  // bring w (a backpack slot) into the hotbar. A full hotbar: the hotbar item we need least goes to an empty
  // backpack slot first, then w takes its place — both as plain moves in one request (live: the server refused
  // 'swap' with 49 every time, the bot stood still for minutes trying to get cobblestone into its hand)
  function holdWeapon (w) {
    if (w.slot < 9) { bot.selectSlot(w.slot); return true }
    if (bot.state.weaponMove) return false
    const inv = bot.state.inventory
    const keep = it => it && (/_(sword|axe|pickaxe|shovel)$|^(bow|shield|cobblestone|torch)$/.test(it.name) || bot.FOOD.has(it.name))
    let to = inv.slice(0, 9).findIndex(x => !x)
    if (to < 0) { to = 8; for (let k = 8; k >= 0; k--) if (!keep(inv[k])) { to = k; break } }
    const dst = inv[to]
    const spare = dst ? inv.findIndex((x, k) => k >= 9 && k < 36 && !x) : -1
    const id = bot.state.nextRequestId; bot.state.nextRequestId -= 2
    const slotOf = k => ({ container_id: k < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined })
    const place = (from, it, dest, n) => ({ type_id: 'place', legacy_type_id: 1, count: n, source: { slot_type: slotOf(from), slot: from, stack_id: it.raw.stack_id ?? 0 }, destination: { slot_type: slotOf(dest), slot: dest, stack_id: 0 } })
    let actions
    if (!dst) actions = [place(w.slot, w.it, to, w.it.count || 1)]
    else if (spare >= 0) actions = [place(to, dst, spare, dst.count || 1), place(w.slot, w.it, to, w.it.count || 1)]
    else actions = [{ type_id: 'swap', legacy_type_id: 2, source: { slot_type: slotOf(w.slot), slot: w.slot, stack_id: w.it.raw.stack_id ?? 0 }, destination: { slot_type: slotOf(to), slot: to, stack_id: dst.raw?.stack_id ?? 0 } }]
    const request = { request_id: id, actions, custom_names: [], cause: 'chat_public' }
    const entry = { weapon: true, from: w.slot, to, spare: dst && spare >= 0 ? spare : null, method: bot.data.dropMethod === 'auth' ? 'auth' : 'packet', request }
    bot.state.weaponMove = entry
    bot.state.pendingStacks.set(id, entry)
    bot.log('info', `단축바로 옮겨요: ${bot.itemLabel(w.it.name)} (${w.slot + 1}번 칸 → ${to + 1}번 칸${dst ? `, ${bot.itemLabel(dst.name)}은(는) ${spare >= 0 ? `${spare + 1}번 칸으로` : '맞바꿔요'}` : ''})`)
    // moves inside our own inventory: with our inventory screen open, like a player (live: without it → 50)
    if (bot.state.invScreen == null) {
      bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false })
      setTimeout(() => bot.sendStackRequest(entry), 300)
    } else bot.sendStackRequest(entry)
    setTimeout(() => { if (bot.state.weaponMove === entry) { bot.state.weaponMove = null; bot.state.pendingStacks.delete(id) } }, 4000)
    return false
  }
  function finishWeaponMove (entry, ok) {
    if (bot.state.weaponMove === entry) bot.state.weaponMove = null
    if (!bot.state.offhandMove) closeInvScreen()
    if (!ok) { bot.log('warn', '아이템을 단축바로 옮기지 못했어요'); bot.askInventory(); return } // (usually stack ids we only guessed: get the real ones)
    const inv = bot.state.inventory
    if (entry.spare != null) { inv[entry.spare] = inv[entry.to]; inv[entry.to] = inv[entry.from]; inv[entry.from] = null; return }
    const a = inv[entry.from]; inv[entry.from] = inv[entry.to]; inv[entry.to] = a
  }
  // the target we'd go for now, or null: { id, mob, kind }
  // a mob got hurt: if the player we follow swung just now and it's within their reach, they hit it — we go for it too
  function onMobHurt (id) {
    if (Date.now() - (bot.state.mobs.get(id)?.ourHitAt || 0) < 1000) bot.state.landedAt = Date.now() // (our hits do get through: tasks/road.js losing)
    if (!bot.followTarget || Date.now() - (bot.state.followSwingAt || 0) > 700) return
    const mob = bot.state.mobs.get(id); const pl = bot.findPlayer(bot.followTarget)
    if (!mob || !pl?.pos || mob.named) return // a name tag: never attacked, whoever hits it
    if (bot.dist3d(pl.pos, { x: mob.pos.x, y: mob.pos.y + 0.8, z: mob.pos.z }) > 6) return
    if (bot.state.assist?.id !== id) bot.log('info', `${bot.followTarget} 님이 때린 ${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 같이 공격해요`)
    bot.state.assist = { id, at: Date.now() }
  }
  function pickTarget (maxDist, kinds) {
    const feet = bot.toFeet(bot.state.me.pos)
    let best = null
    for (const [id, mob] of bot.state.mobs) {
      const t = bot.shortName(mob.type)
      const kind = bot.MELEE_TARGETS.has(t) ? 'combat' : bot.FOOD_ANIMALS.has(t) ? 'food' : null
      if (!kind || !kinds.includes(kind)) continue
      if (mob.named) continue // a name tag: someone's, never attacked (hostile or not)
      if (Math.abs(mob.pos.y - feet.y) > 4) continue
      const d = bot.dist3d(mob.pos, feet)
      if (d > maxDist || !bot.canSeeMob(mob)) continue
      if (kind === 'food' && !bot.wildAnimal(mob)) continue
      if ((bot.state.huntGaveUp?.get(id) || 0) > Date.now()) continue
      if (!best || d < best.d) best = { id, mob, kind, d }
    }
    return best
  }
  function onMobGone (id, mob) {
    noteKill(mob)
    const h = bot.state.hunt
    if (!h || h.id !== id) return
    if (h.hits > 0 || h.shots > 0) {
      bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 잡았어요 (${h.hits}번 때림${h.shots ? `, 화살 ${h.shots}발` : ''})`)
      bot.state.loot = { pos: { ...mob.pos }, until: Date.now() + 8000 }
    }
    bot.state.hunt = null
    if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
  }
  // every 5 ticks
  function huntTick () {
    if (bot.state.keptDirty && Date.now() - (bot.state.keptSavedAt || 0) > 10000) { bot.state.keptDirty = false; bot.state.keptSavedAt = Date.now(); bot.saveData() }
    if (!bot.state.me.pos || !bot.state.spawned) return
    if (bot.busyOtherwise()) return // (hitting back what's on us meanwhile: guardTick)
    const now = Date.now()
    const combat = bot.combatOn()
    const strong = bot.bestWeapon()
    const meleeOk = !!(strong && strong.tier >= 4)
    const bowOk = hasBow()
    const ranged = bot.data.settings.combat?.style === 'ranged'
    // combat mode with nothing to fight with: ask for it now and then (what fits the preferred style)
    if (combat && !meleeOk && !bowOk) {
      if (now - (bot.state.combatAskAt || 0) > 30 * 60000) {
        bot.state.combatAskAt = now
        bot.say(ranged ? '전투 모드(원거리)예요. 활과 화살을 주세요 (다이아몬드 이상 검·도끼도 돼요)' : '전투 모드예요. 다이아몬드 이상 검이나 도끼를 주세요 (활과 화살도 돼요)')
      }
    }
    const canFight = combat && (meleeOk || bowOk)
    if (bot.state.bow && !bot.state.bow.pest && !bot.state.huntOrder && !bot.state.guard && !bot.state.boss && (!bot.state.hunt || bot.state.hunt.id !== bot.state.bow.targetId)) cancelBow() // (the hunt order, guardTick and the wither fight shoot on their own)
    const sword = bot.bestWeapon(['sword'])
    // starving with nothing to eat: hunt even without a stone sword (by hand, or whatever we hold) — live: walked a long
    // way hungry with no food and starved
    const starving = bot.state.me.hunger != null && bot.state.me.hunger <= 6 && bot.foodCount() === 0
    const canHunt = bot.data.settings.combat?.hunt !== false && ((sword && sword.tier >= 2 && bot.foodCount() <= (bot.data.settings.combat?.huntBelow ?? 8)) || starving)
    if (starving && canHunt && !bot.state.huntStarvingSaid) { bot.state.huntStarvingSaid = true; bot.log('info', '배고픈데 먹을 게 없어서 근처 동물을 잡아 볼게요') }
    if (!starving) bot.state.huntStarvingSaid = false
    // hurt: no hunting animals until we heal (what's on us is hit back by guardTick)
    const hurt = bot.state.me.health != null && bot.state.me.health <= bot.COMBAT_MIN_HEALTH
    if (hurt && bot.state.hunt?.kind === 'food') { bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
    if (hurt) return
    const moving = bot.onTheMove()
    // the player we follow hit a mob: go for it (combat mode or not, with whatever we have), then follow on
    const A = bot.state.assist
    if (A) {
      const am = bot.state.mobs.get(A.id); const pl = bot.followTarget ? bot.findPlayer(bot.followTarget) : null
      if (!am || !pl?.pos || am.named || now - A.at > 20000 || bot.dist2d(am.pos, pl.pos) > 16 || bot.dist3d(am.pos, bot.toFeet(bot.state.me.pos)) > guardRange() + 1) {
        bot.state.assist = null
        if (bot.state.hunt?.kind === 'assist') { bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
      } else if (bot.state.hunt?.id !== A.id) {
        if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
        bot.state.hunt = { id: A.id, kind: 'assist', since: now, hits: 0, lastHit: 0 }
      }
    }
    // the current target: still there and worth it?
    let h = bot.state.hunt
    if (h) {
      const mob = bot.state.mobs.get(h.id)
      const tooLong = now - h.since > (h.kind === 'food' ? 30000 : 60000)
      if (!mob || tooLong || (h.kind === 'combat' && !canFight) || (h.kind === 'food' && !canHunt && h.hits === 0)) {
        if (mob && tooLong) { bot.state.huntGaveUp = bot.state.huntGaveUp || new Map(); bot.state.huntGaveUp.set(h.id, now + 120000); bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 못 잡아서 그만둬요`) }
        bot.state.hunt = h = null
        if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
      }
    }
    if (!h) {
      // (hostile mobs: never gone after here — guardTick hits what comes within combat.range, !hunt goes after them.
      //  Asked for 2026-12-12: chasing magma cubes in the nether took bots down to the lava sea)
      const kinds = canHunt && !moving && !bot.state.road ? ['food'] : []
      if (!kinds.length) return lootOrRoam(canFight, moving)
      const t = pickTarget(12, kinds)
      if (!t) return lootOrRoam(canFight, moving)
      h = bot.state.hunt = { id: t.id, kind: t.kind, since: now, hits: 0, lastHit: 0 }
      bot.log('info', `${t.kind === 'combat' ? '싸울' : '사냥할'} 상대: ${bot.mobLabel(bot.shortName(t.mob.type))} (${t.d.toFixed(1)}블록)`)
    }
    const mob = bot.state.mobs.get(h.id)
    if (mob.named) { bot.log('info', `${bot.mobLabel(bot.shortName(mob.type))}에 이름표가 있어서 그만둬요`); bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; return }
    const w = h.kind === 'combat' || h.kind === 'assist' ? strong : (sword || bot.bestWeapon())
    const chase = h.kind === 'assist' // following, but going after what the player hit
    const center = { x: mob.pos.x, y: mob.pos.y + Math.min(0.8, (mob.height || 1.6) / 2), z: mob.pos.z }
    // big ones (magma cubes, slimes) are hit from further away: their body is wider (live: a big magma cube in range
    // wasn't hit — the middle was over 3 away)
    const reach = bot.dist3d(bot.state.me.pos, center) - Math.max(0, ((mob.width || 0.6) - 0.6) / 2)
    // the bow: preferred (ranged style) and the mob isn't right on us with a sword in hand, or the only weapon we have
    const useBow = (h.kind === 'combat' || chase) && bowOk && (!moving || chase) && ((ranged && !(reach <= bot.REACH && meleeOk)) || !meleeOk)
    if (useBow && reach <= 22 && bot.canSeeMob(mob)) {
      if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
      if (bowStep(h.id, mob)) return
    }
    if (bot.state.bow) cancelBow()
    if (useBow && reach > 22) { // too far for a good shot: walk closer
      if (!bot.gotoTarget) { bot.startGoto({ x: mob.pos.x, z: mob.pos.z }, { silent: true, task: true, timeoutSec: 30, keepFollow: chase }); if (bot.gotoTarget) bot.gotoTarget.hunt = true }
      return
    }
    if (h.kind === 'combat' && !meleeOk) return // bow only, and no shot right now
    if (reach <= bot.REACH) {
      if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
      if (w && !holdWeapon(w)) return
      if (now - h.lastHit >= bot.HIT_EVERY_MS) { h.lastHit = now; h.hits++; hitEntity(h.id, center) }
      return
    }
    // out of reach: on the move we don't chase (it was in reach a moment ago); else walk up to it
    if (moving && !chase) { bot.state.hunt = null; return }
    if (h.defend) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; return } // hurt: hit back what's in reach, never walk after it (live: followed a knocked-back husk into another one and died)
    if (h.kind !== 'food' && !(chase && bot.dist3d(mob.pos, bot.toFeet(bot.state.me.pos)) <= guardRange() + 1)) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; return } // (animals for food are walked up to; what the player hit only within our range)
    // right next to it (above or below: in deep water, down a hole) and still out of reach: give up on it for now
    if (bot.dist2d(bot.state.me.pos, mob.pos) < 1.8) {
      h.closeSince = h.closeSince || now
      if (now - h.closeSince > 3000) {
        bot.state.huntGaveUp = bot.state.huntGaveUp || new Map(); bot.state.huntGaveUp.set(h.id, now + 120000)
        bot.log('info', `${bot.withI(bot.mobLabel(bot.shortName(mob.type)))} 손에 안 닿아요 (높이 차이 ${(mob.pos.y - bot.toFeet(bot.state.me.pos).y).toFixed(1)}블록). 그만둬요`)
        bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
      }
      return
    }
    h.closeSince = 0
    if (!bot.gotoTarget || bot.gotoTarget.hunt) {
      if (!bot.gotoTarget) bot.startGoto({ x: mob.pos.x, z: mob.pos.z }, { silent: true, task: true, timeoutSec: 30, keepFollow: chase })
      if (bot.gotoTarget) { bot.gotoTarget.hunt = true; bot.gotoTarget.x = mob.pos.x; bot.gotoTarget.z = mob.pos.z }
    }
  }
  // ---- guarding: hostile mobs that come close (every tick) ----
  // Asked for (2026-12-12): no going after mobs in any situation — only what comes within combat.range (4 blocks by
  // default) is dealt with; !hunt is for going after them. Built for many at once:
  //  - each mob can only be hurt every ~0.5s (its own invulnerability), so we keep a clock per mob and spread our hits:
  //    every tick the closest one in reach whose clock is up gets hit — 10 zombies round us all take hits in turn
  //  - standing about (or hunting), a melee mob closer than KITE_NEAR gets us to step one cell away from them all
  //    (somewhere safe to stand: no drop, no lava/fire), so they stay at our reach and out of theirs
  // Combat mode off: only what's within reach is hit back. Never while eating, sleeping, digging/placing, running from
  // a creeper (the task table: holdsHunt without letsDefend). Name-tagged mobs never; zombified piglins only when one is
  // right on us (left alone they leave us alone — hitting one sets the whole group on us).
  const KITE_NEAR = 2.6 // (asked for: step back a little as soon as one comes close — was 2.2)
  // ---- critical hits: jump, hit on the way down (Bedrock: 1.5× damage while falling) — asked for, faster kills ----
  // The jump is our own arc (like stepping up a block: 0.42 up, gravity 0.08, drag 0.98), run as a BODY row (hopTick)
  // so walking waits. Only standing free, on the ground, nothing over our head, not in water. While going up we hold
  // our hits; on the way down (~0.3s) everything in reach whose clock is up gets hit — all of them crits.
  bot.state.hop = null // { vy, y0, falling }
  function canHop () {
    const why = hopBlocked(); if (why && bot.state.guard && !bot.state.guard.noHopSaid) { bot.state.guard.noHopSaid = true; bot.log('info', `치명타 점프 못 해요: ${why}`) }
    return !why
  }
  const canHopQuiet = () => !hopBlocked() || hopBlocked() === 'busy' // (could jump here: no water, floor, room)
  function hopBlocked () {
    if (bot.data.settings.combat?.crit === false || bot.state.hop || bot.state.stepIn || bot.state.eat) return 'busy'
    const pf = bot.state.pf = bot.state.pf || Object.assign(new (require('../pathfinder').Pathfinder)(bot.state.world), { breakLeaves: true }) // (none yet right after joining)
    const c = bot.feetCell()
    if (pf.isWater?.(c.x, c.y, c.z)) return '물속'
    if (!bot.blockInfo(c.x, c.y - 1, c.z)?.solid) return `발밑이 비었어요 (${c.x}, ${c.y - 1}, ${c.z}: ${bot.blockInfo(c.x, c.y - 1, c.z)?.name || '?'})` // (on the ground)
    for (const h of [2, 3]) if (bot.blockInfo(c.x, c.y + h, c.z)?.solid) return '머리 위가 막혔어요' // (room to jump)
    return null
  }
  function hopTick (inputs) {
    const H = bot.state.hop; const me = bot.state.me
    if (H.vy == null) { H.vy = 0.42; H.y0 = me.pos.y; H.at = Date.now(); inputs.push('start_jumping') }
    if (Date.now() - H.at > 1500) { bot.state.hop = null; return false } // (moved by the server mid-jump: give it up)
    if (H.vy > 0) inputs.push('jump_down', 'jumping', 'want_up')
    me.pos = { ...me.pos, y: me.pos.y + H.vy }
    H.vy = (H.vy - 0.08) * 0.98
    H.falling = H.vy < 0
    if (me.pos.y <= H.y0) { me.pos = { ...me.pos, y: H.y0 }; bot.state.hop = null }
    return false
  }
  const guardRange = () => { const r = Number(bot.data.settings.combat?.range); return Number.isFinite(r) && r >= 1 ? r : 4 }
  bot.state.guard = null // { since, hits, last }: fighting what's round us right now (for "what we're doing")
  const mobCenter = mob => ({ x: mob.pos.x, y: mob.pos.y + Math.min(0.8, (mob.height || 1.6) / 2), z: mob.pos.z })
  const reachTo = mob => bot.dist3d(bot.state.me.pos, mobCenter(mob)) - Math.max(0, ((mob.width || 0.6) - 0.6) / 2)
  // Mobs that leave us alone until something sets them off (an enderman looked at, a golem, wolves…): ours to hit once
  // they've hit us (live 2026-12-24: an enderman killed a bot in 10 s during a wither fight — it never hit back). A hit:
  // more than the 1 a second an effect takes, and one of them within 4 blocks → it, for 20 s after
  const NEUTRAL = new Set(['enderman', 'zombie_pigman', 'wolf', 'iron_golem', 'bee', 'llama', 'trader_llama', 'polar_bear', 'panda', 'goat', 'dolphin'])
  function noteAttacker () {
    const h = (bot.state.hurtLog || []).at(-1)
    if (!h || h === bot.state.attackerFor || h.d < 1.3) return
    bot.state.attackerFor = h
    const feet = bot.toFeet(bot.state.me.pos); let best = null
    for (const mob of bot.state.mobs.values()) {
      if (!NEUTRAL.has(bot.shortName(mob.type)) || mob.named) continue
      const d = bot.dist3d(mob.pos, feet); if (d < 4 && (!best || d < best.d)) best = { mob, d }
    }
    // (something always hostile closer than that: that one did it — a wither's skull from afar: only when nothing else fits)
    if (!best) return
    if (!((best.mob.angryAt || 0) > Date.now() - 20000)) bot.log('info', `${bot.withI(bot.mobLabel(bot.shortName(best.mob.type)))} 때려서 맞서 싸워요`)
    best.mob.angryAt = Date.now()
  }
  const angry = mob => (mob.angryAt || 0) > Date.now() - 20000
  // a mob right on us, hitting (eat.js: get it off first)
  const mobOnUs = () => threatsNear(3.2).some(n => n.reach <= bot.REACH && !/creeper|skeleton|witch|pillager/.test(bot.shortName(n.mob.type).replace('wither_skeleton', 'melee')))
  // at the mine (!mine), on another level: a cave below the steps we laid, a ledge above. It can't get at us nor we at it, so
  // the work goes on — unless we've just been hit (live: ten zombies under the stairs, the bot "fought" them for minutes)
  const offLevel = mob => {
    const D = bot.workData(); if (!(D?.kind && D.active && bot.state.road)) return false
    const dy = mob.pos.y - bot.toFeet(bot.state.me.pos).y
    return (dy <= -1.5 || dy >= 2.5) && Date.now() - ((bot.state.hurtLog || []).at(-1)?.at || 0) > 4000
  }
  function threatsNear (r) {
    const feet = bot.toFeet(bot.state.me.pos)
    const out = []
    for (const [id, mob] of bot.state.mobs) {
      const t = bot.shortName(mob.type)
      if ((!bot.MELEE_TARGETS.has(t) && !angry(mob) && !(t === 'creeper' && bot.state.flee)) || mob.named) continue // (a creeper that caught up while we run: a hit knocks it back — any fight, as in the wither's)
      if (Math.abs(mob.pos.y - feet.y) > 3 || (!/skeleton|stray|bogged|parched/.test(t) && offLevel(mob))) continue
      const d = bot.dist3d(mob.pos, feet)
      // (!mine: a calm one is left alone even right on us — live: hitting one that stood in the tunnel set its group on us, 7.8 a hit)
      const D = bot.workData()
      if (t === 'zombie_pigman' && !angry(mob) && (d > 2 || (D?.kind && D.active))) continue
      if (d > r || !bot.canSeeMob(mob)) continue
      out.push({ id, mob, d, reach: reachTo(mob) })
    }
    return out.sort((a, b) => a.d - b.d)
  }
  // a skeleton-type mob within 16 blocks that can see us (it's shooting): the closest, or null
  function archerOnUs () {
    const feet = bot.toFeet(bot.state.me.pos); let best = null
    for (const [id, mob] of bot.state.mobs) {
      if (!/skeleton(?!_horse)|stray|bogged|parched|pillager|witch|^piglin$/.test(bot.shortName(mob.type)) || mob.named || !bot.canSeeMob(mob)) continue
      if ((bot.state.huntGaveUp?.get(id) || 0) > Date.now()) continue
      const d = bot.dist3d(mob.pos, feet)
      if (d < 16 && (!best || d < best.d)) best = { d, id, mob }
    }
    return best
  }
  // the one exception to never going after mobs (asked for 2026-12-12: a skeleton out of range shot bot_3 down to 1
  // heart): a skeleton-type mob within 16 blocks that can see us is walked up to and killed — when we're free (not
  // walking/following/working on something), in combat mode with a real weapon. Never more than 24 blocks from where
  // it started, 30s at most per mob (then 2 minutes left alone).
  bot.state.archerChase = null // { id, from, since }
  function archerChase (meleeOk) {
    const now = Date.now()
    const free = !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.archer) && !bot.busyOtherwise() && !bot.state.road?.retreat && !bot.state.huntOrder
    const A = bot.state.archerChase
    if (A) {
      const mob = bot.state.mobs.get(A.id)
      const over = !mob || !free || !meleeOk || now - A.since > 30000 || bot.dist2d(mob.pos, A.from) > 24
      if (over) {
        if (mob && (now - A.since > 30000 || bot.dist2d(mob.pos, A.from) > 24)) { bot.state.huntGaveUp = bot.state.huntGaveUp || new Map(); bot.state.huntGaveUp.set(A.id, now + 120000); bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 못 잡아서 그만둬요`) }
        if (bot.gotoTarget?.archer) { bot.gotoTarget = null; bot.state.nav = null }
        bot.state.archerChase = null
        return
      }
      if (reachTo(mob) <= bot.REACH - 0.3) { if (bot.gotoTarget?.archer) { bot.gotoTarget = null; bot.state.nav = null }; return } // (in reach: guardTick hits it)
      if (!bot.gotoTarget && !bot.state.stepIn) { bot.startGoto({ x: mob.pos.x, y: Math.floor(mob.pos.y), z: mob.pos.z }, { silent: true, task: true, timeoutSec: 20, yTol: 2 }); if (bot.gotoTarget) { bot.gotoTarget.hunt = true; bot.gotoTarget.archer = true } }
      if (bot.gotoTarget?.archer) { bot.gotoTarget.x = mob.pos.x; bot.gotoTarget.z = mob.pos.z }
      return
    }
    if (!free || !meleeOk) return
    const a = archerOnUs()
    if (!a || a.d <= 3) return
    bot.state.archerChase = { id: a.id, from: bot.toFeet(bot.state.me.pos), since: now }
    bot.log('info', `활을 쏘는 ${bot.mobLabel(bot.shortName(a.mob.type))}에게 가요 (${a.d.toFixed(1)}블록)`)
  }
  // One creeper within 5 blocks and we're sure to beat it: that first, whatever we were at — no running from it (asked for
  // 2026-12-29; at night one kept a bot running for 8 s at a time from a wither, no arrow, no milk: withered 16 → 9, then dead by
  // it). Three hits and it's dead. Sure = a diamond weapon, 12
  // health and diamond armour on (its blast takes up to ~11 through that, should a hit miss), only one of them. Else checkFlee
  // runs as ever (duelAt tells it to leave this one to us).
  function creeperDuel (meleeOk) {
    const S = bot.state; const now = Date.now(); const hp = S.me.health ?? 20
    if (!meleeOk || S.eat || S.dig || S.place || S.escape || S.boat || S.suicide || (S.windows?.armor || []).filter(it => /^(diamond|netherite)_/.test(it?.name || '')).length < 3) return false
    const feet = bot.toFeet(S.me.pos); const list = []
    for (const [id, mob] of S.mobs) {
      if (bot.shortName(mob.type) !== 'creeper' || mob.named || mob.diedAt || Math.abs(mob.pos.y - feet.y) > 3) continue
      const d = bot.dist3d(mob.pos, feet); if (d <= (mob.duelFrom ? 7 : 5.5) && bot.canSeeMob(mob)) list.push({ id, mob, d })
    }
    if (list.length !== 1) return false
    const { id, mob, d } = list[0]
    if (now < (mob.noDuel || 0) || hp < (mob.duelFrom ? 6 : 12)) return false
    mob.duelAt = now
    if (d > 3.6 && !mob.duelFrom) return false // (not here yet: on with the bow, or the way we were going)
    mob.duelFrom = mob.duelFrom || now
    // it lights up within ~3 of us and goes off 1.5 s later, wherever it's knocked to (up to 6 off). The hits still to come (three
    // in all, 0.55 s apart, up to it again after each) don't fit in: away from it now, it goes out, and what we hit counts next time
    // (live 2026-12-29: off at that moment cost 0.5 at most, 12 times; on over holes and steps till it blew up, up to 11)
    const lit = mob.litAt = mob.litAt || (d <= 3.2 ? now : 0); const gap = Math.max(0, reachTo(mob) - bot.REACH)
    const left = Math.max(gap && gap * 180 + 100, bot.HIT_EVERY_MS - (now - (mob.ourHitAt || 0))) + (Math.max(1, 3 - (mob.ourHits || 0)) - 1) * bot.HIT_EVERY_MS
    if (lit ? now - lit < 1100 && now - lit + left > 1350 : now - mob.duelFrom > 1800) { mob.noDuel = now + 2000; mob.duelFrom = 0; mob.duelAt = 0; mob.litAt = 0; return false }
    S.duelAt = now // (eat.js: the milk after it)
    if (!mob.duelSaid) { mob.duelSaid = true; bot.log('info', `크리퍼가 ${d.toFixed(1)}블록 앞이에요: 도망가지 않고 칼로 잡아요`) }
    if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; S.nav = null } else S.holdUntil = now + 150 // (on our way somewhere: that goes on after it)
    if (S.bow) cancelBow()
    const at = [{ id, mob }, ...threatsNear(guardRange())].find(n => reachTo(n.mob) <= bot.REACH && now - (n.mob.ourHitAt || 0) >= bot.HIT_EVERY_MS) // (it first, then a zombie by it)
    if (at && holdWeapon(bot.bestWeapon())) { at.mob.ourHitAt = now; at.mob.ourHits = (at.mob.ourHits || 0) + 1; hitEntity(at.id, mobCenter(at.mob)) }
    else if (gap > 0 && lit && !S.stepIn) stepAround([{ mob, d }], 'at')
    S.me.yaw = bot.yawTo(S.me.pos, (at || { mob }).mob.pos); S.faceUntil = now + 300
    return true
  }
  function guardTick () {
    if (!bot.state.spawned || bot.state.dead || !bot.state.me.pos) { bot.state.guard = null; bot.state.hop = null; return }
    // (running from a creeper, any fight: still hit what's in reach, no moves of our own — live 2026-12-24, a wither fight: three
    //  wither skeletons beat one of us from 20 to 1 while it ran from a creeper with its sword down)
    const running = !!(bot.state.flee && bot.combatOn()) && !bot.state.eat && !bot.state.dig && !bot.state.place
    if (bot.busyOtherwise() && !bot.onlyDefend() && !running) return
    const strong = bot.bestWeapon(); const meleeOk = !!(strong && strong.tier >= 4)
    noteAttacker()
    const ordered = !!bot.state.huntOrder
    if (!bot.combatOn() && !ordered) { bot.state.guard = null; return } // (combat mode off: no fighting — the shield only)
    if (creeperDuel(meleeOk)) return
    const boss = running || witherTick(meleeOk, !bot.state.stepIn && !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.hunt))
    const near = threatsNear(guardRange())
    // skeletons and creepers a few blocks off, any fight: arrows first, as in the wither fight (walking up to a skeleton
    // took its arrows all the way; a creeper shot twice never gets to us)
    const idle = !bot.state.dig && !bot.state.place && !bot.followTarget && !bot.gotoTarget && !bot.state.stepIn && !bot.state.eat && !bot.state.flee
    const pest = !boss && !near.length && meleeOk && hasBow() && (bot.state.bow?.pest || idle) ? pestNear() : null
    if (pest) { if (bowStep(pest.id, pest.mob) && bot.state.bow) bot.state.bow.pest = true; return }
    if (bot.state.bow?.pest) cancelBow()
    if (!boss) archerChase(meleeOk)
    if (!near.length) {
      if (boss) return
      if (bot.state.guard && Date.now() - bot.state.guard.last > 3000) bot.state.guard = null
      const archer = bot.state.shieldUp && !bot.gotoTarget && !bot.followTarget ? archerOnUs()?.mob : null
      if (archer) { bot.state.me.yaw = bot.yawTo(bot.state.me.pos, archer.pos); bot.state.me.pitch = 0; bot.state.faceUntil = Date.now() + 300 }
      return
    }
    const now = Date.now()
    const G = bot.state.guard = bot.state.guard || { since: now, hits: 0, last: now, said: false }
    G.last = now
    if (!G.said) { G.said = true; bot.log('info', `가까이 온 몹: ${near.slice(0, 4).map(n => `${bot.mobLabel(bot.shortName(n.mob.type))} ${n.d.toFixed(1)}블록`).join(', ')}${near.length > 4 ? ` 외 ${near.length - 4}마리` : ''}`) }
    if (!meleeOk) { if (hasBow() && !bot.gotoTarget && !boss) bowStep(near[0].id, near[0].mob); return } // (a bow only: shoot the closest, from here)
    if (bot.state.bow && !boss) cancelBow()
    // keep our distance when nothing else moves us (standing about, staying put, the hunt order between walks)
    const free = !boss && !bot.state.stepIn && !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.hunt) // (the wither's own moves come first)
    // a crit jump comes first (1–2 mobs; a crowd of 3+ within 5 blocks: no jumping — holding our hits on the way up
    // lets them all reach us). We meet one coming at us: jumping when it's still ~3.6 away, so it walks into our reach
    // just as we come down (a zombie covers ~0.7 block in the 0.3s up) — and since we jump instead of stepping back
    // (live: stepping back at 2.6 kept them out of jumping range, one crit in four zombies). One standing still only
    // gets a jump once it's in reach (not over and over in front of one that never comes).
    const melee = n => !/skeleton|stray|bogged|parched|pillager|witch/.test(bot.shortName(n.mob.type))
    for (const n of near) { const m = n.mob; m.closing = m.lastD != null && now - (m.lastDAt || 0) < 400 ? m.lastD - n.d : 0; if (now - (m.lastDAt || 0) >= 150) { m.lastD = n.d; m.lastDAt = now } }
    const few = near.filter(n => n.d < 5).length < 3
    const hitSoon = n => now - (n.mob.ourHitAt || 0) >= bot.HIT_EVERY_MS - 300
    // (not while walking up to one, nor at one that shoots: it backs off while we hang in the air, never in reach — live, 2027-01-02: 30 s
    // three blocks from a skeleton without a hit, 19 health to 10)
    if (free && !bot.gotoTarget && !bot.state.hop && few && near.some(n => melee(n) && hitSoon(n) && (n.reach <= bot.REACH - 0.15 || (n.d <= 3.6 && n.mob.closing > 0.05))) && canHop()) { bot.state.hop = { vy: null, y0: null, falling: false }; if (!G.hopSaid) { G.hopSaid = true; bot.log('info', '치명타 점프를 해요') } }
    if (free && !bot.state.hop && now - (G.kiteAt || 0) > 500) {
      const crowd = near.filter(melee).length >= 3 && near.some(n => melee(n) && n.d < STAND_AT) // (and one of them on us)
      const gap = crowd ? openSide(near.filter(melee)) : null
      if (gap) { if (stepAround(near, 'retreat', gap)) G.kiteAt = now - 250 } // three or more coming from one side: keep backing off (they come one at a time)
      else if (near.some(n => n.d < (few && canHopQuiet() ? 1.9 : KITE_NEAR) && melee(n))) { if (stepAround(near, 'away')) G.kiteAt = now } // too close: back off (1–2 we meet with a jump: only when one got right on us)
      else if (!near.some(n => n.reach <= bot.REACH)) { if (stepAround(near, 'in')) G.kiteAt = now } // in range, out of reach: one step in
    }
    if (now - (G.hitAt || 0) < 45) return // (one hit a tick at most)
    if (bot.state.hop && !bot.state.hop.falling) { bot.state.faceUntil = now + 300; return } // (going up: save the hits for the way down)
    const ready = near.filter(n => n.reach <= bot.REACH && now - (n.mob.ourHitAt || 0) >= bot.HIT_EVERY_MS)
    if (!ready.length) { // nothing to hit this tick: face what's most dangerous (the shield only stops what's in front)
      const archer = !near.some(n => n.reach <= bot.REACH) && archerOnUs()?.mob
      bot.state.me.yaw = bot.yawTo(bot.state.me.pos, (archer || near[0].mob).pos); bot.state.faceUntil = now + 300; return
    }
    if (!holdWeapon(strong)) return
    const n = ready[0]
    n.mob.ourHitAt = now; n.mob.ourHits = (n.mob.ourHits || 0) + 1; if (bot.state.hop?.falling) n.mob.ourCrits = (n.mob.ourCrits || 0) + 1
    G.hitAt = now; G.hits++; if (bot.state.hop?.falling) G.crits = (G.crits || 0) + 1
    bot.state.faceUntil = now + 300
    hitEntity(n.id, mobCenter(n.mob))
  }
  // one step to a neighbour cell (same level, one up or down; a floor, nothing that hurts, no corner cutting):
  //  'away' – further from the closest mobs, but still within our reach of them (up to 2.7 across): they stay where we
  //           hit them and out of where they hit us
  //  'in'   – toward the closest one, to ~2.6 from it, never closer than KITE_NEAR to any of them
  //  'at'   – right up to it (a creeper we're beating)
  // false when there's no better cell
  const STAND_AT = 2.75 // (stepping in: just outside KITE_NEAR)
  // the way out when the mobs come from one side: the middle of the widest gap between them (as seen from us), if it's
  // 150° or more; null when they're all round us (backing off then only runs into the ones behind — stand and fight)
  function openSide (mobs) {
    const me = bot.state.me.pos
    const ang = mobs.map(n => Math.atan2(n.mob.pos.z - me.z, n.mob.pos.x - me.x)).sort((a, b) => a - b)
    let best = null
    for (let i = 0; i < ang.length; i++) {
      const a = ang[i]; const b = i + 1 < ang.length ? ang[i + 1] : ang[0] + 2 * Math.PI
      if (!best || b - a > best.w) best = { w: b - a, mid: (a + b) / 2 }
    }
    return best && best.w >= 150 * Math.PI / 180 ? { x: Math.cos(best.mid), z: Math.sin(best.mid) } : null
  }
  function stepAround (near, how, dir = null) {
    const pf = bot.state.pf = bot.state.pf || Object.assign(new (require('../pathfinder').Pathfinder)(bot.state.world), { breakLeaves: true })
    const c = bot.feetCell()
    const hurts = (x, y, z) => /lava|fire|magma|campfire|sweet_berry|cactus|powder_snow|wither_rose/.test(bot.state.world.blockAt(x, y, z)?.name || '')
    const few = near.slice(0, 6)
    const dmin = p => Math.min(...few.map(n => bot.dist2d({ x: p.x + 0.5, z: p.z + 0.5 }, n.mob.pos)))
    const dto = p => bot.dist2d({ x: p.x + 0.5, z: p.z + 0.5 }, few[0].mob.pos)
    // (retreat: away from their middle, as far from the closest as we can; we walk faster than they do, so the first to
    //  catch up gets hit on its own)
    const mid = { x: few.reduce((a, n) => a + n.mob.pos.x, 0) / few.length, z: few.reduce((a, n) => a + n.mob.pos.z, 0) / few.length }
    const score = p => (how === 'retreat' ? (dir ? (p.x - c.x) * dir.x + (p.z - c.z) * dir.z : 0) + 0.2 * dmin(p) + 0.1 * bot.dist2d({ x: p.x + 0.5, z: p.z + 0.5 }, mid) : how === 'away' ? Math.min(dmin(p), 2.8) : -Math.abs(dto(p) - (how === 'at' ? 1.8 : STAND_AT))) // (2.8 across + the eye height: still within 3)
    const ok = p => (how === 'retreat' ? true : how === 'away' ? dmin(p) >= 1.6 && dto(p) <= 2.85 : dmin(p) >= (how === 'at' ? 1 : KITE_NEAR)) // (away: the closest still in reach)
    const here = score(c)
    let best = null
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      for (const dy of [0, 1, -1]) {
        const x = c.x + dx; const y = c.y + dy; const z = c.z + dz
        const F = pf.floorAt(x, y, z)
        if (F == null || Math.abs(F - y) > 0.6) continue
        if (dx && dz && (pf.floorAt(c.x + dx, c.y, c.z) == null || pf.floorAt(c.x, c.y, c.z + dz) == null)) break // (no cutting corners)
        if (hurts(x, y - 1, z) || hurts(x, y, z) || hurts(x, y + 1, z)) break
        const p = { x, z }
        const sc = score(p)
        if (ok(p) && sc > here + (how === 'retreat' ? 0.05 : 0.15) && (!best || sc > best.sc)) best = { x, y, z, sc }
        break
      }
    }
    if (!best) return false
    if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
    bot.walkOnto({ x: best.x, y: best.y, z: best.z }, () => {}, { quick: true })
    return true
  }

  // ---- the wither (asked for 2026-12-12: beat one without dying) ----
  // Combat mode, a wither within 48 blocks: it's the target (not a mob we wait for to come close).
  //  - its first half (in the air, shooting skulls): keep 22–32 blocks off it and shoot it with the bow
  //  - its second half (arrows bounce off it, it comes down and charges): get to ~4 blocks, hit it with the sword
  //  - its skulls: where each one is heading (its speed from two positions) — one passing within 2.5 blocks in the next
  //    1.2s: a step to the side, off its line
  // Wither skeletons it brings and mobs round us: guardTick as always. Healing (milk for the wither effect, golden
  // apples): healCheck (eat.js). Numbers here are first guesses to check on the server.
  bot.state.boss = null // { id, since, half, said, stepAt }
  const skullComing = () => !!bot.state.boss && !!skullThreat() // (eat.js: not the moment to stand still and drink)
  const WITHER_CENTER = 1.75 // (it's ~3.5 high)
  function witherNear () {
    const feet = bot.toFeet(bot.state.me.pos); let best = null
    for (const [id, m] of bot.state.mobs) {
      if (bot.shortName(m.type) !== 'wither') continue
      const d = bot.dist3d(m.pos, feet)
      if (d < 96 && (!best || d < best.d)) best = { id, mob: m, d }
    }
    return best
  }
  // a drop of 5 or more within 2 blocks of a spot at our height (or feet height y): a skull's blast throws us 2–3 (live
  // 2026-12-26: off cliffs from full health twice, into its shaft once)
  function nearEdge (x, z, y = bot.feetCell().y) {
    for (let a = 0; a < 8; a++) {
      const cx = Math.floor(x + 2 * Math.cos(a * Math.PI / 4)); const cz = Math.floor(z + 2 * Math.sin(a * Math.PI / 4)); let drop = true
      for (let k = 0; k <= 5 && drop; k++) { const b = bot.blockInfo(cx, y - k, cz); if (!b || b.solid || /water/.test(b.name)) drop = false }
      if (drop) return true
    }
    return false
  }
  // a skull coming at us: { dir: the way to step (a unit vector), t: seconds until it's here, from: where it is }, or null
  function skullThreat () {
    const me = bot.state.me.pos; const c = { x: me.x, y: me.y - 0.8, z: me.z } // (our middle)
    let worst = null
    for (const m of bot.state.mobs.values()) {
      if (!/wither_skull/.test(m.type || '') || !m.vel) continue
      const u = bot.state.strafing || { x: 0, z: 0 }; const v = { x: m.vel.x - u.x, y: m.vel.y, z: m.vel.z - u.z }; const sp2 = v.x * v.x + v.y * v.y + v.z * v.z
      if (sp2 < 4) continue // (barely moving)
      const r = { x: c.x - m.pos.x, y: c.y - m.pos.y, z: c.z - m.pos.z }
      const t = (r.x * v.x + r.y * v.y + r.z * v.z) / sp2
      if (t < 0 || t > 1.2) continue
      const miss = { x: r.x - v.x * t, y: r.y - v.y * t, z: r.z - v.z * t }
      const md = Math.hypot(miss.x, miss.y, miss.z)
      // (1.8: skulls going by 1.5–2.5 off hurt 1–2% of the time — live 2026-12-26, 7,000 near skulls; stepping for
      //  each one cancelled the draw ~100 times a fight)
      if (md > (bot.state.strafing && bot.state.bow ? 1.2 : 1.8) || (worst && t > worst.t)) continue // (going sideways with the bow drawn: only a sure one — alone, every volley of its cost the draw, just as it hangs still, live 2026-12-28)
      // step further along the way it misses us; straight at us: across its path
      let dx = miss.x; let dz = miss.z
      if (Math.hypot(dx, dz) < 0.3) { dx = -v.z; dz = v.x }
      const l = Math.hypot(dx, dz) || 1
      // (straight at us, that way a cliff: the other way does as well)
      if (md < 0.7 && nearEdge(me.x + 1.5 * dx / l, me.z + 1.5 * dz / l)) { dx = -dx; dz = -dz }
      worst = { t, dir: { x: dx / l, z: dz / l }, from: { ...m.pos } }
    }
    return worst
  }
  // Always out in the open (a tunnel and an obsidian room were tried from 2026-12-13 on and taken out 2026-12-28: not one
  // wither beaten from either, every one that was, was beaten in the open)
  const stillMine = B => bot.state.witherFight === B
  // how far off we shoot it from: its skulls need ~1 s for 15 blocks — too short to get going from a standing shot (live
  // 2026-12-24, 52 hits: most right after we'd shot, from 10–20 blocks) — while our arrows hit as often from 25–40
  // (2026-12-26/27, 2,923 arrows: 40–43% hit at any distance from 14 to 40 — but its skulls withered us 4.8 times per 100 s at
  //  10–14 blocks, 2.1 at 14–17, 1.5 at 17–20, 0.8–1.0 at 20–33)
  const SHOOT_FROM = 22; const SHOOT_TO = 34
  // about to reach half: nearer than this we're off, and don't shoot; from here on we do (its blast: dead within 9, 2 health at
  // 13). One limit for both: "off within 19" with "shoot from 15" drew and dropped the bow 570 times in one fight, 2026-12-28
  const BLAST_OFF = 16
  // The fight stays round where it began (live 2026-12-24: running off anywhere, it went 180 blocks in 6 minutes — new
  // chunks all the way, and with that much coming in the bots' connections broke, 13 times).
  const FIGHT_AREA = 38
  const offHome = (B, p) => (B.home ? Math.max(0, bot.dist2d(p, B.home) - (B.settled ? 15 : FIGHT_AREA)) : 0) + 2 * nearBase(p) // (alone, on the open ground we picked: closer round it)
  // where we respawn and our supply chests: not run to, and the wither not drawn there (live 2026-12-28: below half it came after
  // us from 60 blocks off right up to the bed, blew the chest up and killed us 44 times as we respawned)
  const BASE_OFF = 60
  const bases = () => [...bot.jobChests('wither').map(n => bot.data.chests[n]), bot.state.respawnAt].filter(b => b && (b.dim || 'overworld') === bot.state.world.dimension)
  const nearBase = p => bases().reduce((n, b) => Math.max(n, BASE_OFF - bot.dist2d(p, b)), 0)
  // the middle of the fight: here — near one of those, on past the wither, well off it
  function fightHome (m) {
    const me = bot.state.me.pos; const b = bases().sort((a, c) => bot.dist2d(me, a) - bot.dist2d(me, c))[0]; const d = b && bot.dist2d(b, m.pos)
    if (!b || !d || bot.dist2d(me, b) >= BASE_OFF + FIGHT_AREA) return { ...me }
    const r = BASE_OFF + FIGHT_AREA; const h = { x: b.x + (m.pos.x - b.x) * r / d, y: me.y, z: b.z + (m.pos.z - b.z) * r / d }
    bot.log('boss', `침대·보급 상자가 가까워요 (${bot.dist2d(me, b).toFixed(0)}블록): 떨어진 곳으로 끌고 가요 → ${bot.fmt(h)}`)
    return h
  }
  // the shafts it dug (live: thrown into one by a blast, 23 blocks down, dead): not running past them, not fighting there
  const HOLE_NEAR = 9
  const PIT = 8 // (deeper than this is a shaft)
  const byHole = (B, p) => (B.holes || []).some(h => bot.dist2d(p, h) < HOLE_NEAR)
  // how deep a spot lies below the ground round it, 9 and 15 blocks off: the lower third of it, so a hillside or a cliff
  // beside it is no pit (live 2026-12-26: measured from our own height as it reached half, a wither on low ground was
  // "down its shaft" to the bots that had stood on a hill: 5 minutes off it, till the milk was gone). null: no ground known
  function depthAt (p) {
    const ys = []
    for (const r of [9, 15]) for (let a = 0; a < 10; a++) { const y = bot.surfaceFeet(Math.floor(p.x + Math.cos(a * Math.PI / 5) * r), Math.floor(p.z + Math.sin(a * Math.PI / 5) * r)); if (y != null) ys.push(y) }
    return ys.length < 8 ? null : ys.sort((a, b) => a - b)[Math.floor(ys.length / 3)] - p.y
  }
  const holeCost = (B, to) => { // (the end of the run, and halfway to it)
    const me = bot.state.me.pos
    return (byHole(B, to) ? 14 : 0) + (byHole(B, { x: (me.x + to.x) / 2, z: (me.z + to.z) / 2 }) ? 14 : 0)
  }
  // water there (the top of the ground at x, z): we get along at 2 blocks/s in it. A crater below sea level fills up — 7 of 20
  // deaths alone against it were at water level, where 9% of the fight was; 6 s on one spot as it charged (live 2026-12-29)
  const wetAt = (x, z) => { const y = bot.surfaceFeet(Math.floor(x), Math.floor(z)); return y != null && /water/.test(bot.blockInfo(Math.floor(x), y - 1, Math.floor(z))?.name || '') }
  const wetRound = p => [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]].filter(([dx, dz]) => wetAt(p.x + dx, p.z + dz)).length >= 2
  // go to the best of these spots (the first we can start for); each { x, z, cost }
  function goBest (list) {
    for (const to of list) { const y = bot.surfaceFeet(Math.floor(to.x), Math.floor(to.z)); if (y != null && nearEdge(to.x, to.z, y)) to.cost += 12; if (wetAt(to.x, to.z)) to.cost += 25 }
    for (const to of list.sort((a, b) => a.cost - b.cost).slice(0, 4)) {
      if (bot.state.stepIn) bot.state.stepIn = null
      bot.gotoTarget = null; bot.state.nav = null
      bot.startGoto({ x: to.x, z: to.z }, { silent: true, task: true, timeoutSec: 12 })
      if (bot.gotoTarget) { bot.gotoTarget.hunt = true; return to }
    }
    return null
  }
  // The wither after us: sideways to it all the while, not standing still. A skull flies at where we were when it was fired and
  // takes 1–2 s from 22+ blocks, so it goes by behind us (live 2026-12-28, 260 skulls: at a run none of 66 came near us, slowly
  // with the bow drawn or eating 1 in 5, standing 1 in 2). With an item in use at the pace that allows; else at a run, up and down
  // single blocks. Called every tick (bot.js tick): moves us, → { side } (a move vector's x: 1 left, -1 right), { run: true } or null
  const STRAFE = 0.075; const STRAFE_RUN = 0.28 // blocks a tick
  const HURTS = /lava|fire|magma|cactus|sweet_berry|powder_snow|wither_rose/
  // is the ground clear along this way (u: a unit vector), `far` blocks, our shoulders' width? steps up only when we may jump
  function clearWay (u, far, up) {
    const me = bot.state.me; const pf = bot.state.pf; if (!pf) return false
    let y = Math.floor(me.pos.y - bot.EYE_HEIGHT + 0.05)
    for (let d = 0.35; d <= far; d += 0.5) {
      let F = null
      for (const w of [-0.28, 0.28]) {
        const x = Math.floor(me.pos.x + u.x * d - u.z * w); const z = Math.floor(me.pos.z + u.z * d + u.x * w)
        const f = pf.floorAt(x, y, z) ?? pf.floorAt(x, y - 1, z) ?? (up ? pf.floorAt(x, y + 1, z) ?? pf.floorAt(x, y - 2, z) : null)
        if (f == null || HURTS.test((bot.blockInfo(x, Math.floor(f), z)?.name || '') + (bot.blockInfo(x, Math.floor(f) - 1, z)?.name || '')) || /water/.test(bot.blockInfo(x, Math.floor(f) - 1, z)?.name || '') || [0, 1].some(h => /leaves/.test(bot.blockInfo(x, Math.floor(f) + h, z)?.name || ''))) return false // (leaves: the paths break them, a run stops at them)
        F = Math.max(F ?? f, f)
      }
      if (F > y + 0.6 && bot.blockInfo(Math.floor(me.pos.x), y + 2, Math.floor(me.pos.z))?.solid) return false // (no room to jump)
      y = Math.floor(F + 0.05)
    }
    return true
  }
  const turned = (u, a) => ({ x: u.x * Math.cos(a) - u.z * Math.sin(a), z: u.x * Math.sin(a) + u.z * Math.cos(a) })
  // which way to run across its line of fire: the way we're going while it's clear, else straight across, or slanting a little
  function acrossWay (m, B) {
    const me = bot.state.me.pos; const l = bot.dist2d(me, m.pos) || 1; const away = { x: (me.x - m.pos.x) / l, z: (me.z - m.pos.z) / l }
    const across = u => Math.abs(u.x * away.z - u.z * away.x) // (1: right across)
    // (over 20 from where we fight: the side that leads back — run the same way every time, we ended up 180 blocks from the chest)
    const h = B.home && bot.dist2d(me, B.home) > 20 ? { x: B.home.x - me.x, z: B.home.z - me.z } : null; const back = u => !h || u.x * h.x + u.z * h.z > 0
    if (B.way && across(B.way) > 0.6 && clearWay(B.way, 1.4, true) && (back(B.way) || Date.now() - (B.volleyAt || 0) < 600)) return B.way // (never turned round while its skulls come)
    const side = h ? (back(turned(away, Math.PI / 2)) ? 1 : -1) : B.strafe || 1
    // (not along a cliff while there's another way: a blast threw one with 19 health off it, 16 blocks down, live 2026-12-28)
    for (const [far, safe] of [[5, true], [2.5, true], [2.5, false]]) for (const a of B.half && l < 22 ? [50, 65, 80, 95] : [90, 70, 110, 50]) for (const s of [side, -side]) { // (below half: off it as well, it charges soon)
      const u = turned(away, s * a * Math.PI / 180); if (!clearWay(u, far, true) || (safe && [2, 5].some(d => nearEdge(me.x + u.x * d, me.z + u.z * d)))) continue
      B.strafe = s; return (B.way = u)
    }
    return (B.way = null)
  }
  const canSlide = m => !!acrossWay(m, bot.state.boss)
  function strafeTick (inputs) {
    const B = bot.state.boss; const me = bot.state.me; bot.state.strafing = null
    const using = bot.state.bow || bot.state.eat; const pf = bot.state.pf
    if (!pf || !B?.ready || (!using && Date.now() - (B.volleyAt || 0) > 300 && (B.half || Date.now() - (B.viewed || 0) > 1200 || !hasBow()))) return null
    const m = bot.state.mobs.get(B.id); if (!m || bot.dist2d(m.pos, me.pos) > 50 || (bot.state.bow && bot.state.bow.targetId !== B.id)) return null
    if (bot.state.eat) { me.yaw = bot.yawTo(me.pos, m.pos); bot.state.faceUntil = Date.now() + 300 }
    const feet = me.pos.y - bot.EYE_HEIGHT; const y0 = Math.floor(feet + 0.05)
    let u; let step = STRAFE; let side = 0
    if (using) {
      const a = me.yaw * Math.PI / 180; const left = { x: Math.cos(a), z: Math.sin(a) }; B.strafe = B.strafe || 1
      side = [B.strafe, -B.strafe].find((s, i) => clearWay({ x: left.x * s, z: left.z * s }, i ? 1.6 : 0.6, false)); if (!side) return null
      B.strafe = side; u = { x: left.x * side, z: left.z * side }
    } else { u = B.jumping ? B.way : acrossWay(m, B); if (!u) { B.jumping = null; return null } step = STRAFE_RUN }
    // the highest floor under us there that we aren't below; a wall as high as a block: jump, and over it once we're up
    const floorUnder = (x, z) => { let f = -Infinity; for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) for (const dy of [1, 0, -1, -2]) { const g = pf.floorAt(Math.floor(x + dx), y0 + dy, Math.floor(z + dz)); if (g != null) { f = Math.max(f, g); break } } return f === -Infinity ? y0 - 1 : f }
    let nx = me.pos.x + u.x * step; let nz = me.pos.z + u.z * step; let y = feet; const under = floorUnder(nx, nz)
    if (!using && !B.jumping && floorUnder(me.pos.x + u.x * 0.6, me.pos.z + u.z * 0.6) > feet + 0.6) { B.jumping = { vy: 0.42 }; inputs.push('start_jumping') }
    if (B.jumping && !using) {
      inputs.push('jump_down', 'jumping', 'want_up'); y += B.jumping.vy; B.jumping.vy = (B.jumping.vy - 0.08) * 0.98
      if (under > y + 0.05) { nx = me.pos.x; nz = me.pos.z } // (against the block still)
      const g = floorUnder(nx, nz); if (B.jumping.vy < 0 && y <= g) { y = g; B.jumping = null }
    } else { B.jumping = null; y = under < feet ? Math.max(under, feet - 0.4) : under - feet < 0.6 ? under : feet }
    if (!using) { me.yaw = -Math.atan2(u.x, u.z) * 180 / Math.PI; me.pitch = 0; bot.state.faceUntil = Date.now() + 300 }
    me.pos = { x: nx, y: y + bot.EYE_HEIGHT, z: nz }
    bot.state.strafing = { x: u.x * step * 20, z: u.z * step * 20, run: !using }
    return using ? { side } : { run: true }
  }
  // run (not a step at a time) to about `far` blocks from it; again every second while it comes after us
  function runFrom (m, far, B) {
    const now = Date.now(); const me = bot.state.me.pos
    if (now - (B.ranAt || 0) < 1000 && bot.gotoTarget?.hunt) return
    if (bot.dist2d(me, m.pos) >= far - 2) return
    const a0 = Math.atan2(me.z - m.pos.z, me.x - m.pos.x)
    // a second at a run and hardly anywhere (a crater, a wall, water: the spot straight off it can't be walked to): for 4 s
    // where the ground lets us go instead (live 2026-12-28: at 12 health and less, 41 of 198 times it took over 10 s to get 18
    // blocks off, once back and forth in a pit for 14 s, 17 → 1 — then a blast and the fall after it)
    if (m.health !== 0 && B.ranFrom && now - B.ranAt >= 900 && now - B.ranAt < 1600 && !bot.state.eat && bot.dist2d(me, B.ranFrom) < 3) B.slowAt = now
    if (now - (B.slowAt || 0) < 4000) { const to = walkOut(m, far, B); if (to) { B.ranAt = now; B.ranFrom = { ...me }; B.ranTo = Math.atan2(to.z - me.z, to.x - me.x); return } }
    // straight off it; bent toward where the fight began when that leads too far away
    // no way through where the last run went (a second on and still here: in a crater the server kept putting us back at the same
    // spot, the same way tried ten times over, till it blew up — two of two, live 2026-12-28): another way, for 8 s
    // (only then: the ways it adds lead past the wither; in the fight walkOut, above, does this)
    if (m.health === 0 && B.ranFrom && now - B.ranAt >= 900 && now - B.ranAt < 1600 && !bot.state.eat && bot.dist2d(me, B.ranFrom) < 1.2) B.noWay = [...(B.noWay || []), { a: B.ranTo, at: now }]
    B.noWay = (B.noWay || []).filter(w => now - w.at < 8000)
    const list = [0, 0.5, -0.5, 1, -1, 1.5, -1.5, ...(B.noWay.length ? [2.2, -2.2, 3.1] : [])].map(turn => {
      const to = { x: m.pos.x + Math.cos(a0 + turn) * far, z: m.pos.z + Math.sin(a0 + turn) * far }; const a = Math.atan2(to.z - me.z, to.x - me.x)
      return { ...to, a, cost: Math.abs(turn) * 8 + offHome(B, to) + holeCost(B, to) + (B.noWay.some(w => Math.cos(w.a - a) > 0.75) ? 150 : 0) }
    })
    const to = goBest(list); if (to) { B.ranAt = now; B.ranFrom = { ...me }; B.ranTo = to.a }
  }
  // of all we can walk to from here, the spot that gets us off it in the fewest steps (not round it to its other side)
  function walkOut (m, far, B) {
    const me = bot.state.me.pos; const r = bot.state.pf?.reach(bot.toFeet(me), 1500, { full: true }); if (!r) return null
    const hd = bot.dist2d(me, m.pos) || 1; const ux = (me.x - m.pos.x) / hd; const uz = (me.z - m.pos.z) / hd; let best = null
    for (const n of r.nodes) {
      const x = n.x + 0.5; const z = n.z + 0.5; const d = Math.hypot(x - m.pos.x, z - m.pos.z); if (d < hd + 3) continue
      const side = ((x - m.pos.x) * ux + (z - m.pos.z) * uz) / d
      const cost = n.d - 2 * Math.min(d, far) + (side < -0.2 ? 15 : 0) + (byHole(B, { x, z }) ? 14 : 0) + nearBase({ x, z }) * 0.5
      if (!best || cost < best.cost) best = { x, y: n.y, z, cost, d }
    }
    if (!best) return null
    bot.gotoTarget = null; bot.state.nav = null; bot.state.stepIn = null
    bot.startGoto({ x: best.x, y: best.y, z: best.z }, { silent: true, task: true, timeoutSec: 12, yTol: 1 })
    if (!bot.gotoTarget) return null
    bot.gotoTarget.hunt = true
    if (Date.now() - (B.outSaid || 0) > 8000) { B.outSaid = Date.now(); bot.log('boss', `길이 막혀서 걸어갈 수 있는 쪽으로 물러나요 (${hd.toFixed(0)} → ${best.d.toFixed(0)}블록)`) }
    return best
  }
  // the nearest spot on foot with a clear shot at it, 14–40 off it, or null (we're on our way there then)
  function viewOnFoot (m, B, c) {
    const me = bot.state.me.pos; const r = bot.state.pf?.reach(bot.toFeet(me), 2500, { full: true }); if (!r) return null
    const L = []
    for (const n of r.nodes) {
      const x = n.x + 0.5; const z = n.z + 0.5; const eye = { x, y: n.F + bot.EYE_HEIGHT, z }; const d = bot.dist3d(eye, c); if (n.d < 3 || d < 14 || d > 40) continue
      const h = Math.hypot(x - c.x, z - c.z); L.push({ x, y: n.y, z, eye, r: h, steps: n.d, cost: n.d + (h < 20 ? 2 * (20 - h) : 0) + offHome(B, { x, z }) * 0.5 + (byHole(B, { x, z }) ? 14 : 0) })
    }
    // (open round it as well, as in toView: not a slit between the leaves)
    const round = [5, 10].flatMap(d => [0, 1, 2, 3, 4, 5, 6, 7].map(k => ({ x: c.x + Math.cos(k * Math.PI / 4) * d, y: c.y, z: c.z + Math.sin(k * Math.PI / 4) * d })))
    L.sort((a, b) => a.cost - b.cost); let looked = 0; let last = null; const good = []
    for (const v of L) {
      if (last && bot.dist2d(v, last) < 2) continue // (not each cell of the same corner)
      last = v; if (++looked > 120) break
      if (!bot.clearShot(v.eye, c) || wetAt(v.x, v.z) || nearEdge(v.x, v.z, v.y)) continue
      const open = round.filter(p => bot.clearShot(v.eye, p)).length / round.length; if (open < 0.3) continue
      v.cost += (1 - open) * 40; good.push(v); if (good.length >= 10) break
    }
    for (const v of good.sort((a, b) => a.cost - b.cost).slice(0, 2)) {
      bot.gotoTarget = null; bot.state.nav = null; bot.state.stepIn = null
      bot.startGoto({ x: v.x, y: v.y, z: v.z }, { silent: true, task: true, timeoutSec: 12, yTol: 1 })
      if (bot.gotoTarget) { bot.gotoTarget.hunt = true; return v }
    }
    return null
  }
  // out of sight behind a hill: to a spot 24–30 off it that has it in view (live 2026-12-26: straight toward it, then off
  // it again at 19 for the blast coming, back and forth for 5 minutes without a shot). false: none
  function toView (m, B) {
    const now = Date.now(); const me = bot.state.me.pos; const c = { x: m.pos.x, y: m.pos.y + WITHER_CENTER, z: m.pos.z }
    const nearly = m.health <= m.maxHealth * 0.57 // (about to blow up at half)
    if (nearly && B.view?.r < 24) { B.view = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
    if (B.view && bot.gotoTarget?.hunt && bot.gotoTarget.x === B.view.x && bot.gotoTarget.z === B.view.z && now - B.viewAt < 12000 && bot.clearShot(B.view.eye, c)) return true
    if (now - (B.viewAt || 0) < 1000) return !!B.view
    B.viewAt = now; const list = []
    // alone: of what we can walk to from here in a few steps, first (live 2026-12-29: it over a cliff, we in the valley below; the
    // spots on top were 240 steps round, given up after 12 s each time, 5 minutes without an arrow — from the valley it was in view)
    if (B.alone && !nearly && now - (B.footAt || 0) > 2500) {
      B.footAt = now; const V = viewOnFoot(m, B, c)
      if (V) { B.view = V; if (now - (B.viewSaid || 0) > 10000) { B.viewSaid = now; bot.log('boss', `위더가 가려서 안 보여요: 걸어서 ${V.steps}칸, 보이는 자리로 가요 → ${bot.fmt(V.eye)}`) } return true }
    }
    // (open round it as well: seen only from where it is now, two steps of the wither and a tree is in the way again —
    //  live 2026-12-27, hidden 41–54% of the first half in four fights, 71% of it by leaves)
    const round = [5, 10].flatMap(d => [0, 1, 2, 3, 4, 5, 6, 7].map(k => ({ x: c.x + Math.cos(k * Math.PI / 4) * d, y: c.y, z: c.z + Math.sin(k * Math.PI / 4) * d })))
    // (nearer only when nothing further off sees it: in the mountains 59% of the looks found none, 10 minutes without a shot,
    //  live 2026-12-27; about to reach half, never nearer)
    for (const r of nearly ? [24, 27, 30] : [24, 27, 30, 20, 17, 14]) for (let a = 0; a < 20; a++) {
      if (r === 20 && list.length) break
      const x = Math.floor(c.x + Math.cos(a * Math.PI / 10) * r) + 0.5; const z = Math.floor(c.z + Math.sin(a * Math.PI / 10) * r) + 0.5
      const y = bot.surfaceFeet(Math.floor(x), Math.floor(z)); if (y == null || bot.dist2d(me, { x, z }) < 3) continue
      const eye = { x, y: y + bot.EYE_HEIGHT, z }; if (!bot.clearShot(eye, c) || /water|lava/.test(bot.blockInfo(Math.floor(x), y - 1, Math.floor(z))?.name || '')) continue
      const open = round.filter(p => bot.clearShot(eye, p)).length / round.length
      list.push({ x, z, eye, r, cost: (1 - open) * 40 + bot.dist2d(me, { x, z }) + 2 * Math.abs(eye.y - me.y) + offHome(B, { x, z }) + holeCost(B, { x, z }) })
    }
    B.view = goBest(list); if (!B.view) B.noView = now // (a wood all round: through the leaves then, better than nothing)
    if (B.view && now - (B.viewSaid || 0) > 10000) { B.viewSaid = now; bot.log('boss', `위더가 가려서 안 보여요: 보이는 자리로 가요 → ${bot.fmt(B.view.eye)}`) }
    return !!B.view
  }
  // Below half it goes by the clock (live 2026-12-28, 100 charges measured): a charge, 18 blocks in 0.45 s right through where
  // we stood (9.6 through diamond armor, a raised shield doesn't stop it; from 18.2 blocks and further it never reached us, 40
  // of 40); 1.6 s; four skulls, 1 s apart at 300 health and 0.1 s at the end; 3 s; four more (now and then not); and 4.8 s
  // after the last one the next charge. In between it only drifts, 2.2 blocks/s. So: at it with the sword from the end of a
  // charge on, through its first skulls (close up they hardly hurt, the wither effect takes 1 a second), away as the second
  // four begin — after the first when a charge would be too much for us: 20 off when it charges, and it stops right in front of us
  const LEAVE = 4.1 // (seconds before the charge: 18 blocks at a run, from a standing start)
  // { p: seconds since its last charge, due: seconds to the next one (99: not soon; 0: no idea, so any moment) }
  function clockAt (m, B, hp) {
    // (its last charge: setPos in bot.js. Not the jolt as it blows up at half: the first one comes ~8.5 s after that)
    const now = Date.now(); const dashAt = m.dashAt > B.halfAt + 5000 ? m.dashAt : 0; const p = dashAt ? (now - dashAt) / 1000 : 99; const sk = m.skullAt > dashAt ? (now - m.skullAt) / 1000 : null
    const out = m.inVolley >= 4 || sk > 1.3 // (all four of this lot)
    const due = B.due = p > 20 || (sk == null && p > 6) ? 0 : sk != null && out && (m.volley >= 2 || hp <= 14 || sk > 3.2) ? 4.8 - sk : 99
    // go: time to be off — a charge soon, or the second four beginning (their blasts threw us about on the way out, 11 blocks off
    // as it charged — dead at 153 of 600, live 2026-12-28)
    return { p, due, go: due <= LEAVE || (sk != null && m.volley >= 2) }
  }
  function clockMove (m, B, hd, reach, hp) {
    const { p, due, go } = clockAt(m, B, hp)
    // over water (or we're in some): not in after it — off it on dry land, it comes to us; 40 s of that at most
    const wet = reach > bot.REACH - 0.5 && (wetRound(m.pos) || !!bot.state.pf?.isWater(Math.floor(bot.state.me.pos.x), Math.floor(bot.toFeet(bot.state.me.pos).y + 0.05), Math.floor(bot.state.me.pos.z)))
    if (!wet) B.wetSince = 0; else if (!B.wetSince) { B.wetSince = Date.now(); if (Date.now() - (B.wetSaid || 0) > 20000) { B.wetSaid = Date.now(); bot.log('boss', '위더가 물 위에 있어요: 마른 땅에서 기다려요') } }
    const hit = !B.resting && hp > (m.health <= 8 ? 6 : 12) && p > 0.4 && !go && !(wet && Date.now() - B.wetSince < 40000)
    B.clockAway = !hit
    if (hit) {
      const to = { x: m.pos.x, y: Math.round(m.pos.y), z: m.pos.z }
      if (reach <= bot.REACH - 0.5) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } } else if (!bot.gotoTarget || (bot.gotoTarget.hunt && bot.dist2d(B.chargeTo || { x: 1e9, z: 0 }, to) > 1.5) || !B.going) {
        B.chargeTo = to; bot.startGoto(to, { silent: true, task: true, timeoutSec: 8, yTol: 4 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true
      }
      B.going = true; return
    }
    if (B.going) { B.going = false; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; B.ranAt = 0; B.circleTo = null }
    // (to heal: well off it — aiming at 36 we were 20 off as a rule, withered again before we'd healed, and half of all its charges
    //  met us at 12 health or less: 12 of the 15 deaths in 866 of them, live 2026-12-28)
    if (B.resting) { if (hd < 44) runFrom(m, 52, B); else if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } } else if (hd > 26 && p > 20) runTo(m, 23); else if (hd < 20) runFrom(m, 23, B); else if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
  }
  // toward it, to `at` blocks from it (it went off, or never saw us)
  function runTo (m, at) {
    if (bot.gotoTarget) return
    const me = bot.state.me.pos; const d = bot.dist2d(me, m.pos)
    bot.startGoto({ x: m.pos.x + (me.x - m.pos.x) * at / d, z: m.pos.z + (me.z - m.pos.z) * at / d }, { silent: true, task: true, timeoutSec: 10 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true
  }
  // it's after us: keep running round it, ~23–31 blocks off (its skulls fly at where we are, so a runner is missed; one
  // step aside per skull wasn't enough — live: 11 hits in 85 s on the bot it was after, all its milk gone)
  function circle (m, B) {
    const now = Date.now(); const me = bot.state.me.pos
    if (bot.gotoTarget?.hunt && B.circleTo && bot.dist2d(me, B.circleTo) > 3 && now - B.circledAt < 2500) return true
    const a0 = Math.atan2(me.z - m.pos.z, me.x - m.pos.x); const lo = B.half ? (B.alone && B.resting ? 40 : 24) : 23 // (below half we only do this while resting or waiting: further off)
    const r = Math.max(lo, Math.min(lo + 8, bot.dist2d(me, m.pos)))
    B.side = B.side || (Math.random() < 0.5 ? 1 : -1)
    const list = [0.7, 0.45, -0.7].map(t => {
      const turn = t * B.side; const to = { x: m.pos.x + Math.cos(a0 + turn) * r, z: m.pos.z + Math.sin(a0 + turn) * r }
      return { ...to, turn, cost: (t < 0 ? 10 : 0) + (t < 0.5 ? 1 : 0) + offHome(B, to) + holeCost(B, to) }
    })
    const to = goBest(list); if (!to) return false
    B.side = Math.sign(to.turn); B.circleTo = to; B.circledAt = now
    return true
  }
  // It sinks ~71 blocks below us at half health and loses us there: a wither notices players within 70 blocks (live
  // 2026-12-24: 8 minutes down there, back to 600 of 600; one of us 10 blocks lower and it came up within seconds). So
  // the one of us closest to its hole goes to the rim and digs a stair down, away from it, until it's in range again.
  const NOTICE = 70
  function lure (m, B, hp) {
    const now = Date.now(); const me = bot.toFeet(bot.state.me.pos)
    if (B.luring) return true // (digWalkTo is at it; it ends by itself: keepOn)
    B.farSince = bot.dist3d(me, m.pos) > NOTICE - 3 ? B.farSince || now : 0
    if (!B.farSince || now - B.farSince < 6000 || now < (B.lureAt || 0) || hp < 15 || bot.state.eat || bot.gotoTarget?.hunt) return false
    const mine = bot.dist2d(me, m.pos)
    if ([...bot.state.entities.values()].some(e => e.pos && e.name && e.name !== bot.myName() && Math.abs(e.pos.y - me.y) < 20 && bot.dist2d(e.pos, m.pos) < mine)) return false // (someone's closer)
    const { ax, az } = awayAxis(m)
    // from its shaft, past its blast crater: the stair's first steps need a floor, and we hold no blocks (live 2026-12-25:
    // 8 off was in the crater, the stair waited for a block to lay, 30 tries in 25 minutes)
    const floorAt = (x, z) => { for (let y = Math.floor(me.y) + 2; y > Math.floor(me.y) - 10; y--) if (bot.blockInfo(x, y, z)?.solid) return y; return null }
    let far = 8
    for (let f = 8; f <= 24; f++) {
      const x = Math.floor(m.pos.x) + f * ax; const z = Math.floor(m.pos.z) + f * az; const g = floorAt(x, z)
      if (g != null && g >= Math.floor(me.y) - 4 && [1, 2].every(s => bot.blockInfo(x + s * ax, g - s, z + s * az)?.solid)) { far = f; break }
    }
    const rim = { x: Math.floor(m.pos.x) + far * ax, z: Math.floor(m.pos.z) + far * az }
    const down = Math.min(24, Math.ceil(me.y - (m.pos.y + Math.sqrt((NOTICE - 5) ** 2 - (far + 8) ** 2))))
    if (down < 1) return false
    const to = { x: rim.x + down * ax, y: Math.floor(me.y + 0.05) - down, z: rim.z + down * az }
    B.luring = true; B.lureAt = now + 20000
    bot.log('boss', `위더가 ${Math.round(me.y - m.pos.y)}칸 아래에서 우리를 놓쳤어요: 구덩이 옆으로 ${down}칸 파고 내려가서 끌어올려요 → ${bot.fmt(to)}`)
    const until = now + 240000
    const away = () => { const w = bot.state.mobs.get(B.id); return w ? bot.dist3d(bot.toFeet(bot.state.me.pos), w.pos) : 0 }
    const end = why => { if (!B.luring) return; B.luring = false; clearInterval(watch); bot.state.dig = null; if (bot.gotoTarget && !bot.gotoTarget.hunt) { bot.gotoTarget = null; bot.state.nav = null }; bot.log('boss', `유인 끝 (${why})`) }
    // dig until it's in range, then stay down there until it's well on its way up (live 2026-12-25: out again as soon as
    // it stirred, it lost us and sank back, three times)
    let digging = true; let idle = 0
    const watch = setInterval(() => {
      const d = away()
      if (!stillMine(B) || bot.state.dead || !d) return end('위더가 안 보여요')
      if (d < 42) return end('위더가 올라왔어요')
      if (Date.now() > until) return end('안 올라와요')
      if (digging && d <= NOTICE - 2) { digging = false; bot.state.dig = null; B.lureFoot = { ...bot.feetCell() }; bot.log('boss', `위더가 알아챌 거리예요 (${d.toFixed(0)}칸): 올라올 때까지 여기서 기다려요`) }
      if (!digging) { if (d > NOTICE && B.topY - bot.feetCell().y < 30) { const c = bot.feetCell(); to.x = c.x + 3 * ax; to.y = c.y - 3; to.z = c.z + 3 * az; digging = true; dig() } return } // (still out of range: some more)
      idle = bot.gotoTarget || bot.state.dig || bot.state.stepIn || bot.state.place || bot.state.eat || bot.state.flee ? 0 : idle + 1 // (half seconds with nothing under way: a step round a mob dropped the walk)
      if (idle > 12) { B.lureAt = Date.now() + 5000; end('다시 해 볼게요') }
    }, 500)
    // straight down when we hold enough blocks to pillar back up: one block a step, not three (live 2026-12-25: a stair 13
    // down through stone, leading away from it, took 4 minutes by hand and was still 70 off). Never onto a drop or lava
    const blocks = bot.state.inventory.reduce((n, it) => n + (/^(dirt|cobblestone|cobbled_deepslate|netherrack|coarse_dirt)$/.test(bot.shortName(it?.name || '')) ? it.count : 0), 0)
    const sink = () => {
      if (!B.luring || !digging) return
      const c = bot.feetCell(); if (bot.dist2d(bot.state.me.pos, { x: c.x + 0.5, z: c.z + 0.5 }) > 0.2) return bot.walkOnto({ ...c }, () => setTimeout(sink, 200)) // (from the middle: straight down, and up again)
      const at = (dx, dy, dz) => bot.blockInfo(c.x + dx, c.y + dy, c.z + dz)
      const wet = [[0, -1, 0], [0, -2, 0], [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1]].some(([x, y, z]) => { const b = at(x, y, z); return !b || /water|lava/.test(b.name) })
      if (wet || !at(0, -2, 0).solid || B.topY - c.y >= 30) return stair()
      if (at(0, -1, 0).air) return setTimeout(sink, 200) // (still falling)
      bot.digBlock({ x: c.x, y: c.y - 1, z: c.z }, r => {
        if (r !== 'ok' && r !== '비어 있어요') return end(r)
        bot.state.me.pos = { ...bot.state.me.pos, y: c.y - 1 + bot.EYE_HEIGHT } // (we drop onto the one below)
        setTimeout(sink, 400)
      })
    }
    const dig = () => blocks >= down + 4 ? sink() : stair()
    const stair = () => bot.digWalkTo(to, r => { if (r !== 'ok') end(r); else digging = false }, { noWalk: true, maxSteps: 120, keepOn: () => B.luring && digging })
    const foot = B.lureFoot && bot.dist2d(B.lureFoot, m.pos) < 25 ? B.lureFoot : null // (the stair we dug before)
    if (foot) { to.x = foot.x + 3 * ax; to.y = foot.y - 3; to.z = foot.z + 3 * az }
    bot.startGoto(foot ? { x: foot.x + 0.5, y: foot.y, z: foot.z + 0.5 } : { x: rim.x + 0.5, z: rim.z + 0.5 }, { silent: true, task: true, timeoutSec: 25, onDone: () => { if (B.luring && digging) dig() } })
    return true
  }
  // Skeletons and creepers near us in a wither fight: an arrow or three first (live 2026-12-25, at night: three skeletons
  // took a bot from 13 to 0 while it only looked at the wither; creepers had us running every few seconds). The one we're
  // drawing on, else a creeper coming close, else the nearest; { id, mob: where to aim } or null
  const PEST = /^(creeper|skeleton|stray|bogged|parched|pillager|witch)$/
  function pestNear () {
    const feet = bot.toFeet(bot.state.me.pos); let best = null
    for (const [id, mob] of bot.state.mobs) {
      const t = bot.shortName(mob.type); if (!PEST.test(t) || mob.named) continue
      const d = bot.dist3d(mob.pos, feet); if (d < 4.5 || d > 13 || !bot.canSeeMob(mob)) continue
      const sc = d - (bot.state.bow?.targetId === id ? 20 : 0) - (t === 'creeper' && d < 9 ? 6 : 0)
      if (!best || sc < best.sc) best = { id, mob, d, sc }
    }
    if (!best) return null
    const lead = best.d / 57 + 0.1; const v = best.mob.vel || { x: 0, z: 0 }
    return { id: best.id, mob: { ...best.mob, pos: { x: best.mob.pos.x + v.x * lead, y: best.mob.pos.y, z: best.mob.pos.z + v.z * lead }, steady: Math.hypot(v.x, v.z) < 2.5 } }
  }
  // anyone of us within r of it (for the blast)
  const someoneNear = (m, r) => [...bot.state.entities.values()].some(e => e.pos && e.name && e.name !== bot.myName() && bot.dist3d(e.pos, m.pos) < r)
  // our other bots (and players) too close to us: a skull at one hits both → the way off them, or null
  function crowded (r = 6) {
    const me = bot.state.me.pos; let x = 0; let z = 0
    for (const e of bot.state.entities.values()) {
      if (!e.pos || !e.name || e.name === bot.myName()) continue
      const d = bot.dist2d(me, e.pos); if (d > r) continue
      x += (me.x - e.pos.x) / (d * d + 0.1); z += (me.z - e.pos.z) / (d * d + 0.1)
    }
    const l = Math.hypot(x, z); return l > 0.02 ? { x: x / l, z: z / l } : null
  }
  // ---- supplies for a wither fight (asked for 2026-12-28): a chest registered with !chest, named with !combat wither chest ----
  // Its !chest take rules say what and how many; none set: this. The chest is best 80–120 blocks from the fight, out of
  // the wither's notice (70): it blows a chest up as easily as it does us
  const SUPPLY_GEAR = { _sword: 1, bow: 1, _helmet: 1, _chestplate: 1, _leggings: 1, _boots: 1, shield: 1 } // (missing after a death: taken whatever the rules say)
  const SUPPLY_TAKE = { golden_apple: 64, ...SUPPLY_GEAR, milk_bucket: 24, arrow: 192, cooked: 16 } // (milk: 22 went in half the fights without enchanted weapons, 29 of them by 2026-12-29)
  const SUPPLY_FAR = 200
  // the ones we could go to now, nearest first (supplyAfter: { name: until } — just been there, or nothing in it)
  function supplyChests () {
    return bot.jobChests('wither').map(name => ({ name, c: bot.data.chests[name] }))
      .filter(({ name, c }) => (c.dim || 'overworld') === bot.state.world.dimension && bot.dist2d(bot.state.me.pos, c) <= SUPPLY_FAR && Date.now() >= (bot.state.supplyAfter?.[name] || 0))
      .sort((a, b) => bot.dist2d(bot.state.me.pos, a.c) - bot.dist2d(bot.state.me.pos, b.c))
  }
  const mayHaveMilk = S => Date.now() >= (bot.state.noMilkUntil?.[S.name] || 0)
  const restSupply = (key, name, ms) => { bot.state[key] = { ...bot.state[key], [name]: Date.now() + ms } }
  // off to the nearest chest (the chest job walks there, takes what's missing and ends), then to the next one for what it
  // didn't have (seen: the ones this trip has been to); false: no chest to go to
  function goSupply (why, died = false, seen = new Set()) {
    const L = supplyChests().filter(s => !seen.has(s.name)); const S = (countOf('milk_bucket') < 2 && L.find(mayHaveMilk)) || L[0]
    if (!S || bot.state.chestTask) return false
    if (bot.state.bow) cancelBow()
    bot.gotoTarget = null; bot.state.nav = null; bot.state.stepIn = null
    const rules = Object.keys(S.c.take).length ? S.c.take : SUPPLY_TAKE
    const take = died ? { ...SUPPLY_GEAR, ...rules } : rules.milk_bucket ? { milk_bucket: rules.milk_bucket, ...rules } : rules // (the milk first: it may be close behind us)
    // (the empty buckets, what mobs dropped and what its blasts threw up (ten stacks of sand) stay in the chest: with them the bag was full after 4 of 10 milk, live 2026-12-28)
    const putSlots = bot.state.inventory.slice(0, 36).flatMap((it, i) => (it && /^(bucket|rotten_flesh|bone|string|gunpowder|spider_eye|feather|wither_rose|(red_)?sand(stone)?|(coarse_)?dirt|gravel|flint|granite|diorite|andesite|stick|wheat_seeds|.*_sapling)$/.test(it.name) ? [i] : []))
    bot.log('boss', `${why}: '${S.name}' 상자로 보급하러 가요 (${bot.dist2d(bot.state.me.pos, S.c).toFixed(0)}블록)`)
    bot.startChestJob({
      wither: true, died, name: S.name, pos: { x: S.c.x, y: S.c.y, z: S.c.z }, c: { ...S.c, put: [], putSlots, take },
      reply: msg => {
        const got = /꺼낸 것/.test(msg)
        seen.add(S.name); restSupply('supplyAfter', S.name, got ? 20000 : 300000) // (nothing in it: not again for 5 minutes)
        if (countOf('milk_bucket') < 2) restSupply('noMilkUntil', S.name, 300000) // (none in there: not back for it right away)
        if (bot.state.witherHunt) bot.state.witherHunt.lastSeen = Date.now() // (3 minutes from now to find it again)
        bot.log('boss', `보급 ${got ? '끝' : '못 함'} (황금 사과 ${countOf('golden_apple')}개, 우유 ${countOf('milk_bucket')}개, 화살 ${arrowCount()}개): ${msg}`)
        const on = [...bot.state.inventory, ...(bot.state.windows.armor || [])].map(it => it?.name || '')
        const bare = died && ((!(bot.bestWeapon()?.tier >= 4) && !hasBow()) || ['_helmet', '_chestplate', '_leggings', '_boots'].some(k => !on.some(n => n.endsWith(k))))
        if ((bare || countOf('milk_bucket') < 2 || countOf('golden_apple') <= 4 || (arrowCount() < 8 && bowSlot() >= 0)) && goSupply('아직 모자란 것이 있어요', died, seen)) return
        if (!got) bot.notify(`위더 보급 상자에서 챙기지 못했어요. ${msg}`)
        if (died && !(bot.bestWeapon()?.tier >= 4) && !hasBow()) { bot.state.witherHunt = null; bot.log('boss', '싸울 무기가 상자에 없어서 위더에게 돌아가지 않아요'); bot.notify('싸울 무기가 상자에 없어서 위더에게 돌아가지 않아요') }
      }
    })
    return true
  }
  // back from the dead in a wither fight: a new kit from the chest, then back to it. false: no such chest, or it's too far
  function resupplyAfterDeath () {
    const D = bot.state.witherDied; bot.state.witherDied = null
    bot.state.supplyAfter = {}; bot.state.noMilkUntil = {} // (however short ago we were there)
    // (dead on the way there: that trip was for apples and milk only, and went on after the respawn — no sword, no armour, live 2026-12-28)
    if (bot.state.chestTask?.wither) bot.brain.cancel(bot.state.chestTask.job, '죽어서 장비부터 다시 챙겨요')
    if (!D || !bot.combatOn() || Date.now() - D.at > 120000 || D.dim !== bot.state.world.dimension || bot.dist2d(bot.state.me.pos, D.pos) > 2 * SUPPLY_FAR || bot.state.chestTask || !supplyChests().length) return false
    bot.state.witherHunt = { lastPos: D.pos, lastSeen: Date.now(), lastD: 96 }
    goSupply('위더에게 죽었어요', true)
    return true
  }
  // alone against it: the fight goes to the most open ground within ~120 blocks — level (to go sideways on), no trees or hills
  // to lose sight of it behind (live 2026-12-28: alone on a mountainside, out of sight a third of the time, 8 minutes for 110 of 600)
  // (near: the wither, in a first half that gets nowhere — not here again, and no further than 60 from it, so that it comes along)
  function openGround (near = null) {
    const G = 8; const cols = new Map()
    const col = (i, k) => {
      const key = i + ',' + k; if (cols.has(key)) return cols.get(key)
      const x = i * G; const z = k * G; const c = bot.state.world.columns?.get(`${x >> 4},${z >> 4}`); let v = null; let tree = false
      if (c) for (let y = (c.maxY ?? 320) - 1; y > (c.minY ?? -64); y--) {
        const b = bot.blockInfo(x, y, z); if (!b || b.air) continue
        if (/leaves|log$|wood$|mushroom_block/.test(b.name)) { tree = true; continue }
        if (/water|lava/.test(b.name) || b.solid) { v = { y: y + 1, tree, wet: /water|lava/.test(b.name) }; break }
      }
      cols.set(key, v); return v
    }
    const me = bot.state.me.pos; const rate = (ci, ck) => {
      const L = []; L.wet = 0; let bad = 0; let n = 0 // (water twice as bad as a tree)
      for (let di = -4; di <= 4; di++) for (let dk = -4; dk <= 4; dk++) if (di * di + dk * dk <= 20) { n++; const v = col(ci + di, ck + dk); if (!v) return null; L.push(v.y); if (v.tree) bad += 1; if (v.wet) { bad += 1; L.wet++ } }
      const mid = [...L].sort((a, b) => a - b)[L.length >> 1]
      return L.reduce((a, y) => a + Math.min(12, Math.abs(y - mid)), 0) / n + 30 * bad / n + 30 * L.wet / n
    }
    const ci = Math.round(me.x / G); const ck = Math.round(me.z / G); const here = rate(ci, ck); let best = null; const S = supplyChests(); openGround.here = here
    for (let di = -14; di <= 14; di++) for (let dk = -14; dk <= 14; dk++) {
      const c = col(ci + di, ck + dk); if (!c || c.wet || c.tree) continue
      const v = rate(ci + di, ck + dk); if (v == null) continue
      const p = { x: (ci + di) * G + 0.5, y: c.y, z: (ck + dk) * G + 0.5 }; const cost = v + bot.dist2d(me, p) * 0.03
      if (S.length && S.every(s => bot.dist2d(p, s.c) > 150)) continue // (a supply chest in reach)
      if (nearBase(p) > 10) continue // (… and out of the wither's, the bed too)
      if (near && (bot.dist2d(p, me) < 30 || bot.dist2d(p, near) > 60)) continue
      if (!best || cost < best.cost) best = { ...p, v, cost }
    }
    return best && (here == null || best.cost < here - 1.5 || (near && best.v < 6)) ? { ...best, here } : null
  }
  // Before a wither is built: is this one of us fit to fight it alone, here and now? [{ ok, text }] — what the fights that were
  // lost or cost a death had wrong from the start (live 2026-12-28/29: no enchanted weapon, night falling, mountains, milk)
  function witherReady () {
    const out = []; const say = (ok, text) => out.push({ ok, text }); const me = bot.state.me.pos; if (!me) return [{ ok: false, text: '아직 월드에 없어요' }]
    const lvl = (it, ids) => Math.max(0, ...bot.armorEnchants(it?.raw).filter(e => ids.includes(e.id)).map(e => e.lvl)); const inv = bot.state.inventory
    if (!bot.combatOn()) say(false, `전투 모드가 꺼져 있어요 (${bot.PREFIX}combat on)`)
    const w = bot.bestWeapon(['sword']); const smite = w ? Math.max(...inv.filter(it => it && /^(diamond|netherite)_sword$/.test(it.name)).map(it => lvl(it, [9, 10])), 0) : 0 // (sharpness, smite)
    if (!w || w.tier < 4) say(false, '다이아몬드 이상 검이 없어요'); else say(smite >= 3, smite ? `검 마법 ${smite}단계` : '검에 강타나 날카로움이 없어요: 싸움이 세 배 길어져요')
    const bow = bot.bowSlot() >= 0; const power = Math.max(0, ...inv.filter(it => it?.name === 'bow').map(it => lvl(it, [19])))
    if (!bow) say(false, '활이 없어요'); else say(power >= 3, power ? `활 힘 ${power}단계` : '활에 힘 마법이 없어요')
    const need = (id, n, ko) => say(countOf(id) >= n, `${ko} ${countOf(id)}개${countOf(id) >= n ? '' : ` (${n}개 이상이 좋아요)`}`)
    need('arrow', 64, '화살'); need('milk_bucket', smite >= 3 ? 10 : 24, '우유'); need('golden_apple', smite >= 3 ? 10 : 20, '황금 사과')
    const worn = (bot.state.windows.armor || []).filter(it => /^(diamond|netherite)_/.test(it?.name || '')).length; say(worn >= 4, worn >= 4 ? '다이아몬드 이상 갑옷 한 벌' : `다이아몬드 이상 갑옷이 ${worn}칸뿐이에요`)
    const S = bot.jobChests('wither').map(n => bot.data.chests[n]).filter(c => (c.dim || 'overworld') === bot.state.world.dimension); const d = Math.min(...S.map(c => bot.dist2d(me, c)))
    say(d >= 60 && d <= 150, !S.length ? `보급 상자가 없어요 (${bot.PREFIX}combat wither chest <상자>)` : `보급 상자까지 ${d.toFixed(0)}블록${d < 60 ? ' (너무 가까워요: 위더가 부숴요)' : d > 150 ? ' (너무 멀어요)' : ''}`)
    const bed = bot.state.respawnAt; const bd = bed && bot.dist2d(me, bed); say(!!bed && bd >= 60 && bd <= SUPPLY_FAR && S.some(c => bot.dist2d(bed, c) <= SUPPLY_FAR), !bed ? '살아날 침대를 몰라요 (침대에서 한 번 자게 해 주세요)' : `살아나는 곳까지 ${bd.toFixed(0)}블록${bd < 60 ? ' (너무 가까워요)' : bd > SUPPLY_FAR ? ' (너무 멀어요)' : S.length && !S.some(c => bot.dist2d(bed, c) <= SUPPLY_FAR) ? ', 상자에서 너무 멀어요' : ''}`)
    if (bot.state.world.dimension === 'overworld' && bot.state.time != null) { const t = ((bot.state.time % 24000) + 24000) % 24000; const left = Math.round((13000 - t) / 1200); const min = smite >= 3 ? 6 : 10; say(left >= min, left >= min ? `밤까지 ${left}분` : `${left > 0 ? `밤까지 ${left}분뿐이에요` : '지금은 밤이에요'}: 아침에 시작하세요`) }
    openGround.here = null; const to = openGround(); const here = openGround.here; const v = Math.min(here ?? 99, to?.v ?? 99)
    say(v < 8, here == null && !to ? '주변 땅을 아직 다 못 봤어요' : v < 8 ? `트인 땅이에요${to ? ` (싸울 곳: ${bot.fmt(to)})` : ''}` : '산이나 숲이라 화살이 가려져요: 넓은 평지로 옮기세요')
    return out
  }
  // the moment to eat or drink in a fight alone against it: 1.6 s without a skull coming — right after a volley's fourth one
  function lull () {
    const B = bot.state.boss; const m = B && bot.state.mobs.get(B.id); if (!B?.alone || !B.ready || !m?.skullAt) return true
    if (B.d > 40) return true
    const sk = Date.now() - m.skullAt; const out = (B.half ? m.inVolley >= 4 : m.volleyOut) || sk > 1300
    const low = (bot.state.me.health ?? 20) <= 8 ? 1100 : 0 // (then rather a skull at the end of it than the effect all the way down: 11 → 3 waiting, dead at 40 of 600, live 2026-12-28)
    return sk > 9000 || (out && sk > 450 && sk < (!B.half ? 1700 : m.volley >= 2 ? 3200 : 1400) + low)
  }
  function awayAxis (m) {
    const dx = bot.state.me.pos.x - m.pos.x; const dz = bot.state.me.pos.z - m.pos.z
    const ax = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) || 1 : 0
    return { ax, az: ax ? 0 : Math.sign(dz) || 1 }
  }
  const countOf = name => bot.state.inventory.reduce((a, it) => a + (it?.name === name ? it.count : 0), 0)
  // where to aim at the wither: its middle, moved on by its speed for the arrow's flight (~60 blocks/s at full draw,
  // live: aiming where it was, 39 arrows took 25 off it); a shim with pos for bowStep (which aims 1 above pos)
  function witherAim (m) {
    const me = bot.state.me.pos
    const c = { x: m.pos.x, y: m.pos.y + WITHER_CENTER, z: m.pos.z }
    // how long until the arrow is there: the flight, and ~0.15 s for the aim to reach the server and its position to reach us
    const t = Math.min(0.9, bot.dist3d(me, c) / 57 + 0.15)
    // (0.8 up: 389 arrows at withers passed that much under where they were meant to, at any distance — live 2026-12-24)
    // its height: the last 2 s on average, not led — it bobs up and down, and the lead kept guessing the wrong way (live
    // 2026-12-25: a still-held husk at 16 blocks went down in 3 arrows; at the wither most misses were over or under)
    const now = Date.now(); m.yh = [...(m.yh || []).filter(p => now - p.at < 2000), { at: now, y: m.pos.y }]
    // its track over the last 3 s: the lead and whether to let go now come from its speed over the last 0.2 s and 0.8 s
    { const at = m.posAt || now; m.ph = (m.ph || []).filter(p => now - p.at < 3000); if (!m.ph.length || m.ph.at(-1).at !== at) m.ph.push({ at, x: m.pos.x, y: m.pos.y, z: m.pos.z }) }
    const v2 = trackVel(m.ph, 200); const v8 = trackVel(m.ph, 800)
    const yAvg = m.yh.reduce((a, p) => a + p.y, 0) / m.yh.length
    // (+0.55 now: 499 arrows 2026-12-25 passed 0.2–0.3 over at 26+ blocks with +0.8)
    // led by half its speed over the last 0.2 s (it turns about often; live 2026-12-26, 196 arrows replayed: half the
    // 0.2 s speed would have hit 59%, the whole 0.45 s speed 43%, no lead 52%), and let go only while it isn't darting (below),
    // 14 to 34 blocks off (live 2026-12-26, 359 arrows: 15–20 blocks 81% hit, 20–25 65%, 25–30 50%, 35+ 32%)
    const dh = bot.dist2d(me, c)
    // and not to land while it's still shrugging off the last hit (~0.5 s; live 2026-12-26 with 5 bots shooting: 38 of 152
    // misses reached it and flew on, as if they'd bounced off)
    // it hangs still for a moment as it fires a skull, then darts off
    const sinceSkull = m.skullAt ? now - m.skullAt : Infinity
    // each of us has its own moment in that window (by name), so the others' arrows are in sight to wait for: all
    // letting go on the same skull, 33 of 313 bounced off (live 2026-12-26)
    const slot = [...bot.myName()].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 997, 4) % 5 * 130 // shortcut: two names can share a slot (ours spread 0–4)
    // the arrow that takes it to half: not within 2.2 s of its blue skull (the last of a volley). Brought there right after
    // one it drops 40–60 blocks through solid ground and is out of reach for 2 minutes (live 2026-12-27: with /damage at a
    // set moment, up to 1.3 s after it always dropped, from 1.7 s on never; in 159 fights, 101 of 135 dropped at 0–2 s,
    // none of 24 at 3 s and later; 208 crossings by 2026-12-28: 3 of 3 at 1.7–1.9 s, 0 of 55 from 1.9 to 3.5)
    const nearHalf = m.health > m.maxHealth / 2 && m.health <= m.maxHealth / 2 + 25 // (two arrows)
    // (nor two black ones into a volley: the blue one comes while the arrow's on its way — live 2026-12-27)
    if (bot.state.boss) bot.state.boss.nearHalf = nearHalf // (eat.js: an apple's extra health for the blast)
    const hold = nearHalf && (now + t * 1000 - (m.blueAt || 0) < 2200 || (m.blacks >= 2 && sinceSkull < 1500))
    const betweenVolleys = !nearHalf && sinceSkull < slot
    // it darts off 2–4 s after a skull: then and at 5+ blocks/s the drawn arrow waits for it to be over (live 2026-12-27, 527
    // arrows: 2–4 s after a skull 15% hit, at 5+ blocks/s 19%, as it turns about 16%; else ~50%, at 3–5 blocks/s as well as hanging still)
    const speed = Math.hypot(v2.x, v2.z); const turn = Math.hypot(v2.x - v8.x, v2.z - v8.z); if (speed >= 5 || turn >= 5) m.dartAt = now // (0.3 s more: turning about it's slow for a moment)
    const darting = now - (m.dartAt || 0) < 300 || (sinceSkull > 1800 && sinceSkull < 3800)
    let hurtThen = m.hurtAt && now + t * 1000 - m.hurtAt < 550
    // nor within ~0.55 s of another arrow already on its way to it: ours bounced off (live 2026-12-26: 23 of 74 misses
    // reached it at full speed and dropped in front of it, five of us shooting)
    const AS = bot.state.arrowSeen = bot.state.arrowSeen || new Map()
    for (const [id, a] of bot.state.mobs) {
      if (!/arrow/.test(a.type || '') || !a.pos) continue
      const d = bot.dist3d(a.pos, c); const was = AS.get(id); AS.set(id, { d, at: now })
      if (!was || now - was.at > 300 || now === was.at) continue
      const closing = (was.d - d) * 1000 / (now - was.at) // blocks/s toward it
      if (closing > 15 && d < 45 && Math.abs(d / closing - t) < 0.55) hurtThen = true
    }
    for (const [id, e] of AS) if (now - e.at > 2000) AS.delete(id)
    // (0.9 s past the full draw at most, 2.7 s while it darts: live 2026-12-27, held 4–5 s 45% hit, let go at once 61%, and over half of all draws
    //  were thrown away for a skull or a step before the moment came)
    return { type: m.type, patience: darting ? 3800 : 2000, pos: { x: c.x + v2.x * t * 0.5, y: yAvg + WITHER_CENTER - 1 + 0.55, z: c.z + v2.z * t * 0.5 }, steady: (!darting || (nearHalf && !!bot.state.boss?.alone)) && turn < 4 && dh >= 14 && dh <= SHOOT_TO && !hurtThen && !betweenVolleys, hold } // (sideways only: up and down is averaged out)
  }
  // speed over the last `win` ms of a track [{ at, x, y, z }] (positions in between samples taken on the line between them)
  function trackVel (ph, win) {
    if (!ph || ph.length < 2) return { x: 0, z: 0 }
    const end = ph.at(-1); const t0 = end.at - win; let a = ph[0]
    for (let i = 1; i < ph.length; i++) if (ph[i].at >= t0) { const p = ph[i - 1]; const q = ph[i]; const u = Math.max(0, Math.min(1, (t0 - p.at) / Math.max(1, q.at - p.at))); a = { at: Math.max(p.at, t0), x: p.x + (q.x - p.x) * u, z: p.z + (q.z - p.z) * u }; break }
    const dt = (end.at - a.at) / 1000; if (dt < 0.05) return { x: 0, z: 0 }
    return { x: (end.x - a.x) / dt, z: (end.z - a.z) / dt }
  }
  function witherTick (meleeOk, free) {
    const W = witherNear()
    if (!W) {
      if (bot.state.boss) { bot.log('boss', '위더가 안 보여요'); bot.state.boss = null }
      // flown off out of sight (live: 74 blocks in 10s): to where we last saw it, for up to 3 minutes
      const WH = bot.state.witherHunt
      if (WH && bot.state.chestTask) { WH.lastSeen = Date.now(); return true } // (at our supply chest: it can wait)
      if (!WH) { bot.state.witherFight = null; return false }
      // gone while still close (killed — live: /kill, then the bot walked off to "where it was seen last" with the old
      // fight's record still on, and took it into the next one): over. Out of sight far off (it flies 70+ blocks): search
      // (how far off it was: from where we are now, not when we last looked — live 2026-12-25: 90 blocks away after running
      //  from a creeper, "gone 25 blocks off: over", and it stood there while the other one fought it alone at 17 of 600)
      WH.goneD = WH.goneD ?? Math.max(WH.lastD, bot.dist3d(bot.state.me.pos, WH.lastPos))
      if (WH.goneD < 40) { bot.log('boss', `위더가 ${WH.goneD.toFixed(0)}블록 앞에서 사라졌어요: 싸움 끝`); bot.state.witherHunt = null; bot.state.witherFight = null; bot.state.bosses?.clear(); if (bot.state.deathLoot) bot.startRecover(); return false } // (what we dropped dying in it: now)
      if (Date.now() - WH.lastSeen > 180000 || bot.state.dead) { bot.log('boss', '위더를 3분 동안 못 찾아서 그만둬요'); bot.state.witherHunt = null; bot.state.witherFight = null; return false }
      if (!WH.searchSaid) { WH.searchSaid = true; bot.log('boss', `위더를 마지막으로 본 곳으로 가요: ${bot.fmt(WH.lastPos)}`) }
      if (free && !bot.gotoTarget && !bot.state.eat && bot.dist2d(bot.state.me.pos, WH.lastPos) > 6) { bot.startGoto({ x: WH.lastPos.x, z: WH.lastPos.z }, { silent: true, task: true, timeoutSec: 40 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true }
      return true
    }
    // nothing to fight it with (dead in it, and no weapon in the supply chest): not to it, nor after it
    if (!meleeOk && !hasBow()) {
      // (on our way to the chest for a new kit, it in sight: back to it after that — live 2026-12-29, two fights ended there, the
      //  bot at its chest in a new kit for 8 minutes, the wither 40 blocks off)
      if (bot.state.chestTask?.wither && bot.state.witherHunt) { bot.state.witherHunt = { lastPos: { ...W.mob.pos }, lastSeen: Date.now(), lastD: 96 }; return true }
      if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
      // (dying, the bag is emptied a moment before we're told: what we were at, for onDeath — else no new kit from the chest, live 2026-12-28)
      if (bot.state.witherHunt) bot.state.witherLeft = bot.state.witherHunt
      bot.state.boss = null; bot.state.witherHunt = null; return false
    }
    const now = Date.now(); const m = W.mob
    // (where it has been, for the aim)
    m.track = (m.track || []).filter(p => now - p.at < 450)
    if (!m.track.length || m.track[m.track.length - 1].from !== m.posAt) m.track.push({ x: m.pos.x, y: m.pos.y, z: m.pos.z, at: m.posAt || now, from: m.posAt })
    bot.state.witherHunt = { lastPos: { ...m.pos }, lastSeen: now, lastD: W.d }
    // (one record per wither: with two about, switching to the closer one mustn't start over — live, two at once)
    bot.state.bosses = bot.state.bosses || new Map()
    for (const id of bot.state.bosses.keys()) if (!bot.state.mobs.has(id)) bot.state.bosses.delete(id)
    if (!bot.state.bosses.has(W.id)) bot.state.bosses.set(W.id, { id: W.id, since: now })
    const R = bot.state.bosses.get(W.id) // (this wither's own: when it came, ready, below half)
    // (the fight is ours, not one wither's: a second one coming closer doesn't start it over)
    const B = bot.state.boss = bot.state.witherFight = bot.state.witherFight || { since: now }
    B.id = W.id; B.d = W.d; B.home = B.home || fightHome(m)
    B.alone = !someoneNear(m, 64)
    if (B.open === undefined && m.health > m.maxHealth * 0.6 && !bot.state.chestTask && B.alone) {
      const t0 = Date.now(); B.open = openGround(); B.openSet = Date.now()
      if (B.open) { B.home = { ...B.open }; bot.log('boss', `혼자예요: 트인 평지로 옮겨서 싸워요 → ${bot.fmt(B.open)} (울퉁불퉁한 정도 ${B.open.here?.toFixed(1) ?? '?'} → ${B.open.v.toFixed(1)}, ${Date.now() - t0}ms)`) }
    }
    // its first half and nothing off it for a minute (behind trees and hills all the time: 5 and 6 minutes of that in the two
    // longest fights, live 2026-12-29): to other open ground, whether it's after us or not
    const hpNow = m.health ?? m.maxHealth ?? 600; const hurt = R.prog === undefined || hpNow < R.prog.hp - 5 || !R.ready || R.half || bot.state.chestTask; if (hurt) R.prog = { hp: hpNow, at: Date.now() }
    if (B.open && !B.openAt && Date.now() - (B.openSet || 0) > 60000) B.open = null // (it never came after us: not from here)
    if (B.alone && !B.open && Date.now() - R.prog.at > 60000 && hpNow > (m.maxHealth ?? 600) * 0.57 && free && !bot.state.eat) {
      R.prog.at = Date.now(); const to = openGround(m.pos)
      bot.log('boss', to ? `1분 동안 위더를 못 맞혔어요: 더 트인 땅으로 옮겨요 → ${bot.fmt(to)} (울퉁불퉁한 정도 ${to.here?.toFixed(1) ?? '?'} → ${to.v.toFixed(1)})` : '1분 동안 위더를 못 맞혔는데 근처에 더 트인 땅이 없어요')
      if (to) { B.open = { ...to, anyway: true }; B.openSet = Date.now(); B.openAt = 0; B.openTries = 0; B.settled = false; B.home = { ...to }; B.view = null }
    }
    if (R.said === undefined && bot.state.bosses.size > 1) R.said = true // (already said it for the first)
    if (!R.said) { R.said = true; bot.log('boss', `위더와 싸워요 (${W.d.toFixed(1)}블록, 체력 ${m.health ?? '?'}/${m.maxHealth ?? '?'})`); bot.notify('위더가 나타났어요. 싸울게요') }
    // just made: its health climbs from almost nothing to full in ~10s, it can't be hurt and it blows up at the end
    // (live: 4/600 at first — taken for "below half", the bow never came out). Ready once it's been near full
    if (!R.ready && m.health != null && m.maxHealth > 0 && m.health >= m.maxHealth * 0.95) { R.ready = true; bot.log('boss', `위더가 다 생겼어요 (${m.health}/${m.maxHealth})`) }
    if (!R.ready && now - R.since > 20000) R.ready = true // (never told its health: don't wait forever)
    // (once below, always: it heals a little — live: 292 → 303, and everyone went back to waiting for the blast)
    const half = !!R.half || (R.ready && m.health != null && m.maxHealth > 0 && m.health <= m.maxHealth / 2)
    if (R.half !== half) { R.half = half; if (half) bot.log('boss', `위더 체력이 절반 아래예요 (${m.health}/${m.maxHealth}): 칼로 싸워요`) }
    B.ready = R.ready; B.half = half
    // an apple and a milk always at hand, not in the backpack (live: 1.5 s to get one out, with 6 health left)
    if (!bot.state.weaponMove && !bot.state.eat && !bot.state.bow && now - (B.stockAt || 0) > 3000 && !skullThreat()) {
      B.stockAt = now
      for (const name of ['golden_apple', 'milk_bucket']) {
        const i = bot.state.inventory.findIndex(it => it?.name === name) // (the hotbar comes first)
        if (i >= 9) { bot.holdWeapon({ slot: i, it: bot.state.inventory[i] }); break }
      }
    }
    // below half arrows take nothing off it (12 in a row, live 2026-12-24) and it doesn't fly any more: it charges, digs
    // itself in, and then stands still for 5–15 s at a time — everybody at it with the sword then (~8 a hit)
    // about to reach half: it blows up there and then (live: killed a bot from 16 health close by) — keep well off
    if (half && !R.halfAt) R.halfAt = now
    B.halfAt = R.halfAt
    const blast = R.ready && m.health != null && m.maxHealth > 0 && (half ? now - R.halfAt < 4000 : m.health <= m.maxHealth * (W.d < 8 || someoneNear(m, 8) ? 0.57 : 0.535)) // (an arrow takes ~10: two to go; four with somebody right by it — three were in the air when we stopped, live 2026-12-27)
    if (now - (B.logAt || 0) > 5000) { B.logAt = now; bot.log('boss', `위더: ${bot.fmt(m.pos)} (${W.d.toFixed(1)}블록), 체력 ${m.health ?? '?'}/${m.maxHealth ?? '?'}${R.ready ? '' : ' (생기는 중)'}`) }
    // beaten (health 0): it stays there 10 s more and then blows up (live: killed two standing by it) — all away, nothing to hit
    if (R.ready && m.health === 0) {
      if (!B.dyingSaid) { B.dyingSaid = true; bot.log('boss', '위더 체력이 0이에요: 10초 뒤에 터지니까 멀리 떨어져요'); if (bot.state.bow) cancelBow() }
      if (W.d < 24 && !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.hunt)) runFrom(m, 32, B)
      else if (bot.gotoTarget?.hunt && W.d >= 28) { bot.gotoTarget = null; bot.state.nav = null }
      return true
    }
    // short of apples or arrows: to the supply chest, if there is one (a wither almost beaten first)
    if (bot.state.chestTask) {
      // its first half it can come after us all the way, and blows the chest up with everything in it (live 2026-12-28, 2 of 4 trips):
      // still close by as we near it — not there, on with the fight. Below half it's left behind
      const T = bot.state.chestTask; const at = { x: T.pos.x + 0.5, z: T.pos.z + 0.5 }
      // (the milk gone: with 14 blocks between us too — it comes along 13–39 behind whatever we do, nine trips of nine put off with 40,
      //  and without milk the fight is lost, live 2026-12-29. At the chest the milk first, and off with six when it's 12 near)
      if (T.wither && !T.died && !half && ((T.phase === 'walk' && W.d < (countOf('milk_bucket') < 2 ? 14 : 40) && bot.dist2d(bot.state.me.pos, at) < 60) || (T.phase !== 'walk' && W.d < 12 && countOf('milk_bucket') >= 6))) {
        bot.log('boss', `위더가 따라와요 (${W.d.toFixed(0)}블록): 상자를 부술 수 있어서 보급을 미뤄요`)
        bot.brain.cancel(T.job, '위더가 따라와요'); bot.gotoTarget = null; bot.state.nav = null; for (const s of supplyChests()) restSupply('supplyAfter', s.name, 30000) // (nor to another one)
      }
      return true
    }
    // (almost beaten: finished first — but not alone with the last milk gone: withered to death there with it at 13–47 of 600,
    //  all 16 milk drunk, 5 of the 12 fights lost to a death by day on 2026-12-28)
    const dry = B.alone && B.kit0?.milk > 2 && countOf('milk_bucket') < 2 && m.health > 12 && supplyChests().some(mayHaveMilk)
    if (R.ready && free && !B.luring && !bot.state.eat && !bot.state.dig && (dry || !(half && m.health <= (B.alone ? 90 : 60) && countOf('golden_apple') > 1))) {
      // (alone, every skull is at us and milk is what keeps us going; below half, what's missing as it begins, or while it's down its shaft)
      const few = B.alone && B.kit0?.milk > 2 && countOf('milk_bucket') < 2 && supplyChests().some(mayHaveMilk) ? '우유가 거의 떨어졌어요' : B.alone && half && (B.waiting || now - R.halfAt < 8000) && (countOf('milk_bucket') < 6 || countOf('golden_apple') < 10) ? '후반전에 쓸 우유·사과가 모자라요' : countOf('golden_apple') <= 4 ? `황금 사과가 ${countOf('golden_apple')}개 남았어요` : !half && arrowCount() < 8 && bowSlot() >= 0 ? `화살이 ${arrowCount()}개 남았어요` : null
      // (alone, its first half and it close by: it came along to the chest in 9 of 13 trips begun within 30 blocks of it, in none
      //  of 3 from further off, live by 2026-12-29 — shaken off first, 20 s at most)
      if (few && B.alone && !half && W.d < 34 && supplyChests().length) {
        if (!B.shakeAt || now - B.shakeAt > 60000) { B.shakeAt = now; bot.log('boss', `${few}: 위더를 먼저 떼어 놓고 보급하러 가요 (${W.d.toFixed(0)}블록)`) }
        if (now - B.shakeAt < 20000) { if (bot.state.bow) cancelBow(); runFrom(m, 60, B); return true }
      }
      // (alone, below half: only right after a charge, with 9 s and more to the next — off as one was due, the way led past it: charged
      //  within 3 s, dead at 152 and at 155 of 600, live 2026-12-28)
      // (the milk gone and well off it: at once — off it for long, any moment counts as "a charge due", and we stood 50 off till dead)
      // (nor in the 4 s round its blow-up at half with it near: the way to the chest led past it, dead by the blast, live 2026-12-29)
      if (few && !(half && blast && W.d < 26) && !(B.alone && half && !blast && !(dry && W.d > 26) && clockAt(m, B, bot.state.me.health ?? 20).go) && goSupply(few)) return true
    }
    // a walk of our own that isn't the fight's and gets nowhere: dropped after 5 s (live 2026-12-27: 53 s on one spot, no arrow, no step)
    const gt = bot.gotoTarget
    if (!gt?.silent || gt.hunt || bot.state.dig || bot.dist2d(bot.state.me.pos, B.gtFrom?.pos || { x: 1e9, z: 0 }) > 1) B.gtFrom = { at: now, pos: { ...bot.state.me.pos } }
    else if (now - B.gtFrom.at > 5000) { bot.log('boss', `다른 이동이 5초 동안 제자리라 그만두고 싸워요 (${bot.fmt(bot.toFeet(bot.state.me.pos))} → ${Math.round(gt.x)}, ${gt.y ?? '?'}, ${Math.round(gt.z)}, ${gt.archer ? '궁수' : ''})`); bot.gotoTarget = null; bot.state.nav = null }
    const hd = bot.dist2d(bot.state.me.pos, m.pos)
    const center = { x: m.pos.x, y: m.pos.y + WITHER_CENTER, z: m.pos.z }
    // (from our eyes to the nearest point of its body, 1 wide and 3 high: to its middle, one hovering over us was "out of
    //  reach" with its feet a block above our head)
    const eye = bot.state.me.pos; const near = (v, a, b) => Math.max(a, Math.min(b, v))
    const body = { x: near(eye.x, m.pos.x - 0.45, m.pos.x + 0.45), y: near(eye.y, m.pos.y + 0.1, m.pos.y + 2.9), z: near(eye.z, m.pos.z - 0.45, m.pos.z + 0.45) }
    const reach = bot.dist3d(eye, body)
    const hp = bot.state.me.health ?? 20
    // (alone, with a golden apple's extra on and in full health: from 14 — it hangs about 12–16 off us, a minute without a shot)
    const off = B.alone && hp >= 18 && (bot.state.me.effects?.get(22)?.until || 0) > now ? 14 : BLAST_OFF
    // (in view right now — canSeeMob goes on for 5 s after, and the arrows went into the hill)
    if (now - (B.lineAt || 0) > 400) { B.lineAt = now; if (bot.clearLine(bot.state.me.pos, center)) { B.lined = now; if (now - (B.noView || 0) < 5000 || bot.clearShot(bot.state.me.pos, center)) B.viewed = now } }
    const hidden = now - (B.viewed || 0) > 1200 // (no way for an arrow)
    const walled = now - (B.lined || 0) > 1200
    // off we go, a skull or its attention on us: a fully drawn bow shoots first (the aim's on it already), else it's put away
    const letGo = () => {
      const b = bot.state.bow; if (!b) return
      if (b.targetId === W.id && now - b.startedAt >= 1100 && B.ready && !half && !blast && !hidden && W.d <= 42) { const aim = witherAim(m); bowStep(W.id, { ...aim, steady: true }) }
      if (bot.state.bow) cancelBow()
    }
    // to the open ground, the wither in tow: only while it's after us and no more than 28 off (live 2026-12-28: further ahead
    // it stayed where it was, and we walked back to it, for 3 minutes)
    if (B.open && !half && B.ready) {
      if (bot.dist2d(bot.state.me.pos, B.open) < 10 || now - (B.openAt || now) > 90000) { B.open = null; B.settled = true } else if ((B.open.anyway && now - (m.skullAt || 0) > 1300) || (W.d < 28 && now - (m.skullAt || 0) < 6000 && now - (m.skullAt || 0) > (m.volleyOut ? 450 : 1300))) { // (not through its skulls: across their line first, below)
        B.openAt = B.openAt || now
        if (free && !bot.state.eat && !(bot.gotoTarget?.hunt && bot.gotoTarget.x === B.open.x)) { if (bot.state.bow) cancelBow(); bot.startGoto({ x: B.open.x, z: B.open.z }, { silent: true, task: true, timeoutSec: 60 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true; B.openTries = (B.openTries || 0) + 1; if (!bot.gotoTarget || B.openTries > 20) B.open = null } // (no way there: here then)
        if (B.open) return true
      }
    }
    // moving: a skull first, then the distance for this half
    // it's after us (a skull came our way in the last ~2 s): run, don't step
    // (below half: while we rest or wait for it to come up — live: healing 32 blocks off, standing still, shot dead there)
    // (a step under way — round one of its skeletons — when it's time to be off: dropped; one hung 5 s, charged from 7 blocks, dead, live 2026-12-28)
    if (B.alone && half && !blast && bot.state.stepIn && clockAt(m, B, hp).go) { bot.state.stepIn = null; free = !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.hunt) }
    // alone, its four skulls coming one after another: across their line at a run, nothing else (strafeTick does the running) —
    // and on for 0.45 s after the last: stopped to drink or draw at once, we stood where it was aimed (3 health each, live 2026-12-28)
    // (below half too, while we're off it: standing at 20–30 to heal, five milks went on skulls that hit us again, live 2026-12-28)
    const volley = B.alone && B.ready && (!half || (!blast && B.clockAway && W.d > 8)) && now - (m.skullAt || 0) < ((half ? m.inVolley >= 4 : m.volleyOut) ? 450 : 1300) && !bot.state.eat && canSlide(m)
    if (volley) { B.volleyAt = now; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
    if (!volley && B.ready && !blast && (half ? (B.resting && W.d >= 14) || B.waiting : !B.resting) && !bot.state.eat && !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.hunt)) {
      // (a shot nearly drawn goes out first when there's still time to get out of the way after it — three bots it was
      //  always after got one off every 9 s each, and the fights went on until the milk was gone)
      const sk = skullThreat(); const left = bot.state.bow ? Math.max(0, 1150 - (now - bot.state.bow.startedAt)) / 1000 : 9
      if (sk && sk.t < left + 0.55 && (half || B.short || hidden || (W.d < 18 && !B.alone) || !canSlide(m))) B.afterUs = now // (going sideways as we shoot: they pass behind us)
      if (B.alone && !half && now - (m.skullAt || 0) < 300 && !m.volleyOut && !canSlide(m)) B.afterUs = now // (its four skulls, no level way sideways: round it on foot)
      const round = now - (B.afterUs || 0) < 900
      // (short of milk and apples: right away from it, not round it — live 2026-12-25, circling 15–25 off it kept hitting us to the end)
      if (round && B.short) { if (bot.state.bow) cancelBow(); runFrom(m, 60, B); return true }
      // (a skull on its way while we run round: the step aside first — live 2026-12-25, 25 of 42 skulls that hit us with
      //  0.6 s or more warning came while circling, the run's route straight on)
      if (round && !B.alone && sk && sk.t < 0.9 && free && now - (B.stepAt || 0) > 250 && stepAround([{ mob: m, d: W.d }], 'retreat', sk.dir)) { letGo(); if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; B.stepAt = now; bot.log('boss', '해골을 피해요'); return true }
      if (round) { letGo(); if (circle(m, B)) { if (now - (B.roundSaid || 0) > 8000) { B.roundSaid = now; bot.log('boss', '위더가 저를 노려요: 둘레를 달려서 피해요') }; return true } }
    }
    if (free && now - (B.stepAt || 0) > 250) {
      const withered = (bot.state.me.effects?.get(20)?.until || 0) > now
      // (healthy but withered: on with the sword, it takes only 1 a second — live 2026-12-24: one at 20 health ran round for
      //  20 s to drink its milk while the wither beat another of us to death)
      // (nearly done: fewer breaks — live 2026-12-25: two fights lost at 30 and 10 of its 600 left, the three of us taking
      //  turns to heal for a minute while 13 hits were missing. One charge takes 9.6)
      const last = half && m.health > 0 && m.health <= 100
      // (alone: nobody else keeps it busy, so once at it we stay at it, down to 12 — a charge takes 9.6, the effect 1 a second till we're out)
      const low = B.alone ? (threatsNear(6).length ? 14 : 12) : 13 // (its skeletons on us as well: 10 gone in 2 s, live 2026-12-28)
      if (half && withered && hp <= (B.alone ? 12 : last ? 11 : 15)) B.resting = true
      // alone, below half: by its clock (clockMove below), no side steps of our own
      const clock = B.alone && half && !blast
      const dodge = clock || (half && !blast && (hd < 6 || B.resting)) ? null : skullThreat()?.dir // (at it with the sword: stay on it; hurt: run, no side steps)
      const away = { x: (bot.state.me.pos.x - m.pos.x) / (hd || 1), z: (bot.state.me.pos.z - m.pos.z) / (hd || 1) }
      const toward = { x: -away.x, z: -away.z }
      // (too close: off it on a slant, not straight back — a skull is aimed at where we are, and one fired from under 15
      //  blocks gave us 0.35–0.5 s: 14 of 15 skulls that hit us, live 2026-12-25. The side swaps every 2 s)
      const side = Math.floor(now / 2000) % 2 ? 1 : -1
      const slant = { x: away.x * 0.6 - away.z * 0.8 * side, z: away.z * 0.6 + away.x * 0.8 * side }
      // low: off it, out of its sight if we can, until healed (someone else has its attention)
      // (its charge takes ~10 through diamond armor: below half we go sooner)
      // (alone, its first half: right out of its sight, 50 off — it doesn't come after us there nor shoot — and back in good health)
      const solo1 = B.alone && !half
      if (hp <= (last ? 10 : half ? low : solo1 ? 12 : 8)) B.resting = true; else if (hp >= (last ? 14 : half ? 17 : solo1 ? 18 : 16) && !(solo1 && withered)) B.resting = false
      // nearly out of milk or apples, someone else at it: well off, out of the fight, and let them take it (live 2026-12-25:
      // the one it was after drank all 10 milk and ate 19 of 20 apples, two fights running; a fight before, dead that way)
      if (B.kit0 === undefined) B.kit0 = { milk: countOf('milk_bucket'), apples: countOf('golden_apple') } // (a fight without them from the start: not "short")
      // (by the apples; the milk only when we came without: live 2026-12-26, 40 of 49 left the fight short of milk alone,
      //  13 of 20 apples still in the bag — an apple outheals the wither effect too)
      const short = (B.kit0.apples > 4 ? countOf('golden_apple') <= 4 : B.kit0.milk > 2 && countOf('milk_bucket') <= 2) && someoneNear(m, 40)
      if (short !== !!B.short) { B.short = short; if (short) bot.log('boss', `우유 ${countOf('milk_bucket')}개, 황금 사과 ${countOf('golden_apple')}개 남았어요: 멀리 물러나서 다른 봇에게 맡겨요`) }
      // (its first half: on with the bow from where we are — live 2026-12-26: all five off it at 310 of 600, two arrows short
      //  of half, not one shot in 90 s while it hunted the last one down)
      if (short && half) B.resting = true
      // (alone, one hit from beaten: at it, no going off to heal — live 2026-12-29, 0.09 of 600 left, a minute off it, then dead)
      if (B.alone && half && m.health <= 8 && hp > 6) B.resting = false
      // (below half: hurt or withered, first away from it — eat.js waits for that, 7 s at most)
      B.fleeAt = half && B.resting && W.d < 22 ? B.fleeAt || now : 0
      // (out of sight and not a skull from it for 8 s: walled in somewhere — up to it, no keeping off; 5 minutes back and forth, live 2026-12-28)
      const shut = B.alone && !half && hidden && now - (m.skullAt || 0) > 8000
      const dir = volley || shut || (B.alone && B.ready && !half && now - (m.skullAt || 0) < 3600) ? null : dodge || (!B.ready ? (hd < 14 ? away : null) : blast ? (hd > 24 ? toward : null) : half ? null : (hd < (B.view?.r < SHOOT_FROM && !(m.health <= m.maxHealth * 0.57) && bot.dist2d(bot.state.me.pos, B.view) < 3 ? 13 : B.alone ? 20 : SHOOT_FROM) ? slant : hd > SHOOT_TO ? toward : null)) || (half ? null : crowded())
      // far off (it flies about), or out of sight behind a hill (live: 21 blocks off, a hill between, the bot stood
      // still — no step toward it fitted, no line for the bow): walk toward the ground under it
      // at half it digs itself down (live: 40 blocks, through solid stone) and works its way up to us again in a minute or
      // two: wait for it up here, out of its sight (at the rim of its hole it kept hitting us from below), and heal — never down its hole after it (live: both who went were
      // hit over and over in there with nowhere to run)
      const feetY = bot.toFeet(bot.state.me.pos).y
      if (half && B.topY === undefined) B.topY = feetY
      // (a pit it blew: not down into it either — live 2026-12-24: 5–8 deep, no way out, two minutes in there with it until
      //  dead. Only when one of us is in there with it already: all at it with the sword then, it's over sooner)
      if (half && now - (B.depth?.at || 0) > 500) B.depth = { at: now, it: depthAt(m.pos) ?? B.topY - m.pos.y, us: depthAt(bot.toFeet(bot.state.me.pos)) ?? B.topY - feetY }
      const { it = 0, us = 0 } = half ? B.depth : {}
      const friendIn = half && [...bot.state.entities.values()].some(e => e.pos && e.name && e.name !== bot.myName() && bot.toFeet(e.pos).y < m.pos.y + it - 3 && bot.dist2d(e.pos, m.pos) < 12)
      const deep = friendIn ? PIT : 4
      const under = half && it > deep
      if (under) { B.upAt = 0; B.holes = B.holes || []; if (!B.holes.some(h => bot.dist2d(h, m.pos) < 4)) { B.holes.push({ x: m.pos.x, z: m.pos.z }); if (B.holes.length > 12) B.holes.shift() } } else B.upAt = B.upAt || now
      // (up again but still at its shaft: let it come to us first, 12 s at most)
      const atHole = half && !under && byHole(B, m.pos) && now - B.upAt < 12000
      B.waiting = !!(under || atHole)
      // in a pit it dug, no way out on foot: up and out at once, on blocks (live 2026-12-24/25: three fights lost with one of
      // us shut in one — the walk only gave up after 20 s of trying)
      if (half && us > 3 && W.d > 6 && !B.luring && !bot.state.escape && !bot.state.eat && now - (B.trapAt || 0) > 2000) {
        B.trapAt = now
        if (bot.trappedHere()) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; bot.startEscape(); return true }
      }
      if (under || atHole || (half && us > deep)) {
        if (under && !B.underSaid) { B.underSaid = true; bot.log('boss', `위더가 땅속 ${Math.round(it)}칸 아래로 들어갔어요: 올라올 때까지 위에서 기다려요`) }
        // (it's far down: what's round us up here comes first — its wither skeletons, zombies)
        if (W.d > 25 && threatsNear(5).length) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; return false }
        const pest = hd >= 22 && hp > 8 && hasBow() && !bot.state.eat && !bot.state.dig && !skullThreat() && pestNear()
        if (pest) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; bowStep(pest.id, pest.mob); return true }
        if (bot.state.bow) cancelBow()
        if (lure(m, B, hp)) return true
        if (us > deep || hd < 22) runFrom(m, 28, B); else if (bot.gotoTarget?.hunt && hd >= 25) { bot.gotoTarget = null; bot.state.nav = null }
        return true
      }
      B.underSaid = false
      // the wither skeletons it calls at half (three, 4.5 a hit through diamond) before the wither itself: two hits each
      // (live 2026-12-25: right past them at it, 20 → 3 in 7 s between the four of them). 8 s at a time at most
      // (alone: they come after us while we run and heal — them first, whatever our health, but not as it's about to charge)
      const ws = half && !blast && (B.alone ? hp > 5 && W.d > 3 && !clockAt(m, B, hp).go : !B.resting && !dodge && W.d > 5) && [...bot.state.mobs.values()].some(x => bot.shortName(x.type) === 'wither_skeleton' && bot.dist3d(x.pos, bot.toFeet(bot.state.me.pos)) < (B.alone ? 8 : 6) && bot.canSeeMob(x))
      if (!ws) B.wsFrom = 0; else if (now > (B.wsRest || 0)) {
        B.wsFrom = B.wsFrom || now
        if (B.alone || now - B.wsFrom < 8000) { if (bot.gotoTarget?.hunt && !bot.state.archerChase) { bot.gotoTarget = null; bot.state.nav = null }; return false }
        B.wsRest = now + 10000; B.wsFrom = 0
      }
      // (below half, not braced — no golden apple's extra on and apples to spare: off to 22+, where eat.js braces, then in;
      //  live 2026-12-25, in with the sword at 17 and nothing extra, its charge took 9.6, a skull's blast the rest)
      const unbraced = half && !blast && !((bot.state.me.effects?.get(22)?.until || 0) > now) && bot.state.inventory.reduce((n, it) => n + (it?.name === 'golden_apple' ? it.count : 0), 0) > 3
      const charge = !clock && half && !blast && !dodge && !B.resting && !unbraced && reach > bot.REACH - 0.2
      if (clock && !volley) { clockMove(m, B, hd, reach, hp); if (B.clockAway) B.leavingAt = now } // (and the sword below, when it's in reach)
      let walk = charge || (B.ready && !volley && !dodge && !half && !B.resting && (hd > 40 || (hd > 10 && hidden)))
      // (drawing slows us to a crawl: the bow down to get out of a skull's way; just finding our distance waits
      //  for the shot)
      if (!walk && dir && (dodge || !bot.state.bow)) {
        if (dodge) letGo()
        if (stepAround([{ mob: m, d: W.d }], 'retreat', dir)) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; B.stepAt = now; if (dodge) bot.log('boss', '해골을 피해요') } else if (dir === toward && B.ready && !dodge) walk = true
      }
      // its first half, right by it: run till 20 off, no side steps (withered 16 times per 100 s within 10 blocks, live 2026-12-27)
      // (alone: only as its next four are about due — till then nothing comes, near or not, and there's an arrow or two in it)
      const sk = now - (m.skullAt || 0)
      B.nearRun = !volley && !shut && !half && B.ready && !B.resting && (B.alone ? sk > 3600 && !bot.state.bow : true) && (hd < 13 || (!!B.nearRun && hd < 20))
      // (about to blow up at half: once too near, on till 7 blocks clear of the limit — stopping right at it, it was over it again
      //  before the bow was drawn: 336 of 600 for 4 minutes till the milk was gone, live 2026-12-29)
      B.blastRun = blast && !half && !walled && W.d < (B.blastRun ? off + 7 : off)
      const run = !clock && !volley && !dodge && (B.nearRun || B.blastRun || (blast && half && W.d < 19) || // (behind a hill its blast doesn't reach us)
         (B.resting && hd < (B.short || (B.alone && !half) ? 46 : 28)) || (unbraced && !B.resting && hd < 21))
      if (run) B.leavingAt = now
      if (run) { letGo(); runFrom(m, B.short || (B.resting && B.alone && !half) ? 52 : B.nearRun ? 28 : 34, B) } else if (charge) { // right up to it, wherever it has dug itself in
        const to = { x: m.pos.x, y: Math.round(m.pos.y), z: m.pos.z }
        if (!bot.gotoTarget || (bot.gotoTarget.hunt && bot.dist3d(B.chargeTo || to, to) > 2)) {
          B.chargeTo = to; bot.startGoto(to, { silent: true, task: true, timeoutSec: 15, yTol: 3 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true
          if (now - (B.walkSaid || 0) > 10000) { B.walkSaid = now; bot.log('boss', `위더가 내려와 있어요: 칼로 달려들어요 (${W.d.toFixed(0)}블록)`) }
        }
      } else if (clock) { /* moved already */ } else if (walk && hidden && toView(m, B)) { /* on the way there */ } else if (walk) {
        if (!bot.gotoTarget) { bot.startGoto({ x: m.pos.x, z: m.pos.z }, { silent: true, task: true, timeoutSec: 15 }); if (bot.gotoTarget) { bot.gotoTarget.hunt = true; if (now - (B.walkSaid || 0) > 10000) { B.walkSaid = now; bot.log('boss', `위더 쪽으로 걸어가요 (${hd.toFixed(0)}블록${hidden ? ', 안 보여요' : ''})`) } } }
        if (bot.gotoTarget?.hunt) { bot.gotoTarget.x = m.pos.x; bot.gotoTarget.z = m.pos.z }
      } else if (bot.gotoTarget?.hunt && !half && hd <= SHOOT_TO - 2 && !hidden) { bot.gotoTarget = null; bot.state.nav = null } // (in sight, in range: stop and shoot)
    }
    if (!B.ready) { if (bot.state.bow) cancelBow(); return true } // (nothing to hit yet)
    // the shot that takes it to half sets off the blast at that moment (live: within 9 blocks dead from full health and
    // diamond armor, 13 blocks −2): not while one of us is that close (45 s at most; a 10 s limit killed three)
    let holdFire = false; let pestAt = null
    // (somebody within 15 for the first 20 s, then 12: three of them, it always had one at 12–15, 2–3 minutes held at 310 of
    //  600 until the milk was gone, live 2026-12-28; within 10 it kills outright)
    const held = now - (B.holdSince || now)
    if (blast && !half && (W.d < off || someoneNear(m, held < 20000 ? 15 : 12))) {
      B.holdSince = B.holdSince || now; holdFire = W.d < off || held < (someoneNear(m, 10) ? 120000 : 45000)
      if (!B.holdSaid) { B.holdSaid = true; bot.log('boss', `곧 절반이라 터져요 (${Math.round(m.health)}): 다들 물러날 때까지 안 쏴요`) }
      if (holdFire && bot.state.bow) cancelBow()
    } // (45 s in all: started anew each time one came near, it held us for minutes, live 2026-12-26)
    // alone, its first half: a volley of four at us every 5–7 s (1–2 s long), and it darts about 1.8–3.8 s after the last one. One
    // arrow right after the volley; the next drawn while it darts and let go as it settles, or at the first skull at the latest
    const sinceSkull = now - (m.skullAt || 0); const inIt = B.alone && !half && sinceSkull < (m.volleyOut ? 450 : 1300)
    if (inIt && bot.state.bow?.targetId === W.id) letGo() // (not fully drawn yet: put away, and sideways at a run)
    const notNow = !bot.state.bow && !hidden && (inIt || (B.alone && !half && sinceSkull > 3600 && sinceSkull < 8000 && hd < 13))
    // hitting: the sword when it's in reach (either half), else the bow while arrows still work
    const leaving = now - (B.leavingAt || 0) < 400
    // below half: the first hit at once, then up in the wait for the next, which lands on the way down (1.5×: 12 not 8)
    if (half && !B.resting && !leaving && meleeOk && reach <= bot.REACH - 0.15 && now - (m.ourHitAt || 0) < 1500 && now - m.ourHitAt >= bot.HIT_EVERY_MS - 300 && !bot.state.hop && (now - (m.posAt || 0) > 300 || Math.hypot(m.vel?.x || 0, m.vel?.z || 0) < 5) && canHop()) bot.state.hop = { vy: null, y0: null, falling: false }
    if (half && bot.state.hop && !bot.state.hop.falling) return true
    // (nor the sword on the hit that takes it there: it blew up on the one hitting it, live 2026-12-27)
    if (meleeOk && reach <= bot.REACH && (half || !(m.health <= m.maxHealth / 2 + 12)) && now - (m.ourHitAt || 0) >= bot.HIT_EVERY_MS) {
      if (bot.state.bow) cancelBow()
      const strong = bot.bestWeapon()
      if (holdWeapon(strong)) { m.ourHitAt = now; m.ourHits = (m.ourHits || 0) + 1; if (bot.state.hop?.falling) m.ourCrits = (m.ourCrits || 0) + 1; bot.state.faceUntil = now + 300; hitEntity(W.id, body) }
    } else if (!half && !notNow && W.d > 16 && !B.resting && hasBow() && (bot.state.bow || (!bot.state.stepIn && !bot.state.eat && !bot.gotoTarget)) && (pestAt = pestNear())) {
      bowStep(pestAt.id, pestAt.mob)
    } else if (notNow) { /* sideways at a walk till it's over */ } else if (!half && hasBow() && !hidden && (W.d <= 38 || (bot.state.bow && W.d <= 42)) && !B.resting && !holdFire && !leaving && (bot.state.bow || (!bot.state.stepIn && !bot.state.eat && !bot.gotoTarget))) { // (not while stepping: the draw would slow us)
      bowStep(W.id, witherAim(m))
    } else if (bot.state.bow && (half || hidden || W.d > 42)) cancelBow() // (too far: walk in instead, faster without the draw)
    return true
  }

  // ---- the hunt order (!hunt): go after hostile mobs round where we were told, pick up what they drop ----
  // Everything within settings.combat.huntRadius (32) of the spot the order came from (not of where we are: that keeps
  // the bot from wandering off after mob after mob — asked for). Walks up to the nearest, guardTick does the hitting;
  // after each kill what dropped is picked up; when nothing's left for 10s we walk back to the spot and say how it went.
  const huntRadius = () => { const r = Number(bot.data.settings.combat?.huntRadius); return Number.isFinite(r) && r >= 4 ? r : 32 }
  bot.state.huntOrder = null // { origin, radius, kills, startedAt, target, quietSince, loot: [{ pos, until }], gaveUp: Map }
  function startHuntOrder (radius, reply) {
    const strong = bot.bestWeapon()
    if (!(strong && strong.tier >= 4) && !hasBow()) { reply('사냥할 무기가 없어요. 다이아몬드 이상 검·도끼나 활과 화살을 주세요'); return false }
    bot.cancelTasks()
    const H = bot.state.huntOrder = { origin: bot.toFeet(bot.state.me.pos), radius, kills: 0, startedAt: Date.now(), target: null, quietSince: Date.now(), loot: [], gaveUp: new Map(), reply }
    bot.brain.start(new HuntOrderJob(H), { onEnd: ({ result, why }) => { if (result !== 'cancelled') reply(why || huntSummary(H)) } })
    reply(`이 자리 (${bot.fmt(H.origin)}) 에서 ${radius}블록 안의 적대적인 몹을 사냥하고 떨어진 아이템을 주울게요. 멈추려면 ${bot.PREFIX}stop`)
    bot.log('info', `사냥 시작: ${bot.fmt(H.origin)}, 반경 ${radius}`)
    return true
  }
  const huntOrderText = () => { const H = bot.state.huntOrder; return H ? `사냥하는 중: ${bot.fmt(H.origin)} 에서 ${H.radius}블록, ${H.kills}마리 잡음 (${Math.round((Date.now() - H.startedAt) / 1000)}초)` : '' }
  const huntSummary = H => `사냥 끝: ${H.kills}마리 잡았어요 (${Math.round((Date.now() - H.startedAt) / 1000)}초)`
  function huntTargets (H) {
    const out = []
    for (const [id, mob] of bot.state.mobs) {
      const t = bot.shortName(mob.type)
      if (!bot.MELEE_TARGETS.has(t) || mob.named || t === 'zombie_pigman') continue
      if (bot.dist2d(mob.pos, H.origin) > H.radius || Math.abs(mob.pos.y - H.origin.y) > 16) continue
      if ((H.gaveUp.get(id) || 0) > Date.now()) continue
      out.push({ id, mob, d: bot.dist3d(mob.pos, bot.toFeet(bot.state.me.pos)) })
    }
    return out.sort((a, b) => a.d - b.d)
  }
  class HuntOrderJob extends Job {
    constructor (H) { super('사냥하기', { everyTicks: 5, offset: 2 }); this.H = H; H.job = this; this.order = 6 }
    tick () {
      const H = this.H
      if (bot.state.huntOrder !== H) return 'done'
      if (bot.state.dead) return { result: 'failed', why: `사냥하다 죽었어요 (${H.kills}마리 잡았어요)` }
      const now = Date.now()
      const strong = bot.bestWeapon()
      if (!(strong && strong.tier >= 4) && !hasBow()) return { result: 'failed', why: `무기가 없어져서 사냥을 멈췄어요 (${H.kills}마리 잡았어요)` }
      if ((bot.state.me.health ?? 20) <= 6 && bot.foodCount() === 0) return { result: 'failed', why: `체력이 낮고 먹을 게 없어서 사냥을 멈췄어요 (${H.kills}마리 잡았어요)` }
      if (H.back) return H.back === 'done' ? 'done' : 'running' // (walking back to the spot)
      const me = bot.toFeet(bot.state.me.pos)
      // the current target: still there, still in the area, not taking forever
      let T = H.target && bot.state.mobs.get(H.target.id) ? H.target : null
      if (T && (bot.dist2d(T.mob.pos, H.origin) > H.radius + 2 || now - T.since > 30000)) {
        if (now - T.since > 30000) bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(T.mob.type)))} 30초 동안 못 잡아서 다른 몹으로 가요`)
        H.gaveUp.set(T.id, now + 120000); T = null
      }
      if (!T) {
        const c = huntTargets(H)[0]
        T = H.target = c ? { id: c.id, mob: c.mob, since: now } : null
        if (T) bot.log('info', `사냥할 몹: ${bot.mobLabel(bot.shortName(T.mob.type))} (${c.d.toFixed(1)}블록)`)
      }
      if (T) {
        H.quietSince = now
        const reach = reachTo(T.mob)
        const meleeOk = !!(strong && strong.tier >= 4)
        const useBow = hasBow() && (!meleeOk || (bot.data.settings.combat?.style === 'ranged' && reach > bot.REACH))
        if (useBow && reach <= 22 && bot.canSeeMob(T.mob)) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; bowStep(T.id, T.mob); return 'running' }
        if (bot.state.bow && !useBow) cancelBow()
        if (reach <= bot.REACH - 0.3 || bot.state.stepIn) { if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }; return 'running' } // (guardTick hits it)
        if (!bot.gotoTarget) { bot.startGoto({ x: T.mob.pos.x, y: Math.floor(T.mob.pos.y), z: T.mob.pos.z }, { silent: true, task: true, timeoutSec: 30, yTol: 2 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true }
        if (bot.gotoTarget?.hunt) { bot.gotoTarget.x = T.mob.pos.x; bot.gotoTarget.z = T.mob.pos.z }
        return 'running'
      }
      // nothing to fight: pick up what dropped where we killed things (in the area)
      H.loot = H.loot.filter(l => now < l.until)
      if (!bot.gotoTarget && !bot.state.stepIn) {
        let best = null
        for (const it of bot.state.droppedItems.values()) {
          if (bot.dist2d(it.pos, H.origin) > H.radius || !H.loot.some(l => bot.dist2d(l.pos, it.pos) < 6)) continue
          if ((H.tried?.get(it) || 0) >= 2) continue
          if (!best || bot.dist3d(it.pos, me) < bot.dist3d(best.pos, me)) best = it
        }
        if (best) {
          H.tried = H.tried || new Map(); H.tried.set(best, (H.tried.get(best) || 0) + 1)
          bot.startGoto({ x: best.pos.x, y: Math.floor(best.pos.y), z: best.pos.z }, { silent: true, task: true, timeoutSec: 12, yTol: 2 })
          if (bot.gotoTarget) bot.gotoTarget.hunt = true
          H.quietSince = now
          return 'running'
        }
      }
      if (bot.gotoTarget || now - H.quietSince < 10000) return 'running'
      // all done: back to where we were told
      H.back = 'walking'
      bot.log('info', `사냥할 몹이 더 없어요 (${H.kills}마리). 처음 자리로 돌아가요`)
      if (bot.dist2d(me, H.origin) <= 2) { H.back = 'done'; return 'done' }
      bot.startGoto({ x: H.origin.x, y: H.origin.y, z: H.origin.z }, { silent: true, task: true, timeoutSec: 120, yTol: 2, onDone: () => { if (bot.state.huntOrder === H) H.back = 'done' } })
      return 'running'
    }

    exit () {
      const H = this.H
      if (bot.state.huntOrder === H) bot.state.huntOrder = null
      if (bot.gotoTarget?.hunt || H.back === 'walking') { bot.gotoTarget = null; bot.state.nav = null }
      bot.log('info', `사냥 끝 (${H.kills}마리)`)
    }

    status () { const H = this.H; return `사냥하는 중 (${bot.fmt(H.origin)} 에서 ${H.radius}블록, ${H.kills}마리 잡음)` }
  }
  // a mob we hit is gone: count it for the hunt order and remember where, for its drops
  function noteKill (mob) {
    if (!mob.ourHits || Date.now() - (mob.ourHitAt || 0) > 5000) return
    if (bot.shortName(mob.type) === 'creeper' && !mob.diedAt) return bot.log('info', `크리퍼가 터졌어요 (${mob.ourHits}번 때린 뒤, 체력 ${bot.state.me.health?.toFixed(0) ?? '?'})`) // (gone without dying)
    bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 잡았어요 (${mob.ourHits}번 때림${mob.ourCrits ? `, 치명타 ${mob.ourCrits}` : ''})`)
    const H = bot.state.huntOrder
    if (H) { H.kills++; H.loot.push({ pos: { ...mob.pos }, until: Date.now() + 60000 }); if (H.target && bot.state.mobs.get(H.target.id) === undefined) H.target = null }
  }

  // hunting / fighting and the shield as Brain jobs running alongside the others (docs/statemachine-plan.md, step
  // 5): they never end, hold themselves back (huntTick: 'holdsHunt', shieldTick: 'holdsShield') and keep their old
  // cadences — hunting before the main job, the shield after it. Fighting shows (and counts for the road's
  // questions) while there's a target.
  class HuntJob extends Job {
    constructor () {
      super('사냥', { priority: 10, everyTicks: 5, offset: 3 })
      this.order = 14
      this.tags = new Set(['roadStallOk', 'roadWaits'])
    }

    on () { return !!bot.state.hunt || !!bot.state.guard }
    tick () { huntTick() }
    text () { const h = bot.state.hunt; if (!h && bot.state.guard) return '가까이 온 몹과 싸우는 중'; if (!h) return this.name; const m = bot.state.mobs.get(h.id); const who = m ? bot.mobLabel(bot.shortName(m.type)) : '몹'; return h.kind === 'food' ? `${who} 사냥하는 중` : h.kind === 'assist' ? `같이 싸우는 중: ${who}` : `싸우는 중: ${who}` }
  }
  class ShieldJob extends Job {
    constructor () { super('방패', { everyTicks: 4, offset: 0 }); this.show = 'hidden' }
    on () { return !!bot.state.shieldUp }
    tick () { shieldTick() }
  }
  bot.brain.alongside(new HuntJob())
  bot.brain.alongside(new ShieldJob(), { after: true })

  // after a kill: walk over what dropped (the server gives it to us when we're on it)
  function lootOrRoam (canFight, moving) {
    const L = bot.state.loot
    if (L && Date.now() < L.until && !moving) {
      let best = null
      for (const it of bot.state.droppedItems.values()) {
        const d = bot.dist2d(it.pos, L.pos)
        if (d < 6 && (!best || bot.dist2d(it.pos, bot.state.me.pos) < bot.dist2d(best.pos, bot.state.me.pos))) best = it
      }
      if (best) {
        if (!bot.gotoTarget) { bot.startGoto({ x: best.pos.x, z: best.pos.z }, { silent: true, task: true, timeoutSec: 8 }); if (bot.gotoTarget) bot.gotoTarget.hunt = true }
        return
      }
      bot.state.loot = null
    }
    return idleRoam(canFight, moving)
  }
  // (wandering about looking for mobs: gone — asked for 2026-12-12, bots don't go after mobs on their own)
  function idleRoam () { bot.state.roam = null }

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
    bot.aimAt(pos)
    bot.state.swungAt = Date.now() // (the 3D view swings the arm)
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

  return { archerOnUs, arrowCount, bowSlot, closeInvScreen, finishOffhand, finishWeaponMove, fireballTick, guardRange, guardTick, hasBow, hasShieldOff, hitEntity, holdWeapon, hopTick, huntOrderText, huntRadius, lull, mobOnUs, offLevel, onMobGone, onMobHurt, resupplyAfterDeath, shieldTick, skullComing, startHuntOrder, strafeTick, witherReady }
}
