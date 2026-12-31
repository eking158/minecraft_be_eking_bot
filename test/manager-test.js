// manager.js: several bots behind one web page and one Discord channel (fake bots: test/fake-bot.js,
// fake Discord like discord-test.js).  Run: node test/manager-test.js
const http = require('http'); const fs = require('fs'); const os = require('os'); const path = require('path')
const { WebSocketServer } = require('ws')
const { tester } = require('./mock')

// ---- fake Discord ----
const sent = []; const sentBodies = []
http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c })
  req.on('end', () => {
    if (req.method === 'POST' && /\/channels\/123456789012345678\/messages$/.test(req.url)) { sent.push(JSON.parse(body).content); sentBodies.push(JSON.parse(body)) }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}')
  })
}).listen(18297)
const wss = new WebSocketServer({ port: 18298 })
let sock = null; let seq = 2
wss.on('connection', ws => {
  sock = ws
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }))
  ws.on('message', raw => { if (JSON.parse(raw).op === 2) ws.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { user: { id: '999', username: 'YeeBot' }, session_id: 'x' } })) })
})
const fromDiscord = content => sock.send(JSON.stringify({ op: 0, s: seq++, t: 'MESSAGE_CREATE', d: { channel_id: '123456789012345678', content, author: { id: '42', username: 'Friend', global_name: 'Friend' } } }))
const posted = since => sent.slice(since).join('\n')

// ---- a previous single-bot install to migrate from ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mgr-'))
const legacy = path.join(tmp, 'legacy'); fs.mkdirSync(path.join(legacy, 'auth-cache'), { recursive: true })
fs.writeFileSync(path.join(legacy, 'auth-cache', 'abc123_live-cache.json'), '{"token":"x"}')
fs.writeFileSync(path.join(legacy, 'data.json'), JSON.stringify({ bookmarks: { 옛집: { x: 9, y: 9, z: 9 } }, discord: { enabled: true, token: 'a.b.c', channelId: '123456789012345678', alerts: true, chat: true, commands: true } }))
const BOTS = path.join(tmp, 'bots')
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ commandPrefix: '!', followDistance: 3, greet: true }))
fs.mkdirSync(path.join(BOTS, 'bot1'), { recursive: true })
fs.writeFileSync(path.join(BOTS, 'bot1', 'fake.json'), JSON.stringify({ world: 'W1', seed: { 옛집: { x: 9, y: 9, z: 9 } } }))
Object.assign(process.env, {
  DISCORD_GATEWAY: 'ws://127.0.0.1:18298', DISCORD_API: 'http://127.0.0.1:18297', MANAGER_TEST: '1',
  MANAGER_FILE: path.join(tmp, 'manager.json'), MANAGER_BOTS_DIR: BOTS, MANAGER_LEGACY_DIR: legacy,
  MANAGER_CONFIG_FILE: path.join(tmp, 'config.json'),
  MANAGER_BOT_SCRIPT: path.join(__dirname, 'fake-bot.js'), MANAGER_WEB_PORT: '18093', MANAGER_MAP_DIR: path.join(tmp, 'worldmaps')
})
const origLog = console.log
const { check: check0, done } = tester(origLog)
console.log = (...a) => { if (process.env.VERBOSE) origLog(...a) } // the manager's log lines
require('../manager.js')
const check = check0
const M = global.__manager
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (pred, ms = 4000) => { for (let i = 0; i < ms / 50; i++) { const v = await pred(); if (v) return v; await wait(50) } return null }
const URL0 = 'http://127.0.0.1:18093'
const req = (p, { body, cookie, headers = {}, redirect = 'manual' } = {}) => fetch(URL0 + p, {
  method: body ? 'POST' : 'GET', redirect,
  headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined
})
const received = async (alias, t) => { const r = await req(`/b/${encodeURIComponent(alias)}/api/received`); return r.ok ? (await r.json()).filter(x => !t || x.t === t) : [] }
const term = line => { const out = []; M.terminalLine(line, x => out.push(x)); return out.join(' | ') }

