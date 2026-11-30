// Discord link against a fake Discord (gateway over ws + REST over http).  Run: node test/discord-test.js
const http = require('http')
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
