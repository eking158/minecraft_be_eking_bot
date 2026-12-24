// Opening a world on this PC from the manager (bds.js + manager.js /map/api/host, !host): a .mcworld file goes into
// the server's worlds/, the server opens it, who comes in is counted, bots are sent in by address, and closing it
// saves (the "stop" console command). A fake bedrock_server (a small script) stands in for Mojang's.
// Run: node test/host-test.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const { execFileSync } = require('child_process')
const { tester } = require('./mock')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-'))
const BDS = path.join(tmp, 'bds'); fs.mkdirSync(BDS)
// the fake server: prints what BDS prints, answers GET /v1/join on its port, a player joins after a moment,
// "stop" on stdin → saves and quits
fs.writeFileSync(path.join(BDS, 'bedrock_server'), `#!/usr/bin/env node
const fs = require('fs'); const http = require('http')
const props = Object.fromEntries(fs.readFileSync('server.properties', 'utf8').split('\\n').map(l => l.split('=')).filter(a => a.length === 2))
fs.writeFileSync('props-seen.txt', props['allow-list'] + ' ' + ('nethernet-id' in props ? 1 : 0))
console.log('[INFO] Level Name: ' + props['level-name'])
const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: 'Dedicated Server', protocol: 2259, version: '1.26.71', level: props['level-name'], players: 0, maxPlayers: 10, gameType: 0 })) })
srv.listen(Number(props['server-port']), '127.0.0.1', () => {
  console.log('[2026-12-24 12:00:00:000 INFO] Server started.')
  setTimeout(() => console.log('[INFO] Player connected: Steve, xuid: 123'), 500)
})
process.stdin.on('end', () => process.exit(0)) // (the test ended)
process.stdin.on('data', d => { if (String(d).includes('stop')) { console.log('[INFO] Server stop requested.'); fs.writeFileSync('saved.txt', 'saved'); process.exit(0) } })
`, { mode: 0o755 })
fs.writeFileSync(path.join(BDS, 'server.properties'), 'server-name=Dedicated Server\nallow-list=true\nserver-port=18306\nnethernet-id=11111111-2222-3333-4444-555555555555\nlevel-name=Bedrock level\n')
// a .mcworld: the world folder zipped (here inside one folder, as some tools make them)
const src = path.join(tmp, 'src', 'Survival'); fs.mkdirSync(src, { recursive: true })
fs.writeFileSync(path.join(src, 'level.dat'), 'x'); fs.writeFileSync(path.join(src, 'levelname.txt'), '2025 Survival')
const MCWORLD = path.join(tmp, 'w.mcworld'); execFileSync('zip', ['-q', '-r', MCWORLD, 'Survival'], { cwd: path.join(tmp, 'src') })

const legacy = path.join(tmp, 'legacy'); fs.mkdirSync(legacy)
fs.writeFileSync(path.join(legacy, 'data.json'), '{}')
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ commandPrefix: '!' }))
Object.assign(process.env, {
  MANAGER_TEST: '1', MANAGER_FILE: path.join(tmp, 'manager.json'), MANAGER_BOTS_DIR: path.join(tmp, 'bots'), MANAGER_LEGACY_DIR: legacy,
  MANAGER_CONFIG_FILE: path.join(tmp, 'config.json'), MANAGER_BOT_SCRIPT: path.join(__dirname, 'fake-bot.js'), MANAGER_WEB_PORT: '18305',
  MANAGER_MAP_DIR: path.join(tmp, 'worldmaps'), MANAGER_BDS_DIR: BDS, MANAGER_BDS_PORT_WAIT_MS: '1000' // (the fake server reuses its port at once)
})
const origLog = console.log
const { check, done } = tester(origLog)
console.log = (...a) => { if (process.env.VERBOSE) origLog(...a) }
require('../manager.js')
const M = global.__manager
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (pred, ms = 6000) => { for (let i = 0; i < ms / 50; i++) { const v = await pred(); if (v) return v; await wait(50) } return null }
const URL0 = 'http://127.0.0.1:18305'
const api = async (p, body, headers) => { const r = await fetch(URL0 + p, { method: body ? 'POST' : 'GET', headers: headers || (body ? { 'content-type': 'application/json' } : {}), body: body && !headers ? JSON.stringify(body) : body }); return { status: r.status, ...(await r.json().catch(() => ({}))) } }
const term = line => { const out = []; M.terminalLine(line, x => out.push(x)); return out.join(' | ') }
const termAsync = async (line, ms = 4000) => { const out = []; M.terminalLine(line, x => out.push(x)); await waitFor(() => out.length, ms); return out.join(' | ') }

