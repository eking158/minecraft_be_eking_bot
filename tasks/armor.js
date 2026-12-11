// armor: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.

module.exports = function install (bot) {
  // ---- wearing armor ----
  // Armor given to the bot (picked up into the inventory) goes on by itself when it beats what we're wearing in that
  // slot: material first (armor points + toughness), then enchantments (protection kinds count most), and a worn-out
  // piece is worth less. Never anything with the curse of binding (it could never come off again).
  // Equipping is an item_stack_request moving the piece into the armor container (slot 0 head .. 3 feet): 'place'
  // into an empty slot, 'swap' with what's there (the old piece goes back to the inventory).
  const ARMOR_SLOTS = ['머리', '몸통', '다리', '발']
  const ARMOR_KIND = [/(_helmet|^turtle_helmet)$/, /_chestplate$/, /_leggings$/, /_boots$/]
  const ARMOR_POINTS = { // [helmet, chestplate, leggings, boots], toughness
    leather: [[1, 3, 2, 1], 0], golden: [[2, 5, 3, 1], 0], chainmail: [[2, 5, 4, 1], 0], copper: [[2, 4, 3, 1], 0],
    iron: [[2, 6, 5, 2], 0], diamond: [[3, 8, 6, 3], 2], netherite: [[3, 8, 6, 3], 3], turtle: [[2, 0, 0, 0], 0]
  }
  const ENCH = { 0: '보호', 1: '화염 보호', 2: '가벼운 착지', 3: '폭발 보호', 4: '발사체 보호', 5: '가시', 6: '호흡', 7: '물갈퀴', 8: '친수성', 17: '내구성', 26: '수선', 27: '귀속 저주', 28: '소실 저주' }
  const armorSlotOf = name => ARMOR_KIND.findIndex(re => re.test(name || ''))
  // the item's NBT (Damage, ench list) in whichever shape the protocol library hands it to us
  function itemNbt (raw) {
    const n = raw?.extra?.nbt?.nbt ?? raw?.extra?.nbt
    return n?.value || {}
  }
  const nbtVal = v => (v && typeof v === 'object' && 'value' in v ? v.value : v)
  function armorEnchants (raw) {
    const list = nbtVal(itemNbt(raw).ench)
    const arr = Array.isArray(list) ? list : Array.isArray(list?.value) ? list.value : []
    return arr.map(e => ({ id: Number(nbtVal(e.id ?? e.value?.id)), lvl: Number(nbtVal(e.lvl ?? e.value?.lvl)) || 1 })).filter(e => Number.isFinite(e.id))
  }
  // how good a piece is for its slot (higher is better), with the parts for the log; null = not armor / never wear
  function armorScore (it) {
    if (!it) return null
    const slot = armorSlotOf(it.name)
    if (slot < 0) return null
    const mat = it.name.replace(/_(helmet|chestplate|leggings|boots)$/, '')
    const [pts, tough] = ARMOR_POINTS[mat] || [[1, 1, 1, 1], 0]
    const ench = armorEnchants(it.raw)
    if (ench.some(e => e.id === 27)) return { slot, score: -Infinity, why: '귀속 저주' }
    let bonus = 0
    for (const e of ench) bonus += e.id === 0 ? e.lvl * 0.75 : [1, 3, 4].includes(e.id) ? e.lvl * 0.4 : e.id === 28 ? 0 : e.lvl * 0.2
    const max = bot.state.world?.registry?.itemsByName?.[it.name]?.maxDurability || 0
    const damage = Number(nbtVal(itemNbt(it.raw).Damage)) || 0
    const left = max ? Math.max(0, (max - damage) / max) : 1
    const wear = left < 0.1 ? 0.4 : 0.85 + 0.15 * left // nearly broken: much less worth it
    const score = (pts[slot] + tough * 0.5 + bonus) * wear
    return { slot, score, left, ench, why: `${bot.ARMOR_KO_MAT[mat] || mat} 방어 ${pts[slot]}${tough ? `+강도${tough}` : ''}${ench.length ? `, 인챈트 ${ench.map(e => `${ENCH[e.id] || e.id} ${e.lvl}`).join('/')}` : ''}, 내구도 ${Math.round(left * 100)}%` }
  }
  bot.state.armorPending = null
  function checkArmor () {
    if (bot.data.settings.autoArmor === false || bot.state.dead || !bot.state.windows?.armor || bot.state.armorPending) return
    for (let slot = 0; slot < 4; slot++) {
      const worn = bot.state.windows.armor[slot]
      const cur = worn ? armorScore(worn)?.score ?? 0 : 0
      if (worn && armorScore(worn)?.why === '귀속 저주') continue // can't take that one off
      let best = null
      bot.state.inventory.forEach((it, i) => {
        // picked up but not confirmed by the server yet (this server often never confirms): fine in the hotbar (we hold it and
        // use it; a wrong guess makes the server resend the inventory), the backpack waits for the real slot
        if (!it || (it.guessed && i >= 9)) return
        const sc = armorScore(it)
        if (!sc || sc.slot !== slot || !(sc.score > cur + 0.01)) return
        if (!best || sc.score > best.sc.score) best = { i, it, sc }
      })
      if (best) return equipArmor(best.i, slot, best.sc, worn)
    }
  }
  function equipRequest (invSlot, armorSlot) {
    const it = bot.state.inventory[invSlot]; const worn = bot.state.windows.armor[armorSlot]
    const id = bot.state.nextRequestId; bot.state.nextRequestId -= 2
    const source = { slot_type: { container_id: invSlot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined }, slot: invSlot, stack_id: it.raw.stack_id ?? 0 }
    const destination = { slot_type: { container_id: 'armor', dynamic_container_id: undefined }, slot: armorSlot, stack_id: worn?.raw?.stack_id ?? 0 }
    const action = worn ? { type_id: 'swap', legacy_type_id: 2, source, destination } : { type_id: 'place', legacy_type_id: 1, count: 1, source, destination }
    return { request_id: id, actions: [action], custom_names: [], cause: 'chat_public' }
  }
  function equipArmor (invSlot, armorSlot, sc, worn) {
    // in the hotbar: hold it and "use" it, like a player right-clicking armor (live: the server refused moving it
    // into the armor slot with an inventory request, status 50); in the backpack: the inventory request
    // in the backpack: bring it into the hotbar first, then put it on by using it (live: the inventory request into
    // the armor slot was refused (49) every time, and the bot fought with its armor in the bag)
    const useFailedAt = bot.state.armorUseFailed?.[bot.state.inventory[invSlot]?.name]
    const useOk = !useFailedAt || Date.now() - useFailedAt > 120000
    if (invSlot >= 9 && useOk && Date.now() - (bot.state.armorReqFailedAt || 0) < 30 * 60000) { bot.holdWeapon({ slot: invSlot, it: bot.state.inventory[invSlot] }); return } // (once the request way was refused)
    if (invSlot < 9 && useOk) {
      const it = bot.state.inventory[invSlot]
      const entry = { equip: true, use: true, invSlot, armorSlot, name: it.name, worn, at: Date.now() }
      bot.state.armorPending = entry
      bot.selectSlot(invSlot)
      bot.log('info', `방어구 입기 (사용): ${bot.itemLabel(it.name)} → ${ARMOR_SLOTS[armorSlot]} (${sc.why})${worn ? `, 벗는 것: ${bot.itemLabel(worn.name)}` : ''}`)
      setTimeout(() => {
        if (bot.state.armorPending !== entry) return
        bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: bot.useItemData(invSlot, it.raw, true) } })
      }, 150) // the server needs to see us holding it first
      setTimeout(() => {
        if (bot.state.armorPending !== entry) return
        bot.state.armorUseFailed = { ...(bot.state.armorUseFailed || {}), [it.name]: Date.now() } // for 2 minutes: the inventory request
        finishEquip(entry, false, '사용해도 안 입혀져요')
      }, 3000)
      return
    }
    const method = bot.data.dropMethod === 'auth' ? 'auth' : 'packet'
    const request = equipRequest(invSlot, armorSlot)
    const it = bot.state.inventory[invSlot]
    const entry = { equip: true, invSlot, armorSlot, method, request, name: it.name, worn }
    bot.state.armorPending = entry
    bot.state.pendingStacks.set(request.request_id, entry)
    bot.log('info', `방어구 입기: ${bot.itemLabel(it.name)} → ${ARMOR_SLOTS[armorSlot]} (${sc.why})${worn ? `, 벗는 것: ${bot.itemLabel(worn.name)}` : ''}`)
    bot.sendStackRequest(entry)
    setTimeout(() => {
      if (!bot.state.pendingStacks.has(request.request_id)) return
      bot.state.pendingStacks.delete(request.request_id)
      finishEquip(entry, false, '서버 응답 없음')
    }, 4000)
  }
  // the server put something in an armor slot: did our "use" work?
  function onArmorChanged () {
    const e = bot.state.armorPending
    if (!e?.use) return
    if (bot.state.windows.armor?.[e.armorSlot]?.name === e.name) {
      bot.state.armorPending = null
      const sayWorn = e.worn ? ` (${bot.itemLabel(e.worn.name)} 벗음)` : ''
      bot.log('info', `방어구 입었어요 (사용): ${bot.itemLabel(e.name)}`)
      bot.notify(`${bot.withEul(bot.itemLabel(e.name))} 입었어요${sayWorn}`)
      setTimeout(checkArmor, 800)
    }
  }
  function finishEquip (entry, ok, why) {
    if (bot.state.armorPending === entry) bot.state.armorPending = null
    if (ok) {
      // the server's answer may not list both sides: swap them ourselves (the next full inventory corrects us)
      const it = bot.state.inventory[entry.invSlot]
      bot.state.windows.armor[entry.armorSlot] = it || bot.state.windows.armor[entry.armorSlot]
      bot.state.inventory[entry.invSlot] = entry.worn || null
      bot.notify(`${bot.withEul(bot.itemLabel(entry.name))} 입었어요${entry.worn ? ` (${bot.itemLabel(entry.worn.name)} 벗음)` : ''}`)
      setTimeout(checkArmor, 500) // maybe another piece to put on
    } else {
      bot.log('warn', `방어구 입기 실패: ${bot.itemLabel(entry.name)} (${why})`)
      if (!entry.use) bot.state.armorReqFailedAt = Date.now()
      // 49: the stack id we sent was only our guess (taken from a chest, picked up): get the real inventory and try
      // again in a few seconds instead of waiting a minute (live: a bot fought unarmored with diamond armor in its bag)
      if (/49/.test(why || '')) { bot.askInventory(); bot.state.armorFailed = { name: entry.name, at: Date.now() - 55000 } } else bot.state.armorFailed = { name: entry.name, at: Date.now() }
    }
  }
  function armorTick () { // every 3s from tick(): a refused piece waits a minute before we try again
    if (bot.state.armorFailed && Date.now() - bot.state.armorFailed.at < 60000) return
    checkArmor()
  }

  return { ARMOR_SLOTS, armorEnchants, armorScore, armorSlotOf, armorTick, checkArmor, equipRequest, finishEquip, itemNbt, nbtVal, onArmorChanged }
}
