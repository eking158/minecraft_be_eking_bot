// recover: moved out of bot.js's start() (docs/statemachine-plan.md, file split; tools/split-task.js).
// bot is the bot's kit (start()): everything this file uses from the rest of the bot goes through it.
const { Job, Phases } = require('../brain')

module.exports = function install (bot) {
  // ---- going back for our things after dying ----
  // When we die holding something on the valuable list (settings.recover.items, parts of item ids, '인챈트' =
  // anything enchanted), we note what and where. After the respawn we walk back to that spot first (items stay on
  // the ground for 5 minutes), walk over everything lying around it, then say what we got back and carry on (an
  // exploration that died with us goes on afterwards). Not when the items are gone anyway (lava, fire, the void),
  // when the world keeps inventories, or when it's been too long. !recover on|off|add|remove|list|reset.
  const isEnchanted = it => bot.armorEnchants(it.raw).length > 0
  const valuableMatch = (it, list = bot.data.settings.recover.items) => it && list.some(k => (k === '인챈트' ? isEnchanted(it) : it.name.includes(k) || (k === 'netherite' && it.name === 'ancient_debris'))) // (what netherite is made of)
  // (during the nether road everything we carry counts — cobblestone, pickaxes, armor, food — except the nether junk:
  //  asked for, the bots lost a chest's worth of supplies at every death)
  const valuablesNow = () => [...(bot.state.inventory || []), ...(bot.state.windows?.armor || []), ...(bot.state.windows?.offhand || [])]
    .filter(it => it && (valuableMatch(it) || (bot.workData()?.active && bot.workHere() && !bot.isJunk(it.name)))).map(it => ({ name: it.name, count: it.count, ench: isEnchanted(it) }))
  // the server empties our inventory (and drops it) just BEFORE it says we died: keep what we had over the last few
  // seconds, before each inventory update, so the death can use the fullest one
  function noteValuables () {
    if (!bot.state.spawned || bot.state.dead || !bot.data.settings?.recover) return
    const now = Date.now()
    bot.state.valHist = [...(bot.state.valHist || []).filter(h => now - h.at < 6000), { at: now, items: valuablesNow() }].slice(-40)
  }
  function noteDeathLoot (cause) {
    let items = valuablesNow()
    const total = l => l.reduce((n, i) => n + i.count, 0)
    // everything already gone (the server emptied it first): use the fullest of the last few seconds
    const empty = ![...(bot.state.inventory || []), ...(bot.state.windows?.armor || []), ...(bot.state.windows?.offhand || [])].some(Boolean)
    if (empty) for (const h of bot.state.valHist || []) if (Date.now() - h.at < 4000 && total(h.items) > total(items)) items = h.items
    bot.state.valHist = []
    // died again with nothing before going back for the last lot (live: killed right after the respawn, before the
    // trip started): keep that one, its things are still lying there
    if (!items.length && bot.state.deathLoot && !bot.state.recover) { bot.log('info', '빈손으로 또 죽었어요. 앞서 죽은 자리의 아이템은 그대로 찾으러 가요'); return }
    bot.state.deathLoot = items.length ? { pos: bot.toFeet(bot.state.me.pos), dim: bot.state.world.dimension, items, at: Date.now(), cause: cause || null } : null
    if (items.length) bot.log('info', `죽을 때 가진 귀한 아이템: ${items.map(i => `${bot.itemLabel(i.name)} x${i.count}${i.ench ? '(인챈트)' : ''}`).join(', ')} / 위치 ${bot.fmt(bot.state.deathLoot.pos)}`)
  }
  // what lava and fire leave whole: it floats there until it's fetched (asked for, 2026-12-31: 17 ancient debris given up as burnt)
  const FIREPROOF = /^(ancient_debris|netherite_(?!upgrade)\w+)$/
  const lavaAt = p => [-1, 0, 1].some(dx => [-1, 0, 1].some(dz => [-1, 0].some(dy => /lava/.test(bot.blockInfo(Math.floor(p.x) + dx, Math.floor(p.y) + dy, Math.floor(p.z) + dz)?.name || ''))))
  const lootText = items => items.map(i => `${bot.itemLabel(i.name)}${i.count > 1 ? ` x${i.count}` : ''}`).join(', ')
  const countOf = name => [...bot.state.inventory, ...(bot.state.windows?.armor || []), ...(bot.state.windows?.offhand || [])].reduce((n, it) => n + (it?.name === name ? it.count : 0), 0)
  bot.state.recover = null // { pos, items, phase: 'portal' | 'walk' | 'pick', startedAt }
  // returns true when we're going back: on top of `parent` (it hears how it went in resume(), e.g. exploring carries
  // on), or on its own
  function startRecover ({ parent = null } = {}) {
    const L = bot.state.deathLoot
    bot.state.deathLoot = null
    if (!L || bot.data.settings.recover.enabled === false) return false
    const all = L.items
    // died again on the way back for the last lot (live, bot_test 2026-12-12: magma cubes at the spot, it went back
    // into them with nothing): not a third time
    if (L.onRecover) { bot.notify(`아이템 찾으러 가다가 또 죽어서 다시 가지 않아요 (${bot.fmt(L.pos)}): ${lootText(L.items)}`); return false }
    const lost = /outOfWorld|void/i.test(L.cause || ''); const burnt = /lava|fire/i.test(L.cause || '')
    if (burnt) L.items = L.items.filter(i => FIREPROOF.test(i.name))
    if (lost || (burnt && !L.items.length)) { bot.notify(`죽은 곳의 아이템은 ${lost ? '세상 밖으로 떨어져서' : '불에 타서'} 못 찾아요: ${lootText(all)}`); return false }
    const missing = L.items.filter(i => countOf(i.name) < i.count)
    if (!missing.length) { bot.log('info', '죽었는데 귀한 아이템이 그대로 있어요 (인벤토리 유지)'); return false }
    // (the 5 minutes only run while someone is near: live, 2026-12-31, they lay there 12 minutes after the death, with the bot away for supplies)
    const away = L.dim !== bot.state.world.dimension || bot.dist2d(L.pos, bot.state.me.pos) > 200
    const leftMs = away ? 30 * 60000 : 5 * 60000 - (Date.now() - L.at)
    if (leftMs < 30000) { bot.notify(`죽은 지 너무 오래돼서 아이템이 사라졌을 거예요: ${lootText(missing)}`); return false }
    const before = Object.fromEntries(missing.map(i => [i.name, countOf(i.name)]))
    const R = bot.state.recover = { pos: L.pos, dim: L.dim, items: missing, before, phase: 'walk', startedAt: Date.now(), until: Date.now() + leftMs, burnt }
    bot.notify(`죽은 자리 (${bot.fmt(L.pos)}) 로 먼저 가서 아이템을 찾아올게요: ${lootText(missing)}${away ? '' : ` (${Math.floor(leftMs / 60000)}분 안에 가야 해요)`}`)
    bot.log('info', `아이템 찾으러 죽은 자리로: ${bot.fmt(L.pos)}, ${bot.dist2d(L.pos, bot.toFeet(bot.state.me.pos)).toFixed(0)}블록`)
    bot.brain.start(new RecoverJob(R), { parent: bot.brain.canParent(parent) ? parent : null })
    // died in the other dimension (e.g. the nether, respawned in the overworld): back through the portal first
    R.job.ph.start()
    return true
  }
  // going back for our things as a Brain job (docs/statemachine-plan.md, step 5): portal (in the other dimension: the
  // trip there on top of this job; resume() moves on) → walk (to the spot) → pick (walk over what lies around it,
  // 40s) → finishRecover.
  class RecoverJob extends Job {
    constructor (R) {
      super('아이템 찾으러 가기', { everyTicks: 10, offset: 4 }) // (the old recoverTick's cadence)
      this.R = R; R.job = this
      this.order = 3
      this.ph = new Phases({
        portal: {
          enter: () => {
            R.phase = 'portal'
            const r = bot.travelDim(R.dim, null, { parent: this }) // (null: on its way, we hear in resume())
            if (r) this.travelled(r)
          }
        },
        walk: { enter: () => recoverWalk(R) },
        pick: { enter: () => { R.phase = 'pick'; R.pickUntil = Date.now() + 40000; bot.log('info', '죽은 자리에 왔어요. 떨어진 아이템을 주워요') }, tick: () => recoverPick(R) }
      }, R.dim && R.dim !== bot.state.world.dimension ? 'portal' : 'walk', { log: msg => bot.log('brain', `아이템 찾으러 가기 단계: ${msg}`) })
    }

    tick () {
      const R = this.R
      if (bot.state.recover !== R) return R.result || 'done'
      if (bot.state.dead) return 'running'
      this.ph.tick()
      return bot.state.recover === R ? 'running' : R.result
    }

    resume (ctx, child) { if (child?.job instanceof bot.TravelJob) this.travelled(child.result === 'done' ? 'ok' : child.why || child.result) }
    travelled (r) {
      if (bot.state.recover !== this.R || this.R.phase !== 'portal') return
      if (r === 'ok') this.ph.go('walk'); else finishRecover(`${bot.DIM_KO[this.R.dim]}에 못 가요 (${r})`)
    }

    exit (result) { // !stop / a new order
      if (result !== 'cancelled' || bot.state.recover !== this.R) return
      bot.log('info', '아이템 찾으러 가기 중지'); bot.state.recover = null
    }

    status () { return `죽은 자리로 아이템 찾으러 가는 중 (${lootText(this.R.items || [])})` }
  }
  function recoverWalk (R) {
    R.phase = 'walk'
    const L = R
    // died working on the nether road: the way there may be our own stairs and tunnels the path search can't find
    // a way through — dig our way like the road does (live: "no way" and a whole load of supplies lost)
    const t = { x: Math.floor(L.pos.x), y: Math.round(L.pos.y), z: Math.floor(L.pos.z) }
    // (died in lava: no need to stand in it. What floated clear is seen on the way, then straight to that)
    const seen = () => bot.state.recover === R && R.phase === 'walk' && [...bot.state.droppedItems.values()].some(it => FIREPROOF.test(it.name) && nearSpot(R, it))
    const keepOn = R.burnt ? () => { if (!seen()) return true; setImmediate(() => { if (bot.state.recover === R && R.phase === 'walk') R.job.ph.go('pick') }); return false } : null
    if (bot.mineReturn(t, r => recoverWalked(r), keepOn)) return
    if (bot.workData()?.active && bot.workHere() && (bot.state.world.dimension === 'nether' || (bot.workData().kind === 'area' && bot.workDim() === bot.state.world.dimension))) { // (!dig: down in its hole)
      return bot.digWalkTo(t, r => recoverWalked(r === 'ok' ? 'arrived' : 'noway'), { maxSteps: 600 })
    }
    bot.startGoto({ x: L.pos.x, y: L.pos.y, z: L.pos.z }, { silent: true, task: true, timeoutSec: Math.ceil((R.until - Date.now()) / 1000), onDone: r => recoverWalked(r) })
    if (bot.gotoTarget) bot.gotoTarget.yTol = 3
  }
  function recoverWalked (result) {
    const R = bot.state.recover
    if (!R || R.phase !== 'walk') return
    if (result === 'arrived' || (bot.state.me.pos && bot.dist2d(R.pos, bot.state.me.pos) < 8)) return R.job.ph.go('pick')
    finishRecover(`죽은 자리까지 못 갔어요 (${result === 'noway' ? '길이 없어요' : result === 'timeout' ? '시간이 다 됐어요' : '멈췄어요'})`)
  }
  const nearSpot = (R, it) => bot.dist2d(it.pos, R.pos) <= 10 && Math.abs(it.pos.y - R.pos.y) <= 6
  // every 10 ticks: at the spot, walk over the nearest item lying around it
  function recoverPick (R) {
    const now = Date.now()
    if (now > R.pickUntil || now > R.until) return finishRecover()
    if (bot.gotoTarget) return
    let best = null
    for (const it of bot.state.droppedItems.values()) {
      if (!nearSpot(R, it) || (R.burnt && !FIREPROOF.test(it.name) && lavaAt(it.pos))) continue // (not into lava for a bit of cobblestone)
      if ((R.tried?.get(it) || 0) >= 2) continue
      if (!best || bot.dist3d(it.pos, bot.toFeet(bot.state.me.pos)) < bot.dist3d(best.pos, bot.toFeet(bot.state.me.pos))) best = it
    }
    if (!best) return finishRecover()
    R.tried = R.tried || new Map(); R.tried.set(best, (R.tried.get(best) || 0) + 1)
    bot.startGoto({ x: best.pos.x, y: Math.floor(best.pos.y), z: best.pos.z }, { silent: true, task: true, timeoutSec: 12 })
    if (bot.gotoTarget) bot.gotoTarget.yTol = 2
  }
  // we died while going back for our things: that trip is over (it used to sit there "walking" forever: the walk
  // goes when we die and never calls back). (onDeath marks what we had this time: not fetched, startRecover)
  function recoverDied () {
    const R = bot.state.recover
    if (!R) return
    finishRecover('아이템 찾으러 가다가 죽었어요')
  }
  function finishRecover (why) {
    const R = bot.state.recover
    if (!R) return
    bot.state.recover = null
    R.result = why ? 'failed' : 'done'
    if (R.job) bot.brain.end(R.job, R.result, why) // (the job below, if any, carries on next tick: exploring)
    if (bot.gotoTarget) { bot.gotoTarget = null; bot.state.nav = null }
    const got = R.items.filter(i => countOf(i.name) > (R.before[i.name] || 0))
    const lost = R.items.filter(i => countOf(i.name) <= (R.before[i.name] || 0))
    const text = why ? `${why}. 못 찾은 것: ${lootText(R.items)}` : got.length ? `죽은 자리에서 아이템을 되찾았어요: ${lootText(got)}${lost.length ? ` / 못 찾은 것: ${lootText(lost)}` : ''}` : `죽은 자리에 갔는데 아이템이 없어요 (누가 주웠거나 사라졌어요): ${lootText(R.items)}`
    bot.notify(text); bot.log('info', text)
  }

  return { RecoverJob, lootText, noteDeathLoot, noteValuables, recoverDied, startRecover, valuableMatch }
}
