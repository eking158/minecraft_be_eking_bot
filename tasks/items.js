// items: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.

module.exports = function install (bot) {
  // ---- dropping items ----
  // The server owns the inventory, so a drop is an item_stack_request: one 'drop' action naming the slot (container
  // 'hotbar' for slots 0-8, 'inventory' for 9-35) and the slot's stack id. The server answers with item_stack_response
  // (ok + the new slot contents, or error). Sent as its own packet first; if a server refuses that, inside
  // player_auth_input (item_stack_request flag). The method that works is remembered in data.json.
  bot.state.nextRequestId = -1
  bot.state.pendingStacks = new Map() // request id -> { batch, slot, count, method, request }
  bot.state.authStackQueue = []

  function dropRequest (slot, count) {
    const it = bot.state.inventory[slot]
    const id = bot.state.nextRequestId; bot.state.nextRequestId -= 2 // vanilla uses negative odd ids
    return {
      request_id: id,
      actions: [{
        type_id: 'drop',
        legacy_type_id: 3,
        count,
        source: { slot_type: { container_id: slot < 9 ? 'hotbar' : 'inventory', dynamic_container_id: undefined }, slot, stack_id: it.raw.stack_id ?? 0 },
        randomly: false
      }],
      custom_names: [],
      cause: 'chat_public'
    }
  }

  function sendStackRequest (entry) {
    if (entry.method === 'auth') bot.state.authStackQueue.push(entry.request) // tick() puts it in player_auth_input
    else bot.client.queue('item_stack_request', { requests: [entry.request] })
  }

  // drops `count` items from each of the given slots; reply once when the server has answered all of them
  function dropSlots (plan, label, reply) {
    // with our inventory screen open, like a player (live: requests inside our own inventory were refused without it)
    if (bot.state.invScreen == null && bot.state.me.runtimeId && !plan.screenOpened) {
      bot.client.queue('interact', { action_id: 'open_inventory', target_entity_id: BigInt(bot.state.me.runtimeId), has_position: false })
      plan.screenOpened = true
      return setTimeout(() => dropSlots(plan, label, msg => { bot.closeInvScreen(); reply(msg) }), 300)
    }
    const batch = { label, reply, remaining: plan.length, dropped: 0, failed: 0 }
    for (const { slot, count } of plan) {
      const method = bot.data.dropMethod === 'auth' ? 'auth' : 'packet'
      const request = dropRequest(slot, count)
      const entry = { batch, slot, count, method, request }
      bot.state.pendingStacks.set(request.request_id, entry)
      sendStackRequest(entry)
      setTimeout(() => { // no answer at all: give up on this one
        if (!bot.state.pendingStacks.has(request.request_id)) return
        bot.state.pendingStacks.delete(request.request_id)
        finishDrop(entry, false)
      }, 4000)
    }
  }

  function finishDrop (entry, ok) {
    const b = entry.batch
    if (ok) b.dropped += entry.count; else b.failed++
    if (--b.remaining > 0) return
    if (b.dropped) {
      bot.log('info', `아이템 버림: ${b.label} ${b.dropped}개${b.failed ? ` (일부 실패 ${b.failed}칸)` : ''}`)
      b.reply(`${b.label} ${b.dropped}개 떨어뜨렸어요${b.failed ? ` (일부는 실패)` : ''}`)
    } else {
      bot.log('warn', `아이템 버리기 실패: ${b.label}`)
      b.reply(`${bot.withEul(b.label)} 떨어뜨리지 못했어요 (서버가 거절했어요)`)
    }
  }

  bot.client.on('item_stack_response', p => {
    for (const r of p.responses || []) {
      const entry = bot.state.pendingStacks.get(r.request_id)
      if (!entry) continue
      bot.state.pendingStacks.delete(r.request_id)
      if (entry.weapon) { if (r.status !== 'ok') bot.log('inv', `단축바 옮기기 응답: ${r.status} / 보낸 것 ${JSON.stringify(entry.request.actions, (k, v) => (typeof v === 'bigint' ? String(v) : v))}`); bot.finishWeaponMove(entry, r.status === 'ok'); continue }
      if (entry.chest) { bot.finishChestMove(entry, r); continue }
      if (entry.offhand) { bot.finishOffhand(entry, r); continue }
      if (entry.equip) {
        if (r.status === 'ok') { if (bot.data.dropMethod !== entry.method) { bot.data.dropMethod = entry.method; bot.saveData() } bot.finishEquip(entry, true) } else if (entry.method === 'packet' && !entry.retried) {
          entry.retried = true; entry.method = 'auth'; entry.request = bot.equipRequest(entry.invSlot, entry.armorSlot)
          bot.state.pendingStacks.set(entry.request.request_id, entry); sendStackRequest(entry)
        } else bot.finishEquip(entry, false, `서버가 거절 (${r.status})`)
        continue
      }
      if (r.status === 'ok') {
        // apply the slot contents the server reports back
        for (const c of r.containers || []) {
          for (const sl of c.slots || []) {
            const idx = sl.slot
            const cur = bot.state.inventory[idx]
            if (!cur) continue
            if (!sl.count) bot.state.inventory[idx] = null
            else { cur.count = sl.count; if (sl.item_stack_id !== undefined) cur.raw = { ...cur.raw, count: sl.count, stack_id: sl.item_stack_id } }
          }
        }
        if (bot.data.dropMethod !== entry.method) { bot.data.dropMethod = entry.method; bot.saveData() }
        finishDrop(entry, true)
      } else if (entry.method === 'packet' && !entry.retried) {
        // refused as a separate packet: try once more inside player_auth_input
        entry.retried = true; entry.method = 'auth'
        entry.request = dropRequest(entry.slot, entry.count)
        bot.state.pendingStacks.set(entry.request.request_id, entry)
        sendStackRequest(entry)
        bot.log('info', `버리기 요청이 거절돼서 다른 방식(auth)으로 다시 보내요`)
      } else {
        if (bot.data.dropMethod === entry.method) { delete bot.data.dropMethod; bot.saveData() }
        finishDrop(entry, false)
      }
    }
  })

  return { dropSlots, sendStackRequest }
}
