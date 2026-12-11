// brain.js on its own (no game): picking jobs by priority, pausing and resuming, jobs started by jobs, steps.
// Run: node test/brain-test.js
const { Job, Brain, Phases, URGENT } = require('../brain')
const { tester } = require('./mock')
const { check, done } = tester(console.log)

// a job that records what happened to it and ends after `ticks` ticks (or never: ticks = Infinity)
class Rec extends Job {
  constructor (name, opts = {}, ticks = Infinity) { super(name, opts); this.left = ticks; this.events = []; this.want = false; this.ticks = 0 }
  wants () { return this.want }
  enter () { this.events.push('enter') }
  tick () { this.ticks++; return --this.left <= 0 ? 'done' : 'running' }
  pause (why) { this.events.push('pause') }
  resume (ctx, child) { this.events.push(child ? `resume:${child.job.name}:${child.result}` : 'resume') }
  exit (result) { this.events.push(`exit:${result}`) }
}
const run = (brain, n) => { for (let i = 0; i < n; i++) brain.tick({}) }
const logs = []
const newBrain = () => { logs.length = 0; return new Brain({ log: s => logs.push(s) }) }

{ // a job asked for runs until it is done
  const b = newBrain(); const j = new Rec('상자', {}, 3)
  b.start(j); run(b, 5)
  check('asked-for job: enter, runs 3 ticks, exit done', j.events.join() === 'enter,exit:done' && j.ticks === 3, j.events.join())
  check('… then nothing to do', b.describe() === '쉬는 중' && !b.isRunning(j), b.describe())
}
{ // a new order replaces the old one
  const b = newBrain(); const a = new Rec('이동'); const c = new Rec('상자')
  b.start(a); run(b, 2); b.start(c); run(b, 1)
  check('new order: the old one is cancelled', a.events.at(-1) === 'exit:cancelled' && c.events[0] === 'enter', `${a.events} / ${c.events}`)
}
{ // a reflex (eating) takes over from an asked-for job and gives it back
  const b = newBrain(); const walk = new Rec('이동'); const eat = b.register(new Rec('먹기', { priority: 90 }, 2))
  b.start(walk); run(b, 2)
  eat.want = true; run(b, 1); eat.want = false
  check('reflex takes over: the job is paused', walk.events.join() === 'enter,pause' && b.current === eat, walk.events.join())
  check('… busierThan(asked-for) while eating', b.busierThan(50) && !b.busierThan(90))
  run(b, 3)
  check('… reflex done → the job resumes', eat.events.join() === 'enter,exit:done' && walk.events.join() === 'enter,pause,resume' && b.current === walk, `${eat.events} / ${walk.events}`)
}
{ // background work (hunting) waits while something more important runs, then runs
  const b = newBrain(); const hunt = b.register(new Rec('사냥', { priority: 10 })); const chest = new Rec('상자', {}, 3)
  hunt.want = true
  b.start(chest); run(b, 2)
  check('background waits while an asked-for job runs', hunt.ticks === 0 && !b.isRunning(hunt) && b.busierThan(10))
  run(b, 3)
  check('… and runs after it', hunt.ticks > 0 && b.isRunning('사냥') && hunt.events[0] === 'enter', hunt.events.join())
}
{ // not interruptible: only an emergency comes first
  const b = newBrain(); const box = new Rec('상자', { interruptible: false }); const eat = b.register(new Rec('먹기', { priority: 90 }, 1)); const respawn = b.register(new Rec('리스폰', { priority: URGENT }, 1))
  b.start(box); run(b, 1)
  eat.want = true; run(b, 2)
  check('not interruptible: a reflex waits', b.current === box && eat.ticks === 0 && !box.events.includes('pause'), box.events.join())
  respawn.want = true; run(b, 1); respawn.want = false
  check('… an emergency still comes first', respawn.ticks === 1 && box.events.includes('pause'), box.events.join())
  box.interruptible = true; run(b, 1); eat.want = false
  check('… the waiting reflex runs once it may', eat.ticks === 1, `eat ticks ${eat.ticks}`)
  run(b, 1)
  check('… then the job carries on', b.current === box && box.events.at(-1) === 'resume', box.events.join())
}
{ // a job starting a job: road → chest → portal; each hears how the one above ended
  const b = newBrain(); const road = new Rec('지옥 도로'); const chest = new Rec('보급'); const portal = new Rec('지옥문', {}, 2)
  b.start(road); run(b, 1)
  road.startChild(chest); run(b, 1)
  chest.startChild(portal); run(b, 1)
  check('child jobs: path road > supply > portal', b.describe().startsWith('지옥 도로 > 보급 > 지옥문'), b.describe())
  check('… the ones below are paused', road.events.join() === 'enter,pause' && chest.events.join() === 'enter,pause', `${road.events} / ${chest.events}`)
  run(b, 2)
  check('… child done → parent resumes and hears it', chest.events.at(-1) === 'resume:지옥문:done' && b.current === chest, chest.events.join())
  chest.left = 1; run(b, 2)
  check('… and the next one down', road.events.at(-1) === 'resume:보급:done' && b.current === road, road.events.join())
}
{ // cancelling: everything goes, the top first
  const b = newBrain(); const road = new Rec('지옥 도로'); const chest = new Rec('보급'); const hunt = b.register(new Rec('사냥', { priority: 60 }))
  b.start(road); run(b, 1); road.startChild(chest); run(b, 1); hunt.want = true; run(b, 1)
  const order = []; for (const j of [road, chest, hunt]) { const ex = j.exit.bind(j); j.exit = r => { order.push(j.name); ex(r) } }
  b.cancelAll('!stop')
  check('cancelAll: all three cancelled', [road, chest, hunt].every(j => j.events.at(-1) === 'exit:cancelled'))
  check('… the child before its parent', order.indexOf('보급') < order.indexOf('지옥 도로'), order.join())
  check('… nothing left', b.describe() === '쉬는 중' && !b.busierThan(0))
  hunt.want = false
}
{ // cancelling a parent ends its children first
  const b = newBrain(); const road = new Rec('지옥 도로'); const chest = new Rec('보급')
  b.start(road); run(b, 1); road.startChild(chest); run(b, 1)
  b.cancel(road)
  check('cancel(parent): child cancelled too, parent not resumed', chest.events.at(-1) === 'exit:cancelled' && road.events.at(-1) === 'exit:cancelled' && !road.events.some(e => e.startsWith('resume')), `${chest.events} / ${road.events}`)
}
{ // cadence: tick() only every N ticks (the bot's old chestTick every 5, portalTick every 10…)
  const b = new Brain(); const j = new Rec('상자', { everyTicks: 5, offset: 1 })
  b.start(j); for (let t = 0; t < 20; t++) b.tick({}, BigInt(t))
  check('everyTicks 5 offset 1: runs on ticks 1, 6, 11, 16', j.ticks === 4, `ran ${j.ticks}`)
}
{ // a job that throws fails, the brain carries on
  const b = newBrain(); const bad = new Rec('고장'); bad.tick = () => { throw new Error('boom') }; const next = b.register(new Rec('사냥', { priority: 10 }))
  next.want = true
  b.start(bad); run(b, 2)
  check('a throwing job fails and is logged', bad.events.at(-1) === 'exit:failed' && logs.some(l => l.includes('boom')))
  check('… the brain moves on', next.ticks > 0)
}
{ // steps inside a job
  const seen = []
  let opened = false; let tries = 0
  const ph = new Phases({
    walk: { tick: () => 'open' },
    open: { enter: () => { tries++ }, tick: () => (opened ? 'move' : tries >= 3 ? 'failed' : undefined), exit: () => seen.push('left open') },
    move: { tick: () => 'done' }
  }, 'walk', { log: s => seen.push(s) })
  check('phases: start → walk → open', ph.tick({}) === 'running' && ph.name === 'open', ph.name)
  opened = true; ph.tick({})
  check('… open → move (exit hook ran)', ph.name === 'move' && seen.includes('left open'), seen.join(' / '))
  check('… move → done', ph.tick({}) === 'done' && ph.tick({}) === 'done')
  // a transition from anywhere (the window closed on us) wins over the step's own tick
  let closed = false
  const p2 = new Phases({ a: { tick: () => 'b' }, b: { tick: () => undefined }, reopen: { tick: () => 'failed' } }, 'a', { transitions: [{ from: '*', to: 'reopen', when: () => closed }] })
  p2.tick({}); closed = true; p2.tick({})
  check('… "from anywhere" transition first', p2.name === 'reopen', p2.name)
  check('… a failed step ends it', p2.tick({}) === 'failed')
  let bad = null; try { new Phases({ a: { tick: () => 'nope' } }, 'a').tick({}) } catch (e) { bad = e.message }
  check('… an unknown step is an error', bad === "no step 'nope'", bad)
}
{ // a Phases-driven Job inside the Brain
  class ChestJob extends Job {
    constructor () {
      super('상자', { everyTicks: 1 })
      this.ph = new Phases({ walk: { tick: () => 'opening' }, opening: { tick: () => 'done' } }, 'walk')
    }

    tick (ctx) { return this.ph.tick(ctx) }
    status () { return this.ph.name }
  }
  const b = new Brain(); const j = new ChestJob()
  b.start(j); b.tick({})
  check('Job + Phases: status shows the step (in the same chain as tracked tasks)', b.describe().startsWith('opening ('), b.describe())
  b.tick({})
  check('… ends when the steps are done', !b.isRunning(j))
}

