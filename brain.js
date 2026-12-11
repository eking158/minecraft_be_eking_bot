// Picks what the bot does, one job at a time (docs/statemachine-plan.md, step 1).
//
//   Job    – one task (the road, a chest trip, eating, hunting…). Either started on request (brain.start) or
//            registered to start by itself when it wants to (brain.register + job.wants()).
//   Brain  – each tick: the job with the highest priority runs. A higher one takes over from an interruptible
//            one, which is paused and resumed afterwards. Jobs started by a job (road → chest → portal) sit on
//            a stack above it; when one ends the one below carries on and hears how it went.
//   Phases – the steps inside a job (walk → open → move items → close), with the way from one to the next in
//            one place.
//   alongside – jobs that run next to whatever else is going on and never end (hunting hits what comes close
//            even while walking somewhere; the shield): ticked every Brain tick at their cadence, before the main
//            job (or after it: { after: true }). on() says whether they are doing something now.
// No game code here: bot.js wraps its tasks in Jobs.

const URGENT = 100 // jobs at this priority or above take over even from jobs marked not interruptible

class Job {
  constructor (name, { priority = 50, interruptible = true, everyTicks = 1, offset = 0 } = {}) {
    this.name = name
    this.priority = priority // emergencies 100+, reflexes 90, asked-for jobs 50, background 10
    this.interruptible = interruptible // false: only an emergency (URGENT) pauses it (e.g. a window open mid-move)
    this.everyTicks = everyTicks // tick() runs on ticks where tick % everyTicks === offset (the bot's old cadences)
    this.offset = offset
    this.startedAt = 0
    this.brain = null
    this.show = 'job' // how describe() shows it (see Tracked)
    this.order = 50 // where in the ' > ' chain
  }

  text () { return this.status() || this.name } // the words describe() uses

  wants (ctx) { return false } // registered jobs: start now?
  enter (ctx) {} // starting
  tick (ctx) { return 'running' } // → 'running' | 'done' | 'failed' (or { result: 'failed', why })
  pause (why) {} // something more urgent takes over: tidy up (walking, an open window…)
  resume (ctx, child) {} // carrying on; child = { job, result, why } when a job this one started has ended
  exit (result, why) {} // ended: 'done' | 'failed' | 'cancelled'
  status () { return '' } // a few words for the web page / !status
  on () { return false } // (jobs running alongside) doing something right now?
  cancel (why) {} // (jobs running alongside) !stop / a new order while on(): stop what it's doing

  elapsed () { return this.startedAt ? Date.now() - this.startedAt : 0 }
  // start another job on top of this one (this one waits and gets resume(ctx, { job, result }) when it ends)
  startChild (job) { return this.brain.start(job, { parent: this }) }
}

class Brain {
  constructor ({ log = () => {} } = {}) {
    this.log = log
    this.stack = [] // jobs started by request, bottom → top; only the top one can run
    this.registered = [] // jobs that start themselves (wants)
    this.active = new Set() // registered jobs currently running or paused
    this.current = null // the job that ran last tick
    this.paused = new Set()
    this.tracked = [] // tasks bot.js still runs itself (see Tracked)
    this.background = [] // jobs that run alongside (see alongside)
    this.tickNo = 0
  }

  // a job that runs next to the others for good: its tick() at its cadence every Brain tick (it holds itself back
  // when it should, e.g. no hunting while a 'holdsHunt' task goes on), on() → doing something now (shown, counted
  // by any(tag) with its tags)
  alongside (job, { after = false } = {}) {
    job.brain = this; job.after = after; job.tags = job.tags || new Set(); job.startedAt = Date.now()
    this.background.push(job)
    return job
  }

  _on (job) { try { return !!job.on() } catch (err) { this.log(`${job.name}.on 오류: ${err.message}`); return false } }
  _runAlongside (ctx, after) {
    for (const job of this.background) {
      if (!!job.after !== after) continue
      // a job it started has ended: it hears how it went first (resume), like a parent on the stack
      if (job._childResult) {
        const child = job._childResult; job._childResult = undefined
        this.log(`작업 이어서: ${job.name} (${child.job.name} ${child.result})`)
        this._call(job, 'resume', ctx, child)
      }
      if (this.tickNo % job.everyTicks !== job.offset) continue
      try { job.tick(ctx) } catch (err) { this.log(`${job.name} 오류: ${err.stack || err.message}`) }
    }
  }