;(async () => {
  await waitFor(() => M.bots.get('bot1')?.ready())
  let h = await api('/map/api/host')
  check('host: no world yet, the server program found', h.status === 200 && h.host.installed && h.host.state === 'stopped' && h.host.worlds.length === 0 && h.bots.includes('bot1'), JSON.stringify(h))

  // a world file
  let r = await api('/map/api/host/upload?name=' + encodeURIComponent('My World'), fs.readFileSync(MCWORLD), { 'content-type': 'application/octet-stream' })
  check('upload: the .mcworld goes into worlds/<name> (also when zipped inside a folder)', r.status === 200 && fs.existsSync(path.join(BDS, 'worlds', 'My World', 'level.dat')) && r.host.worlds.some(w => w.folder === 'My World' && w.title === '2025 Survival'), JSON.stringify(r))
  r = await api('/map/api/host/upload?name=bad', Buffer.from('not a zip'), { 'content-type': 'application/octet-stream' })
  check('… not a world file: refused, nothing added', r.status === 400 && /풀지 못했어요/.test(r.error) && !fs.existsSync(path.join(BDS, 'worlds', 'bad')), r.error)

  // open it, with the bot sent in
  r = await api('/map/api/host', { action: 'start', world: 'My World', bots: ['bot1'] })
  check('start: opened', r.status === 200 && r.host.state === 'running' && r.host.world === 'My World' && /열었어요/.test(r.message), JSON.stringify(r))
  check('… server.properties: that world, no allow list, no nethernet-id (it crashed BDS with LAN on)', fs.readFileSync(path.join(BDS, 'props-seen.txt'), 'utf8').trim() === 'false 0' && /level-name=My World/.test(fs.readFileSync(path.join(BDS, 'server.properties'), 'utf8')))
  const got = await waitFor(async () => { const x = await (await fetch(URL0 + '/b/bot1/api/received')).json(); return x.find(m => m.t === 'console' && m.line === '!connect http://127.0.0.1:18306') })
  check('… the chosen bot is sent in by address', !!got)
  h = await waitFor(async () => { const x = await api('/map/api/host'); return x.host.players.length && x })
  check('… who came in (from the server\'s log)', h && h.host.players[0].name === 'Steve', JSON.stringify(h?.host.players))
  r = await api('/map/api/host', { action: 'start', world: 'My World' })
  check('… opening again while open: refused', r.status === 400 && /이미/.test(r.error), r.error)
  check('!host: state and worlds', /열림: My World/.test(term('!host')) && /Steve/.test(term('!host')))

  // close: "stop" (saves)
  r = await api('/map/api/host', { action: 'stop' })
  check('stop: closed after the server saved', r.status === 200 && r.host.state === 'stopped' && fs.existsSync(path.join(BDS, 'saved.txt')), JSON.stringify(r))
  check('!host start / stop from the terminal', /열었어요/.test(await termAsync('!host start My World')) && /닫았어요/.test(await termAsync('!host stop', 35000)))
  r = await api('/map/api/host', { action: 'start', world: 'nope' })
  check('… a world that isn\'t there: refused', r.status === 400 && /없어요/.test(r.error), r.error)

  // the friends tab: a bot's Xbox account publishes the world (the Xbox side is a stand-in here)
  r = await api('/map/api/host', { action: 'account', alias: 'bot1' })
  check('friends tab: a bot not logged in to Xbox can\'t be the host account', r.status === 400 && /로그인/.test(r.error), r.error)
  const dataFile = path.join(tmp, 'bots', 'bot1', 'data.json')
  fs.writeFileSync(dataFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(dataFile, 'utf8')), xbox: { key: 'web-test', gamertag: 'Host Guy', xuid: '1' } }))
  r = await api('/map/api/host', { action: 'account', alias: 'bot1' })
  check('… logged in: chosen, kept in manager.json', r.status === 200 && r.host.hostAccount === 'bot1' && r.host.accounts.some(a => a.alias === 'bot1' && a.gamertag === 'Host Guy') && JSON.parse(fs.readFileSync(path.join(tmp, 'manager.json'), 'utf8')).hostAccount === 'bot1', JSON.stringify(r.host?.accounts))
  const started = []
  global.__testHostLink = class { constructor (o) { this.o = o; this.st = 'stopped' } async start (w) { started.push({ ...w, bds: this.o.bds }); this.st = 'running' } info () { return { state: this.st, host: 'Host Guy', joins: 0 } } async stop () { this.st = 'stopped'; started.push('stop') } }
  r = await api('/map/api/host', { action: 'start', world: 'My World', bots: ['bot1'] })
  check('… opening: published as that account with the world\'s name, version and size; that bot is taken out of worlds, not sent in',
    r.status === 200 && /친구 탭: Host Guy/.test(r.message) && started[0]?.hostName === 'Host Guy' && started[0].name === '2025 Survival' && started[0].version === '1.26.71' && started[0].protocol === 2259 && started[0].maxMembers === 10 && r.host.friends?.state === 'running', JSON.stringify({ m: r.message, s: started[0] }))
  const recv = await (await fetch(URL0 + '/b/bot1/api/received')).json()
  check('… the host bot got !disconnect (and no !connect this time)', recv.some(m => m.t === 'console' && m.line === '!disconnect') && recv.filter(m => m.t === 'console' && m.line.startsWith('!connect')).length === 1)
  r = await api('/map/api/host', { action: 'stop' })
  check('… closing takes it off the friends tab first', r.status === 200 && started.at(-1) === 'stop' && !r.host.friends)
  check('!host account none', /띄우지 않아요/.test(term('!host account none')))

  // hostlink.js: a friend's offer + trickled candidates → one POST to BDS → BDS's answer back to that friend
  {
    const { HostLink } = require('../hostlink')
    const http = require('http'); const posts = []
    const fakeBds = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c }); req.on('end', () => { posts.push({ url: req.url, body: b }); res.writeHead(200, { 'content-type': 'application/sdp' }); res.end('v=0\r\na=identity:BDS\r\na=setup:active\r\n') }) }).listen(18307)
    const link = new HostLink({ authflow: null, bds: 'http://127.0.0.1:18307', version: '1.26.70', waitMs: 50 })
    const sent = []; link.signal = { write: s => sent.push(s) }
    const OFFER = 'v=0\r\no=- 1 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=identity:FRIEND\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:u\r\na=ice-pwd:p\r\na=fingerprint:sha-256 AA\r\na=setup:actpass'
    link.onSignal({ type: 'CONNECTREQUEST', connectionId: 77n, data: OFFER, networkId: 'friend-pmid' })
    link.onSignal({ type: 'CANDIDATEADD', connectionId: 77n, data: 'candidate:1 1 udp 1 20.1.2.3 3478 typ relay raddr 0.0.0.0 rport 0 generation 0', networkId: 'friend-pmid' })
    await waitFor(() => sent.length)
    check('hostlink: one POST to BDS for the friend, their identity and relay candidate in it', posts.length === 1 && posts[0].url === '/v1/join/77' && posts[0].body.includes('a=identity:FRIEND') && posts[0].body.includes('typ relay'), JSON.stringify(posts[0]?.url))
    check('… BDS\'s answer (with its own identity) goes back to that friend as CONNECTRESPONSE', sent[0]?.type === 'CONNECTRESPONSE' && String(sent[0].connectionId) === '77' && sent[0].networkId === 'friend-pmid' && sent[0].data.includes('a=identity:BDS') && link.joins === 1)
    fakeBds.close()
  }

  for (const b of M.bots.values()) b.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
  setTimeout(() => process.exit(done() ? 1 : 0), 300)
})().catch(e => { origLog(e); process.exit(1) })