{ // tasks bot.js still runs itself, watched through Tracked
  const { Tracked } = require('../brain')
  const s = { chest: null, eat: false, route: null }
  const b = newBrain(); const stopped = []
  b.track(new Tracked('상자 정리', { active: () => !!s.chest, cancel: () => { stopped.push('chest'); s.chest = null }, tags: ['holdsHunt', 'work'] }))
  b.track(new Tracked('먹기', { active: () => s.eat, tags: ['holdsHunt'] }))
  b.track(new Tracked('경로', { active: () => !!s.route, cancel: () => { stopped.push('route'); s.route = null }, tags: ['work'] }))
  b.track(new Tracked('고장', { active: () => { throw new Error('bad flag') }, tags: ['holdsHunt'] }))
  check('tracked: nothing going on', !b.any('holdsHunt') && !b.any('work') && b.activeTracked().length === 0)
  s.eat = true
  check('… a tag of an active task counts', b.any('holdsHunt') && !b.any('work') && b.isRunning('먹기'))
  check('… a throwing active() counts as not going on, and is logged', logs.some(l => l.includes('bad flag')))
  s.chest = {}; s.route = {}
  check('… activeTracked(tag) in order', b.activeTracked('work').map(j => j.name).join() === '상자 정리,경로')
  b.cancelAll('!stop')
  check('… cancelAll stops the ones that can be stopped, in order', stopped.join() === 'chest,route' && !b.any('work'), stopped.join())
  check('… and leaves the rest (eating has no cancel)', s.eat === true && b.any('holdsHunt'))
}

