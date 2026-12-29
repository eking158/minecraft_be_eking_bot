// Discord link against a fake Discord (gateway over ws + REST over http).  Run: node test/discord-test.js
const http = require('http')
require('../webapp').waitForName = async () => true // (the fake tunnel address: registered at once)
const { WebSocketServer } = require('ws')
const sent = [] // messages the bot posted
const api = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c })
  req.on('end', () => {
    if (req.method === 'POST' && /\/channels\/123456789012345678\/messages$/.test(req.url)) sent.push({ auth: req.headers.authorization, ...JSON.parse(body) })
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}')
  })
}).listen(18197)
const wss = new WebSocketServer({ port: 18198 })
let sock = null; let identified = null
wss.on('connection', ws => {
  sock = ws
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }))
  ws.on('message', raw => {
    const p = JSON.parse(raw)
    if (p.op === 2) { identified = p.d; ws.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { user: { id: '999', username: 'YeeBot' }, session_id: 'x' } })) }
  })
})
let seq = 2
const fromDiscord = (content, name = 'Friend') => sock.send(JSON.stringify({ op: 0, s: seq++, t: 'MESSAGE_CREATE', d: { channel_id: '123456789012345678', content, author: { id: '42', username: name, global_name: name } } }))
process.env.DISCORD_GATEWAY = 'ws://127.0.0.1:18198'
process.env.DISCORD_API = 'http://127.0.0.1:18197'

const fs = require('fs'); const os = require('os'); const path = require('path')
const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cfd-')), 'cloudflared')
fs.writeFileSync(fake, '#!/bin/sh\necho "INF |  https://new-address-xyz.trycloudflare.com  |" >&2\nexec sleep 600\n', { mode: 0o755 })
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18096, config: { cloudflaredPath: fake } })
const { check, done } = tester(m.print)
const term = cmd => new Promise(resolve => { const out = []; global.__botGlobal.globalCommand(cmd, msg => out.push(msg)); setTimeout(() => resolve(out.join(' | ')), 200) })
const posted = since => sent.slice(since).map(x => x.content).join('\n')
const waitPosted = async (since, re, ms = 4000) => (await m.waitFor(() => re.test(posted(since)), ms)) ? posted(since) : posted(since) + ' (기다려도 안 옴)'