  register (job) { job.brain = this; this.registered.push(job); return job }

  track (job) { job.brain = this; this.tracked.push(job); return job }
  _isActive (job) {
    try { return !!job.active() } catch (err) { this.log(`${job.name}.active 오류: ${err.message}`); return false }
  }

  // tracked tasks going on now (optionally only those with a tag), in the order they were tracked
  activeTracked (tag) { return this.tracked.filter(j => (!tag || j.tags.has(tag)) && this._isActive(j)) }
  // is any tracked task (or job running alongside) with this tag going on?
  any (tag) { return this.tracked.some(j => j.tags.has(tag) && this._isActive(j)) || this.background.some(j => j.tags.has(tag) && this._on(j)) }

  // note when each tracked task started (call every tick)
  observe (now = Date.now()) {
    for (const j of this.tracked) {
      if (this._isActive(j)) { if (!j.activeSince) j.activeSince = now } else j.activeSince = 0
    }
    for (const j of this.background) {
      if (this._on(j)) { if (!j.onSince) j.onSince = now } else j.onSince = 0
    }
  }

  // what the jobs and tracked tasks add up to: "먹는 중 · 지옥 도로 12/100블록 > '지옥보급' 상자 여는 중 (8초) · [블록 캐기]",
  // or ''. The Brain's own jobs (started / registered and running) sit in the same chain, by their order.
  describeTracked (now = Date.now()) {
    const on = [...this.tracked.filter(j => j.show !== 'hidden' && this._isActive(j)), ...this.stack, ...this.active, ...this.background.filter(j => j.show !== 'hidden' && this._on(j))]
    const reflex = on.filter(j => j.show === 'reflex').map(j => j.text())
    let jobs = on.filter(j => j.show === 'job').sort((a, b) => a.order - b.order)
    if (jobs.some(j => !j.alone)) jobs = jobs.filter(j => !j.alone)
    const actions = on.filter(j => j.show === 'action').map(j => j.text())
    const last = jobs.at(-1)
    const since = last && ('activeSince' in last ? last.activeSince : last.onSince || last.startedAt)
    const chain = jobs.map(j => { try { return j.text() } catch { return j.name } }).join(' > ') + (since ? ` (${secs(now - since)})` : '')
    return [reflex.join(', '), jobs.length ? chain : '', actions.length ? `[${actions.join(', ')}]` : ''].filter(Boolean).join(' · ')
  }

  // start a job on request. Without a parent, whatever was asked before is cancelled (a new order replaces it);
  // with a parent, it goes on top of the parent (which hears how it went in resume()). onEnd({ job, result, why }):
  // for whoever started it from outside the stack (a command's reply, the road running alongside) — called once,
  // however it ends (done, failed, cancelled), after exit()
  // A job running alongside (the road) can be a parent too: what it starts replaces what was asked before (as without
  // a parent), and when that ends the alongside job hears it in resume() before its next tick.
  start (job, { parent = null, onEnd = null } = {}) {
    job.brain = this
    job.onEnd = onEnd
    if (parent && this.background.includes(parent)) {
      while (this.stack.length) this._end(this.stack.at(-1), 'cancelled', `${job.name} 시작`)
    } else if (parent) {
      if (!this.stack.includes(parent)) throw new Error(`${parent.name} isn't running`)
      while (this.stack.at(-1) !== parent) this._end(this.stack.at(-1), 'cancelled', `${job.name} 시작`)
      if (!parent.startedAt) parent.startedAt = Date.now() // (it may hand over before it ever ran a tick)
    } else {
      while (this.stack.length) this._end(this.stack.at(-1), 'cancelled', `${job.name} 시작`)
    }
    job.parent = parent
    this.stack.push(job)
    this.log(`작업 시작: ${this.path(job)}`)
    return job
  }

  // the job that would run now, or null
  _pick (ctx) {
    let best = this.stack.at(-1) || null
    for (const job of this.registered) {
      if (!this.active.has(job)) { // (only counted as running once it is picked)
        let w = false
        try { w = job.wants(ctx) } catch (err) { this.log(`${job.name}.wants 오류: ${err.message}`) }
        if (!w) continue
      }
      if (!best || job.priority > best.priority) best = job
    }
    // something that may not be interrupted keeps going — only an emergency (respawn, changing dimension) comes first
    const cur = this.current
    if (cur && best !== cur && this._alive(cur) && !cur.interruptible && !(best && best.priority >= URGENT && best.priority > cur.priority)) return cur
    if (best && this.registered.includes(best)) this.active.add(best)
    return best
  }