{ // end(): a job finished by an event / callback ends right away, once; what its callback starts isn't hurt
  const b = newBrain(); const a = new Rec('지옥문'); const next = new Rec('상자')
  b.start(a); run(b, 1)
  a.tick = () => { b.end(a, 'done'); b.start(next); return 'done' } // ends itself and starts the next one, in its tick
  run(b, 1)
  check('end(): ended once as done (not cancelled by the next start)', a.events.filter(e => e.startsWith('exit')).join() === 'exit:done', a.events.join())
  check('… the next job is running', b.isRunning(next) && next.events[0] !== 'exit:cancelled', next.events.join())
}
{ // describing what the tracked tasks add up to (step 3)
  const { Tracked } = require('../brain')
  const s = { road: false, chest: null, eat: false, dig: false, flag: false }
  const b = newBrain()
  b.track(new Tracked('지옥 도로', { active: () => s.road, text: () => '지옥 도로 12/100블록', order: 1 }))
  b.track(new Tracked('상자 정리', { active: () => !!s.chest, text: () => `'${s.chest}' 상자 여는 중`, order: 4 }))
  b.track(new Tracked('먹기', { active: () => s.eat, text: () => '빵 먹는 중', show: 'reflex' }))
  b.track(new Tracked('블록 캐기', { active: () => s.dig, show: 'action' }))
  b.track(new Tracked('걸어서 이동', { active: () => s.flag, show: 'hidden' }))
  b.track(new Tracked('고장', { active: () => s.road, text: () => { throw new Error('x') }, order: 9 }))
  check('describe: idle', b.describe() === '쉬는 중', b.describe())
  s.flag = true
  check('… hidden rows don\'t show', b.describe() === '쉬는 중', b.describe())
  const t0 = 1_000_000
  s.chest = '지옥보급'; b.observe(t0)
  s.road = true; b.observe(t0 + 5000) // the road was seen later, but comes first in the chain (order)
  s.eat = true; s.dig = true
  const d = b.describeTracked(t0 + 8000)
  check('… reflex first, jobs chained in order, the last one\'s time, actions in brackets', d === "빵 먹는 중 · 지옥 도로 12/100블록 > '지옥보급' 상자 여는 중 > 고장 (3초) · [블록 캐기]", d)
  s.road = false; b.observe(t0 + 9000)
  check('… a task that stopped forgets its start', b.tracked[0].activeSince === 0 && b.tracked[1].activeSince === t0)
  check('… longer times in minutes', b.describeTracked(t0 + 125000).includes("상자 여는 중 (2분 5초)"), b.describeTracked(t0 + 125000))
}

