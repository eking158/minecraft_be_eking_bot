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
    if (bot.data.settings.combat?.shield === false || bot.state.dead || !bot.state.spawned) { bot.state.shieldUp = false; return }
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
    const h = bot.state.hunt
    if (!h || h.id !== id) return
    if (h.hits > 0 || h.shots > 0) {
      bot.log('info', `${bot.withEul(bot.mobLabel(bot.shortName(mob.type)))} 잡았어요 (${h.hits}번 때림${h.shots ? `, 화살 ${h.shots}발` : ''})`)
      bot.state.loot = { pos: { ...mob.pos }, until: Date.now() + 8000 }
    }
    bot.state.hunt = null
    if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null }
  }
  // busy with something else that still lets us hit back (letsDefend: going back for our things, a portal trip, walking
  // to a chest, staying put): a hostile mob in reach gets hit with a real weapon — never walked after, nothing hunted
  // (live, bot_test 2026-12-12: magma cubes killed bot_2 while it walked back for its things without hitting back)
  function defendTick () {
    const h = bot.state.hunt
    if (!bot.onlyDefend()) return
    if (h && !h.defend) { bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
    const strong = bot.bestWeapon()
    if (!strong || strong.tier < 4) { if (bot.state.hunt) bot.state.hunt = null; return }
    const now = Date.now()
    if (!bot.state.hunt) {
      const t = pickTarget(bot.REACH, ['combat'])
      if (!t) return
      bot.state.hunt = { id: t.id, kind: 'combat', since: now, hits: 0, lastHit: 0, defend: true }
      bot.log('info', `하던 일 중에 바로 옆의 ${bot.mobLabel(bot.shortName(t.mob.type))}에게 반격해요`)
    }
    const d = bot.state.hunt; const mob = bot.state.mobs.get(d.id)
    if (!mob || mob.named || now - d.since > 60000) { bot.state.hunt = null; return }
    const center = { x: mob.pos.x, y: mob.pos.y + Math.min(0.8, (mob.height || 1.6) / 2), z: mob.pos.z }
    const reach = bot.dist3d(bot.state.me.pos, center) - Math.max(0, ((mob.width || 0.6) - 0.6) / 2)
    if (reach > bot.REACH + 1) { bot.state.hunt = null; return } // (backed off or we walked on: let it go)
    if (reach > bot.REACH || !holdWeapon(strong)) return
    if (now - d.lastHit >= bot.HIT_EVERY_MS) { d.lastHit = now; d.hits++; hitEntity(d.id, center) }
  }
  // every 5 ticks
  function huntTick () {
    if (bot.state.keptDirty && Date.now() - (bot.state.keptSavedAt || 0) > 10000) { bot.state.keptDirty = false; bot.state.keptSavedAt = Date.now(); bot.saveData() }
    if (!bot.state.me.pos || !bot.state.spawned) return
    if (bot.busyOtherwise()) return defendTick()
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
    if (bot.state.bow && (!bot.state.hunt || bot.state.hunt.id !== bot.state.bow.targetId)) cancelBow()
    const sword = bot.bestWeapon(['sword'])
    // starving with nothing to eat: hunt even without a stone sword (by hand, or whatever we hold) — live: walked a long
    // way hungry with no food and starved
    const starving = bot.state.me.hunger != null && bot.state.me.hunger <= 6 && bot.foodCount() === 0
    const canHunt = bot.data.settings.combat?.hunt !== false && ((sword && sword.tier >= 2 && bot.foodCount() <= (bot.data.settings.combat?.huntBelow ?? 8)) || starving)
    if (starving && canHunt && !bot.state.huntStarvingSaid) { bot.state.huntStarvingSaid = true; bot.log('info', '배고픈데 먹을 게 없어서 근처 동물을 잡아 볼게요') }
    if (!starving) bot.state.huntStarvingSaid = false
    // hurt: no chasing or hunting until we heal — but a hostile mob right on us still gets hit back (just blocking
    // it with the shield would go on forever)
    const hurt = bot.state.me.health != null && bot.state.me.health <= bot.COMBAT_MIN_HEALTH
    if (hurt) {
      if (bot.state.hunt && !bot.state.hunt.defend) { bot.log('info', '체력이 낮아서 쫓아가며 싸우는 건 멈춰요 (가까이 온 몹에게는 반격해요)'); bot.state.hunt = null; if (bot.gotoTarget?.hunt) { bot.gotoTarget = null; bot.state.nav = null } }
      if (!bot.state.hunt && (meleeOk || bowOk)) {
        const t = pickTarget(bot.REACH, ['combat'])
        if (t) { bot.state.hunt = { id: t.id, kind: 'combat', since: now, hits: 0, lastHit: 0, defend: true }; bot.log('info', `체력이 낮지만 바로 옆의 ${bot.mobLabel(bot.shortName(t.mob.type))}에게 반격해요`) }
      }
      if (!bot.state.hunt) return
      const dm = bot.state.mobs.get(bot.state.hunt.id)
      if (!dm || bot.dist3d(bot.state.me.pos, { x: dm.pos.x, y: dm.pos.y + 0.8, z: dm.pos.z }) > bot.REACH + 1) { bot.state.hunt = null; return } // backed off: let it go
    }
    const moving = bot.onTheMove()
    // the player we follow hit a mob: go for it (combat mode or not, with whatever we have), then follow on
    const A = bot.state.assist
    if (A) {
      const am = bot.state.mobs.get(A.id); const pl = bot.followTarget ? bot.findPlayer(bot.followTarget) : null
      if (!am || !pl?.pos || am.named || now - A.at > 20000 || bot.dist2d(am.pos, pl.pos) > 16) {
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
      const kinds = [...(canFight ? ['combat'] : []), ...(canHunt && !moving ? ['food'] : [])]
      if (!kinds.length) return idleRoam(canFight, moving)
      // (the road: hostile mobs within 10 blocks are fought first, then the work goes on — asked for: the bots died to
      //  mobs hitting them while they worked)
      const t = pickTarget(moving ? bot.REACH + 1.5 : bot.state.road ? 10 : canFight ? 16 : 12, bot.state.road ? kinds.filter(k => k === 'combat') : kinds)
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

    on () { return !!bot.state.hunt }
    tick () { huntTick() }
    text () { const h = bot.state.hunt; if (!h) return this.name; const m = bot.state.mobs.get(h.id); const who = m ? bot.mobLabel(bot.shortName(m.type)) : '몹'; return h.kind === 'food' ? `${who} 사냥하는 중` : h.kind === 'assist' ? `같이 싸우는 중: ${who}` : `싸우는 중: ${who}` }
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
  // combat mode, nothing in sight, nothing else to do: wander about within 16 blocks of where we started
  function idleRoam (canFight, moving) {
    // never in the nether (live: wandering about with nothing to do it walked into the lava sea and burned)
    if (bot.state.road || bot.state.world.dimension === 'nether') { bot.state.roam = null; return }
    if (!canFight || moving || bot.gotoTarget) { if (!canFight || moving) bot.state.roam = null; return }
    const now = Date.now()
    // (re)start around where we are: first time, or after being moved far off (teleported, carried along by a walk)
    if (!bot.state.roam || bot.dist2d(bot.state.roam.anchor, bot.state.me.pos) > 32) bot.state.roam = { anchor: bot.toFeet(bot.state.me.pos), nextAt: now + 3000 }
    if (now < bot.state.roam.nextAt) return
    bot.state.roam.nextAt = now + 15000 + Math.random() * 10000
    const a = bot.state.roam.anchor; const ang = Math.random() * Math.PI * 2; const r = 6 + Math.random() * 10
    const x = Math.floor(a.x + Math.cos(ang) * r); const z = Math.floor(a.z + Math.sin(ang) * r)
    bot.startGoto({ x: x + 0.5, z: z + 0.5 }, { silent: true, task: true, timeoutSec: 25 })
    if (bot.gotoTarget) bot.gotoTarget.hunt = true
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

  return { arrowCount, bowSlot, closeInvScreen, finishOffhand, finishWeaponMove, fireballTick, hasBow, hasShieldOff, hitEntity, holdWeapon, onMobGone, onMobHurt, shieldTick }
}
