// eat: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.

module.exports = function install (bot) {
  // ---- eating ----
  // Start: hold the food and "use the item in the air" (click_air) with the start_using_item input flag.
  // Methods, tried in this order until one works (the working one is remembered in data.json):
  //   'vanilla' – separate inventory_transaction, trigger 'unknown', client prediction 'failure', and nothing sent
  //               at the end: the server finishes eating on its own tick (how the vanilla client does it)
  //   'auth'    – same use, but carried inside player_auth_input (item_interact flag)
  //   'legacy'  – older style: prediction 'success', then an item_release "consume" and a second use at the end
  // A full inventory resend right after our signal means the server rejected it; it's counted for the logs.
  const EAT_METHODS = ['vanilla', 'auth', 'legacy']
  bot.state.eat = null
  bot.state.eatCooldownUntil = 0
  bot.state.noFoodToldAt = 0
  bot.state.eatTry = 0

  function pickFood () {
    let best = null
    for (let slot = 0; slot < 9; slot++) { // hotbar only
      const it = bot.state.inventory[slot]
      const f = it && bot.FOOD.get(it.name)
      if (!f || f.risky) continue
      const rank = bot.FOODS.findIndex(x => x[0] === f.id)
      if (!best || rank < best.rank) best = { slot, item: it, food: f, rank }
    }
    // nothing safe and nearly starving (hard: starving kills): rotten flesh / raw chicken only make us hungry for a while
    if (!best && bot.state.me.hunger != null && bot.state.me.hunger <= 4) {
      for (let slot = 0; slot < 9; slot++) {
        const it = bot.state.inventory[slot]
        if (it && LAST_RESORT_FOOD.has(it.name)) return { slot, item: it, food: bot.FOOD.get(it.name), rank: 999 }
      }
    }
    return best
  }
  const LAST_RESORT_FOOD = new Set(['rotten_flesh', 'chicken'])
  // one item by name in the hotbar (milk, golden apples), or null
  function pickExactly (name) {
    for (let slot = 0; slot < 9; slot++) { const it = bot.state.inventory[slot]; if (it?.name === name) return { slot, item: it, food: bot.FOOD.get(name), rank: 0 } }
    return null
  }

  // ---- healing (asked for: fighting a wither without dying) ----
  // Withered (or poisoned and getting low): drink milk — it clears every effect. Health 10 or less and no regeneration
  // going: a golden apple (an enchanted one first at 6 or less), whatever our hunger. In the backpack: into the hotbar
  // first. Checked every tick from checkEat; while eating/drinking nothing else (fighting holds off, like eating).
  const hasEffect = id => (bot.state.me.effects?.get(id)?.until || 0) > Date.now()
  const EFFECT = { regeneration: 10, poison: 19, wither: 20 }
  function haveSomewhere (name) { return bot.state.inventory.findIndex(it => it?.name === name) }
  function healWith (name, why) {
    const i = haveSomewhere(name)
    if (i < 0) return false
    if (i >= 9) { // backpack: into the hotbar, then next time
      // (another move going — the pickaxe in and out while digging: not "done", the next rule gets its turn; live: the
      //  milk rule kept answering "moving it" while we dug a tunnel withered, no milk, no apple, 20 → 2)
      if (bot.state.weaponMove) return false
      bot.log('info', `${bot.itemLabel(name)}을(를) 단축바로 옮겨요 (${why})`); bot.holdWeapon({ slot: i, it: bot.state.inventory[i] })
      bot.state.healAt = Date.now() + 1500
      return true
    }
    bot.log('info', `${why}: ${bot.itemLabel(name)} ${name === 'milk_bucket' ? '마셔요' : '먹어요'} (체력 ${bot.state.me.health ?? '?'})`)
    if (!startEat('heal', null, { item: name })) { bot.state.healAt = Date.now() + 2000; return false }
    return true
  }
  function healCheck () {
    if (bot.state.eat || !bot.state.spawned || bot.state.dead || Date.now() < (bot.state.healAt || 0) || Date.now() < bot.state.eatCooldownUntil) return false
    const hp = bot.state.me.health
    // still going down for all that (live: an apple's regeneration on, the wither effect taking 1 a second, 7 → 1 in
    // 8s and no second apple): what we lost in the last few seconds, and the steady 1-point ticks of the effect
    const now = Date.now()
    const recent = (bot.state.hurtLog || []).filter(h => now - h.at < 4000)
    const falling = recent.reduce((a, h) => a + h.d, 0) >= 2
    // the wither effect without its packet (live: after a rejoin nothing said we had it, and no milk): a boss about
    // and 1 a second going with no hit
    const witherTicks = !!bot.state.boss && recent.filter(h => h.d > 0.9 && h.d < 1.1).length >= 3
    // very low first: an apple (its regeneration outheals the wither effect; milk alone kept us at 2 — live, the wither
    // put it right back on every few seconds and we never ate)
    if (hp != null && hp <= 6 && (!hasEffect(EFFECT.regeneration) || falling)) {
      if (healWith('enchanted_golden_apple', '체력이 아주 낮아요')) return true
      if (healWith('golden_apple', '체력이 아주 낮아요')) return true
    }
    if (hasEffect(EFFECT.wither) || witherTicks || (hasEffect(EFFECT.poison) && hp != null && hp <= 12)) {
      if (healWith('milk_bucket', hasEffect(EFFECT.wither) || witherTicks ? '시듦에 걸렸어요' : '독에 걸렸어요')) return true
    }
    if (hp != null && hp <= 10 && !hasEffect(EFFECT.regeneration)) {
      if (hp <= 6 && healWith('enchanted_golden_apple', '체력이 낮아요')) return true
      if (healWith('golden_apple', '체력이 낮아요')) return true
    }
    return false
  }
  const foodInBackpack = () => bot.state.inventory.slice(9).some(it => it && bot.FOOD.has(it.name) && !bot.FOOD.get(it.name).risky)

  const useItemData = (slot, raw, legacy) => ({
    action_type: 'click_air',
    trigger_type: legacy ? 'player_input' : 'unknown',
    block_position: { x: 0, y: 0, z: 0 },
    face: 255, // -1: no block face
    hotbar_slot: slot,
    hand: 'main_hand',
    held_item: raw,
    player_pos: bot.state.me.pos,
    click_pos: { x: 0, y: 0, z: 0 },
    block_runtime_id: 0,
    client_prediction: legacy ? 'success' : 'failure',
    client_cooldown_state: 'off'
  })

  // send one "use item" with the attempt's method
  function sendUse (e) {
    const legacy = e.method === 'legacy'
    if (e.method === 'auth') {
      e.authUse = { legacy: { legacy_request_id: 0 }, actions: [], data: useItemData(e.slot, e.raw) } // picked up by tick()
    } else {
      bot.client.queue('inventory_transaction', {
        transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: useItemData(e.slot, e.raw, legacy) }
      })
    }
  }

  // reason: 'auto' | 'manual' | 'heal'; reply: where to report (manual only); item: this one exactly (milk, golden
  // apples — eaten / drunk whatever our hunger)
  function startEat (reason, reply, { item: only = null } = {}) {
    if (bot.state.eat) { reply?.('지금 먹는 중이에요'); return false }
    if (!only && bot.state.me.hunger != null && bot.state.me.hunger >= 20) { reply?.('배가 불러서 못 먹어요 (배고픔 20/20)'); return false }
    const pick = only ? pickExactly(only) : pickFood()
    if (only && !pick) return false
    bot.state.waitingForFood = !pick
    if (!pick && foodInBackpack()) {
      // food only in the backpack: bring the best one into the hotbar (asked for) and eat on the next try
      let best = null
      bot.state.inventory.forEach((it, i) => { if (i >= 9 && i < 36 && it && bot.FOOD.has(it.name) && !bot.FOOD.get(it.name).risky && (!best || bot.FOOD.get(it.name).points > bot.FOOD.get(best.it.name).points)) best = { slot: i, it } })
      if (best && !bot.state.weaponMove) {
        bot.log('info', `음식이 가방에만 있어서 단축바로 옮겨요: ${bot.itemLabel(best.it.name)}`)
        bot.holdWeapon(best)
        if (reply) reply(`${bot.withEul(bot.itemLabel(best.it.name))} 단축바로 옮겼어요. 곧 먹을게요`)
        setTimeout(() => { if (!bot.state.eat) startEat(reason) }, 1500)
        return false
      }
    }
    if (!pick) {
      const msg = foodInBackpack()
        ? '음식이 가방에만 있고 단축바(1~9칸)에 없어서 못 먹어요'
        : '먹을 음식이 없어요. 음식을 봇 근처에 던져 주세요 (주우면 단축바에 들어가요)'
      if (reply) { reply(msg); bot.log('warn', `먹기 실패: ${msg}`) } else if (Date.now() - bot.state.noFoodToldAt > 10 * 60 * 1000) {
        // auto-eat retries every 10s; only speak/log about missing food once every 10 minutes
        bot.state.noFoodToldAt = Date.now()
        bot.say(`배고파요! ${msg}`)
        bot.log('warn', `먹기 실패: ${msg}`)
      }
      return false
    }
    const { slot, item, food } = pick
    const method = EAT_METHODS.includes(bot.data.eatMethod) ? bot.data.eatMethod : EAT_METHODS[bot.state.eatTry % EAT_METHODS.length]
    if (bot.state.selectedSlot !== slot) { // switching slots mid-use could cancel it, so only switch when needed
      bot.client.queue('mob_equipment', {
        runtime_entity_id: BigInt(bot.state.me.runtimeId), item: item.raw, slot, selected_slot: slot, window_id: 'inventory'
      })
      bot.state.selectedSlot = slot
    }
    bot.state.eat = {
      reason, reply, slot, food, method, forced: !!only, raw: item.raw, startTick: bot.state.tick, flagSent: false, step: 'wait',
      startCount: item.count, startHunger: bot.state.me.hunger, resyncs: 0
    }
    sendUse(bot.state.eat)
    bot.log('info', `${food.ko} 먹기 시작 (${reason === 'auto' ? '자동' : '명령'}, 배고픔 ${bot.state.me.hunger ?? '?'}/20, 단축바 ${slot + 1}칸, 방식 ${method})`)
    return true
  }

  function finishEat (ok, why) {
    const e = bot.state.eat
    if (!e) return
    bot.state.eat = null
    if (ok) {
      const how = { wait: '서버가 자동 완료', consume: 'consume 신호', click: '두 번째 사용 신호' }[e.step]
      bot.state.eatCooldownUntil = Date.now() + 1500
      if (e.forced) { bot.state.eatFails = 0; bot.log('info', `${e.food.ko} ${e.food.id === 'milk_bucket' ? '마셨어요' : '먹었어요'} (체력 ${bot.state.me.health ?? '?'})`); return } // (milk, golden apples: one at a time)
      bot.state.eatFails = 0
      if (bot.data.eatMethod !== e.method) { bot.data.eatMethod = e.method; bot.saveData() } // remember what works on this server
      // once we start eating we keep going until hunger is full (or the food runs out): one report at the end
      const chain = bot.state.eatChain = { reason: bot.state.eatChain?.reason ?? e.reason, reply: bot.state.eatChain ? bot.state.eatChain.reply : e.reply, bites: (bot.state.eatChain?.bites || 0) + 1, foods: [...(bot.state.eatChain?.foods || []), e.food.ko], next: false }
      // the food count usually changes a moment before the new hunger value arrives; decide after it
      setTimeout(() => {
        bot.log('info', `${e.food.ko} 먹기 성공 (방식 ${e.method}, ${how}) → 배고픔 ${bot.state.me.hunger ?? '?'}/20`)
        if (bot.state.eatChain !== chain) return
        if (bot.state.me.hunger != null && bot.state.me.hunger < 20 && pickFood() && chain.bites < 20) { chain.next = true; return } // another bite
        bot.state.eatChain = null
        const what = chain.bites > 1 ? `${chain.bites}번 먹었어요` : `${e.food.ko} 먹었어요`
        chain.reply?.(`${what} (배고픔 ${bot.state.me.hunger ?? '?'}/20${bot.state.me.hunger != null && bot.state.me.hunger < 20 ? ', 음식이 떨어졌어요' : ''})`)
        if (chain.bites > 1) bot.log('info', `배고픔이 찰 때까지 ${chain.bites}번 먹었어요 → ${bot.state.me.hunger ?? '?'}/20`)
      }, 400)
      return
    }
    bot.state.eatChain = null
    const detail = `${why}${e.resyncs ? `, 서버가 인벤토리를 ${e.resyncs}번 되돌림` : ''}`
    bot.log('warn', `${e.food.ko} 먹기 실패 (방식 ${e.method}): ${detail}`)
    e.reply?.(`${e.food.ko} 먹기에 실패했어요 (${why})`)
    if (bot.data.eatMethod === e.method) { delete bot.data.eatMethod; bot.saveData() } // stopped working: probe again
    bot.state.eatTry++ // next attempt tries the other method
    bot.state.eatFails = (bot.state.eatFails || 0) + 1
    if (bot.state.eatFails >= 3) {
      // the server keeps refusing: stop freezing the bot every few seconds, try again in 10 minutes
      bot.state.eatCooldownUntil = Date.now() + 10 * 60 * 1000
      if (bot.state.eatFails === 3) bot.notify('먹기가 계속 실패해요. 10분 뒤에 다시 시도할게요')
      bot.log('warn', `먹기 ${bot.state.eatFails}번 연속 실패 → 10분 뒤 재시도`)
    } else bot.state.eatCooldownUntil = Date.now() + 5000
  }

  function onInventoryChanged (slot) {
    // hungry and just got food: try right away instead of waiting out the retry delay
    if (!bot.state.eat && bot.state.waitingForFood && pickFood()) { bot.state.waitingForFood = false; bot.state.eatCooldownUntil = 0 }
    const e = bot.state.eat
    if (!e) return
    if (slot === undefined) e.resyncs++ // full resend while eating = server put the inventory back
    if (slot !== undefined && slot !== e.slot) return
    const now = bot.state.inventory[e.slot]
    if (!now || now.name !== e.food.id || now.count < e.startCount) finishEat(true)
  }
  function onHungerChanged () {
    const e = bot.state.eat
    if (e && e.startHunger != null && bot.state.me.hunger > e.startHunger) finishEat(true)
  }

  // called every tick
  function checkEat () {
    const e = bot.state.eat
    if (!e) {
      const c = bot.state.eatChain
      if (c?.next && Date.now() >= bot.state.eatCooldownUntil) { // keep eating until full
        c.next = false
        if (!startEat(c.reason, null)) { bot.state.eatChain = null; c.reply?.(`${c.bites}번 먹었어요 (배고픔 ${bot.state.me.hunger ?? '?'}/20)`) }
        return
      }
      if (healCheck()) return
      const ae = bot.data.settings.autoEat
      if (ae.enabled && bot.state.me.hunger != null && bot.state.me.hunger <= ae.below && Date.now() >= bot.state.eatCooldownUntil) {
        if (!startEat('auto')) bot.state.eatCooldownUntil = Date.now() + 10000
      }
      return
    }
    const t = Number(bot.state.tick - e.startTick)
    const done = e.food.ticks + 3
    if (e.method !== 'legacy') {
      // vanilla/auth: the server finishes eating by itself; just wait a little longer than the eating time
      if (t >= done + 20) finishEat(false, '서버가 먹기를 끝내주지 않았어요')
      return
    }
    if (t === done && e.step === 'wait') {
      e.step = 'consume'
      bot.client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_release',
          actions: [],
          transaction_data: { action_type: 'consume', hotbar_slot: e.slot, held_item: e.raw, head_pos: bot.state.me.pos, hand: 'main_hand' }
        }
      })
    } else if (t === done + 12 && e.step === 'consume') {
      e.step = 'click'
      sendUse(e)
    } else if (t >= done + 30) {
      finishEat(false, '서버가 받아주지 않았어요')
    }
  }

  return { checkEat, onHungerChanged, onInventoryChanged, pickFood, startEat, useItemData }
}
