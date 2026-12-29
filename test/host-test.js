// Opening a world on this PC from the manager (bds.js + manager.js /api/host, !host): a .mcworld file goes into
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
fs.writeFileSync('all-props.txt', JSON.stringify(props)); fs.writeFileSync('props-seen.txt', props['allow-list'] + ' ' + ('nethernet-id' in props ? 1 : 0))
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
{ // a real level.dat, small: version, length, little-endian NBT
  const body = require('prismarine-nbt').writeUncompressed({ type: 'compound', name: '', value: { LevelName: { type: 'string', value: '2025 Survival' }, GameType: { type: 'int', value: 0 }, Difficulty: { type: 'int', value: 3 }, commandsEnabled: { type: 'byte', value: 0 }, RandomSeed: { type: 'long', value: [1, 2] } } }, 'little')
  const head = Buffer.alloc(8); head.writeUInt32LE(10, 0); head.writeUInt32LE(body.length, 4); fs.writeFileSync(path.join(src, 'level.dat'), Buffer.concat([head, body]))
} fs.writeFileSync(path.join(src, 'levelname.txt'), '2025 Survival')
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
  let h = await api('/api/host')
  check('host: no world yet, the server program found', h.status === 200 && h.host.installed && h.host.state === 'stopped' && h.host.worlds.length === 0 && h.bots.includes('bot1'), JSON.stringify(h))

  { // its own tab
    const p = await fetch(URL0 + '/host/'); const bots = await api('/api/bots')
    check('web: /host/ is a page of its own, and the tab bar knows the state', p.status === 200 && (await p.text()).includes('id="hostCard"') && bots.host?.state === 'stopped', JSON.stringify(bots.host))
  }

  // a world file, in pieces (the tunnel refuses one very big request)
  const piece = (id, name, all, from, to) => api(`/api/host/upload?id=${id}&name=${encodeURIComponent(name)}&size=${all.length}&offset=${from}`, all.subarray(from, to), { 'content-type': 'application/octet-stream' })
  const zip = fs.readFileSync(MCWORLD)
  let r = await piece('upload-1', 'My World', zip, 0, 100)
  check('upload: a first piece: kept, not opened yet', r.status === 200 && r.received === 100 && !r.folder && (await api('/api/host/upload?id=upload-1')).received === 100, JSON.stringify(r))
  r = await piece('upload-1', 'My World', zip, 0, 100)
  check('… the same piece again (our answer was lost), or one too far on: told where to go on', r.received === 100 && (await piece('upload-1', 'My World', zip, 150, 200)).received === 100)
  r = await piece('upload-1', 'My World', zip, 100, zip.length)
  check('… the last piece: the .mcworld goes into worlds/<name> (also when zipped inside a folder)', r.status === 200 && r.folder === 'My World' && fs.existsSync(path.join(BDS, 'worlds', 'My World', 'level.dat')) && r.host.worlds.some(w => w.folder === 'My World' && w.title === '2025 Survival'), JSON.stringify(r))
  r = await piece('upload-1', 'My World', zip, 100, zip.length)
  check('… the last piece again: the same answer', r.status === 200 && r.folder === 'My World')
  const junk = Buffer.from('not a zip')
  r = await piece('upload-2', 'bad', junk, 0, junk.length)
  check('… not a world file: refused, nothing added', r.status === 400 && /풀지 못했어요/.test(r.error) && !fs.existsSync(path.join(BDS, 'worlds', 'bad')), r.error)
  check('… a bad id (a path): refused', (await piece('../../x', 'bad', junk, 0, 9)).status === 400)

  // open it, with the bot sent in
  r = await api('/api/host', { action: 'start', world: 'My World', bots: ['bot1'] })
  check('start: opened', r.status === 200 && r.host.state === 'running' && r.host.world === 'My World' && /열었어요/.test(r.message), JSON.stringify(r))
  check('… server.properties: that world, no allow list, no nethernet-id (it crashed BDS with LAN on)', fs.readFileSync(path.join(BDS, 'props-seen.txt'), 'utf8').trim() === 'false 0' && /level-name=My World/.test(fs.readFileSync(path.join(BDS, 'server.properties'), 'utf8')))
  const seen = () => JSON.parse(fs.readFileSync(path.join(BDS, 'all-props.txt'), 'utf8'))
  check('… opened with the world\'s own settings, not what server.properties had (hard stays hard)', seen().difficulty === 'hard' && seen().gamemode === 'survival' && seen()['allow-cheats'] === 'false', JSON.stringify(seen()))
  r = await api('/api/host/settings', { world: 'My World', settings: { cheats: true } })
  check('settings: not while that world is open', r.status === 400 && /먼저 닫아/.test(r.error), r.error)
  const got = await waitFor(async () => { const x = await (await fetch(URL0 + '/b/bot1/api/received')).json(); return x.find(m => m.t === 'console' && m.line === '!connect http://127.0.0.1:18306') })
  check('… the chosen bot is sent in by address', !!got)
  h = await waitFor(async () => { const x = await api('/api/host'); return x.host.players.length && x })
  check('… who came in (from the server\'s log)', h && h.host.players[0].name === 'Steve', JSON.stringify(h?.host.players))
  r = await api('/api/host', { action: 'start', world: 'My World' })
  check('… opening again while open: refused', r.status === 400 && /이미/.test(r.error), r.error)
  check('!host: state and worlds', /열림: My World/.test(term('!host')) && /Steve/.test(term('!host')))

  // close: "stop" (saves)
  r = await api('/api/host', { action: 'stop' })
  check('stop: closed after the server saved', r.status === 200 && r.host.state === 'stopped' && fs.existsSync(path.join(BDS, 'saved.txt')), JSON.stringify(r))
  check('!host start / stop from the terminal', /열었어요/.test(await termAsync('!host start My World')) && /닫았어요/.test(await termAsync('!host stop', 35000)))
  r = await api('/api/host', { action: 'start', world: 'nope' })
  check('… a world that isn\'t there: refused', r.status === 400 && /없어요/.test(r.error), r.error)

  // a world's settings
  const levelDat = path.join(BDS, 'worlds', 'My World', 'level.dat'); const before = fs.readFileSync(levelDat)
  r = await api('/api/host/settings', { world: 'My World', settings: { gamemode: 'creative', name: '' } })
  check('settings: a wrong value: refused, the file untouched', r.status === 400 && before.equals(fs.readFileSync(levelDat)), r.error)
  const bad = [await api('/api/host/settings', { world: 'My World', settings: { RandomSeed: 1 } }), await api('/api/host/settings', { world: '../..', settings: {} }), await api('/api/host/settings', { world: 'My World', settings: { maxPlayers: 99 } })]
  check('… something we don\'t offer, a world that isn\'t one, 99 players: refused', bad.every(x => x.status === 400) && before.equals(fs.readFileSync(levelDat)), bad.map(x => x.error).join(' / '))
  r = await api('/api/host/settings', { world: 'My World', settings: { name: '새 이름', gamemode: 'creative', forceGamemode: true, cheats: true, permission: 'operator', keepInventory: true, maxPlayers: 5 } })
  const got2 = (await api('/api/host/settings?world=' + encodeURIComponent('My World'))).settings
  check('settings: saved in the world (name, mode, cheats, rules), the rest kept, a copy of the old file', r.status === 200 && got2.name === '새 이름' && got2.gamemode === 'creative' && got2.cheats && got2.keepInventory && got2.difficulty === 'hard' && got2.maxPlayers === 5 && r.host.worlds[0].title === '새 이름' && before.equals(fs.readFileSync(levelDat + '.bak')), JSON.stringify(got2))
  await api('/api/host', { action: 'start', world: 'My World' })
  check('… and the server is opened with them', seen().gamemode === 'creative' && seen()['force-gamemode'] === 'true' && seen()['allow-cheats'] === 'true' && seen()['default-player-permission-level'] === 'operator' && seen()['max-players'] === '5', JSON.stringify(seen()))
  await api('/api/host', { action: 'stop' })
  await api('/api/host/settings', { world: 'My World', settings: { name: '2025 Survival' } })

  // the friends tab: a bot's Xbox account publishes the world (the Xbox side is a stand-in here)
  r = await api('/api/host', { action: 'account', alias: 'bot1' })
  check('friends tab: a bot not logged in to Xbox can\'t be the host account', r.status === 400 && /로그인/.test(r.error), r.error)
  const dataFile = path.join(tmp, 'bots', 'bot1', 'data.json')
  fs.writeFileSync(dataFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(dataFile, 'utf8')), xbox: { key: 'web-test', gamertag: 'Host Guy', xuid: '1' } }))
  r = await api('/api/host', { action: 'account', alias: 'bot1' })
  check('… logged in: chosen, kept in manager.json', r.status === 200 && r.host.hostAccount === 'bot1' && r.host.accounts.some(a => a.alias === 'bot1' && a.gamertag === 'Host Guy') && JSON.parse(fs.readFileSync(path.join(tmp, 'manager.json'), 'utf8')).hostAccount === 'bot1', JSON.stringify(r.host?.accounts))
  const started = []
  global.__testHostLink = class { constructor (o) { this.o = o; this.st = 'stopped' } async start (w) { started.push({ ...w, bds: this.o.bds }); this.st = 'running' } info () { return { state: this.st, host: 'Host Guy', joins: 0 } } async stop () { this.st = 'stopped'; started.push('stop') } }
  r = await api('/api/host', { action: 'start', world: 'My World', bots: ['bot1'] })
  check('… opening: published as that account with the world\'s name, version and size; that bot is taken out of worlds, not sent in',
    r.status === 200 && /친구 탭: Host Guy/.test(r.message) && started[0]?.hostName === 'Host Guy' && started[0].name === '2025 Survival' && started[0].version === '1.26.71' && started[0].protocol === 2259 && started[0].maxMembers === 10 && r.host.friends?.state === 'running', JSON.stringify({ m: r.message, s: started[0] }))
  const recv = await (await fetch(URL0 + '/b/bot1/api/received')).json()
  check('… the host bot got !disconnect (and no !connect this time)', recv.some(m => m.t === 'console' && m.line === '!disconnect') && recv.filter(m => m.t === 'console' && m.line.startsWith('!connect')).length === 1)
  r = await api('/api/host', { action: 'stop' })
  check('… closing takes it off the friends tab first', r.status === 200 && started.at(-1) === 'stop' && !r.host.friends)
  check('!host account none', /띄우지 않아요/.test(term('!host account none')))

  // hostlink.js: a friend's offer + trickled candidates → one POST to BDS → BDS's answer back to that friend
  {
    const { HostLink } = require('../hostlink')
    { // what the game lists a world by: its owner's id (live 2026-12-25: missing, and players didn't see the world)
      const X = require('prismarine-xbox-services').XboxClient.prototype; const N = require('bedrock-protocol/src/nethernet/signalling'); const old = [X.createSession, N.NethernetSignal]; let props
      X.createSession = async o => { props = await o.properties({ profile: { xuid: '42', gamertag: 'Host Guy' } }); return { on () {}, setActivity: async () => {}, close: async () => {} } }
      N.NethernetSignal = class { on () {} async connect () {} close () {} }
      const l = new HostLink({ authflow: { getMinecraftBedrockServicesToken: async () => ({ mcToken: 'MCToken a.' + Buffer.from('{"pmid":"PM"}').toString('base64url') + '.b' }) }, bds: '', version: '1.26.70' })
      await l.start({ name: 'My World', version: '1.26.71', protocol: 2259 }); await l.stop(); [X.createSession, N.NethernetSignal] = old
      const c = props.custom; check('hostlink: the session has its owner, a level id, one member and the PmsgId', c.ownerId === '42' && /^.{11}=$/.test(c.levelId) && c.MemberCount === 1 && c.hostName === 'Host Guy' && c.SupportedConnections[0].PmsgId === 'PM', JSON.stringify(c).slice(0, 200))
    }
    const http = require('http'); const posts = []
    const fakeBds = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c }); req.on('end', () => { posts.push({ url: req.url, body: b }); res.writeHead(200, { 'content-type': 'application/sdp' }); res.end('v=0\r\na=identity:BDS\r\na=fingerprint:sha-256 AA:BB\r\na=candidate:1 1 udp 5 192.168.0.9 19132 typ host generation 0\r\na=setup:active\r\n') }) }).listen(18307)
    const link = new HostLink({ authflow: null, bds: 'http://127.0.0.1:18307', version: '1.26.70', waitMs: 50 })
    const sent = []; link.signal = { write: s => sent.push(s) }
    const OFFER = 'v=0\r\no=- 1 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=identity:FRIEND\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:u\r\na=ice-pwd:p\r\na=fingerprint:sha-256 AA\r\na=setup:actpass'
    link.onSignal({ type: 'CONNECTREQUEST', connectionId: 77n, data: OFFER, networkId: 'friend-pmid' })
    link.onSignal({ type: 'CANDIDATEADD', connectionId: 77n, data: 'candidate:1 1 udp 1 20.1.2.3 3478 typ relay raddr 0.0.0.0 rport 0 generation 0', networkId: 'friend-pmid' })
    await waitFor(() => sent.length)
    check('hostlink: one POST to BDS for the friend, their identity and relay candidate in it', posts.length === 1 && posts[0].url === '/v1/join/77' && posts[0].body.includes('a=identity:FRIEND') && posts[0].body.includes('typ relay'), JSON.stringify(posts[0]?.url))
    await waitFor(() => sent.length > 1, 8000)
    check('… BDS\'s answer goes back to that friend, with BDS\'s own identity, its addresses each on their own', sent[0].type === 'CONNECTRESPONSE' && String(sent[0].connectionId) === '77' && sent[0].networkId === 'friend-pmid' && sent[0].data.includes('a=identity:BDS') && !sent[0].data.includes('a=candidate') && sent[1].type === 'CANDIDATEADD' && sent[1].data.startsWith('candidate:1 1 udp 5 192.168.0.9'), JSON.stringify(sent.map(x => x.type)))
    fakeBds.close()
    { // a way in from the internet: our socket's address found by STUN, what comes there passed to BDS and back
      const dgram = require('dgram'); const { openPath, candidatesOf } = require('../hostlink')
      const udp = async on => { const u = dgram.createSocket('udp4'); u.on('message', (b, r) => on(b, r, u)); await new Promise(resolve => u.bind(0, '127.0.0.1', resolve)); return u }
      const stun = await udp((b, r, u) => { const o = Buffer.alloc(32); o.writeUInt16BE(0x101, 0); o.writeUInt16BE(12, 2); b.copy(o, 4, 4, 20); o.writeUInt16BE(0x20, 20); o.writeUInt16BE(8, 22); o[25] = 1; o.writeUInt16BE(r.port ^ 0x2112, 26); [127, 0, 0, 1].forEach((x, i) => { o[28 + i] = x ^ [0x21, 0x12, 0xa4, 0x42][i] }); u.send(o, r.port, r.address) })
      const bds = await udp((b, r, u) => u.send(Buffer.concat([Buffer.from('re:'), b.subarray(20)]), r.port, r.address))
      const got = []; const friend = await udp(b => got.push(String(b)))
      const p = await openPath({ friend: [], bds: candidatesOf([`a=candidate:1 1 udp 5 127.0.0.1 ${bds.address().port} typ host generation 0`]), servers: [['127.0.0.1', stun.address().port]] })
      check('openPath: our address on the internet, from STUN', p?.ip === '127.0.0.1' && p.port > 0, JSON.stringify(p))
      friend.send('junk', p.port, '127.0.0.1'); await new Promise(resolve => setTimeout(resolve, 100))
      const bind = Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), Buffer.alloc(12), Buffer.from('hello')])
      friend.send(bind, p.port, '127.0.0.1'); await waitFor(() => got.length)
      check('… what a friend sends there reaches BDS and the answer goes back; not for something that isn\'t a connection check', got.length === 1 && got[0] === 're:hello', got.join('|'))
      p.close(); for (const u of [stun, bds, friend]) u.close()
    }
  }

  for (const b of M.bots.values()) b.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
  setTimeout(() => process.exit(done() ? 1 : 0), 300)
})().catch(e => { origLog(e); process.exit(1) })
