// fishing: cast into water next to us, wait for the bite, reel in, again — until !fish stop, a new order, no rod
// left, or a full inventory. The server does the fishing: our hook is an entity (minecraft:fishing_hook) and the bite
// is its entity_event 'fish_hook_hook'; casting and reeling in are both "use the rod in the air".
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job } = require('../brain')

module.exports = function install (bot) {
  const WORN = 0.05 // a rod this worn is left alone (as tools are)
  const NEAR = 3; const FAR = 8 // how far off the water we cast at
  const SETTLE_MS = 3500 // after a cast: the hook should be in the water by now
  const BITE_MS = 90000 // no bite by then: reel in and cast again
  const AFTER_MS = 1500 // after reeling: the catch flies over
  const SPOTS = 5 // casts that missed the water before we give up
  const WATER = ['water', 'flowing_water']

  let stats = null // the last run's (kept after it ends, for !fish status and the web)

  const slots = () => bot.state.inventory.slice(0, 36)
  const rodLeft = it => {
    const max = bot.state.world?.registry?.itemsByName?.[it.name]?.maxDurability
    return max ? (max - (Number(bot.nbtVal(bot.itemNbt(it.raw).Damage)) || 0)) / max : 1
  }
  // the rod to use: the least worn one that is good for a while yet, else null
  const rod = () => slots().map((it, slot) => ({ it, slot })).filter(r => r.it?.name === 'fishing_rod' && rodLeft(r.it) > WORN).sort((a, b) => rodLeft(b.it) - rodLeft(a.it))[0] || null
  const counts = () => slots().reduce((m, it) => (it ? m.set(it.name, (m.get(it.name) || 0) + it.count) : m), new Map())
  const eye = () => bot.state.me.pos
  const full = () => slots().filter(Boolean).length >= 36

  // swimming: the water carries us off, so no fishing from in it
  const wet = () => { const f = bot.toFeet(eye()); return WATER.includes(bot.state.world.blockAt(Math.floor(f.x), Math.floor(f.y + 0.1), Math.floor(f.z))?.name?.replace(/^minecraft:/, '')) }
  // water we can see to cast into: the surface of open water a few blocks off, the open and middling ones first
  function waterSpots () {
    const w = bot.state.world; const feet = bot.toFeet(eye())
    const name = (x, y, z) => w.blockAt(x, y, z)?.name?.replace(/^minecraft:/, '')
    const open = b => [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => WATER.includes(name(b.x + dx, b.y, b.z + dz))).length
    return w.find(WATER, feet, FAR)
      .map(b => ({ ...b, d: Math.hypot(b.x + 0.5 - feet.x, b.z + 0.5 - feet.z) }))
      .filter(b => b.d >= NEAR && b.y <= feet.y && b.y >= feet.y - 6 && name(b.x, b.y + 1, b.z) === 'air' && bot.canSeeBlock(b, FAR + 8))
      .sort((a, b) => open(b) - open(a) || Math.abs(a.d - 5) - Math.abs(b.d - 5))
  }

  const use = slot => bot.client.queue('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: bot.useItemData(slot, bot.state.inventory[slot].raw, false) } })

  class FishJob extends Job {
    constructor (reply) {
      super('낚시')
      this.order = 60
      this.reply = reply
      this.phase = 'ready' // ready → aim → cast → wait → reel → ready
      this.at = 0 // when this phase began
      this.spot = null; this.missed = 0; this.skip = 0
      this.hook = null; this.bite = false
      this.from = { ...bot.toFeet(eye()) }
      stats = { startedAt: Date.now(), casts: 0, bites: 0, caught: {}, why: '' }
    }

    go (phase) { this.phase = phase; this.at = Date.now() }

    fail (why) { stats.why = why; return { result: 'failed', why } }

    // the line in: the hook comes back (or is gone already: putting the rod away takes it)
    reel () {
      const held = bot.state.inventory[bot.state.selectedSlot]
      if (this.hook && bot.state.mobs.has(this.hook) && held?.name === 'fishing_rod') use(bot.state.selectedSlot)
      this.hook = null
    }

    tick () {
      const s = bot.state; const now = Date.now()
      if (s.dead) return this.fail('죽어서 멈췄어요')
      const feet = bot.toFeet(eye())
      if (Math.hypot(feet.x - this.from.x, feet.z - this.from.z) > 2.5) return this.fail('자리에서 밀려나서 멈췄어요')
      // eating, fighting, running: they take our hand (the line comes back by itself); after them, cast again
      if (s.eat || s.hunt || s.bow || s.flee || s.weaponMove || s.dig || s.place) { if (this.phase !== 'ready') { this.hook = null; this.go('ready') } return 'running' }
      if (this.phase === 'ready') {
        if (now - this.at < 1000) return 'running'
        const r = rod()
        if (!r) return this.fail(slots().some(it => it?.name === 'fishing_rod') ? '낚싯대 내구도가 5% 이하라 멈췄어요' : '낚싯대가 없어요')
        if (full()) return this.fail('인벤토리가 가득 차서 멈췄어요')
        if (!bot.holdWeapon({ slot: r.slot, it: r.it })) return 'running' // (from the backpack into the hand first)
        const spots = waterSpots()
        if (!spots.length) return this.fail('주변 8블록 안에 던질 물이 안 보여요 (물가로 데려가 주세요)')
        this.spot = spots[this.skip % spots.length]
        this.go('aim')
      }
      // face the water (and keep facing it: otherwise we'd look at whoever is near)
      if (this.spot && this.phase !== 'ready') {
        const target = { x: this.spot.x + 0.5, y: this.spot.y + 0.9, z: this.spot.z + 0.5 }
        s.me.yaw = bot.yawTo(eye(), target); s.me.pitch = bot.pitchTo(eye(), target) - 5 // (a little up: the hook drops)
        s.faceUntil = now + 500
      }
      if (this.phase === 'aim' && now - this.at >= 400) { // (the server has our new look by now)
        const slot = s.selectedSlot
        if (s.inventory[slot]?.name !== 'fishing_rod') { this.go('ready'); return 'running' }
        this.hook = null; this.bite = false; stats.casts++
        use(slot)
        this.go('cast')
      } else if (this.phase === 'cast') {
        if (this.hook) this.go('wait')
        else if (now - this.at > 3000) return this.miss('낚싯줄이 안 던져져요')
      } else if (this.phase === 'wait') {
        const hook = s.mobs.get(this.hook)
        if (!hook) { this.hook = null; this.go('ready') } // (gone: pulled loose, or we changed what we hold)
        else if (this.bite) { stats.bites++; this.before = counts(); this.reel(); this.go('reel') } else if (now - this.at > SETTLE_MS && !this.inWater(hook)) { this.reel(); return this.miss('찌가 물에 안 닿아요') } else if (now - this.at > BITE_MS) { this.reel(); this.go('ready') } else if (now - this.at > SETTLE_MS) this.missed = 0
      } else if (this.phase === 'reel' && now - this.at >= AFTER_MS) {
        const got = []
        for (const [name, n] of counts()) { const more = n - (this.before.get(name) || 0); if (more > 0) got.push({ name, count: more }) }
        for (const g of got) stats.caught[g.name] = (stats.caught[g.name] || 0) + g.count
        bot.log('fish', got.length ? `낚았어요: ${bot.lootText(got)}` : '당겼는데 인벤토리에 새로 든 게 없어요')
        this.go('ready')
      }
      return 'running'
    }

    inWater (hook) {
      const p = hook.pos; const at = y => bot.state.world.blockAt(Math.floor(p.x), Math.floor(y), Math.floor(p.z))?.name?.replace(/^minecraft:/, '')
      return WATER.includes(at(p.y)) || WATER.includes(at(p.y - 0.3))
    }

    // a cast that didn't work: another spot next time
    miss (why) {
      this.skip++; this.hook = null
      if (++this.missed >= SPOTS) return this.fail(why)
      bot.log('fish', `${why}: 다른 물 자리에 던져요`)
      this.go('ready')
      return 'running'
    }

    pause () { this.reel(); this.go('ready') }

    exit (result, why) {
      this.reel()
      stats.endedAt = Date.now()
      if (result === 'cancelled') { bot.log('fish', `낚시 그만둠. ${summary()}`); return }
      stats.why = stats.why || why || ''
      bot.log('fish', `${stats.why}. ${summary()}`)
      // (stopped by itself after a while: said on Discord; right at the start: the command's own answer)
      if (stats.casts) bot.notify(`${stats.why}. ${summary()}`); else this.reply?.(stats.why)
    }

    status () { return `낚시 중 (${total()}개)` }
  }

  const job = () => bot.brain.stack.find(j => j instanceof FishJob) || null
  const total = () => Object.values(stats?.caught || {}).reduce((a, b) => a + b, 0)
  const summary = () => (total() ? `낚은 것 ${total()}개: ${bot.lootText(Object.entries(stats.caught).map(([name, count]) => ({ name, count })))}` : '낚은 것은 없어요')

  function startFish (reply) {
    if (job()) { reply(`이미 낚시 중이에요. ${summary()}`); return }
    if (!bot.state.me.pos || !bot.state.spawned) { reply('아직 월드에 다 들어오지 않았어요'); return }
    if (!rod()) { reply(slots().some(it => it?.name === 'fishing_rod') ? '낚싯대 내구도가 5% 이하라 못 써요' : '낚싯대가 없어요. 낚싯대를 주세요'); return }
    if (full()) { reply('인벤토리가 가득 차서 못 해요'); return }
    if (wet()) { reply('물속에서는 못 해요. 물가 땅 위에 세워 주세요'); return }
    if (!waterSpots().length) { reply('주변 8블록 안에 던질 물이 안 보여요 (물가로 데려가 주세요)'); return }
    bot.cancelTasks() // a new order: whatever else was going on stops
    bot.followTarget = ''; bot.gotoTarget = null
    reply('낚시를 시작해요')
    bot.brain.start(new FishJob(reply))
  }

  function stopFish (reply) {
    const j = job()
    if (!j) { reply('낚시 중이 아니에요'); return }
    bot.brain.end(j, 'cancelled', '!fish stop')
    reply(`낚시를 그만뒀어요. ${summary()}`)
  }

  // for !fish status and the web page
  function fishStatus () {
    const j = job(); const r = rod()
    return {
      on: !!j, phase: j?.phase || '', casts: stats?.casts || 0, total: total(),
      caught: Object.entries(stats?.caught || {}).map(([name, count]) => ({ name: bot.itemLabel(name), count })),
      why: j ? '' : stats?.why || '', since: j ? stats.startedAt : 0, rod: r ? Math.round(rodLeft(r.it) * 100) : null
    }
  }

  function fishCommand (sub, reply) {
    const a = String(sub || '').toLowerCase()
    if (['', 'on', 'start', '시작', '켜', '켬'].includes(a)) return startFish(reply)
    if (['off', 'stop', '그만', '멈춤', '끔'].includes(a)) return stopFish(reply)
    if (a === 'status' || a === '상태') {
      const f = fishStatus()
      reply(`낚시: ${f.on ? '하는 중' : '안 하는 중'}${f.why ? ` (${f.why})` : ''}, 던진 횟수 ${f.casts}, ${summary()}, 낚싯대 ${f.rod == null ? '없음' : `${f.rod}%`}`)
      return
    }
    reply(`사용법: ${bot.PREFIX}fish (시작) | stop | status`)
  }

  // bot.js: an entity appeared — our hook (its owner is us; a server that doesn't say: the one that comes just after a
  // cast, by us)
  function fishHookAdded (id, p) {
    const j = job()
    if (!j || j.phase !== 'cast' || !/fishing_hook/.test(p.entity_type)) return
    const owner = (p.metadata || []).find(m => m.key === 'owner_eid')?.value
    if (owner != null ? String(owner) === String(bot.state.me.uniqueId) : bot.dist3d(p.position, eye()) < 4) j.hook = id
  }
  function fishEvent (id, event) {
    const j = job()
    if (!j || id !== j.hook) return
    // (also fish_hook_bubble / position / tease while a fish comes nearer: dozens a cast, nothing to do)
    if (event === 'fish_hook_hook') { bot.log('fish', '입질!'); j.bite = true }
  }

  return { fishCommand, fishStatus, fishHookAdded, fishEvent }
}
