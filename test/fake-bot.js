// A stand-in for bot.js under manager.js (test/manager-test.js): speaks the same IPC messages and serves a tiny
// internal web API. Its world / gamertag / places to seed come from <BOT_HOME>/fake.json.
const http = require('http'); const fs = require('fs'); const path = require('path')
const HOME = process.env.BOT_HOME; const ALIAS = process.env.BOT_ALIAS; const KEY = process.env.BOT_WEB_KEY
let cfg = {}
try { cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'fake.json'), 'utf8')) } catch {}
const world = cfg.world || 'W1'; const host = cfg.host || 'Host'
const worldKey = `${host.toLowerCase()}|${world.toLowerCase()}`
const received = []; let away = false; let places = {}; let mapAt = { x: 0, z: 0 }; let staying = true
const send = msg => { try { process.send(msg, () => {}) } catch {} }

const server = http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (req.headers['x-bot-key'] !== KEY) return json(403, { error: 'forbidden' })
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    if (req.url === '/api/status') return json(200, { alias: ALIAS, connected: true, conn: { status: 'connected' }, places, web: { fromBot: true }, cookie: req.headers.cookie || null })
    if (req.url === '/api/received') return json(200, received)
    if (req.url === '/api/items') return json(200, { items: [{ id: 'dirt', ko: '흙', en: 'Dirt', held: ALIAS === '봇2', icon: true }], groups: [] })
    if (req.url === '/api/echo') return json(200, { method: req.method, body })
    // the map tab's place edits come through here (as from the bot's own page); staying: '!unstay' first
    if (req.url === '/api/fields' && req.method === 'POST') return json(200, { ok: true, message: `field by ${ALIAS}` })
    if (req.url === '/api/places' && req.method === 'POST') {
      const b = JSON.parse(body || '{}'); received.push({ t: 'placesApi', ...b })
      if (b.action === 'save') { places = { ...places, [b.name]: { x: Number(b.pos.x), y: Number(b.pos.y), z: Number(b.pos.z) } }; send({ t: 'placesSet', worldKey, places }); return json(200, { ok: true, message: `'${b.name}' 저장했어요` }) }
      if (b.action === 'go') return json(200, { ok: true, message: `${b.name} 로 출발했어요` })
      return json(400, { error: 'nope' })
    }
    if (req.url === '/api/console' && req.method === 'POST') { const b = JSON.parse(body || '{}'); received.push({ t: 'consoleApi', line: b.line }); if (b.line === '!unstay') staying = false; return json(200, { ok: true, replies: [b.line === '!unstay' ? '자리 지키기를 껐어요' : 'ok'] }) }
    // what's round it (the manager's world-map live view asks this, without the blocks): a cow everyone sees, one of its own
    if (req.url.startsWith('/api/map?')) return json(200, { dimension: 'overworld', me: { x: mapAt.x, y: 64, z: mapAt.z, yaw: 90, health: 17, maxHealth: 20, hunger: 19, air: 10, name: `GT-${ALIAS}` }, r: 64, cells: [], palette: [], heights: [], spawn: ALIAS === '봇2' ? { gone: [`-${ALIAS.length}9`], kept: ['-77'], outside: ['-5'] } : { gone: ['-77', `-${ALIAS.length}9`], kept: [], outside: ['-5'] }, mobs: [{ u: '-77', type: 'cow', kind: 'animal', x: 5, z: 5, keep: ALIAS === '봇2' }, { u: `-${ALIAS.length}9`, type: 'zombie', kind: 'hostile', x: mapAt.x + 2, z: mapAt.z }], players: [{ name: 'Steve', x: 1, z: 1 }], items: [], places: [], chests: [], path: [{ x: mapAt.x + 1.5, z: mapAt.z + 0.5 }, { x: mapAt.x + 2.5, z: mapAt.z + 0.5 }], goto: { x: mapAt.x + 3, z: mapAt.z }, stay: staying ? { x: 0, y: 64, z: 0 } : null })
    // the map's 3D side (merged by the manager): a wither both see, a zombie of its own, a player, and the other bot
    if (req.url.startsWith('/api/entities3d?') && !away) return json(200, { dimension: 'overworld', me: { x: mapAt.x, y: 64, z: mapAt.z, yaw: 90, health: 17, maxHealth: 20, name: `GT-${ALIAS}` }, mobs: [{ u: '-77', type: 'wither', hp: 300, maxHp: 600, x: 5, y: 64, z: 5 }, { u: `-${ALIAS.length}9`, type: 'zombie', x: mapAt.x + 2, y: 64, z: mapAt.z }], players: [{ name: 'Steve', x: 1, y: 64, z: 1 }, { name: 'GT-봇2', x: 40, y: 64, z: 0 }], things: [], items: [{ u: '-3', id: 'dirt', x: 1, y: 64, z: 1 }], leads: [{ u: '-77', p: [0, 0, 0, 1, 1, 1] }], areas: [{ dim: ALIAS === '봇2' ? 'nether' : 'overworld', x1: 1, y1: 60, z1: 1, x2: 4, y2: 63, z2: 9 }] })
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
  if (cmd === '!setplace') { places = { ...places, [rest[0]]: { x: 1, y: 2, z: 3, ...(rest[1] ? { dim: rest[1] } : {}), ...(rest[2] === 'portal' ? { portal: true } : {}) } }; send({ t: 'placesSet', worldKey, places }) }
  if (cmd === '!sendmap') { // a chunk it saw, and where it is (the whole-world map)
    mapAt = { x: Number(rest[0]) || 0, z: Number(rest[1]) || 0 }
    send({ t: 'worldmap', worldKey, name: `${host} · ${world}`, pos: { ...mapAt, dim: 'overworld' }, records: [{ d: 0, x: mapAt.x >> 4, z: mapAt.z >> 4, p: ['grass_block'], b: Buffer.alloc(512, 0).toString('base64') }] })
  }
  if (cmd === '!away3d') away = rest[0] !== 'off' // (left the world, as far as the 3D view goes)
  if (cmd === '!addchest') { const c = { x: Number(rest[1]), y: 64, z: 0, put: [], take: {}, ...(rest[2] ? { jobs: { [rest[2]]: 1, junk: 1 } } : {}) }; send({ t: 'chestsSet', worldKey, chests: { [rest[0]]: c }, set: { [rest[0]]: c }, del: [] }) } // (its own list: only this one)
  if (cmd === '!addfield') { const f = { x1: Number(rest[1]), y1: 64, z1: 0, x2: 9, y2: 64, z2: 9, dim: rest[2], junk: 1 }; send({ t: 'fieldsSet', worldKey, fields: { [rest[0]]: f }, set: { [rest[0]]: f }, del: [] }) }
  if (cmd === '!delchest') send({ t: 'chestsSet', worldKey, chests: {}, set: {}, del: [rest[0]] })
  if (cmd === '!crash') process.exit(3)
})
process.on('disconnect', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