{ // jobs running alongside (hunting, the shield): ticked next to the main job at their cadence, before or after it
  const b = newBrain()
  const order = []
  class Side extends Job {
    constructor (name, opts, onFn) { super(name, opts); this.n = 0; this.onFn = onFn; this.tags = new Set(['roadWaits']) }
    tick () { this.n++; order.push(this.name) }
    on () { return this.onFn() }
    text () { return '소 사냥하는 중' }
  }
  let hunting = false
  const hunt = b.alongside(new Side('사냥', { everyTicks: 5, offset: 3 }, () => hunting))
  const shield = b.alongside(new Side('방패', { everyTicks: 4, offset: 0 }, () => { throw new Error('x') }), { after: true })
  shield.show = 'hidden'
  const main = new Rec('상자 정리'); main.tick = function () { order.push(this.name); return 'running' }
  b.start(main)
  for (let i = 1; i <= 20; i++) b.tick({}, i)
  check('alongside: each at its own cadence, next to the main job', hunt.n === 4 && shield.n === 5 && main.events[0] === 'enter', `hunt ${hunt.n} shield ${shield.n}`)
  const at8 = order.slice(order.indexOf('사냥') - 1, order.indexOf('사냥') + 2)
  check('… before (hunt) or after (shield) the main job', order.join(',').includes('사냥,상자 정리') && order.join(',').includes('상자 정리,방패'), at8.join(','))
  check('… not shown / counted while not on', !b.any('roadWaits') && b.describe().startsWith('상자 정리 (') && !b.describe().includes('사냥'), b.describe())
  hunting = true; b.observe()
  check('… shown and counted for its tags when on (a throwing on() counts as off)', b.any('roadWaits') && b.describe().startsWith('상자 정리 > 소 사냥하는 중') && b.isRunning('사냥') && !b.isRunning('방패'), b.describe())
  b.cancelAll()
  check('… !stop leaves it running (it never ends)', b.background.length === 2 && b.isRunning('사냥'))
}

