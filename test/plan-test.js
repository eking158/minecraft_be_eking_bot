// blocks of what to do (tasks/plan.js): a plan made through the web API — walk, take from a chest, put into it, wait,
// a !command — run by !plan run, on its own when it's due (waiting while the bot is busy), stopping or skipping on a
// failed block, !stop; and !every (a one-command plan). Fake chest as in chest-test.js. Run: node test/plan-test.js
const fs = require('fs'); const path = require('path')
const { loadBot, tester } = require('./mock')
const PORT = 18151
const m = loadBot({ port: PORT })
const { check, done } = tester(m.print)
const EMPTY = { network_id: 0 }
const IDS = { cobblestone: 601, dirt: 602, bread: 603, diamond: 604, torch: 605 }
let stackId = 900
const item = (name, count) => ({ network_id: IDS[name], count, metadata: 0, has_stack_id: true, stack_id: stackId++, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const nameOf = it => Object.entries(IDS).find(([, id]) => id === it?.network_id)?.[0]
let inv = Array(36).fill(EMPTY)
let box = Array(27).fill(EMPTY)
const WIN = 2
let opens = 0; let closes = 0; let refuse = false
const send = () => m.client.emit('inventory_content', { window_id: 'inventory', input: inv })
const sendBox = () => m.client.emit('inventory_content', { window_id: WIN, input: box })
const CHEST = { x: 4, y: 64, z: 0 }
const BARREL = { x: 4, y: 64, z: 3 }
let barrel = Array(27).fill(EMPTY); const sideNames = new Set()
m.hooks.push((name, p) => {
  if (name === 'inventory_transaction' && p.transaction.transaction_type === 'item_use' && p.transaction.transaction_data.action_type === 'click_block') {
    const b = p.transaction.transaction_data.block_position
    if (b.x === CHEST.x && b.y === CHEST.y && b.z === CHEST.z) {
      opens++
      setTimeout(() => { m.client.emit('container_open', { window_id: WIN, window_type: 'container', coordinates: { ...CHEST }, runtime_entity_id: -1n }); sendBox() }, 30)
    }
    if (b.x === BARREL.x && b.y === BARREL.y && b.z === BARREL.z) {
      setTimeout(() => { m.client.emit('container_open', { window_id: 3, window_type: 'container', coordinates: { ...BARREL }, runtime_entity_id: -1n }); m.client.emit('inventory_content', { window_id: 3, input: barrel }) }, 30)
    }
  }
  if (name === 'container_close') closes++
  if (name === 'item_stack_request') {
    for (const r of p.requests) {
      const a = r.actions[0]
      for (const sd of [a.source, a.destination]) if (sd.slot_type.container_id !== 'hotbar' && sd.slot_type.container_id !== 'inventory') sideNames.add(sd.slot_type.container_id)
      const arr = side => (side.slot_type.container_id === 'container' ? box : side.slot_type.container_id === 'barrel' ? barrel : inv)
      const src = arr(a.source); const dst = arr(a.destination)
      const s = src[a.source.slot]; const d = dst[a.destination.slot]
      const ok = !refuse && a.type_id === 'place' && s?.network_id && s.count >= a.count && (!d?.network_id || d.network_id === s.network_id)
      if (ok) {
        dst[a.destination.slot] = d?.network_id ? { ...d, count: d.count + a.count } : { ...s, count: a.count, stack_id: stackId++ }
        src[a.source.slot] = s.count - a.count > 0 ? { ...s, count: s.count - a.count } : EMPTY
      }
      const slotInfo = (side, slot, arrx) => ({ slot_type: { container_id: side.slot_type.container_id }, slots: [{ slot, hotbar_slot: slot, count: arrx[slot].count || 0, item_stack_id: arrx[slot].stack_id || 0, custom_name: '', filtered_custom_name: '', durability_correction: 0 }] })
      setTimeout(() => m.client.emit('item_stack_response', { responses: [{ status: ok ? 'ok' : 'error', request_id: r.request_id, containers: ok ? [slotInfo(a.source, a.source.slot, src), slotInfo(a.destination, a.destination.slot, dst)] : [] }] }), 20)
    }
  }
})
const ask = async (cmd, words, ms = 3000) => { const n = m.chats().length; m.say('Eking The God', cmd); return (await m.waitFor(() => m.chats().slice(n).find(c => words.some(w => c.includes(w))), ms)) || '(답 없음)' }
const count = (arr, n) => arr.reduce((a, it) => a + (nameOf(it) === n ? it.count : 0), 0)
const saved = () => JSON.parse(fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8'))
const near = (x, z) => { const p = m.botState().me.pos; return p && Math.hypot(p.x - x, p.z - z) <= 1.5 }
const api = async body => { const r = await fetch(`http://127.0.0.1:${PORT}/api/plans`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
const status = async () => (await (await fetch(`http://127.0.0.1:${PORT}/api/status`)).json())
const said = (since, word) => m.chats().slice(since).find(c => c.includes(word))
const W = 'host|world a'

;(async () => {
  await m.spawn()
  m.client.emit('item_registry', { itemstates: Object.entries(IDS).map(([name, id]) => ({ runtime_id: id, name: `minecraft:${name}`, component_based: false, version: 0, nbt: { type: 'compound', name: '', value: {} } })) })
  await m.sendTerrain(-1, -1, 1, 1, (x, z) => [{ y: 63, name: 'grass_block' }, ...(x === CHEST.x && z === CHEST.z ? [{ y: 64, name: 'chest' }] : [])])
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World A' } }])
  inv[0] = item('dirt', 30); box[0] = item('bread', 40)
  send(); await m.wait(300)
  await m.chatAll() // (a plan's reports go to Discord, and to game chat with !chat all)
  await ask(`!chest add 창고 ${CHEST.x} ${CHEST.y} ${CHEST.z}`, ['창고'])
  await ask('!save 밭 8 64 0', ['밭'])

  // checking what the web page sends
  let r = await api({ action: 'save', plans: [{ name: '', steps: [{ type: 'wait', sec: 1 }] }] })
  check('save: a plan needs a name', r.status === 400 && r.body.error.includes('이름'), JSON.stringify(r.body))
  r = await api({ action: 'save', plans: [{ name: 'x', steps: [{ type: 'take', chest: '창고', item: 'bread', count: 0 }] }] })
  check('save: a bad count says which block', r.status === 400 && r.body.error.includes('1번째 블록'), JSON.stringify(r.body))
  r = await api({ action: 'save', plans: [{ name: 'x', steps: [{ type: 'cmd', line: '!every 1h pos' }] }] })
  check('save: no !every inside a plan', r.status === 400 && r.body.error.includes('넣을 수 없어요'), JSON.stringify(r.body))

  // happy path: go → take bread → put dirt → wait → a !command → go back
  const plan = { name: '빵 나르기', every: 3600000, steps: [
    { type: 'go', place: '밭' }, { type: 'take', chest: '창고', item: 'bread', count: 10 }, { type: 'put', chest: '창고', item: 'dirt' },
    { type: 'wait', sec: 1 }, { type: 'cmd', line: 'pos' }, { type: 'go', place: '0 0' }] }
  r = await api({ action: 'save', plans: [plan] })
  check('save: ok, kept for this world', r.status === 200 && saved().plans?.[W]?.[0]?.steps.length === 6, JSON.stringify(r.body).slice(0, 200))
  const st = await status()
  check('/api/status shows the plans', st.plan?.plans?.[0]?.name === '빵 나르기' && !st.plan.running, JSON.stringify(st.plan).slice(0, 200))
  let since = m.chats().length
  r = await ask('!plan run 빵 나르기', ['계획 시작'])
  check('!plan run: starts', r.includes('블록 6개'), r)
  await m.waitFor(() => (m.botState().plan?.i ?? 0) >= 1, 20000)
  check('block 1: walked to the place', near(8, 0) || (m.botState().plan?.i ?? 0) >= 1, JSON.stringify(m.botState().me.pos))
  const end = await m.waitFor(() => said(since, '[계획 빵 나르기] 끝'), 60000)
  check('all six blocks, then "끝"', !!end, m.chats().slice(since).join(' | ').slice(-400))
  check('take: 10 bread out of the chest', count(inv, 'bread') === 10 && count(box, 'bread') === 30, `inv ${count(inv, 'bread')} box ${count(box, 'bread')}`)
  check('put: the dirt went in', count(inv, 'dirt') === 0 && count(box, 'dirt') === 30, `inv ${count(inv, 'dirt')} box ${count(box, 'dirt')}`)
  check('last block: back at (0, 0)', near(0, 0), JSON.stringify(m.botState().me.pos))
  check('the !command block answered (pos)', m.logs.slice(-80).some(l => l.includes('5/6 끝') && l.includes('pos')), m.logs.filter(l => l.includes('5/6')).join(' | '))

  // due on its own, but the bot is busy walking: waits, then runs
  r = await api({ action: 'save', plans: [{ ...plan, id: saved().plans[W][0].id, steps: [{ type: 'go', place: '밭' }] }] })
  await m.sendTerrain(-1, 2, 1, 4, () => [{ y: 63, name: 'grass_block' }])
  await ask('!goto 0 40', ['걸어갈게요'])
  global.__botData.plans[W][0].next = Date.now() - 1
  since = m.chats().length
  await m.wait(2500)
  check('due while busy: waits', !m.botState().plan && !said(since, '계획'), JSON.stringify(m.botState().me.pos))
  const ran = await m.waitFor(() => said(since, '예약된 시간이에요'), 30000)
  check('… runs once the bot is free', !!ran, m.chats().slice(since).join(' | '))
  check('… and the next time moves on an hour', global.__botData.plans[W][0].next > Date.now() + 3500000)
  await m.waitFor(() => said(since, '[계획 빵 나르기] 끝'), 30000)

  // a failed block: stop (default) — or skip and carry on
  await api({ action: 'save', plans: [{ name: '실패', steps: [{ type: 'go', place: '없는곳' }, { type: 'wait', sec: 1 }] }, { name: '건너뛰기', onFail: 'skip', steps: [{ type: 'take', chest: '없는상자', item: 'bread', count: 1 }, { type: 'wait', sec: 1 }] }] })
  since = m.chats().length
  await ask('!plan run 1', ['계획 시작'])
  r = await m.waitFor(() => said(since, '[계획 실패] 실패'), 5000)
  check('failed block: the plan stops, says which and why', !!r && r.includes('1번째 블록') && r.includes('없는곳'), r || m.chats().slice(since).join(' | '))
  check('… the block after it never ran', !m.logs.some(l => l.includes('[계획 실패] 2/2')))
  await ask('!plan run 건너뛰기', ['계획 시작'])
  r = await m.waitFor(() => said(since, '[계획 건너뛰기] 끝'), 8000)
  check('onFail skip: carries on, counts the failure', !!r && r.includes('실패 1개 건너뜀'), r || m.chats().slice(since).join(' | '))

  // !stop stops a plan; !plan show
  await api({ action: 'save', plans: [{ name: '긴 것', steps: [{ type: 'wait', sec: 60 }] }] })
  await ask('!plan run 긴 것', ['계획 시작'])
  r = await ask('!stop', ['멈췄어요'])
  check('!stop: stops the plan', !m.botState().plan && !!(await m.waitFor(() => said(since, '[계획 긴 것] 멈췄어요'), 2000)))
  r = await ask('!plan show 긴 것', ['긴 것'])
  check('!plan show: the blocks', r.includes('1분 기다리기'), r)

  // !every: a plan of one !command
  r = await ask('!every 1x go', ['사용법'])
  check('!every bad interval: usage', r.includes('사용법'), r)
  r = await ask('!every 30s pos', ['1분'])
  check('!every under a minute: refused', r.includes('1분 이상'), r)
  r = await ask('!every 1h route 밭, 0 0', ['마다'])
  const ev = saved().plans[W].find(p => p.name === 'route 밭, 0 0')
  check('!every: a one-block plan, every hour', r.includes('1시간마다') && ev?.steps[0].type === 'cmd' && ev.every === 3600000, JSON.stringify(ev))
  r = await ask('!every', ['계획'])
  check('!every lists the plans', r.includes('route 밭, 0 0') && r.includes('긴 것'), r)
  r = await ask('!every off 2', ['지웠어요'])
  check('!every off 2: removed', !saved().plans[W].some(p => p.name === 'route 밭, 0 0'), JSON.stringify(saved().plans[W].map(p => p.name)))

  // a walk dropped by something else (as 구덩이 탈출 does): walk again, don't fail; another !goto: fail, say why
  await api({ action: 'save', plans: [{ name: '끊김', steps: [{ type: 'go', place: '0 25' }] }] })
  since = m.chats().length
  await ask('!plan run 끊김', ['계획 시작'])
  await m.waitFor(() => global.__botKit.gotoTarget, 3000); await m.wait(600)
  global.__botKit.gotoTarget = null; global.__botState.nav = null // (dropped without its onDone)
  r = await m.waitFor(() => said(since, '[계획 끊김] 끝') || said(since, '[계획 끊김] 실패'), 30000)
  check('walk dropped by something else: walks again and gets there', !!r && r.includes('끝') && near(0, 25), r || m.chats().slice(since).join(' | '))
  await api({ action: 'save', plans: [{ name: '덮어씀', steps: [{ type: 'go', place: '밭' }] }] })
  since = m.chats().length
  await ask('!plan run 덮어씀', ['계획 시작'])
  await m.waitFor(() => global.__botKit.gotoTarget, 3000); await m.wait(300)
  m.say('Eking The God', '!goto 0 10')
  r = await m.waitFor(() => said(since, '[계획 덮어씀] 실패'), 5000)
  check('another !goto during the walk: fails, says so', !!r && r.includes('다른 이동 명령'), r || m.chats().slice(since).join(' | '))
  await m.waitFor(() => !global.__botKit.gotoTarget, 15000)

  // until a mob is seen (a zombie nautilus): the blocks again and again, then stop where it is
  r = await api({ action: 'save', plans: [{ name: 'x', until: { mob: '없는몹이름', radius: 32 }, steps: [{ type: 'wait', sec: 1 }] }] })
  check('until: an unknown mob is refused', r.status === 400 && r.body.error.includes('모르는 몹'), JSON.stringify(r.body))
  await api({ action: 'save', plans: [{ name: '빠름', until: { mob: '좀비 앵무조개' }, steps: [{ type: 'put', chest: '창고', item: 'diamond' }] }] }) // (nothing to put: over at once)
  since = m.chats().length
  await ask('!plan run 빠름', ['계획 시작'])
  r = await m.waitFor(() => said(since, '[계획 빠름] 멈췄어요'), 8000)
  check('until: a round over in under 1 s stops (no spinning)', !!r && r.includes('1초'), r || m.chats().slice(since).join(' | '))
  await api({ action: 'save', plans: [{ name: '순찰', until: { mob: '좀비 앵무조개', radius: 32 }, steps: [{ type: 'go', place: '밭' }, { type: 'go', place: '0 20' }] }] })
  r = await ask('!plan show 순찰', ['순찰'])
  check('!plan show: says until what', r.includes('좀비 앵무조개가 보일 때까지 반복'), r)
  since = m.chats().length
  await ask('!plan run 순찰', ['계획 시작'])
  const looped = await m.waitFor(() => (m.botState().plan?.round ?? 0) >= 2, 40000)
  check('until: after the last block, the first again', !!looped, JSON.stringify({ round: m.botState().plan?.round, i: m.botState().plan?.i }))
  m.client.emit('add_entity', { runtime_id: 950n, unique_id: -950n, entity_type: 'minecraft:zombie_nautilus', position: { x: 4.5, y: 64, z: 14.5 }, metadata: [] })
  r = await m.waitFor(() => said(since, '[계획 순찰] 좀비 앵무조개가 보여요'), 5000)
  check('until: seen → the plan ends, says so', !!r && !m.botState().plan && r.includes('멈췄어요'), r || m.chats().slice(since).join(' | '))
  const at = { ...m.botState().me.pos }
  await m.wait(1500)
  const p2 = m.botState().me.pos
  check('… and the bot stands still there', Math.hypot(p2.x - at.x, p2.z - at.z) < 0.3, `${JSON.stringify(at)} → ${JSON.stringify(p2)}`)

  // another world: its own list
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host', worldName: 'World B' } }])
  r = await ask('!plan', ['계획'])
  check('another world: its own (empty) list', r.includes('계획이 없어요'), r)

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