  _alive (job) { return this.stack.includes(job) || this.active.has(job) }

  tick (ctx, tickNo) {
    this.tickNo = tickNo === undefined ? this.tickNo + 1 : Number(tickNo)
    this._runAlongside(ctx, false)
    const job = this._tickMain(ctx)
    this._runAlongside(ctx, true)
    return job
  }

  _tickMain (ctx) {
    const job = this._pick(ctx)
    const prev = this.current
    if (job !== prev) {
      if (prev && this._alive(prev)) { this.paused.add(prev); this._call(prev, 'pause', `${job?.name ?? '없음'}에 양보`) }
      this.current = job
      if (job) {
        if (this.paused.delete(job)) {
          const child = job._childResult; job._childResult = undefined
          this.log(`작업 이어서: ${job.name}${child ? ` (${child.job.name} ${child.result})` : ''}`)
          this._call(job, 'resume', ctx, child)
        } else if (!job.startedAt) { job.startedAt = Date.now(); this._call(job, 'enter', ctx) }
      }
    }
    if (!job || this.tickNo % job.everyTicks !== job.offset) return job
    let r
    try { r = job.tick(ctx) } catch (err) { this.log(`${job.name} 오류: ${err.stack || err.message}`); r = { result: 'failed', why: err.message } }
    const result = typeof r === 'object' && r ? r.result : r
    if (result === 'done' || result === 'failed') this._end(job, result, r?.why)
    return job
  }

  _call (job, fn, ...args) {
    try { job[fn](...args) } catch (err) { this.log(`${job.name}.${fn} 오류: ${err.message}`) }
  }

  // end a job now (it finished from an event or callback, not from its own tick), so whatever its done-callback starts
  // next doesn't find it still running and cancel it
  end (job, result = 'done', why) { this._end(job, result, why) }

  _end (job, result, why) {
    if (!this._alive(job)) return // ended already (e.g. by end() inside its own tick)
    // jobs it started end with it
    const i = this.stack.indexOf(job)
    if (i >= 0) {
      while (this.stack.length > i + 1) this._end(this.stack.at(-1), 'cancelled', `${job.name} 끝남`)
      this.stack.pop()
    }
    this.active.delete(job)
    this.paused.delete(job)
    if (this.current === job) this.current = null
    this.log(`작업 ${result === 'done' ? '끝' : result === 'failed' ? '실패' : '취소'}: ${job.name}${why ? ` (${why})` : ''}`)
    this._call(job, 'exit', result, why)
    job.startedAt = 0
    // the parent carries on next tick and hears how it went
    if (job.parent && this.stack.at(-1) === job.parent) { job.parent._childResult = { job, result, why }; this.paused.add(job.parent) }
    if (job.parent && this.background.includes(job.parent)) job.parent._childResult = { job, result, why }
    const onEnd = job.onEnd; job.onEnd = null
    if (onEnd) { try { onEnd({ job, result, why }) } catch (err) { this.log(`${job.name} 끝난 뒤 오류: ${err.stack || err.message}`) } }
  }

  // stop everything asked for (and any self-started job that is running), e.g. !stop; then the tracked tasks that
  // can be stopped, in the order they were tracked
  // keep: a job on the stack that stays (with what's below it), e.g. exploring while we're dead
  cancelAll (why = '멈춤', { keep = null } = {}) {
    const stop = keep && this.stack.includes(keep) ? this.stack.indexOf(keep) + 1 : 0
    while (this.stack.length > stop) this._end(this.stack.at(-1), 'cancelled', why)
    for (const job of [...this.active]) this._end(job, 'cancelled', why)
    for (const job of this.activeTracked()) {
      if (!job.cancelFn) continue
      try { job.cancelFn(why) } catch (err) { this.log(`${job.name} 멈추기 오류: ${err.message}`) }
    }
    // jobs running alongside keep running; what they are doing now stops (cancel(), e.g. the road pauses)
    for (const job of this.background) {
      if (!this._on(job)) continue
      try { job.cancel(why) } catch (err) { this.log(`${job.name} 멈추기 오류: ${err.message}`) }
    }
  }