{ // step 6: onEnd (for whoever started a job from outside the stack), cancelAll keeping one job
  const b = newBrain()
  const ends = []
  const a = new Rec('지옥문 이동'); a.tick = () => ({ result: 'failed', why: '지옥문이 없어요' })
  b.start(a, { onEnd: e => ends.push(`${e.job.name} ${e.result} ${e.why}`) })
  b.tick({}, 1)
  check('onEnd: told once how it ended, after exit()', ends.length === 1 && ends[0] === '지옥문 이동 failed 지옥문이 없어요' && a.events.includes('exit:failed'), ends.join(' / '))
  b.tick({}, 2)
  check('… only once', ends.length === 1)
  const c = new Rec('상자 정리')
  b.start(c, { onEnd: e => ends.push(`${e.job.name} ${e.result}`) })
  b.cancelAll()
  check('… also when cancelled (the caller decides what to say)', ends.at(-1) === '상자 정리 cancelled')
  const bad = new Rec('보트'); b.start(bad, { onEnd: () => { throw new Error('x') } }); b.end(bad)
  check('… a throwing onEnd is logged, the Brain goes on', logs.some(l => l.includes('보트 끝난 뒤 오류')) && !b.stack.length)

  const explore = new Rec('탐험'); b.start(explore)
  const recover = new Rec('아이템 찾으러 가기'); explore.startChild(recover)
  const portal = new Rec('지옥문 이동'); recover.startChild(portal)
  b.tick({}, 3)
  b.cancelAll('죽음', { keep: explore })
  check('cancelAll keep: the jobs above it go, it stays (exploring while dead)', b.stack.length === 1 && b.stack[0] === explore && recover.events.includes('exit:cancelled') && !explore.events.some(e => e.startsWith('exit')), b.stack.map(j => j.name).join(','))
  b.cancelAll()
  check('… and without keep everything goes', !b.stack.length && explore.events.includes('exit:cancelled'))
}

{ // a job running alongside (the road) starts one: it replaces what was asked before, and the alongside job hears
  // how it went in resume() before its next tick
  const b = newBrain()
  class Road extends Job {
    constructor () { super('지옥 도로', { everyTicks: 5, offset: 0 }); this.heard = []; this.ticks = 0 }
    tick () { this.ticks++ }
    resume (ctx, child) { this.heard.push(`${child.job.name} ${child.result} ${child.why || ''}`.trim()) }
  }
  const road = b.alongside(new Road())
  const asked = new Rec('경로 이동'); b.start(asked)
  const trip = new Rec('다른 차원으로 가기'); trip.tick = () => ({ result: 'failed', why: '지옥문이 없어요' })
  b.start(trip, { parent: road })
  check('alongside parent: what it starts replaces what was asked before', asked.events.includes('exit:cancelled') && b.stack[0] === trip && b.path(trip) === '지옥 도로 > 다른 차원으로 가기', b.path(trip))
  check('… canParent: on the stack or alongside', b.canParent(road) && b.canParent(trip) && !b.canParent(asked))
  b.tick({}, 1) // (the trip fails on this tick)
  check('… not told yet within the same tick', road.heard.length === 0)
  b.tick({}, 2)
  check('… told in resume() before its next tick', road.heard[0] === '다른 차원으로 가기 failed 지옥문이 없어요' && logs.some(l => l.includes('작업 이어서: 지옥 도로 (다른 차원으로 가기 failed)')), road.heard.join(' / '))
  const sup = new Rec('보급'); b.start(sup, { parent: road }); b.cancelAll()
  b.tick({}, 3)
  check('… also when it was cancelled (!stop)', road.heard[1] === '보급 cancelled 멈춤', road.heard.join(' / '))
}

process.exit(done() ? 1 : 0)
