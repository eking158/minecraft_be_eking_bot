// Web page protection (password login).
//
// - The password is stored only as a scrypt hash (in data.json, which git ignores). Once a password is set, every
//   page and API call needs a login, from this PC too.
// - Logins live in memory (a restart logs everyone out) and last 7 days. Wrong passwords are rate limited.
const crypto = require('crypto')

const SESSION_MS = 7 * 24 * 3600 * 1000
const MIN_PASSWORD = 8

class WebGuard {
  // store: { get: () => {salt, hash} | null, set: (v | null) => void }
  constructor (store, log) {
    this.store = store
    this.log = log
    this.sessions = new Map() // sid -> expires
    this.fails = new Map() // ip -> { count, until }
    this.recentFails = [] // timestamps, all ips
  }

  hasPassword () { return !!this.store.get()?.hash }

  setPassword (pw) {
    if (pw == null) { this.store.set(null); this.sessions.clear(); return }
    if (String(pw).length < MIN_PASSWORD) throw new Error(`비밀번호는 ${MIN_PASSWORD}글자 이상이어야 해요`)
    const salt = crypto.randomBytes(16).toString('hex')
    const hash = crypto.scryptSync(String(pw), salt, 32).toString('hex')
    this.store.set({ salt, hash })
    this.sessions.clear() // everyone logs in again with the new one
  }

  check (pw) {
    const s = this.store.get()
    if (!s?.hash) return false
    const got = crypto.scryptSync(String(pw ?? ''), s.salt, 32)
    return crypto.timingSafeEqual(got, Buffer.from(s.hash, 'hex'))
  }

  static clientIp (req) { return req.socket.remoteAddress || '' }

  // the current password again, before a sensitive change (same wrong-password limits as the login):
  // { ok } or { error, retryAfterSec }
  verify (req, pw) { return this.passwordTry(req, pw, '비밀번호 확인') }

  // { ok, cookie } or { error, retryAfterSec }
  login (req, pw) {
    const r = this.passwordTry(req, pw, '웹 로그인')
    if (!r.ok) return r
    const sid = crypto.randomBytes(32).toString('hex')
    this.sessions.set(sid, Date.now() + SESSION_MS)
    this.log('info', `웹 로그인 (${WebGuard.clientIp(req)})`)
    return { ok: true, cookie: `botsid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` }
  }

  passwordTry (req, pw, what) {
    const ip = WebGuard.clientIp(req)
    const now = Date.now()
    const f = this.fails.get(ip)
    this.recentFails = this.recentFails.filter(t => now - t < 3600e3)
    if ((f && f.until > now) || this.recentFails.length >= 30) {
      const retry = f && f.until > now ? Math.ceil((f.until - now) / 1000) : 600
      return { error: `너무 많이 틀렸어요. ${retry}초 후에 다시 해보세요`, retryAfterSec: retry }
    }
    if (!this.check(pw)) {
      const n = (f?.count || 0) + 1
      this.fails.set(ip, { count: n, until: n >= 5 ? now + 5 * 60e3 : 0 })
      this.recentFails.push(now)
      this.log('warn', `${what} 실패 (${ip}, ${n}번째)`)
      return { error: '비밀번호가 틀렸어요' }
    }
    this.fails.delete(ip)
    return { ok: true }
  }

  sid (req) {
    const m = /(?:^|;\s*)botsid=([0-9a-f]{64})/.exec(req.headers.cookie || '')
    return m ? m[1] : null
  }

  authed (req) {
    const sid = this.sid(req)
    const exp = sid && this.sessions.get(sid)
    if (!exp) return false
    if (exp < Date.now()) { this.sessions.delete(sid); return false }
    return true
  }

  logout (req) { const sid = this.sid(req); if (sid) this.sessions.delete(sid) }

  // may this request see the page / call the API?
  allowed (req) { return !this.hasPassword() || this.authed(req) }
}

