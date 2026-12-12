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
  function arrowPitch (dx, dy) {
    const v = ARROW_SPEED; const g = ARROW_GRAVITY
    const root = v ** 4 - g * (g * dx * dx + 2 * dy * v * v)
    if (root < 0) return null
    return -Math.atan((v * v - Math.sqrt(root)) / (g * dx)) * 180 / Math.PI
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
    bot.state.me.yaw = bot.yawTo(bot.state.me.pos, center); bot.state.me.pitch = pitch; bot.state.faceUntil = now + 800
    const B = bot.state.bow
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
    bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_release', actions: [], transaction_data: { action_type: 'release', hotbar_slot: B.slot, held_item: bot.state.inventory[B.slot]?.raw || { network_id: 0 }, head_pos: bot.state.me.pos, hand: 'main_hand' } } })
    bot.log('info', `활을 쐈어요: ${bot.mobLabel(bot.shortName(mob.type))} (${dx.toFixed(1)}블록, 각도 ${(-pitch).toFixed(1)}°)`)
    bot.state.bow = null; bot.state.bowLastAt = now
    if (bot.state.hunt) bot.state.hunt.shots = (bot.state.hunt.shots || 0) + 1
    return true
  }
  function cancelBow () {
    const B = bot.state.bow
    if (!B) return
    bot.state.bow = null
    bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_release', actions: [], transaction_data: { action_type: 'release', hotbar_slot: B.slot, held_item: bot.state.inventory[B.slot]?.raw || { network_id: 0 }, head_pos: bot.state.me.pos, hand: 'main_hand' } } })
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
      if (i >= 0 && !bot.state.offhandMove && Date.now() - (bot.state.offhandFailAt || 0) > 60000) moveToOffhand(i)
      return
    }
    // only when standing about: not while using something (sneaking + a chest / bed doesn't open it), and not while
    // walking anywhere (sneaking slows us to a crawl) — the shield never holds up anything else we're doing
    if (bot.brain.any('holdsShield')) { bot.state.shieldUp = false; return }
    const feet = bot.toFeet(bot.state.me.pos)
    let threat = null
    for (const mob of bot.state.mobs.values()) {
      const t = bot.shortName(mob.type)
      if (!bot.HOSTILE_IDS.includes(t) || !bot.canSeeMob(mob)) continue
      const d = bot.dist3d(mob.pos, feet)
      if ((d < 4 || (/skeleton|stray|bogged|parched|pillager/.test(t) && d < 16)) && (!threat || d < threat.d)) threat = { mob, d }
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
    // a shield only stops what comes from the front: face the closest threat while it's up
    if (up && !bot.gotoTarget && !bot.followTarget) { bot.state.me.yaw = bot.yawTo(bot.state.me.pos, threat.mob.pos); bot.state.me.pitch = 0; bot.state.faceUntil = Date.now() + 500 }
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
    if (bot.state.bow && !bot.state.huntOrder && !bot.state.guard && (!bot.state.hunt || bot.state.hunt.id !== bot.state.bow.targetId)) cancelBow() // (the hunt order and guardTick shoot on their own)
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
  function threatsNear (r) {
    const feet = bot.toFeet(bot.state.me.pos)
    const out = []
    for (const [id, mob] of bot.state.mobs) {
      const t = bot.shortName(mob.type)
      if (!bot.MELEE_TARGETS.has(t) || mob.named) continue
      if (Math.abs(mob.pos.y - feet.y) > 3) continue
      const d = bot.dist3d(mob.pos, feet)
      if (t === 'zombie_pigman' && d > 2) continue
      if (d > r || !bot.canSeeMob(mob)) continue
      out.push({ id, mob, d, reach: reachTo(mob) })
    }
    return out.sort((a, b) => a.d - b.d)
  }
  // a skeleton-type mob within 16 blocks that can see us (it's shooting): the closest, or null
  function archerOnUs () {
    const feet = bot.toFeet(bot.state.me.pos); let best = null
    for (const [id, mob] of bot.state.mobs) {
      if (!/skeleton|stray|bogged|parched|pillager/.test(bot.shortName(mob.type)) || mob.named || !bot.canSeeMob(mob)) continue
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
    const free = !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.archer) && !bot.busyOtherwise() && !bot.state.huntOrder
    const A = bot.state.archerChase
    if (A) {
      const mob = bot.state.mobs.get(A.id)
      const over = !mob || !free || !meleeOk || now - A.since > 30000 || bot.dist2d(mob.pos, A.from) > 24
      if (over) {
        if (mob && now - A.since > 30000) { bot.state.huntGaveUp = bot.state.huntGaveUp || new Map(); bot.state.huntGaveUp.set(A.id, now + 120000); bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 30초 동안 못 잡아서 그만둬요`) }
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
  function guardTick () {
    if (!bot.state.spawned || bot.state.dead || !bot.state.me.pos) { bot.state.guard = null; bot.state.hop = null; return }
    if (bot.busyOtherwise() && !bot.onlyDefend()) return
    const strong = bot.bestWeapon(); const meleeOk = !!(strong && strong.tier >= 4)
    const ordered = !!bot.state.huntOrder
    if (!bot.combatOn() && !ordered) { bot.state.guard = null; return } // (combat mode off: no fighting — the shield only)
    archerChase(meleeOk)
    const near = threatsNear(guardRange())
    if (!near.length) {
      if (bot.state.guard && Date.now() - bot.state.guard.last > 3000) bot.state.guard = null
      const archer = bot.state.shieldUp && !bot.gotoTarget && !bot.followTarget ? archerOnUs()?.mob : null
      if (archer) { bot.state.me.yaw = bot.yawTo(bot.state.me.pos, archer.pos); bot.state.me.pitch = 0; bot.state.faceUntil = Date.now() + 300 }
      return
    }
    const now = Date.now()
    const G = bot.state.guard = bot.state.guard || { since: now, hits: 0, last: now, said: false }
    G.last = now
    if (!G.said) { G.said = true; bot.log('info', `가까이 온 몹: ${near.slice(0, 4).map(n => `${bot.mobLabel(bot.shortName(n.mob.type))} ${n.d.toFixed(1)}블록`).join(', ')}${near.length > 4 ? ` 외 ${near.length - 4}마리` : ''}`) }
    if (!meleeOk) { if (hasBow() && !bot.gotoTarget) bowStep(near[0].id, near[0].mob); return } // (a bow only: shoot the closest, from here)
    if (bot.state.bow) cancelBow()
    // keep our distance when nothing else moves us (standing about, staying put, the hunt order between walks)
    const free = !bot.state.stepIn && !bot.state.dig && !bot.state.place && !bot.followTarget && (!bot.gotoTarget || bot.gotoTarget.hunt)
    // a crit jump comes first (1–2 mobs; a crowd of 3+ within 5 blocks: no jumping — holding our hits on the way up
    // lets them all reach us). We meet one coming at us: jumping when it's still ~3.6 away, so it walks into our reach
    // just as we come down (a zombie covers ~0.7 block in the 0.3s up) — and since we jump instead of stepping back
    // (live: stepping back at 2.6 kept them out of jumping range, one crit in four zombies). One standing still only
    // gets a jump once it's in reach (not over and over in front of one that never comes).
    const melee = n => !/skeleton|stray|bogged|parched|pillager|witch/.test(bot.shortName(n.mob.type))
    for (const n of near) { const m = n.mob; m.closing = m.lastD != null && now - (m.lastDAt || 0) < 400 ? m.lastD - n.d : 0; if (now - (m.lastDAt || 0) >= 150) { m.lastD = n.d; m.lastDAt = now } }
    const few = near.filter(n => n.d < 5).length < 3
    const hitSoon = n => now - (n.mob.ourHitAt || 0) >= bot.HIT_EVERY_MS - 300
    if (free && !bot.state.hop && few && near.some(n => hitSoon(n) && (n.reach <= bot.REACH - 0.15 || (n.d <= 3.6 && n.mob.closing > 0.05))) && canHop()) { bot.state.hop = { vy: null, y0: null, falling: false }; if (!G.hopSaid) { G.hopSaid = true; bot.log('info', '치명타 점프를 해요') } }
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
    const score = p => (how === 'retreat' ? (dir ? (p.x - c.x) * dir.x + (p.z - c.z) * dir.z : 0) + 0.2 * dmin(p) + 0.1 * bot.dist2d({ x: p.x + 0.5, z: p.z + 0.5 }, mid) : how === 'away' ? Math.min(dmin(p), 2.8) : -Math.abs(dto(p) - STAND_AT)) // (2.8 across + the eye height: still within 3)
    const ok = p => (how === 'retreat' ? true : how === 'away' ? dmin(p) >= 1.6 && dto(p) <= 2.85 : dmin(p) >= KITE_NEAR) // (away: the closest still in reach)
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

  return { arrowCount, bowSlot, closeInvScreen, finishOffhand, finishWeaponMove, fireballTick, guardRange, guardTick, hasBow, hasShieldOff, hitEntity, holdWeapon, hopTick, huntOrderText, huntRadius, onMobGone, onMobHurt, shieldTick, startHuntOrder }
}
