// Web page: password login, rate limit, connect / disconnect.  Run: node test/web-test.js
const fs = require('fs'); const path = require('path')
const { loadBot, tester } = require('./mock')
const m = loadBot({ port: 18092, config: { reconnectDelaySec: 1 } })
const { check, done } = tester(m.print)
const URL0 = 'http://127.0.0.1:18092'
const req = (p, { body, cookie, headers = {}, base = URL0 } = {}) => fetch(base + p, {
  method: body ? 'POST' : 'GET',
  headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined
})
const term = cmd => new Promise(resolve => { const out = []; global.__botGlobal.globalCommand(cmd, msg => out.push(msg)); setTimeout(() => resolve(out.join(' | ')), 300) })

;(async () => {
  await m.spawn()
  let r = await req('/api/status'); let d = await r.json()
  check('no password: open on this PC', r.status === 200 && d.conn.status === 'connected' && d.web.password === false)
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
  const V6 = 'http://[::1]:18092' // another address (::1) for the lockout
  for (let i = 0; i < 5; i++) await req('/api/login', { body: { password: 'nope' }, base: V6 })
  r = await req('/api/login', { body: { password: 'correct-horse' }, base: V6 })
  check('5 wrong tries: locked out, even with the right one', r.status === 429)
  r = await req('/api/login', { body: { password: 'correct-horse' } })
  check('other visitors are not locked out', r.status === 200)
  d = await (await req('/api/status', { cookie })).json()
  check('no tunnel left in the status', !('tunnel' in d.web) && (await req('/api/tunnel', { body: { on: true }, cookie })).status !== 200)
  check('!tunnel is gone', !(await term('tunnel on')).includes('터널'))

  // leave / join
  const firstClient = m.client
  r = await req('/api/disconnect', { body: {}, cookie }); await m.wait(1800)
  d = await (await req('/api/status', { cookie })).json()
  check('disconnect: left and stays out (no reconnect)', d.connected === false && d.conn.status === 'offline' && m.client === firstClient, d.conn.status)
  r = await req('/api/connect', { body: { host: 'Lee GerMer' }, cookie }); const cm = await r.json(); await m.wait(500)
  d = await (await req('/api/status', { cookie })).json()
  check('connect: joins again, remembers the chosen friend', m.client !== firstClient && d.conn.status === 'connecting' && d.conn.target === 'Lee GerMer', `${cm.message} / ${d.conn.status}`)
  // Xbox account: device-code login, switch, logout (fake Authflow in mock.js)
  const AUTH = path.join(m.tmp, 'auth-cache')
  const cacheFiles = () => fs.readdirSync(AUTH)
  const acct = async () => (await (await req('/api/status', { cookie })).json()).account
  const accountApi = async (action, c = cookie) => { const res = await req('/api/account', { body: { action }, cookie: c }); return { status: res.status, text: await res.text() } }
  await m.spawn() // in the world as the first account
  await m.waitFor(() => global.__botGlobal.account.info().gamertag, 3000)
  let a = await acct()
  check('account: shows the logged-in gamertag', a.loggedIn === true && a.gamertag === 'Yee 158' && a.login === null, JSON.stringify(a))
  check('account API needs the web login', (await accountApi('login', '')).status === 401)
  r = await req('/api/account', { body: { action: 'login' }, cookie, headers: { 'content-type': 'text/plain' } })
  check('account API must be JSON', r.status === 415)
  let res = await accountApi('login'); let j = JSON.parse(res.text)
  check('login: shows the device code and microsoft.com/link', res.status === 200 && j.account.login.state === 'code' && j.account.login.code === 'TEST-CODE' && /microsoft\.com\/link/.test(j.account.login.url) && j.account.login.expiresInSec > 0, res.text)
  await accountApi('login')
  check('login twice: still one login running', m.pendingAuth.length === 1, String(m.pendingAuth.length))
  res = await accountApi('cancel'); await m.wait(100)
  a = await acct()
  check('cancel: stops it, old account untouched', a.login.state === 'cancelled' && m.pendingAuth.length === 0 && a.gamertag === 'Yee 158' && a.loggedIn, JSON.stringify(a))
  const clientBefore = m.client
  res = await accountApi('login')
  check('login again works after cancel', JSON.parse(res.text).account.login.state === 'code')
  m.approveLogin('New Bot')
  await m.waitFor(() => m.client !== clientBefore, 4000)
  a = await acct()
  const saved = JSON.parse(fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8')).xbox
  check('switch: new gamertag shown, login done', a.gamertag === 'New Bot' && a.loggedIn && a.login.state === 'done' && a.login.gamertag === 'New Bot', JSON.stringify(a))
  check('switch: old account tokens deleted (one account kept)', cacheFiles().length === 1 && /^web-/.test(saved.key), cacheFiles().join(','))
  check('switch: bot rejoins as the new account', m.client !== clientBefore && global.__botGlobal.shared.offline === false)
  const everything = (await (await req('/api/status', { cookie })).text()) + res.text + fs.readFileSync(path.join(m.tmp, 'data.json'), 'utf8')
  check('tokens never reach the page (or data.json)', !/SECRET|XSTS|access_token|refresh_token/i.test(everything))
  await m.spawn()
  res = await accountApi('logout'); await m.wait(300)
  a = await acct(); d = await (await req('/api/status', { cookie })).json()
  check('logout: tokens deleted, no gamertag, bot left and stays out', !a.loggedIn && a.gamertag === null && cacheFiles().length === 0 && d.conn.status === 'offline' && !d.connected, JSON.stringify(a) + d.conn.status)
  const clientOut = m.client
  await req('/api/connect', { body: {}, cookie }); await m.wait(200)
  a = await acct()
  check('connect while logged out: the bot\'s own code shows on the page', a.login?.state === 'code' && a.login.source === 'bot' && a.login.code === 'TEST-CODE', JSON.stringify(a))
  m.approveLogin('Third Bot')
  await m.waitFor(() => m.client !== clientOut, 3000)
  await m.waitFor(() => global.__botGlobal.account.info().gamertag, 3000)
  a = await acct()
  check('and finishing it logs in and joins', m.client !== clientOut && a.loggedIn && a.gamertag === 'Third Bot' && a.login.state === 'done', JSON.stringify(a))
  res = await accountApi('nope')
  check('unknown action: 400', res.status === 400)

  r = await req('/api/logout', { body: {}, cookie })
  check('logout: session ends', (await req('/api/status', { cookie })).status === 401)
  m.cleanup()
  process.exit(done() ? 1 : 0)
})().catch(e => { m.print(e); process.exit(1) })