const LOGIN_PAGE = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>봇 로그인</title>
<style>
  :root { color-scheme: light dark; --bg: #f4f5f7; --card: #fff; --fg: #1d1f23; --muted: #6b7280; --accent: #2f7d4f; --err: #b42318; }
  @media (prefers-color-scheme: dark) { :root { --bg: #15171a; --card: #1f2226; --fg: #e8eaed; --muted: #9aa0a6; --accent: #4caf78; --err: #f97066; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; padding: 16px; box-sizing: border-box; }
  form { background: var(--card); padding: 24px; border-radius: 12px; width: 100%; max-width: 320px; box-shadow: 0 2px 12px #0002; }
  h1 { font-size: 18px; margin: 0 0 4px; } p { color: var(--muted); margin: 0 0 16px; font-size: 13px; }
  input, button { width: 100%; box-sizing: border-box; padding: 10px; font: inherit; border-radius: 8px; }
  input { border: 1px solid #8884; background: transparent; color: inherit; margin-bottom: 10px; }
  button { border: 0; background: var(--accent); color: #fff; cursor: pointer; }
  #msg { color: var(--err); min-height: 1.5em; margin: 8px 0 0; font-size: 13px; }
</style></head>
<body><form id="f"><h1>Minecraft 봇</h1><p>상태 페이지 비밀번호를 입력하세요</p>
<input type="password" id="pw" autocomplete="current-password" autofocus required>
<button>로그인</button><div id="msg"></div></form>
<script>
document.getElementById('f').addEventListener('submit', async e => {
  e.preventDefault()
  const msg = document.getElementById('msg'); msg.textContent = ''
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('pw').value }) })
    const d = await r.json()
    if (!r.ok) throw new Error(d.error || '로그인 실패')
    location.replace('/')
  } catch (err) { msg.textContent = err.message }
})
</script></body></html>`

// ---- shared by bot.js (one bot on its own) and manager.js (the page in front of several bots) ----

const sendJson = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)) }

// JSON only: browsers must preflight a cross-site JSON POST, which these servers never approve,
// so other websites can't change anything through your browser. handle(body) may return a promise.
function readJson (req, res, handle) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { error: 'JSON 으로 보내주세요' })
  let body = ''
  req.on('data', c => { body += c; if (body.length > 20000) req.destroy() })
  req.on('end', async () => {
    try { sendJson(res, 200, await handle(JSON.parse(body || '{}'))) } catch (err) { sendJson(res, 400, { error: err.message }) }
  })
}

// login, the login page for anyone not logged in, and logout. true = answered here (the caller stops).
// isApi(pathname): which paths answer 401 JSON instead of the login page
function guardRequest (guard, req, res, pathname, isApi) {
  if (pathname === '/api/login' && req.method === 'POST') {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) { sendJson(res, 415, { error: 'JSON 으로 보내주세요' }); return true }
    if (!guard.hasPassword()) { sendJson(res, 400, { error: '비밀번호가 정해지지 않았어요' }); return true }
    let body = ''
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy() })
    req.on('end', () => {
      let pw = ''
      try { pw = JSON.parse(body).password } catch {}
      const r = guard.login(req, pw)
      if (r.ok) sendJson(res, 200, { ok: true }, { 'set-cookie': r.cookie }); else sendJson(res, r.retryAfterSec ? 429 : 401, { error: r.error })
    })
    return true
  }
  if (!guard.allowed(req)) {
    if (isApi(pathname)) { sendJson(res, 401, { error: '로그인이 필요해요', login: true }); return true }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(LOGIN_PAGE); return true
  }
  if (pathname === '/api/logout' && req.method === 'POST') { guard.logout(req); sendJson(res, 200, { ok: true }, { 'set-cookie': 'botsid=; Path=/; Max-Age=0' }); return true }
  return false
}

// One web page's password guard, with the !webpass command. web() is where its settings live (data.web or
// mgr.web), setWeb(v) replaces and saves them.
function webSetup ({ prefix, log, web, setWeb }) {
  const cur = () => web() || {}
  // settings left from the removed Cloudflare tunnel (its token is a secret): drop them
  if (['tunnel', 'tunnelToken', 'tunnelUrl'].some(k => k in cur())) { const { tunnel, tunnelToken, tunnelUrl, ...rest } = cur(); setWeb(rest) }
  const guard = new WebGuard({ get: () => cur().password || null, set: v => setWeb({ ...cur(), password: v }) }, log)
  // !webpass [<password>|off] → the answer (throws if the password is too short)
  function webpassCommand (arg) {
    if (/^(off|끔)$/i.test(arg)) { guard.setPassword(null); return '웹 비밀번호를 지웠어요' }
    if (!arg) return `웹 비밀번호: ${guard.hasPassword() ? '설정됨' : '없음'} (${prefix}webpass <8글자 이상> / ${prefix}webpass off)`
    guard.setPassword(arg); return '웹 비밀번호를 바꿨어요. 로그인한 사람은 모두 다시 로그인해야 해요'
  }
  return { guard, webpassCommand }
}

module.exports = { WebGuard, LOGIN_PAGE, MIN_PASSWORD, sendJson, readJson, guardRequest, webSetup }
