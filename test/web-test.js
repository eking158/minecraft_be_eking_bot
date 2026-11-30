// Web page: password login, rate limit, tunnel (fake cloudflared), connect / disconnect.  Run: node test/web-test.js
const fs = require('fs'); const path = require('path'); const os = require('os')
const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cfd-')), 'cloudflared')
fs.writeFileSync(fake, '#!/bin/sh\necho "INF |  https://test-tunnel-abc.trycloudflare.com  |" >&2\nexec sleep 600\n', { mode: 0o755 })
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18092, config: { cloudflaredPath: fake, reconnectDelaySec: 1 } })
const { check, done } = tester(m.print)
const URL0 = 'http://127.0.0.1:18092'
const req = (p, { body, cookie, headers = {} } = {}) => fetch(URL0 + p, {
  method: body ? 'POST' : 'GET',
  headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined
})
const term = cmd => new Promise(resolve => { const out = []; global.__botGlobal.globalCommand(cmd, msg => out.push(msg)); setTimeout(() => resolve(out.join(' | ')), 300) })

;(async () => {
  await m.spawn()
  let r = await req('/api/status'); let d = await r.json()
  check('no password: open on this PC', r.status === 200 && d.conn.status === 'connected' && d.web.password === false)
  r = await req('/api/status', { headers: { 'cf-connecting-ip': '1.2.3.4' } })
  check('no password: refused through the tunnel', r.status === 403)
  check('tunnel refuses to start without a password', (await term('tunnel on')).includes('webpass'))
  check('short password refused', (await term('webpass 1234')).includes('8글자'))
  check('password set', (await term('webpass correct-horse')).includes('바꿨어요'))
  check('stored only as a hash', !fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8').includes('correct-horse'))
  r = await req('/api/status')
  check('now the API needs a login', r.status === 401)
  r = await req('/')
  check('and the page shows the login form', (await r.text()).includes('비밀번호를 입력'))
  r = await req('/api/login', { body: { password: 'wrong' } })
  check('wrong password: 401', r.status === 401)
  r = await req('/api/login', { body: { password: 'correct-horse' } })
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0]
  check('right password: session cookie (HttpOnly, SameSite=Strict)', r.status === 200 && /^botsid=[0-9a-f]{64}$/.test(cookie) && /HttpOnly/.test(r.headers.get('set-cookie')) && /SameSite=Strict/.test(r.headers.get('set-cookie')))
  r = await req('/api/status', { cookie }); d = await r.json()
  check('logged in: status works', r.status === 200 && d.web.password === true)
  r = await req('/api/login', { body: { password: 'correct-horse' }, headers: { 'content-type': 'text/plain' } })
  check('login must be JSON (no cross-site form posts)', r.status === 415)
  for (let i = 0; i < 5; i++) await req('/api/login', { body: { password: 'nope' }, headers: { 'cf-connecting-ip': '9.9.9.9' } })
  r = await req('/api/login', { body: { password: 'correct-horse' }, headers: { 'cf-connecting-ip': '9.9.9.9' } })
  check('5 wrong tries: locked out, even with the right one', r.status === 429)
  r = await req('/api/login', { body: { password: 'correct-horse' }, headers: { 'cf-connecting-ip': '8.8.8.8' } })
  check('other visitors are not locked out', r.status === 200)

  // tunnel
  r = await req('/api/tunnel', { body: { on: true }, cookie })
  await m.wait(800)
  d = await (await req('/api/status', { cookie })).json()
  check('tunnel: starts and shows its address', d.web.tunnel.state === 'on' && d.web.tunnel.url === 'https://test-tunnel-abc.trycloudflare.com', JSON.stringify(d.web.tunnel))
  await req('/api/tunnel', { body: { on: false }, cookie }); await m.wait(500)
  d = await (await req('/api/status', { cookie })).json()
  check('tunnel: turns off', d.web.tunnel.state === 'off')

  // leave / join
  const firstClient = m.client
  r = await req('/api/disconnect', { body: {}, cookie }); await m.wait(1800)
  d = await (await req('/api/status', { cookie })).json()
  check('disconnect: left and stays out (no reconnect)', d.connected === false && d.conn.status === 'offline' && m.client === firstClient, d.conn.status)
  r = await req('/api/connect', { body: { host: 'Lee GerMer' }, cookie }); const cm = await r.json(); await m.wait(500)
  d = await (await req('/api/status', { cookie })).json()
  check('connect: joins again, remembers the chosen friend', m.client !== firstClient && d.conn.status === 'connecting' && d.conn.target === 'Lee GerMer', `${cm.message} / ${d.conn.status}`)
  r = await req('/api/logout', { body: {}, cookie })
  check('logout: session ends', (await req('/api/status', { cookie })).status === 401)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
