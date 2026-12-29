// bot.js as one of several bots under manager.js (IPC side), against the fake Bedrock connection.
// Run: node test/managed-bot-test.js
const ipcOut = [] // what the bot sends to the manager
process.send = msg => { ipcOut.push(JSON.parse(JSON.stringify(msg))) }
process.env.BOT_MANAGED = '1'
process.env.BOT_ALIAS = '봇1'
process.env.BOT_WEB_KEY = 'k'.repeat(48)
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18104 })
const { check, done } = tester(m.print)
const fromManager = msg => process.emit('message', msg)
const sentOf = (t, since = 0) => ipcOut.slice(since).filter(x => x.t === t)
const api = (port, p, { body, key = process.env.BOT_WEB_KEY } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
  method: body ? 'POST' : 'GET',
  headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { 'x-bot-key': key } : {}) },
  body: body ? JSON.stringify(body) : undefined
})

;(async () => {
  await m.spawn()
  const web = await m.waitFor(() => sentOf('web')[0], 3000)
  check('web: tells the manager its internal port', web && web.port > 0, JSON.stringify(web))
  check('web: only with the manager\'s key', (await api(web.port, '/api/status', { key: 'x'.repeat(48) })).status === 403 && (await api(web.port, '/api/status', { key: '' })).status === 403)
  let d = await (await api(web.port, '/api/status')).json()
  check('web: status with the key (no password page of its own)', d.alias === '봇1' && d.connected === true, JSON.stringify({ alias: d.alias, c: d.connected }))
  await m.wait(1200)
  const st = sentOf('state').at(-1)
  check('state: reports connection and gamertag', st && st.connected === true && st.gamertag === 'Yee 158' && st.alias === '봇1', JSON.stringify(st))

  // chat → Discord goes through the manager
  let n = ipcOut.length
  m.say('Steve', '안녕')
  check('game chat → manager (kind chat)', sentOf('discord', n).some(x => x.kind === 'chat' && /Steve/.test(x.text) && /안녕/.test(x.text)))

  // siblings: their chat is neither relayed nor obeyed
  fromManager({ t: 'siblings', list: [{ alias: '봇2', gamertag: 'Other Bot' }] })
  n = ipcOut.length; let c = m.chats().length
  m.say('Other Bot', '!health'); await m.wait(200)
  check('sibling bot: chat not relayed, commands ignored', !sentOf('discord', n).some(x => x.kind === 'chat') && m.chats().length === c)
  // idle look: at the player, not at our other bot standing closer (side by side they stared at each other)
  m.client.emit('add_player', { runtime_id: 601n, unique_id: -601n, username: 'Other Bot', position: { x: 2.5, y: 65.62, z: 0.5 } })
  m.client.emit('add_player', { runtime_id: 602n, unique_id: -602n, username: 'Steve3', position: { x: 0.5, y: 65.62, z: 8.5 } })
  await m.wait(400)
  const yaw = m.botState().me.yaw
  check('idle look: at the player, not at the closer sibling bot', Math.abs(yaw) < 5, `yaw ${yaw}`)
  m.client.emit('remove_entity', { entity_id_self: -601n }); m.client.emit('remove_entity', { entity_id_self: -602n })

  // who a command is for
  const answers = async line => { const k = m.chats().length; m.say('Steve', line); await m.wait(250); return m.chats().length > k }
  check('!health (no name): every bot answers', await answers('!health'))
  check('!봇1 health: answers', await answers('!봇1 health'))
  check('!Yee 158 health (own gamertag): answers', await answers('!Yee 158 health'))
  check('!all health: answers', await answers('!all health'))
  check('!봇2 health: not for this bot', !(await answers('!봇2 health')))
  check('!Other Bot health (sibling gamertag): not for this bot', !(await answers('!Other Bot health')))

  // !help with no name: one bot answers (gamertag sorting first among our bots in the world)
  check('!help, sibling not in the world: this bot answers', await answers('!help'))
  const helpText = m.chats().slice(-12).join('\n')
  check('!help: tells how to talk to one bot', /봇 2개 \(봇1, 봇2\)/.test(helpText) && /!<봇 이름> <명령>/.test(helpText), helpText.slice(-200))
  m.client.emit('player_list', { records: [{ type: 'add', uuid: 'u-other', username: 'Other Bot' }] }); await m.wait(100)
  check('!help, "Other Bot" (sorts first) in the world: this bot stays quiet', !(await answers('!help')))
  check('!all help: answers anyway', await answers('!all help'))
  check('!봇1 help: answers', await answers('!봇1 help'))
  m.client.emit('player_list', { records: [{ type: 'remove', uuid: 'u-other' }] }); await m.wait(100)
  check('!help, sibling left: this bot answers again', await answers('!help'))

  await m.chatAll()
  // world-wide alerts: one of our bots says them; our other bots aren't greeted / warned about
  const saidWhile = async fn => { const k = m.chats().length; fn(); await m.wait(1300); return m.chats().slice(k) }
  let said = await saidWhile(() => m.client.emit('player_list', { records: [{ type: 'add', uuid: 'u-other', username: 'Other Bot' }] }))
  check('alerts: our other bot joining is not greeted', !said.some(x => x.includes('Other Bot')), said.join(' | '))
  said = await saidWhile(() => m.client.emit('player_list', { records: [{ type: 'add', uuid: 'u-s2', username: 'Steve2' }] }))
  check('alerts: "Other Bot" speaks for the world → this bot doesn\'t greet', !said.some(x => x.includes('Steve2')), said.join(' | '))
  said = await saidWhile(() => m.client.emit('level_event', { event: 'start_thunder', data: 30000 }))
  check('alerts: … nor announce thunder', !said.some(x => x.includes('뇌우')), said.join(' | '))
  await m.sendTerrain(-1, -1, 1, 1, () => [{ y: 63, name: 'grass_block' }]) // open ground: the bot can see the creeper (no x-ray)
  m.client.emit('add_player', { runtime_id: 501n, username: 'Steve2', position: { x: 20, y: 65.62, z: 0.5 } })
  m.client.emit('add_player', { runtime_id: 502n, username: 'Other Bot', position: { x: 22, y: 65.62, z: 0.5 } })
  m.client.emit('add_entity', { runtime_id: 503n, unique_id: -503n, entity_type: 'minecraft:creeper', position: { x: 21, y: 64, z: 3 } })
  said = await saidWhile(() => {})
  check('alerts: mob near a player, our other bot is closer → it warns, not this one', !said.some(x => x.includes('[주의]')), said.join(' | '))
  m.client.emit('move_entity_delta', { runtime_entity_id: 502n, x: 300, y: 65.62, z: 0.5 })
  said = await saidWhile(() => {})
  check('alerts: … this bot closer → it warns', said.some(x => x.includes('[주의] Steve2')), said.join(' | '))
  check('alerts: our other bot is never warned about', !said.some(x => x.includes('[주의] Other Bot')))
  said = await saidWhile(() => m.client.emit('player_list', { records: [{ type: 'remove', uuid: 'u-other' }] }))
  check('alerts: our other bot leaving gets no goodbye', !said.some(x => x.includes('Other Bot')), said.join(' | '))
  said = await saidWhile(() => m.client.emit('level_event', { event: 'stop_thunder', data: 0 }))
  check('alerts: other bot gone → this bot speaks for the world again', said.some(x => x.includes('뇌우가 그쳤어요')), said.join(' | '))
  said = await saidWhile(() => m.client.emit('player_list', { records: [{ type: 'add', uuid: 'u-s3', username: 'Steve3' }] }))
  check('alerts: … and greets', said.some(x => x.includes('Steve3님 어서 오세요')), said.join(' | '))
  // !chat quiet (the default): greetings / weather go to Discord (through the manager), not the game chat
  m.say('Eking The God', '!chat quiet'); await m.wait(200)
  n = ipcOut.length
  said = await saidWhile(() => m.client.emit('level_event', { event: 'start_thunder', data: 30000 }))
  check('!chat quiet: thunder not in the game chat', !said.some(x => x.includes('뇌우')), said.join(' | '))
  check('… but sent to Discord', sentOf('discord', n).some(x => x.text.includes('뇌우')), JSON.stringify(sentOf('discord', n)))
  said = await saidWhile(() => m.say('Eking The God', '!pos'))
  check('… answers to commands still in the game chat', said.some(x => x.startsWith('봇 위치')), said.join(' | '))
  m.client.emit('level_event', { event: 'stop_thunder', data: 0 }); m.say('Eking The God', '!chat all'); await m.wait(300)
  check('!remind with no name: only one bot takes it', await answers('!reminders') && (m.client.emit('player_list', { records: [{ type: 'add', uuid: 'u-other', username: 'Other Bot' }] }), !(await answers('!reminders'))))
  m.client.emit('player_list', { records: [{ type: 'remove', uuid: 'u-other' }] })

  // places belong to the world
  let r = await api(web.port, '/api/places', { body: { action: 'save', name: '집', pos: { x: 1, y: 64, z: 2 } } })
  check('places: refused before joining a world', r.status === 400 && /월드에 들어간 뒤/.test((await r.json()).error))
  n = ipcOut.length
  m.client.opts.world.pickSession([{ customProperties: { hostName: 'Host Friend', worldName: 'My World' } }])
  const join = sentOf('join', n)[0]
  check('join: tells the manager the world', join && join.worldKey === 'host friend|my world', JSON.stringify(join))
  fromManager({ t: 'places', worldKey: 'host friend|my world', places: { 창고: { x: 5, y: 70, z: -3 } } })
  d = await (await api(web.port, '/api/status')).json()
  check('places: the world\'s shared list shows up', d.places && d.places.창고?.x === 5 && Object.keys(d.places).length === 1, JSON.stringify(d.places))
  fromManager({ t: 'places', worldKey: 'someone else|other', places: { 엉뚱: { x: 0, y: 0, z: 0 } } })
  d = await (await api(web.port, '/api/status')).json()
  check('places: another world\'s list is ignored', !d.places.엉뚱)
  n = ipcOut.length
  r = await api(web.port, '/api/places', { body: { action: 'save', name: '집', pos: { x: 1, y: 64, z: 2 } } })
  const set = sentOf('placesSet', n)[0]
  check('places: a change goes to the manager (for the other bots)', r.status === 200 && set && set.worldKey === 'host friend|my world' && set.places.집 && set.places.창고, JSON.stringify(set))

  // chests belong to the world too: a change goes to the manager, the manager's list replaces ours
  n = ipcOut.length
  fromManager({ t: 'chests', worldKey: 'host friend|my world', chests: { 창고: { x: 1, y: 64, z: 2, put: ['dirt'], take: {} } } })
  d = await (await api(web.port, '/api/status')).json()
  check('chests: the world\'s shared list shows up', d.chests?.창고?.x === 1, JSON.stringify(d.chests))
  r = await api(web.port, '/api/chests', { body: { action: 'rules', name: '창고', put: ['dirt', 'cobblestone'], take: { bread: 8 } } })
  const cset = sentOf('chestsSet', n)[0]
  check('chests: a change goes to the manager', r.status === 200 && cset && cset.worldKey === 'host friend|my world' && cset.chests.창고.put.includes('cobblestone') && cset.chests.창고.take.bread === 8, JSON.stringify(cset))
  r = await api(web.port, '/api/chests', { body: { action: 'copy', name: '창고', newName: '창고 2', pos: { x: 3, y: 64, z: 2 } } })
  d = await (await api(web.port, '/api/status')).json()
  const c2 = d.chests?.['창고 2']
  check('chests: copied — a new chest there with the same rules', r.status === 200 && c2?.x === 3 && c2.put.join() === 'dirt,cobblestone' && c2.take.bread === 8 && d.chests.창고.x === 1, JSON.stringify(d.chests))
  r = await api(web.port, '/api/chests', { body: { action: 'copy', name: '창고', newName: '창고 3', pos: { x: 3, y: 64, z: 2 } } })
  check('… onto a spot that has a chest already: refused', r.status !== 200 && !(await (await api(web.port, '/api/status')).json()).chests['창고 3'])
  r = await api(web.port, '/api/chests', { body: { action: 'copy', name: '창고', newName: '창고 2', pos: { x: 9, y: 64, z: 9 } } })
  check('… to a name in use: refused (not moved)', r.status !== 200 && (await (await api(web.port, '/api/status')).json()).chests['창고 2'].x === 3)
  r = await api(web.port, '/api/chests', { body: { action: 'rename', name: '창고 2', newName: '곡식 창고' } })
  d = await (await api(web.port, '/api/status')).json()
  check('chests: renamed — the rules and place kept', r.status === 200 && !d.chests['창고 2'] && d.chests['곡식 창고']?.x === 3 && d.chests['곡식 창고'].take.bread === 8, JSON.stringify(d.chests))
  r = await api(web.port, '/api/chests', { body: { action: 'rename', name: '곡식 창고', newName: '창고' } })
  check('… to a name in use: refused', r.status !== 200 && (await (await api(web.port, '/api/status')).json()).chests['곡식 창고'])

  // only what changed goes along (two bots at the same moment: the later whole list wiped out the other's, live 2026-12-29)
  n = ipcOut.length; await api(web.port, '/api/chests', { body: { action: 'save', name: '새 상자', pos: { x: 40, y: 64, z: 2 } } }); const one = sentOf('chestsSet', n)[0]
  check('chests: one added → only that one named as set', Object.keys(one?.set || {}).join() === '새 상자' && one.del.length === 0, JSON.stringify([Object.keys(one?.set || {}), one?.del]))
  n = ipcOut.length; await api(web.port, '/api/chests', { body: { action: 'remove', name: '새 상자' } }); const gone = sentOf('chestsSet', n)[0]
  check('… removed → only that one named as taken out', !Object.keys(gone?.set || {}).length && gone.del.join() === '새 상자', JSON.stringify([gone?.set, gone?.del]))
  // the wither supply chest, picked on the bot's tab from the world's chests
  const combat = async () => (await (await api(web.port, '/api/status')).json()).settings.combat
  const enabled0 = (await combat()).enabled
  r = await api(web.port, '/api/settings', { body: { combat: { witherChestAdd: '곡식 창고' } } }); let cs = await combat()
  check('wither: supply chest set from the page, the rest untouched', r.status === 200 && cs.witherChests.join() === '곡식 창고' && cs.enabled === enabled0, JSON.stringify(cs))
  r = await api(web.port, '/api/settings', { body: { combat: { witherChestAdd: '없는 상자' } } }); cs = await combat()
  check('… a chest this world does not have: refused', r.status === 400 && cs.witherChests.join() === '곡식 창고', `${r.status} ${JSON.stringify(cs)}`)
  await api(web.port, '/api/chests', { body: { action: 'rename', name: '곡식 창고', newName: '보급' } }); cs = await combat()
  check('… renamed here: still ours', cs.witherChests.join() === '보급', cs.witherChests.join())
  fromManager({ t: 'chests', worldKey: 'host friend|my world', chests: { 보급2: { x: 3, y: 64, z: 2, put: [], take: {} }, 창고: { x: 1, y: 64, z: 2, put: [], take: {} } } }); cs = await combat()
  check('… renamed by another bot: still ours', cs.witherChests.join() === '보급2', cs.witherChests.join())
  fromManager({ t: 'chests', worldKey: 'host friend|my world', chests: { 창고: { x: 1, y: 64, z: 2, put: [], take: {} } } }); cs = await combat()
  check('… deleted: not swapped for another chest', cs.witherChests.join() === '보급2', cs.witherChests.join())
  for (const n of ['창고', '창고']) await api(web.port, '/api/settings', { body: { combat: { witherChestAdd: n } } }); cs = await combat()
  check('… a second one added, once', cs.witherChests.join() === '보급2,창고', cs.witherChests.join())
  await api(web.port, '/api/settings', { body: { combat: { witherChestDel: '보급2' } } }); r = await api(web.port, '/api/settings', { body: { combat: { witherChestDel: '보급2' } } }); cs = await combat()
  check('… the gone one taken off (once), the other kept', r.status === 400 && cs.witherChests.join() === '창고', JSON.stringify(cs))

  // the other jobs' supply chests: on the chest itself, so the world's bots share them
  const chestsNow = async () => (await (await api(web.port, '/api/status')).json()).chests
  const jobs = async j => Object.entries(await chestsNow()).filter(([, c]) => c.jobs?.[j]).sort((a, b) => a[1].jobs[j] - b[1].jobs[j]).map(([n]) => n).join()
  const all = async () => Promise.all(['road', 'mine', 'tradeFrom', 'tradeTo'].map(jobs))
  const job = (j, name, on = true) => api(web.port, '/api/chests', { body: { action: 'job', job: j, name, on } })
  await api(web.port, '/api/chests', { body: { action: 'save', name: '가 창고', pos: { x: 5, y: 64, z: 5 } } })
  n = ipcOut.length
  for (const j of ['road', 'mine', 'tradeFrom', 'tradeTo']) for (const c of ['창고', '가 창고']) await job(j, c)
  let js = await all()
  check('job chests: set per job, several each, in the order picked', js.join('|') === '창고,가 창고|창고,가 창고|창고,가 창고|창고,가 창고', js.join('|'))
  check('… the manager gets them, for the other bots', sentOf('chestsSet', n).at(-1)?.set['가 창고']?.jobs?.tradeTo === 2, JSON.stringify(sentOf('chestsSet', n).at(-1)?.set))
  const bad = [await job('road', '없는 상자'), await job('nope', '창고'), await job('toString', '창고')]
  check('… an unknown chest or job: refused, nothing changed', bad.every(x => x.status === 400) && (await all()).join('|') === js.join('|'), bad.map(x => x.status).join())
  await api(web.port, '/api/chests', { body: { action: 'rename', name: '가 창고', newName: '새 창고' } }); await api(web.port, '/api/chests', { body: { action: 'save', name: '새 창고', pos: { x: 6, y: 64, z: 5 } } })
  check('… renamed and moved: still theirs', (await jobs('mine')) === '창고,새 창고', await jobs('mine'))
  await job('mine', '창고', false); js = await all()
  check('… taken off one job: the others keep it', js[1] === '새 창고' && js[0] === '창고,새 창고', js.join('|'))
  const here = await chestsNow(); fromManager({ t: 'chests', worldKey: 'host friend|my world', chests: { ...here, 창고: { ...here.창고, jobs: { mine: 1 } } } })
  check('… changed by another bot: this one follows', (await all()).join('|') === '새 창고|창고,새 창고|새 창고|새 창고', (await all()).join('|'))
  // the lists a bot kept for itself before: moved to the world's chests, a name this world hasn't got waits for its own world
  global.__botData.roadChests = ['다른 월드 상자', '창고']; global.__botData.settings.trade = { source: '창고', dest: '창고' }
  n = ipcOut.length; fromManager({ t: 'chests', worldKey: 'host friend|my world', chests: here }); js = await all()
  check("job chests: a bot's old own lists become the world's", js[0] === '창고,새 창고' && js[3] === '창고,새 창고' && global.__botData.roadChests.join() === '다른 월드 상자' && global.__botData.settings.trade.source === '' && global.__botData.settings.trade.dest === '', JSON.stringify([js, global.__botData.roadChests, global.__botData.settings.trade]))

  // shared alerts / chat (the map tab): followed until this bot changes one itself; back to the shared ones on asking
  fromManager({ t: 'common', settings: { alertRadius: 20, chat: 'all' } }); await m.wait(50)
  d = await (await api(web.port, '/api/status')).json()
  check('common settings: followed', d.settings.alertRadius === 20 && d.settings.chat === 'all' && d.commonSettings === true && d.settingsOwn.length === 0, JSON.stringify({ r: d.settings.alertRadius, c: d.settings.chat, own: d.settingsOwn }))
  await api(web.port, '/api/settings', { body: { alertRadius: 12, chat: 'all' } })
  fromManager({ t: 'common', settings: { alertRadius: 30, chat: 'quiet' } }); await m.wait(50)
  d = await (await api(web.port, '/api/status')).json()
  check('… one changed on this bot (the range) stays its own; the untouched one (chat) still follows', d.settings.alertRadius === 12 && d.settings.chat === 'quiet' && d.settingsOwn.join() === 'alertRadius', JSON.stringify({ r: d.settings.alertRadius, c: d.settings.chat, own: d.settingsOwn }))
  await api(web.port, '/api/settings', { body: { useCommon: true } })
  d = await (await api(web.port, '/api/status')).json()
  check('… back to the shared ones', d.settings.alertRadius === 30 && d.settingsOwn.length === 0)
  // how the server wants things done: what this bot finds out goes to the manager; what another found comes in
  n = ipcOut.length
  global.__botData.eatMethod = 'use'; global.__botGlobal.saveData()
  check('learned: a change goes to the manager (for the other bots)', sentOf('learned', n).some(x => x.values?.eatMethod === 'use' && !('digMethod' in x.values)), JSON.stringify(sentOf('learned', n)))
  n = ipcOut.length
  fromManager({ t: 'learned', values: { dropMethod: 'auth', eatMethod: null } }); await m.wait(20)
  check('… one another bot found: taken (and not sent back)', global.__botData.dropMethod === 'auth' && global.__botData.eatMethod === undefined && sentOf('learned', n).length === 0)

  // Discord / terminal lines from the manager
  n = ipcOut.length
  fromManager({ t: 'discordIn', author: 'Friend', content: '!health' }); await m.wait(200)
  check('discordIn: runs the command, answer goes back as a Discord reply', sentOf('discord', n).some(x => x.kind === 'reply'))
  c = m.chats().length
  fromManager({ t: 'discordIn', author: 'Friend', content: '다들 안녕' }); await m.wait(100)
  check('discordIn chat: said in the game', m.chats().slice(c).some(x => /\[디스코드\] Friend: 다들 안녕/.test(x)))
  n = ipcOut.length
  fromManager({ t: 'console', id: 7, line: '!health' }); await m.wait(200)
  check('console: answers come back over IPC', sentOf('console', n).some(x => x.id === 7 && x.text))
  // 모을 몹 알림 under the manager: the list comes from it, hits go to it (it decides what is new), it says them back
  n = ipcOut.length
  m.say('Steve', '!watch 한대 돼지'); await m.wait(300)
  check('!watch in game: the list goes to the manager (shared)', sentOf('mobWatchSet', n).some(x => x.list?.[0]?.name === '한대 돼지' && x.list[0].radius === 32))
  fromManager({ t: 'mobWatch', list: [{ name: '사서 주민', radius: 20 }] })
  n = ipcOut.length; c = m.chats().length
  m.client.emit('add_entity', { runtime_id: 961n, unique_id: -961n, entity_type: 'minecraft:villager_v2', position: { x: 4.5, y: 64, z: 3.5 }, metadata: [{ key: 'variant', value: 5 }, { key: 'mark_variant', value: 1 }] })
  m.client.emit('add_entity', { runtime_id: 962n, unique_id: -962n, entity_type: 'minecraft:villager_v2', position: { x: 5.5, y: 64, z: 3.5 }, metadata: [{ key: 'variant', value: 1 }] }) // a farmer
  const hitsMsg = await m.waitFor(() => sentOf('mobWatchHits', n)[0], 2500)
  check('… a librarian close by: sent to the manager, not said yet', hitsMsg?.hits?.length === 1 && hitsMsg.hits[0].key === '사서 주민|-961' && hitsMsg.hits[0].ko === '사막 사서 주민' && hitsMsg.who === 'Yee 158' && !m.chats().slice(c).some(x => /있습니다/.test(x)), JSON.stringify(hitsMsg))
  await m.wait(1500)
  check('… once per run (not every second)', sentOf('mobWatchHits', n).length === 1)
  fromManager({ t: 'mobWatchSay', lines: ['Yee 158 주변 20블록 이내에 사막 사서 주민이 있습니다'] })
  await m.wait(200)
  check('… the manager says it\'s new → said in the game', m.chats().slice(c).includes('Yee 158 주변 20블록 이내에 사막 사서 주민이 있습니다'), m.chats().slice(c).join(' | '))
  check('… and no Discord line from the bot itself (the manager posts it)', !sentOf('discord', n).some(x => /있습니다/.test(x.text)))
  n = ipcOut.length
  m.client.emit('remove_entity', { entity_id_self: -961n }); await m.wait(200)
  const goneMsg = sentOf('mobWatchGone', n)[0]
  check('… the librarian goes out of sight: sent to the manager (key, why, last spot), no Discord line of its own', goneMsg?.key === '사서 주민|-961' && goneMsg.rec?.why === 'despawn' && goneMsg.rec.x === 4.5 && goneMsg.rec.ko === '사막 사서 주민' && !sentOf('discord', n).some(x => /🔕/.test(x.text)), JSON.stringify(goneMsg))
  n = ipcOut.length
  m.client.emit('remove_entity', { entity_id_self: -962n }); await m.wait(200)
  check('… the farmer (not on the list) gone: nothing', !sentOf('mobWatchGone', n).length)

  // the bot dies: Discord hears why, where, and what it was doing (the chat death message adds the killer)
  n = ipcOut.length; c = m.chats().length
  m.client.emit('death_info', { cause: 'death.attack.mob', messages: ['Yee 158'] })
  m.client.emit('text', { type: 'translation', needs_translation: true, source_name: '', message: '§c%death.attack.mob', parameters: ['Yee 158', '%entity.zombie.name'] })
  await m.wait(1800)
  const dead = sentOf('discord', n).find(x => x.kind === 'alert' && x.text.includes('💀'))
  check('death: Discord gets the cause (with the killer) and where', dead && /Yee 158 죽었어요: 좀비에게 당했어요/.test(dead.text) && /위치/.test(dead.text), JSON.stringify(dead))
  check('death: the report is Discord only (not said in game chat)', !m.chats().slice(c).some(x => x.includes('💀')))

  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