  cancel (job, why = '취소') { if (this._alive(job)) this._end(job, 'cancelled', why) }

  // can `job` have a job started on top of it now? (on the stack, or running alongside)
  canParent (job) { return !!job && (this.stack.includes(job) || this.background.includes(job)) }

  // is anything running that outranks `priority`? (replaces the lists of "busy" flags)
  busierThan (priority) {
    const top = this.stack.at(-1)
    if (top && top.priority > priority) return true
    for (const job of this.active) if (job.priority > priority) return true
    return false
  }

  isRunning (nameOrJob) {
    const match = j => (typeof nameOrJob === 'string' ? j.name === nameOrJob : j === nameOrJob)
    return this.stack.some(match) || [...this.active].some(match) || this.activeTracked().some(match) || this.background.some(j => match(j) && this._on(j))
  }

  // "지옥 도로 > 보급 > 상자 열기 (12초)"
  path (job) { const names = []; for (let j = job; j; j = j.parent) names.unshift(j.name); return names.join(' > ') }
  // one line for !status / the web page / Discord; '쉬는 중' when idle
  describe () { return this.describeTracked() || '쉬는 중' }
}

// A task bot.js still runs itself (its own state field and tick function), watched by the Brain until it is turned
// into a real Job (docs/statemachine-plan.md, step 2). active() says whether it is going on; cancel() stops it
// (optional); tags say which questions it counts for ('holdsHunt', 'work', …).
//   show: how describe() shows it — 'reflex' (eating, dodging, dead: first), 'job' (what it is doing: chained with
//   ' > ' in `order`), 'action' (digging, placing: in [brackets]) or 'hidden' (only there for the questions).
//   text(): the words for it (default: its name).
class Tracked extends Job {
  constructor (name, { active, cancel = null, tags = [], text = null, show = 'job', order = 50, alone = false, priority = 50 } = {}) {
    super(name, { priority })
    this.active = active
    this.cancelFn = cancel
    this.tags = new Set(tags)
    this.textFn = text
    this.show = show
    this.order = order
    this.alone = alone // a 'job' shown only when no other job is (e.g. keeping a spot: "자리 지키는 중" instead of idle)
    this.activeSince = 0 // when it was first seen going on (observe)
  }

  text () {
    try { return (this.textFn && this.textFn()) || this.name } catch { return this.name }
  }

  status () { return this.text() }
}

const secs = ms => { const s = Math.round(ms / 1000); return s < 60 ? `${s}초` : s < 3600 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${Math.floor(s / 3600)}시간 ${Math.floor(s % 3600 / 60)}분` }

// The steps inside a job. states: { name: { enter(ctx), tick(ctx) → next step name | 'done' | 'failed' | undefined,
// exit(ctx) } }; transitions: [{ from: name | '*', to, when(ctx) }] are checked before each tick.
class Phases {
  constructor (states, initial, { transitions = [], log = () => {} } = {}) {
    this.states = states
    this.transitions = transitions
    this.log = log
    this.name = null
    this.since = 0
    this.initial = initial
  }

  start (ctx) { this.go(this.initial, ctx) }

  go (name, ctx) {
    if (name !== 'done' && name !== 'failed' && !this.states[name]) throw new Error(`no step '${name}'`)
    if (this.name && this.states[this.name]?.exit) this.states[this.name].exit(ctx)
    this.log(`${this.name ?? '-'} → ${name}`)
    this.name = name
    this.since = Date.now()
    if (this.states[name]?.enter) this.states[name].enter(ctx)
  }

  // → 'running' | 'done' | 'failed'
  tick (ctx) {
    if (!this.name) this.start(ctx)
    if (this.name === 'done' || this.name === 'failed') return this.name
    // a transition moves on; like a step choosing its next one, the new step first runs on the next tick
    for (const t of this.transitions) {
      if ((t.from === '*' || t.from === this.name) && t.to !== this.name && t.when(ctx)) {
        this.go(t.to, ctx)
        return this.name === 'done' || this.name === 'failed' ? this.name : 'running'
      }
    }
    const next = this.states[this.name].tick?.(ctx)
    if (next && next !== this.name) this.go(next, ctx)
    return this.name === 'done' || this.name === 'failed' ? this.name : 'running'
  }

  in () { return Date.now() - this.since } // ms in this step
}

module.exports = { Job, Brain, Phases, Tracked, URGENT }