;(async () => {
  // migration
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'manager.json'), 'utf8'))
  check('migrate: one bot "bot1" made from the old install', saved.bots.length === 1 && saved.bots[0].alias === 'bot1')
  check('migrate: data.json copied, login moved', fs.existsSync(path.join(BOTS, 'bot1', 'data.json')) && fs.existsSync(path.join(legacy, 'data.json')) &&
    fs.existsSync(path.join(BOTS, 'bot1', 'auth-cache', 'abc123_live-cache.json')) && !fs.existsSync(path.join(legacy, 'auth-cache')))
  check('migrate: Discord settings go to the manager', saved.discord.channelId === '123456789012345678')
  await waitFor(() => M.bots.get('bot1').ready() && sock)
  await wait(300)

  // web: one address
  let r = await req('/')
  check('web: / goes to the first bot', r.status === 302 && r.headers.get('location') === '/b/bot1/')
  r = await req('/b/bot1')
  check('web: /b/bot1 → /b/bot1/', r.status === 301 && r.headers.get('location') === '/b/bot1/')
  r = await req('/b/bot1/')
  check('web: the bot\'s page', r.status === 200 && (await r.text()).includes('id="botbar"'))
  let d = await (await req('/b/bot1/api/status')).json()
  check('web: status forwarded, web + Discord state from the manager', d.alias === 'bot1' && d.web.managed === true && d.web.fromBot === undefined && d.discord.state, JSON.stringify(d.web))
  const port1 = M.bots.get('bot1').port
  r = await fetch(`http://127.0.0.1:${port1}/api/status`)
  check('web: the bot\'s own port refuses anyone but the manager', r.status === 403)
  d = await (await req('/b/bot1/api/echo', { body: { hello: 1 } })).json()
  check('web: POST bodies are forwarded', d.method === 'POST' && JSON.parse(d.body).hello === 1)
  check('web: unknown bot', (await req('/b/nobody/api/status')).status === 404)

  // places: bot1 seeded the world with its old places
  check('places: the old single-bot places became the world\'s', M.mgr.places['host|w1']?.옛집?.x === 9, JSON.stringify(M.mgr.places))

  // add bots
  for (const [name, err] of [['follow', '명령어와 겹쳐서'], ['a b', '1~16글자'], ['bot1', '이미 있어요']]) {
    r = await req('/api/bots', { body: { action: 'add', alias: name } })
    check(`add: '${name}' refused`, r.status === 400 && (await r.json()).error.includes(err))
  }
  fs.mkdirSync(path.join(BOTS, '봇2'), { recursive: true })
  fs.writeFileSync(path.join(BOTS, '봇2', 'fake.json'), JSON.stringify({ world: 'W1' }))
  r = await req('/api/bots', { body: { action: 'add', alias: '봇2' } })
  check('add: 봇2 made and started', r.status === 200 && await waitFor(() => M.bots.get('봇2')?.ready()))
  await wait(300)
  d = await (await req('/b/%EB%B4%872/api/status')).json()
  check('web: Korean bot names in the address', d.alias === '봇2')
  d = await (await req('/api/bots')).json()
  check('bots list: both, with gamertags and state', d.bots.length === 2 && d.bots[1].gamertag === 'GT-봇2' && d.bots[1].connected === true, JSON.stringify(d.bots))
  { // the map: every bot's chunks into one file per world; what's round the OTHER bots in view, each mob once
    term('!bot1 sendmap 0 0'); term('!봇2 sendmap 40 0'); await wait(400)
    const meta = await (await req('/b/bot1/api/worldmap/meta')).json()
    check('world map: both bots\' chunks in one world map', meta.worlds.length === 1 && meta.worlds[0].chunks === 2 && meta.bots.length === 2, JSON.stringify(meta).slice(0, 300))
    const live = await (await req(`/b/bot1/api/worldmap/live?world=${encodeURIComponent(meta.current)}&dim=overworld&x0=-50&z0=-50&x1=100&z1=50`)).json()
    check('world map live (asked from bot1\'s page): only 봇2 round there, with its arrow', live.bots.length === 1 && live.bots[0].name === '봇2' && live.bots[0].yaw === 90, JSON.stringify(live.bots))
    check('… its mobs, the cow both see once, its player', live.mobs.some(x => x.type === 'zombie') && live.mobs.filter(x => x.type === 'cow').length === 1 && live.players[0].name === 'Steve', JSON.stringify(live.mobs))
    // the map tab: one page for all the bots, every bot's numbers, what's round those in view
    const pg = await req('/map/')
    check('map tab: /map/ is the page', pg.status === 200 && (await pg.text()).includes('id="map"'))
    const all = await (await req(`/map/api/worldmap/all?world=${encodeURIComponent(meta.current)}&dim=overworld&x0=-50&z0=-50&x1=100&z1=50`)).json()
    check('map tab: every bot with health / hunger / air as numbers', all.bots.length === 2 && all.bots.every(b => b.health === 17 && b.hunger === 19 && b.air === 10 && b.online), JSON.stringify(all.bots).slice(0, 300))
    check('map tab: each bot\'s way and where it\'s going', all.bots.every(b => b.path.length === 2 && b.goto && b.goto.x === b.x + 3))
    check('… the mobs round them (the cow both see: once)', all.mobs.filter(x => x.type === 'cow').length === 1 && all.mobs.filter(x => x.type === 'zombie').length === 2, JSON.stringify(all.mobs))
    check('map tab: 몹 한도 세기 — each mob once (the villager both see: once, outside the cap), one bot seeing it never despawn wins', all.spawn && all.spawn.total === 3 && all.spawn.gone === 2 && all.spawn.kept === 1 && all.spawn.outside === 1 && all.spawn.bots === 2 && all.spawn.cap === 200, JSON.stringify(all.spawn))
    check('… and the cow on the map: never despawns (whichever bot answered first)', all.mobs.find(x => x.type === 'cow')?.keep === true)
    const small = await (await req(`/map/api/worldmap/all?r=16&world=${encodeURIComponent(meta.current)}&dim=overworld&x0=-50&z0=-50&x1=100&z1=50`)).json()
    check('map tab: a smaller radius (16): the cow 5 blocks from bot1 still, nothing further', small.r === 16 && small.mobs.some(x => x.type === 'cow') && small.mobs.every(x => Math.abs(x.x) <= 16 || Math.abs(x.x - 40) <= 16))
    { // the map's 3D side, its fast half: every bot's answer merged into one
      const ask = () => req(`/map/api/entities3d?world=${encodeURIComponent(meta.current)}&dim=overworld&r=24`, { headers: { 'accept-encoding': 'gzip' } })
      const res = await ask(); const e = await res.json()
      check('3D: both bots with their health, packed', e.bots.map(b => b.name).join() === 'bot1,봇2' && e.bots.every(b => b.me.health === 17) && res.headers.get('content-encoding') === 'gzip', JSON.stringify(e.bots))
      check('… overlapping: the wither both see once (with its health), each own zombie, one item and lead', e.mobs.filter(x => x.type === 'wither').length === 1 && e.mobs[0].hp === 300 && e.mobs.length === 3 && e.items.length === 1 && e.leads.length === 1, JSON.stringify(e.mobs))
      check('… a player once, our own bot not among the players', e.players.map(p => p.name).join() === 'Steve', JSON.stringify(e.players))
      term('!봇2 away3d'); await wait(200)
      const after = await (await ask()).json()
      check('… a bot that left: gone from the answer, with what only it saw', after.bots.map(b => b.name).join() === 'bot1' && after.mobs.length === 2, JSON.stringify(after))
      term('!봇2 away3d off'); await wait(200)
      const nether = await (await req(`/map/api/entities3d?world=${encodeURIComponent(meta.current)}&dim=nether`)).json()
      check('… another dimension: no bots', nether.bots.length === 0)
      check('… each dimension\'s work areas, of a bot that is elsewhere now too', e.areas.length === 1 && e.areas[0].dim === 'overworld' && nether.areas.length === 1 && nether.areas[0].dim === 'nether', JSON.stringify([e.areas, nether.areas]))
    }
    const mmeta = await (await req('/map/api/worldmap/meta')).json()
    check('map tab: the world map (meta) without any bot\'s address', mmeta.worlds.length === 1)
    check('map tab: a bot-only request: refused', (await req('/map/api/status')).status === 404)
    // places and chests per world, changed through a bot in that world; "move" unstays first
    let rr = await req('/map/api/places', { body: { world: meta.current, bot: '봇2', action: 'save', name: '광장', pos: { x: 10, y: 64, z: 20 } } })
    check('map tab: save a place → done by the chosen bot (봇2)', rr.status === 200 && /봇2/.test((await rr.json()).message))
    const lists = await waitFor(async () => { const L = await (await req(`/map/api/worldmap/lists?world=${encodeURIComponent(meta.current)}`)).json(); return L.places.광장 ? L : null })
    check('… the world\'s list has it (kept by the manager), with the bots in that world', lists && lists.places.광장.x === 10 && lists.bots.includes('bot1') && lists.bots.includes('봇2'))
    rr = await req('/map/api/places', { body: { world: meta.current, bot: 'bot1', action: 'go', name: '광장' } })
    const moved = await rr.json()
    check('map tab: move bot1 there → it stopped staying first, then went', rr.status === 200 && /자리 지키기를 껐어요/.test(moved.message) && /출발/.test(moved.message), moved.message)
    const order = (await received('bot1', 'consoleApi')).map(x => x.line)
    check('… (!unstay sent to bot1 before the move)', order.includes('!unstay'))
    rr = await req('/map/api/fields', { body: { world: meta.current, bot: '봇2', action: 'save', name: '밭', a: { x: 1, y: 64, z: 1 }, b: { x: 5, y: 64, z: 5 } } })
    const fr = await rr.json(); check('map tab: save a farm field → sent to the chosen bot (봇2)', rr.status === 200 && /field by 봇2/.test(fr.message), JSON.stringify(fr))
    // a click on the map → "move here": !goto x z (x y z with a height), the bot's dimension only
    rr = await req('/map/api/goto', { body: { world: meta.current, bot: '봇2', dim: 'overworld', x: 12.7, z: -30.2 } })
    const went = await rr.json()
    check('map tab: click → move 봇2 there: !goto x z sent to it', rr.status === 200 && /봇2/.test(went.message) && (await received('봇2', 'consoleApi')).some(x => x.line === '!goto 12 -31'), JSON.stringify(went))
    rr = await req('/map/api/goto', { body: { world: meta.current, bot: '봇2', dim: 'overworld', x: 5, y: 70, z: 6 } })
    check('… with a height typed: !goto x y z', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!goto 5 70 6'))
    // gather ancient debris from the clicked spot: !mine with what was typed in the form
    rr = await req('/map/api/mine', { body: { world: meta.current, bot: '봇2', want: '10', len: '100', side: 'right', dir: 'south', x: 40, y: '14', z: -8 } })
    check('map tab: click → gather debris from there: !mine sent to 봇2', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!mine debris 10 100 right south 40 -8 높이 14'))
    rr = await req('/map/api/mine', { body: { world: meta.current, bot: '봇2', ore: 'diamond', want: 10, len: 100, side: 'left', dir: 'east', x: 40, y: -53, z: -8 } })
    check('map tab: click in the overworld → diamonds', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!mine diamond 10 100 left east 40 -8 높이 -53'))
    rr = await req('/map/api/mine', { body: { world: meta.current, bot: '봇2', want: 10, len: 100, side: 'left; !stop', dir: 'south', x: 40, y: 14, z: -8 } })
    check('… something odd in it: refused', rr.status === 400)
    rr = await req('/map/api/dig', { body: { world: meta.current, bot: '봇2', dim: 'overworld', mode: 'keep', x1: 4, y1: '67', z1: 4, x2: 12, y2: -5, z2: 9 } })
    check('map tab: two clicks → dig everything between: !dig sent to 봇2', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!dig 4 67 4 12 -5 9 keep overworld'))
    rr = await req('/map/api/dig', { body: { world: meta.current, bot: '봇2', dim: 'overworld', mode: 'keep; !stop', x1: 4, y1: 67, z1: 4, x2: 12, y2: -5, z2: 9 } })
    check('… something odd in that: refused', rr.status === 400)
    const boxOf = o => ({ body: { world: meta.current, bot: '봇2', dim: 'overworld', mode: 'drop', x1: 4, y1: 67, z1: 4, x2: 12, y2: 60, z2: 9, ...o } })
    rr = await req('/map/api/fill', boxOf({ what: 'fill', block: 'oak_planks' }))
    check('… or fill it with a block: !fill sent', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!fill 4 67 4 12 60 9 oak_planks drop overworld'))
    rr = await req('/map/api/fill', boxOf({ what: 'replace', from: 'dirt', block: 'stone' }))
    check('… or one block for another: !replace sent', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!replace 4 67 4 12 60 9 dirt stone drop overworld'))
    rr = await req('/map/api/fill', boxOf({ what: 'chop' }))
    check('… or its logs cut: !chop sent', rr.status === 200 && (await received('봇2', 'consoleApi')).some(x => x.line === '!chop 4 67 4 12 60 9 overworld'))
    rr = await req('/map/api/fill', boxOf({ what: 'fill', block: 'stone; !stop' }))
    const noBlock = await req('/map/api/fill', boxOf({ what: 'replace', block: 'stone' }))
    check('… an odd block, or none: refused', rr.status === 400 && noBlock.status === 400)
    rr = await req('/map/api/goto', { body: { world: meta.current, bot: '봇2', dim: 'nether', x: 5, z: 6 } })
    check('… a spot in another dimension than the bot: refused', rr.status === 409)
    rr = await req('/map/api/goto', { body: { world: meta.current, bot: '봇2', x: 'a', z: 6 } })
    check('… not a coordinate: refused', rr.status === 400)
    // the map tab's shared settings: alerts / chat to every bot, the shared config.json, what the bots learned
    const cm = await (await req('/map/api/common')).json()
    check('shared settings: shown (config values, Discord without its token)', cm.config?.followDistance === 3 && cm.discord && !('token' in cm.discord) && cm.discord.hasToken === true, JSON.stringify(cm).slice(0, 300))
    rr = await req('/map/api/common', { body: { settings: { alertRadius: 20, chat: 'all', alertMobs: ['zombie'] } } })
    check('… alerts / chat for all: every bot told', rr.status === 200 && (await waitFor(async () => (await received('봇2', 'common')).some(x => x.settings?.alertRadius === 20 && x.settings.chat === 'all'))))
    rr = await req('/map/api/common', { body: { config: { followDistance: 5, greet: false } } })
    const cfgNow = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'))
    check('… the shared config.json: written (other keys kept), the bots told to read it again', rr.status === 200 && cfgNow.followDistance === 5 && cfgNow.greet === false && cfgNow.commandPrefix === '!' && (await waitFor(async () => (await received('봇2', 'config')).length)))
    check('… a value out of range: refused', (await req('/map/api/common', { body: { config: { followDistance: 99 } } })).status === 400)
    check('… a short web password: refused', (await req('/map/api/common', { body: { webpass: 'short' } })).status === 400)
    const [b1, b2] = M.botList()
    M.onBotMessage(b1, { t: 'learned', values: { digMethod: 'stop', eatMethod: null } })
    check('learned: one bot finds out how the server digs → kept, sent to the others', M.mgr.common.learned.digMethod === 'stop' && (await waitFor(async () => (await received(b2.alias, 'learned')).some(x => x.values?.digMethod === 'stop'))))
    M.onBotMessage(b2, { t: 'learned', first: true, values: { digMethod: 'old', dropMethod: 'auth' } })
    check('… a bot starting with its own: what we knew wins, what we didn\'t is added', M.mgr.common.learned.digMethod === 'stop' && M.mgr.common.learned.dropMethod === 'auth')
    // 지옥 도로 블록: one list for all bots (the maps' yellow road); from a bot's !roadblocks or the map tab
    check('road blocks: every bot gets the list when it starts', (await received(b2.alias, 'roadBlocks')).some(x => x.list?.join() === 'cobblestone,cobbled_deepslate,deepslate'))
    M.onBotMessage(b1, { t: 'roadBlocksSet', list: ['cobblestone', 'blackstone'] })
    check('… a bot\'s !roadblocks → saved, sent to every bot', M.mgr.roadBlocks.join() === 'cobblestone,blackstone' && (await waitFor(async () => (await received(b2.alias, 'roadBlocks')).some(x => x.list?.join() === 'cobblestone,blackstone'))))
    const metaR0 = await (await req('/map/api/worldmap/meta')).json()
    rr = await req('/map/api/common', { body: { roadBlocks: { list: ['석재 벽돌', 'Polished Blackstone'] } } })
    check('… from the map tab: Korean / English names → ids', rr.status === 200 && M.mgr.roadBlocks.join() === 'stone_bricks,polished_blackstone', M.mgr.roadBlocks.join())
    check('… a name that can\'t be a block: refused', (await req('/map/api/common', { body: { roadBlocks: { list: ['돌!!'] } } })).status === 400)
    const metaR1 = await (await req('/map/api/worldmap/meta')).json()
    check('… the maps get a new epoch (the page draws every tile again)', metaR0.worlds.some(w => w.chunks) ? metaR0.worlds.find(w => w.chunks).epoch !== metaR1.worlds.find(w => w.key === metaR0.worlds.find(x => x.chunks).key).epoch : true)
    const cmR = await (await req('/map/api/common')).json()
    check('… the card gets the list and the presets', cmR.roadBlocks?.list?.length === 2 && cmR.roadBlocks.presets.some(p => p[0] === 'cobbled_deepslate' && p[1] === '심층암 조약돌'))
    await req('/map/api/common', { body: { roadBlocks: { list: ['cobblestone', 'cobbled_deepslate', 'deepslate'] } } })
    // 모을 몹 알림: one list for all bots; a mob is told once per world, whichever bot sees it; Discord pings @everyone
    M.onBotMessage(b1, { t: 'mobWatchSet', list: [{ name: '샴 고양이', radius: 48 }] })
    check('mob watch: a bot\'s !watch → saved, sent to every bot', M.mgr.mobWatch.list[0]?.radius === 48 && (await waitFor(async () => (await received(b2.alias, 'mobWatch')).some(x => x.list?.[0]?.name === '샴 고양이'))))
    rr = await req('/map/api/common', { body: { mobWatch: { list: [{ name: '샴 고양이', radius: 40 }, { name: '한대 돼지' }] } } })
    check('… from the map tab: saved (radius 32 when not given)', rr.status === 200 && M.mgr.mobWatch.list.map(x => x.name + x.radius).join() === '샴 고양이40,한대 돼지32')
    check('… a radius out of range: refused', (await req('/map/api/common', { body: { mobWatch: { list: [{ name: '늑대', radius: 999 }] } } })).status === 400)
    const cmW = await (await req('/map/api/common')).json()
    check('… the card gets the list', cmW.mobWatch?.list?.length === 2 && cmW.mobWatch.radiusMax === 128)
    let nW = sent.length
    const hit = { key: '샴 고양이|-55', ko: '샴 고양이', radius: 40, pos: { x: -12.4, y: 64, z: 30.9 }, d: 9 }
    M.onBotMessage(b1, { t: 'mobWatchHits', worldKey: 'host|w1', who: 'GT-bot1', hits: [hit, { ...hit, key: '샴 고양이|-56', d: 20 }] })
    await waitFor(() => sent.length > nW)
    check('… hits: one Discord message with @everyone allowed, two of them counted', sent.at(-1) === '@everyone 🔔 GT\\-bot1 주변 40블록 이내에 샴 고양이 2마리가 있습니다' && sentBodies.at(-1).allowed_mentions?.parse?.includes('everyone'), sent.at(-1))
    check('… and the bot says it in the game', await waitFor(async () => (await received(b1.alias, 'mobWatchSay')).some(x => /2마리가 있습니다/.test(x.lines?.[0]))))
    nW = sent.length
    M.onBotMessage(b2, { t: 'mobWatchHits', worldKey: 'host|w1', who: 'GT-봇2', hits: [hit] })
    await wait(1200)
    check('… the same mob seen by another bot: not told again', sent.length === nW && !(await received(b2.alias, 'mobWatchSay')).length)
    // the told mob goes out of sight: only the bot that told reports it; Discord without coordinates; the map's mark
    nW = sent.length
    const goneRec = { u: '-55', ko: '샴 고양이', x: -12.4, y: 64, z: 30.9, dim: 'overworld', worldKey: 'host|w1', at: Date.now(), why: 'despawn', d: 12.3, who: 'GT-봇2' }
    M.onBotMessage(b2, { t: 'mobWatchGone', key: '샴 고양이|-55', rec: goneRec, mins: 3 })
    await wait(600)
    check('gone: from a bot that didn\'t tell → nothing', sent.length === nW)
    M.onBotMessage(b1, { t: 'mobWatchGone', key: '샴 고양이|-55', rec: { ...goneRec, who: 'GT-bot1' }, mins: 3 })
    await waitFor(() => sent.length > nW)
    check('… from the bot that told: Discord (no @everyone, no coordinates)', /^🔕 모을 몹: 샴 고양이가 GT\\-bot1 12블록 앞에서 사라졌어요 \\\(죽지 않았는데 없어짐: 서버가 없앤 것 같아요\\\) \\\(알린 지 3분\\\)/.test(sent.at(-1)) && !/30\.9|-12\.4/.test(sent.at(-1)) && !sentBodies.at(-1).allowed_mentions?.parse?.length, sent.at(-1))
    const allG = await (await req('/map/api/worldmap/all?world=host%7Cw1&dim=overworld&x0=-50&z0=-50&x1=50&z1=50')).json()
    check('… the map tab gets its last spot (this dimension only)', allG.watchGone?.length === 1 && allG.watchGone[0].x === -12.4 && allG.watchGone[0].why === 'despawn')
    const allN = await (await req('/map/api/worldmap/all?world=host%7Cw1&dim=nether&x0=-50&z0=-50&x1=50&z1=50')).json()
    check('… not on the nether map', !allN.watchGone?.length)
    nW = sent.length
    M.onBotMessage(b1, { t: 'mobWatchGone', key: '샴 고양이|-55', rec: goneRec, mins: 3 })
    await wait(600)
    check('… told once', sent.length === nW)
    check('… remembered in manager.json (across restarts)', !!JSON.parse(fs.readFileSync(path.join(tmp, 'manager.json'), 'utf8')).mobWatch.seen['host|w1']['샴 고양이|-55'])
    M.onBotMessage(b1, { t: 'mobWatchSet', list: M.mgr.mobWatch.list, reset: true })
    check('… !watch again: forgotten, the bots told', !Object.keys(M.mgr.mobWatch.seen).length && (await waitFor(async () => (await received(b2.alias, 'mobWatch')).some(x => x.reset))))
    nW = sent.length
    fromDiscord('!watch')
    await wait(800)
    check('… !watch from Discord goes to one bot only', (await received(b1.alias, 'discordIn')).filter(x => x.content === '!watch').length + (await received(b2.alias, 'discordIn')).filter(x => x.content === '!watch').length === 1)
    // the chest editor's item list on the map tab: from the bot chosen (its own items marked)
    const its = await (await req('/map/api/items?bot=' + encodeURIComponent('봇2'))).json()
    check('map tab: the item list for the chest editor, from the bot chosen', its.items?.[0]?.id === 'dirt' && its.items[0].held === true, JSON.stringify(its))
    rr = await req('/map/api/places', { body: { world: 'nowhere|x', action: 'save', name: 'a', pos: { x: 1, y: 1, z: 1 } } })
    check('map tab: a world none of our bots is in: refused, says why', rr.status === 409)
    const far = await (await req(`/b/bot1/api/worldmap/live?world=${encodeURIComponent(meta.current)}&dim=overworld&x0=900&z0=900&x1=1000&z1=1000`)).json()
    check('… a view far from 봇2: nothing asked of it shown', far.bots.length === 0 && far.mobs.length === 0)
  }
  const sib = (await received('bot1', 'siblings')).at(-1)
  check('siblings: bot1 knows 봇2 and its gamertag', sib?.list.some(s => s.alias === '봇2' && s.gamertag === 'GT-봇2'), JSON.stringify(sib))
  const pl = (await received('봇2', 'places')).at(-1)
  check('places: 봇2 joining the same world gets its places', pl?.places?.옛집?.x === 9, JSON.stringify(pl))

  // Discord commands: who gets them
  let n = sent.length
  fromDiscord('!봇2 ping')
  await waitFor(() => posted(n).includes('pong'))
  await wait(1500) // the link batches lines
  check('discord: !봇2 ping → only 봇2, answer tagged', posted(n).includes('[봇2] pong from 봇2') && !posted(n).includes('from bot1'), posted(n))
  n = sent.length
  fromDiscord('!ping')
  await waitFor(() => posted(n).includes('from bot1') && posted(n).includes('from 봇2')); await wait(300)
  check('discord: !ping (no name) → every bot', posted(n).includes('[bot1] pong from bot1') && posted(n).includes('[봇2] pong from 봇2'), posted(n))
  n = sent.length
  fromDiscord('!all ping'); await waitFor(() => posted(n).includes('from 봇2') && posted(n).includes('from bot1'))
  check('discord: !all ping → every bot', posted(n).includes('from bot1') && posted(n).includes('from 봇2'))
  n = sent.length
  fromDiscord('!help'); await waitFor(() => posted(n).includes('help from')); await wait(1500)
  check('discord: !help (no name) → one bot only', posted(n).includes('help from bot1') && !posted(n).includes('help from 봇2'), posted(n))
  n = sent.length
  fromDiscord('!all help'); await waitFor(() => posted(n).includes('help from bot1') && posted(n).includes('help from 봇2'))
  check('discord: !all help → every bot', posted(n).includes('help from bot1') && posted(n).includes('help from 봇2'), posted(n))
  n = sent.length
  fromDiscord('!봇2 help'); await waitFor(() => posted(n).includes('help from 봇2')); await wait(300)
  check('discord: !봇2 help → 봇2', posted(n).includes('help from 봇2') && !posted(n).includes('help from bot1'), posted(n))
  const before = (await received('bot1', 'discordIn')).length
  n = sent.length
  fromDiscord('!GT-봇2 ping'); await waitFor(() => posted(n).includes('from 봇2')); await wait(200)
  check('discord: by gamertag → that bot only', (await received('bot1', 'discordIn')).length === before)
  n = sent.length
  fromDiscord('!bots'); await waitFor(() => posted(n).includes('GT-봇2'))
  check('discord: !bots lists the bots', /bot1/.test(posted(n)) && /봇2 \(GT-봇2\)/.test(posted(n).replace(/\\/g, '')), posted(n))

  // same world: chat relayed once, Discord chat said once
  n = sent.length
  fromDiscord('!all emitchat **Steve**: hi'); await wait(1500)
  const relayed = posted(n).split('\n').filter(l => l.includes('**Steve**: hi'))
  check('chat: two bots in one world → relayed once, no bot tag', relayed.length === 1 && !/\[봇2\]|\[bot1\]/.test(relayed[0]), posted(n))
  const in1 = (await received('bot1', 'discordIn')).length; const in2 = (await received('봇2', 'discordIn')).length
  fromDiscord('다들 안녕'); await wait(400)
  check('chat: Discord → game through one bot per world', (await received('bot1', 'discordIn')).length === in1 + 1 && (await received('봇2', 'discordIn')).length === in2)

  // places shared in the world
  fromDiscord('!봇2 setplace 창고')
  check('places: saved by 봇2 → bot1 gets it', await waitFor(async () => (await received('bot1', 'places')).at(-1)?.places?.창고))
  check('places: kept per world by the manager', M.mgr.places['host|w1'].창고 && JSON.parse(fs.readFileSync(path.join(tmp, 'manager.json'), 'utf8')).places['host|w1'].창고)
  fromDiscord('!봇2 setplace 지옥문 nether portal')
  const pd = await waitFor(async () => (await received('bot1', 'places')).at(-1)?.places?.지옥문)
  check('places: the dimension and the portal mark go along (not dropped by the manager)', pd?.dim === 'nether' && pd?.portal === true && M.mgr.places['host|w1'].지옥문?.dim === 'nether', JSON.stringify(pd))

  // two bots each add a chest at the same moment, neither knowing of the other's yet: both kept, both bots get both
  fromDiscord('!봇2 addchest 철 1'); fromDiscord('!bot1 addchest 금 2')
  const both = L => L?.철?.x === 1 && L?.금?.x === 2
  check('chests: added by two bots at once → both kept', await waitFor(() => both(M.mgr.chests['host|w1'])), JSON.stringify(M.mgr.chests['host|w1']))
  check('… and both bots have both', await waitFor(async () => both((await received('bot1', 'chests')).at(-1)?.chests) && both((await received('봇2', 'chests')).at(-1)?.chests)))
  fromDiscord('!봇2 delchest 철'); check('… one taken out: only that one', await waitFor(() => !M.mgr.chests['host|w1'].철 && M.mgr.chests['host|w1'].금))

  // farm fields: the same
  fromDiscord('!봇2 addfield 윗밭 1 nether'); fromDiscord('!bot1 addfield 앞밭 2 moon')
  const bothF = L => JSON.stringify(L?.윗밭) === '{"x1":1,"y1":64,"z1":0,"x2":9,"y2":64,"z2":9,"dim":"nether"}' && JSON.stringify(L?.앞밭) === '{"x1":2,"y1":64,"z1":0,"x2":9,"y2":64,"z2":9}'
  check('farm fields: added by two bots → both bots have both, anything unknown dropped', await waitFor(async () => bothF((await received('bot1', 'fields')).at(-1)?.fields) && bothF((await received('봇2', 'fields')).at(-1)?.fields)), JSON.stringify(M.mgr.fields))

  fromDiscord('!bot1 addchest 은 3 wither')
  check("chests: a job's supply chest reaches the other bot too, anything unknown dropped", await waitFor(async () => JSON.stringify((await received('봇2', 'chests')).at(-1)?.chests?.은?.jobs) === '{"wither":1}'), JSON.stringify(M.mgr.chests['host|w1'].은))

  fromDiscord('!bot1 addchest 곡 4 farmTo')
  check('chests: a farm chest too', await waitFor(async () => (await received('봇2', 'chests')).at(-1)?.chests?.곡?.jobs?.farmTo === 1), JSON.stringify(M.mgr.chests['host|w1'].곡))

  // terminal
  const b1before = (await received('bot1', 'console')).length // (the map's sendmap above went to it)
  term('!봇2 ping')
  check('terminal: !봇2 ping → 봇2 only', await waitFor(async () => (await received('봇2', 'console')).some(x => x.line === '!ping')) && (await received('bot1', 'console')).length === b1before)
  term('@bot1 /time set day')
  check('terminal: @bot1 line → that bot\'s terminal as is', await waitFor(async () => (await received('bot1', 'console')).some(x => x.line === '/time set day')))
  check('terminal: !bots lists', /봇2/.test(term('!bots')))
  const c1 = (await received('bot1', 'console')).length; const c2 = (await received('봇2', 'console')).length
  term('!help')
  check('terminal: !help (no name) → one bot only', await waitFor(async () => (await received('bot1', 'console')).length === c1 + 1) && (await received('봇2', 'console')).length === c2)

  // a bot crashes: started again, the other keeps running
  fromDiscord('!봇2 crash')
  await waitFor(() => !M.bots.get('봇2').ready(), 2000)
  check('crash: 봇2 down, bot1 still up', M.bots.get('bot1').ready())
  check('crash: 봇2 comes back', await waitFor(() => M.bots.get('봇2').ready(), 8000))

  // rename
  fs.mkdirSync(path.join(BOTS, 'old'), { recursive: true })
  for (const [to, err] of [['follow', '명령어와 겹쳐서'], ['BOT1', '이미 있어요'], ['old', '폴더가 이미 있어요'], ['봇2', '이미']]) {
    r = await req('/api/bots', { body: { action: 'rename', alias: '봇2', to } })
    check(`rename: to '${to}' refused`, r.status === 400 && (await r.json()).error.includes(err))
  }
  check('rename: unknown bot refused', (await req('/api/bots', { body: { action: 'rename', alias: 'nobody', to: 'x1' } })).status === 400)
  r = await req('/api/bots', { body: { action: 'rename', alias: '봇2', to: '봇3' } })
  check('rename (web): 봇2 → 봇3 accepted', r.status === 200 && (await r.json()).bots.some(b => b.alias === '봇3'))
  const upAs = async (alias, url) => waitFor(async () => { const x = await req(url); return x.ok && (await x.json()).alias === alias })
  check('rename: folder moved with its files, bot back up under the new name', await upAs('봇3', '/b/%EB%B4%873/api/status') &&
    fs.existsSync(path.join(BOTS, '봇3', 'fake.json')) && !fs.existsSync(path.join(BOTS, '봇2')))
  d = await (await req('/b/%EB%B4%873/api/status')).json()
  check('rename: the new address works, the bot knows its new name', d.alias === '봇3')
  check('rename: the old address is gone', (await req('/b/%EB%B4%872/api/status')).status === 404)
  check('rename: saved in manager.json, bot1 untouched', JSON.parse(fs.readFileSync(path.join(tmp, 'manager.json'), 'utf8')).bots.map(b => b.alias).join() === 'bot1,봇3' && M.bots.get('bot1').ready())
  check('rename (terminal): usage', /사용법/.test(term('!bots rename 봇3')))
  check('rename (terminal): 봇3 → 봇2', /바꿨어요/.test(term('!bots rename 봇3 봇2')) && await upAs('봇2', '/b/%EB%B4%872/api/status') && fs.existsSync(path.join(BOTS, '봇2', 'fake.json')))

  // remove
  r = await req('/api/bots', { body: { action: 'remove', alias: '봇2' } })
  d = await (await req('/api/bots')).json()
  check('remove: 봇2 gone from the list, its folder kept', r.status === 200 && d.bots.length === 1 && fs.existsSync(path.join(BOTS, '봇2')))
  check('remove: its process stops', await waitFor(() => !M.bots.has('봇2') && (async () => (await req('/b/%EB%B4%872/api/status')).status === 404)()))

  // password: everything behind it
  check('webpass: set', /바꿨어요/.test(term('!webpass correct-horse')))
  check('locked: bot list', (await req('/api/bots')).status === 401)
  check('locked: bot API', (await req('/b/bot1/api/status')).status === 401)
  r = await req('/b/bot1/')
  check('locked: page shows the login form', (await r.text()).includes('비밀번호를 입력'))
  r = await req('/api/login', { body: { password: 'correct-horse' } })
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0]
  d = await (await req('/b/bot1/api/status', { cookie })).json()
  check('logged in: works, the cookie is not passed to the bot', d.alias === 'bot1' && d.cookie === null)
  check('add needs JSON', (await req('/api/bots', { body: { action: 'add', alias: 'x' }, cookie, headers: { 'content-type': 'text/plain' } })).status === 415)
  // the web password and the Discord token / channel: the current password again, never through the tunnel
  const tun = { 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.9' }
  const cm2 = await (await req('/map/api/common', { cookie })).json()
  check('shared settings: the page is told a current password is needed', cm2.guard?.needCurrent === true && cm2.guard.viaTunnel === false)
  r = await req('/map/api/common', { cookie, body: { webpass: 'new-horse-123' } })
  check('… new web password without the current one: refused', r.status === 400 && /지금 웹 비밀번호/.test((await r.json()).error))
  r = await req('/map/api/common', { cookie, body: { webpass: 'new-horse-123', currentPassword: 'wrong-one' } })
  check('… with a wrong current one: refused, password kept', r.status === 400 && /틀렸어요/.test((await r.json()).error) && M.mgr.web.password && (await req('/api/bots', { cookie })).status === 200)
  r = await req('/map/api/common', { cookie, headers: tun, body: { webpass: 'new-horse-123', currentPassword: 'correct-horse' } })
  check('… through the tunnel: refused even with the right one', r.status === 400 && /터널/.test((await r.json()).error) && (await req('/api/bots', { cookie })).status === 200)
  r = await req('/map/api/common', { cookie, headers: tun, body: { discord: { channelId: '999' } } })
  check('… Discord channel through the tunnel: refused', r.status === 400 && M.mgr.discord.channelId !== '999')
  r = await req('/map/api/common', { cookie, body: { discord: { channelId: '999' } } })
  check('… Discord channel without the current password: refused', r.status === 400 && M.mgr.discord.channelId !== '999')
  r = await req('/map/api/common', { cookie, headers: tun, body: { discord: { alerts: false } } })
  check('… other Discord switches: fine through the tunnel', r.status === 200 && M.mgr.discord.alerts === false)
  r = await req('/map/api/common', { cookie, body: { discord: { channelId: '123456789012345678' }, currentPassword: 'correct-horse' } })
  check('… Discord channel with the current password: changed', r.status === 200 && M.mgr.discord.channelId === '123456789012345678')
  r = await req('/map/api/common', { cookie, body: { webpass: 'new-horse-123', currentPassword: 'correct-horse' } })
  check('… new web password with the current one: changed, everyone logged out', r.status === 200 && (await req('/api/bots', { cookie })).status === 401)

  for (const b of M.botList()) b.stop()
  await wait(300)
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(done() ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
