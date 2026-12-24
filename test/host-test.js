// Opening a world on this PC from the manager (bds.js + manager.js /map/api/host, !host): a .mcworld file goes into
// the server's worlds/, the server opens it, who comes in is counted, bots are sent in by address, and closing it
// saves (the "stop" console command). A fake bedrock_server (a small script) stands in for Mojang's.
// Run: node test/host-test.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const { execFileSync } = require('child_process')
const { tester } = require('./mock')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-'))
const BDS = path.join(tmp, 'bds'); fs.mkdirSync(BDS)
// the fake server: prints what BDS prints, a player joins after a moment, "stop" on stdin → saves and quits
fs.writeFileSync(path.join(BDS, 'bedrock_server'), `#!/bin/bash
echo "[INFO] Level Name: $(sed -n 's/^level-name=//p' server.properties)"
echo "$(sed -n 's/^allow-list=//p' server.properties) $(grep -c '^nethernet-id=' server.properties)" > props-seen.txt
sleep 0.3; echo "[2026-12-24 12:00:00:000 INFO] Server started."
(sleep 0.5; echo "[INFO] Player connected: Steve, xuid: 123") &
while read -r line; do if [ "$line" = "stop" ]; then echo "[INFO] Server stop requested."; echo saved > saved.txt; exit 0; fi; done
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
  MANAGER_MAP_DIR: path.join(tmp, 'worldmaps'), MANAGER_BDS_DIR: BDS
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

  for (const b of M.bots.values()) b.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
  setTimeout(() => process.exit(done() ? 1 : 0), 300)
})().catch(e => { origLog(e); process.exit(1) })