;(async () => {
  await m.spawn()
  check('setup: refuses a too-short token', (await term('discord token abc')).includes('사용법'))
  check('setup: spots the public key mistake', (await term('discord token ' + 'ab12'.repeat(16))).includes('공개 키'))
  const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GaBcDe.' + 'x'.repeat(38)
  await term('discord token ' + TOKEN); await term('discord channel 123456789012345678')
  await term('discord on')
  await m.waitFor(() => global.__botGlobal.discord.info().state === 'on', 3000)
  check('connects: identifies with the token and message intents', global.__botGlobal.discord.info().state === 'on' && identified?.token === TOKEN && (identified.intents & (1 << 15)) !== 0)

  let n = sent.length
  m.say('Eking The God', 'hello *there* @everyone')
  let out = await waitPosted(n, /Eking The God/)
  check('game chat → Discord (markdown escaped, no pings)', /\*\*Eking The God\*\*: hello \\\*there\\\* @everyone/.test(out) && sent.at(-1).allowed_mentions?.parse?.length === 0 && sent.at(-1).auth === 'Bot ' + TOKEN, out)

  n = sent.length
  fromDiscord('!pos')
  out = await waitPosted(n, /봇 위치/)
  check('Discord !pos → answer in Discord', /봇 위치: 0\.5, 64\.0, 0\.5/.test(out), out)

  n = sent.length
  fromDiscord('!status')
  out = await waitPosted(n, /위치/)
  check('Discord !status → one-line status', /위치 .*체력 .*배고픔 .*공기/.test(out), out)

  const c0 = m.chats().length
  fromDiscord('안녕 다들')
  await m.waitFor(() => m.chats().length > c0, 2000)
  check('Discord chat → game chat', m.chats().slice(c0).includes('[디스코드] Friend: 안녕 다들'), m.chats().slice(c0).join(' | '))
  await m.wait(1000)
  check('…and it is not echoed back to Discord', !/\[디스코드\]/.test(posted(0)))

  // 모을 몹 알림: a wild one of the list within its radius → game chat + Discord with @everyone, once per mob
  let c1 = m.chats().length
  m.say('Eking The God', '!watch 샴 고양이 16')
  await m.waitFor(() => m.chats().slice(c1).some(x => /추가했어요/.test(x)), 2000)
  check('!watch <mob> <radius>: added', m.chats().slice(c1).some(x => /추가했어요: 주변 16블록 이내에 '샴 고양이'가 보이면/.test(x)), m.chats().slice(c1).join(' | '))
  const chatCmd = async (line, re) => { const c = m.chats().length; m.say('Eking The God', line); await m.waitFor(() => m.chats().slice(c).some(x => re.test(x)), 2000); return m.chats().slice(c).join(' | ') }
  check('… a name that is no mob: refused', /모르는 몹/.test(await chatCmd('!watch 바나나', /몹/)))
  const cat = (id, x, z, metadata = []) => m.client.emit('add_entity', { runtime_id: BigInt(id), unique_id: BigInt(-id), entity_type: 'minecraft:cat', position: { x, y: 64, z }, metadata: [{ key: 'variant', value: 3 }, ...metadata] })
  cat(951, 30.5, 0.5) // too far
  cat(952, 3.5, 2.5, [{ key: 'flags', value: { tamed: true } }]) // someone's
  m.client.emit('add_entity', { runtime_id: 953n, unique_id: -953n, entity_type: 'minecraft:cat', position: { x: 2.5, y: 64, z: 2.5 }, metadata: [{ key: 'variant', value: 0 }] }) // a white one
  await m.wait(2500)
  check('… far, tamed and other cats: nothing said', !m.chats().slice(c1).some(x => /있습니다/.test(x)) && !/있습니다/.test(posted(0)), m.chats().slice(c1).join(' | '))
  n = sent.length; c1 = m.chats().length
  cat(954, 5.5, 4.5); cat(955, 6.5, 6.5)
  out = await waitPosted(n, /있습니다/)
  check('… two wild siamese close by: one line in the game', m.chats().slice(c1).some(x => /^.+ 주변 16블록 이내에 샴 고양이 2마리가 있습니다$/.test(x)), m.chats().slice(c1).join(' | '))
  check('… and in Discord, pinging @everyone', /^@everyone 🔔 .+ 주변 16블록 이내에 샴 고양이 2마리가 있습니다/.test(out) && sent.at(-1).allowed_mentions?.parse?.includes('everyone'), out)
  check('… an ordinary line still pings nobody', sent.slice(0, n).every(x => !x.allowed_mentions?.parse?.length))
  n = sent.length; c1 = m.chats().length
  m.client.emit('move_entity', { runtime_entity_id: 954n, position: { x: 7.5, y: 64, z: 4.5 }, rotation: { yaw: 0, pitch: 0, head_yaw: 0 } })
  await m.wait(2500)
  check('… the same cats later: not told again', !m.chats().slice(c1).some(x => /있습니다/.test(x)) && sent.length === n)
  await m.wait(1200) // (data.json is written a little later)
  const seenW = Object.values(JSON.parse(require('fs').readFileSync(require('path').join(m.tmp, 'data.json'), 'utf8')).mobWatch?.seen || {})[0] || {}
  check('… remembered in data.json', Object.keys(seenW).sort().join() === '샴 고양이|-954,샴 고양이|-955', JSON.stringify(seenW))
  const mapL = await (await fetch('http://127.0.0.1:18096/api/map?r=16')).json()
  const t954 = (mapL.watchTrails || []).find(t => t.u === '-954')
  check('the map: a told cat still in sight, with the way it went', t954?.trail.length >= 2 && t954.trail[0][0] === 5.5 && t954.trail.at(-1)[0] === 7.5, JSON.stringify(mapL.watchTrails))
  // told cats going out of sight: died / removed close by / gone far — Discord (no coordinates), the map's marks
  const gone = async (fn, re) => { const k = sent.length; fn(); return waitPosted(k, re) }
  out = await gone(() => { m.client.emit('entity_event', { runtime_entity_id: 954n, event_id: 'death_animation', data: 0 }); m.client.emit('remove_entity', { entity_id_self: -954n }) }, /🔕/)
  check('a told cat dies: "죽었어요", no coordinates', /🔕 모을 몹: 샴 고양이가 죽었어요 · .+에서 \d+블록/.test(out) && !/7\.5|4\.5/.test(out) && !/@everyone/.test(out), out)
  out = await gone(() => m.client.emit('remove_entity', { entity_id_self: -955n }), /🔕/)
  check('… one removed close by without dying: "사라졌어요 (서버가 없앤 것 같아요)"', /샴 고양이가 .+ \d+블록 앞에서 사라졌어요 \\?\(죽지 않았는데 없어짐/.test(out), out)
  cat(956, 8.5, 0.5); await waitPosted(sent.length, /있습니다/)
  m.client.emit('move_entity', { runtime_entity_id: 956n, position: { x: 140.5, y: 64, z: 0.5 }, rotation: { yaw: 0, pitch: 0, head_yaw: 0 } }); await m.wait(200)
  out = await gone(() => m.client.emit('remove_entity', { entity_id_self: -956n }), /🔕/)
  check('… one that went off far: "멀어져서 안 보여요"', /샴 고양이가 .+에게서 1\d\d블록 멀어져서 안 보여요/.test(out), out)
  n = sent.length
  m.client.emit('remove_entity', { entity_id_self: -953n }) // (the white cat: never told)
  await m.wait(800)
  check('… a mob never told: nothing', sent.length === n)
  const mapG = await (await fetch("http://127.0.0.1:18096/api/map?r=16")).json()
  check('… the page\'s map: their last spots, with why', mapG.watchGone?.map(g => `${g.why}@${Math.round(g.x)}`).join() === 'died@8,despawn@7,far@141', JSON.stringify(mapG.watchGone))
  check('… the dead one keeps its way on the map', mapG.watchGone?.find(g => g.why === 'died')?.trail?.length >= 2, JSON.stringify(mapG.watchGone?.map(g => g.trail)))
  check('!watch remove', (await chatCmd('!watch remove 샴 고양이', /뺐어요/)).includes("'샴 고양이' 알림을 뺐어요"))

  n = sent.length
  fromDiscord('!webpass hunter22hunter')
  out = await waitPosted(n, /터미널에서만/)
  check('terminal-only commands are refused from Discord', /터미널에서만/.test(out), out)

  n = sent.length
  fromDiscord('!disconnect')
  out = await waitPosted(n, /접속을 끊었어요/)
  await m.wait(300)
  fromDiscord('!pos')
  out = await waitPosted(n, /월드에 없어요/)
  check('Discord !disconnect, then commands say the bot is out (and how to join)', /접속을 끊었어요/.test(out) && /connect 로 접속/.test(out), out)
  const before = m.client
  fromDiscord('!connect')
  await m.waitFor(() => m.client !== before, 3000)
  check('Discord !connect: joins again', m.client !== before)

  // the web page address: posted when the tunnel comes up, and on request with !web (link left clickable)
  n = sent.length
  await term('webpass correct-horse'); await term('tunnel on')
  out = await waitPosted(n, /trycloudflare/)
  check('tunnel address is posted to Discord when it appears', /🌐 웹 페이지 주소가 바뀌었어요: https:\/\/new-address-xyz\.trycloudflare\.com /.test(out), out)
  n = sent.length
  fromDiscord('!web')
  out = await waitPosted(n, /trycloudflare/)
  check('!web in Discord: current address, not escaped', /https:\/\/new-address-xyz\.trycloudflare\.com /.test(out) && !/\\-/.test(out), out)
  await term('tunnel off')

  m.cleanup(); wss.close(); api.close()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
