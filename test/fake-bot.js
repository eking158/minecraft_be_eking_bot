// A stand-in for bot.js under manager.js (test/manager-test.js): speaks the same IPC messages and serves a tiny
// internal web API. Its world / gamertag / places to seed come from <BOT_HOME>/fake.json.
const http = require('http'); const fs = require('fs'); const path = require('path')
const HOME = process.env.BOT_HOME; const ALIAS = process.env.BOT_ALIAS; const KEY = process.env.BOT_WEB_KEY
let cfg = {}
try { cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'fake.json'), 'utf8')) } catch {}
const world = cfg.world || 'W1'; const host = cfg.host || 'Host'
const worldKey = `${host.toLowerCase()}|${world.toLowerCase()}`
const received = []; let places = {}
const send = msg => { try { process.send(msg, () => {}) } catch {} }

const server = http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (req.headers['x-bot-key'] !== KEY) return json(403, { error: 'forbidden' })
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    if (req.url === '/api/status') return json(200, { alias: ALIAS, connected: true, conn: { status: 'connected' }, places, web: { fromBot: true }, cookie: req.headers.cookie || null })
    if (req.url === '/api/received') return json(200, received)
    if (req.url === '/api/echo') return json(200, { method: req.method, body })
    json(404, { error: 'nope' })
  })
}).listen(0, '127.0.0.1', () => {
  send({ t: 'web', port: server.address().port })
  send({ t: 'state', alias: ALIAS, connected: true, status: 'connected', world, host, worldKey, gamertag: cfg.gamertag || `GT-${ALIAS}`, loggedIn: true })
  send({ t: 'join', worldKey, world, host, seed: cfg.seed || null })
})

process.on('message', msg => {
  received.push(msg)
  if (msg.t === 'places' && msg.worldKey === worldKey) places = msg.places
  const line = msg.t === 'discordIn' ? msg.content : msg.t === 'console' ? msg.line : ''
  const [cmd, ...rest] = String(line).split(' ')
  if (cmd === '!help') send(msg.t === 'console' ? { t: 'console', text: `help from ${ALIAS}` } : { t: 'discord', kind: 'reply', text: `help from ${ALIAS}` })
  if (cmd === '!ping') send(msg.t === 'console' ? { t: 'console', text: `pong from ${ALIAS}` } : { t: 'discord', kind: 'reply', text: `pong from ${ALIAS}` })
  if (cmd === '!emitchat') send({ t: 'discord', kind: 'chat', text: rest.join(' '), worldKey })
  if (cmd === '!setplace') { places = { ...places, [rest[0]]: { x: 1, y: 2, z: 3 } }; send({ t: 'placesSet', worldKey, places }) }
  if (cmd === '!crash') process.exit(3)
})
process.on('disconnect', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
