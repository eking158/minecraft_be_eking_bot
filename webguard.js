// Web page protection (password login) and the Cloudflare quick tunnel that makes the page reachable from
// other networks.
//
// - The password is stored only as a scrypt hash (in data.json, which git ignores). Once a password is set, every
//   page and API call needs a login, from this PC too (through the tunnel everything arrives from localhost).
// - Logins live in memory (a restart logs everyone out) and last 7 days. Wrong passwords are rate limited.
// - Without a password the tunnel refuses to start, and requests that came through a tunnel are refused.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const webapp = require('./webapp')

const SESSION_MS = 7 * 24 * 3600 * 1000
const MIN_PASSWORD = 8

class WebGuard {
  // store: { get: () => {salt, hash} | null, set: (v | null) => void }
  constructor (store, log) {
    this.store = store
    this.log = log
    this.sessions = new Map() // sid -> expires
    this.fails = new Map() // ip -> { count, until }
    this.recentFails = [] // timestamps, all ips (a tunnel hides the real address)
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

  static clientIp (req) {
    const ip = req.socket.remoteAddress || ''
    const loop = /^(127\.|::1$|::ffff:127\.)/.test(ip)
    return (loop && req.headers['cf-connecting-ip']) || ip // through the tunnel: the visitor's address
  }

  static viaTunnel (req) { return !!(req.headers['cf-connecting-ip'] || req.headers['cf-ray']) }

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
  allowed (req) {
    if (this.hasPassword()) return this.authed(req)
    return !WebGuard.viaTunnel(req) // no password: this PC only
  }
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

// ---- Cloudflare quick tunnel: `cloudflared tunnel --url http://127.0.0.1:<port>` gives a random https URL ----
const RACE = 3 // (addresses asked for at once)
class Tunnel {
  constructor ({ port, bin, log, onChange }) {
    this.port = port; this.bin = bin; this.log = log; this.onChange = onChange || (() => {})
    this.runs = new Set(); this.live = null // the cloudflareds running, and the one whose address we use
    this.url = null; this.want = false; this.state = 'off'; this.error = null; this.restarts = 0; this.unregistered = 0
  }

  static findBin (root, configured) {
    for (const p of [configured, path.join(root, 'bin', 'cloudflared')]) if (p && fs.existsSync(p)) return p
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      const p = path.join(dir, 'cloudflared')
      if (dir && fs.existsSync(p)) return p
    }
    return null
  }

  // state: off → starting (cloudflared starting) → waiting (addresses given, none registered yet) → on
  info () { return { state: this.state, url: this.url, error: this.error } }

  set (state, extra = {}) { Object.assign(this, { state }, extra); this.onChange(this.info()) }

  // Several quick tunnels at once: Cloudflare registers an address's name in anything from seconds to a quarter of an
  // hour, or never (cloudflared issue 1835). The first one registered is ours; the others are closed.
  start () {
    if (this.want) return
    if (!this.bin) { this.set('off', { error: 'cloudflared 프로그램이 없어요 (bin/cloudflared)' }); throw new Error(this.error) }
    this.want = true; this.restarts = 0; this.unregistered = 0
    this.runs.clear() // (ones just told to stop: not waited for)
    this.set('starting', { url: null, error: null })
    this.fill()
  }

  fill () { while (this.want && !this.live && this.runs.size < RACE) this.run() }

  run () {
    const p = spawn(this.bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port}`], { stdio: ['ignore', 'pipe', 'pipe'] })
    const r = { p, url: null }; this.runs.add(r)
    const scan = buf => {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(buf))
      if (!m || r.url || !this.runs.has(r)) return
      r.url = m[0]
      if (this.state === 'starting') { this.set('waiting'); this.log('info', '터널 주소를 받았어요. 인터넷에 등록되기를 기다려요 (몇 초~15분)') }
      this.check(r)
    }
    p.stdout.on('data', scan); p.stderr.on('data', scan)
    const gone = why => { // (exit, or an error when it couldn't even start)
      if (!this.runs.delete(r)) return
      const wasLive = this.live === r; if (wasLive) this.live = null
      if (!this.want) { if (!this.runs.size) this.set('off', { url: null }); return }
      if (this.live) return // (one that lost the race)
      if (!r.late && ++this.restarts > 5 * RACE) { // dropped by itself, again and again
        if (this.runs.size) return
        this.want = false; this.set('off', { url: null, error: `터널이 계속 꺼져요 (${why})` }); this.log('error', this.error); return
      }
      if (wasLive) { this.set('starting', { url: null }); this.log('warn', `터널이 꺼졌어요 (${why}). 10초 후 다시 켜요 (주소가 바뀌어요)`) }
      setTimeout(() => this.fill(), 10000)
    }
    p.on('error', err => { this.log('error', `터널 실행 실패: ${err.message}`); gone(err.message) })
    p.on('exit', code => gone(`코드 ${code}`))
  }

  async check (r) {
    const found = await webapp.waitForName(new URL(r.url).hostname, () => this.live || !this.runs.has(r))
    if (this.live || !this.want || !this.runs.has(r)) return
    // not registered in 20 minutes: another address instead, 3 rounds at most, in case it's only this PC that can't ask 1.1.1.1
    if (!found && ++this.unregistered <= 3 * RACE) { r.late = true; this.log('warn', '터널 주소 하나가 인터넷에 등록되지 않아서 새 주소로 바꿔요'); this.kill(r); return }
    this.live = r; this.restarts = 0; this.unregistered = 0
    for (const o of this.runs) if (o !== r) this.kill(o)
    this.set('on', { url: r.url })
    this.log('info', `외부 접속 주소(터널): ${r.url}`)
  }

  kill (r) { try { r.p.kill() } catch {} }

  stop () {
    this.want = false; this.live = null
    if (this.runs.size) for (const r of this.runs) this.kill(r); else this.set('off', { url: null })
  }
}

// ---- shared by bot.js (one bot on its own) and manager.js (the page in front of several bots) ----

const sendJson = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(obj)) }

// JSON only: browsers must preflight a cross-site JSON POST, which these servers never approve,
// so other websites can't change anything through your browser. handle(body) may return a promise.
function readJson (req, res, handle, max = 20000) { // (max: a bigger body for the few that need it — a skin picture)
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { error: 'JSON 으로 보내주세요' })
  let body = ''
  req.on('data', c => { body += c; if (body.length > max) req.destroy() })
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
    if (!guard.hasPassword()) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('비밀번호가 정해지지 않아서 외부에서는 열 수 없어요'); return true }
    if (isApi(pathname)) { sendJson(res, 401, { error: '로그인이 필요해요', login: true }); return true }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(LOGIN_PAGE); return true
  }
  if (pathname === '/api/logout' && req.method === 'POST') { guard.logout(req); sendJson(res, 200, { ok: true }, { 'set-cookie': 'botsid=; Path=/; Max-Age=0' }); return true }
  return false
}

// One web page's password guard and tunnel, with the !webpass / !tunnel commands and the tunnel switch on the page.
// web() is where its settings live (data.web or mgr.web), setWeb(v) replaces and saves them, announce(text) tells
// the Discord channel a new tunnel address.
const WAITING = 'waiting'; const STATE_KO = { starting: '켜는 중', waiting: '주소가 인터넷에 등록되기를 기다리는 중', off: '꺼짐' }
function webSetup ({ port, root, cloudflaredPath, prefix, log, web, setWeb, announce }) {
  const cur = () => web() || {}
  // the removed fixed-address tunnel's token (a secret) and address, left in saved settings: drop them
  if ('tunnelToken' in cur() || 'tunnelUrl' in cur()) { const { tunnelToken, tunnelUrl, ...rest } = cur(); setWeb(rest) }
  const guard = new WebGuard({ get: () => cur().password || null, set: v => setWeb({ ...cur(), password: v }) }, log)
  let toldUrl = null // a new tunnel address (the free tunnel's changes every time it starts): tell the channel once
  const tunnel = new Tunnel({
    port,
    bin: Tunnel.findBin(root, cloudflaredPath),
    log,
    onChange: info => {
      if (info.state !== 'on') publishApp(info.state === 'off' ? null : WAITING)
      if (info.state !== 'on' || !info.url || info.url === toldUrl) return
      toldUrl = info.url
      publishApp(info.url)
      announce(`🌐 웹 페이지 주소가 바뀌었어요: ${info.url} (비밀번호로 로그인)`)
    }
  })
  const setWanted = on => setWeb({ ...cur(), tunnel: on })

  // the phone shortcut (webapp.js): { repo, key } in the settings; each new address (or "off", or "waiting for one") goes up to it
  let wanted; let publishing = Promise.resolve()
  function publishApp (url, app = cur().app) {
    if (!app || url === wanted) return
    wanted = url
    publishing = publishing.then(async () => {
      if (url !== wanted) return // (a newer one is already waiting)
      await webapp.publish(app.repo, url === WAITING ? { wait: true } : url ? webapp.seal(app.key, url) : { off: true })
      log('info', `바로가기에 ${url === WAITING ? "'주소 기다리는 중'을" : url ? '새 주소를' : '꺼짐을'} 올렸어요`)
    }).catch(err => { if (url === wanted) wanted = undefined; log('warn', `바로가기 주소를 못 올렸어요: ${err.message}`) })
  }
  const appLink = () => cur().app ? `${webapp.pageUrl(cur().app.repo)}#${cur().app.key}` : null
  // !webapp [<GitHub repository>|off] → the answer
  function webappCommand (arg) {
    if (/^(off|끔)$/i.test(arg)) {
      publishApp(null); wanted = undefined; const { app, ...rest } = cur(); setWeb(rest)
      return '바로가기를 껐어요. 다시 켜면 새 링크가 나오고 예전 링크는 못 써요'
    }
    if (arg) {
      if (!webapp.repoOf(arg)) throw new Error(`GitHub 저장소 주소를 적어주세요: ${prefix}webapp git@github.com:<계정>/<저장소>.git`)
      setWeb({ ...cur(), app: { repo: arg, key: cur().app?.repo === arg ? cur().app.key : webapp.newKey() } })
      wanted = undefined; const now = tunnel.info(); publishApp(now.state === 'on' ? now.url : now.state === 'off' ? null : WAITING)
    }
    if (!cur().app) return `바로가기 없음. GitHub 에 빈 공개 저장소를 만들고: ${prefix}webapp git@github.com:<계정>/<저장소>.git`
    return `휴대폰 바로가기 링크 (열고 "홈 화면에 추가"): ${appLink()} · 처음 한 번은 GitHub 저장소 Settings → Pages 에서 main 브랜치를 켜야 열려요`
  }
  function startTunnel (by) {
    if (!guard.hasPassword()) throw new Error(`먼저 웹 비밀번호를 정해주세요: 터미널에서 ${prefix}webpass <8글자 이상>`)
    tunnel.bin = tunnel.bin || Tunnel.findBin(root, cloudflaredPath)
    tunnel.start(); setWanted(true)
    log('info', `터널 켜기 (${by})`)
    return '터널을 켜는 중이에요. 주소가 인터넷에 등록되면 나와요 (몇 초~15분, 웹 페이지 / 로그)'
  }
  function stopTunnel () { tunnel.stop(); setWanted(false) }
  // the tunnel was on when we stopped last time: on again
  function autoStart () { if (cur().tunnel && guard.hasPassword()) { try { tunnel.start() } catch (err) { log('warn', `터널을 못 켰어요: ${err.message}`) } } }
  // POST /api/tunnel { on }
  function tunnelPost (req, b) {
    if (b.on) return { ok: true, message: startTunnel('웹') }
    stopTunnel()
    return { ok: true, message: '터널을 껐어요' + (WebGuard.viaTunnel(req) ? ' (이 페이지도 곧 끊겨요)' : '') }
  }
  // !webpass [<password>|off] → the answer (throws if the password is too short)
  function webpassCommand (arg) {
    if (/^(off|끔)$/i.test(arg)) { if (tunnel.want) tunnel.stop(); guard.setPassword(null); return '웹 비밀번호를 지웠어요 (이 PC에서만 열려요, 터널도 껐어요)' }
    if (!arg) return `웹 비밀번호: ${guard.hasPassword() ? '설정됨' : '없음'} (${prefix}webpass <8글자 이상> / ${prefix}webpass off)`
    guard.setPassword(arg); return '웹 비밀번호를 바꿨어요. 로그인한 사람은 모두 다시 로그인해야 해요'
  }
  // !tunnel [on|off] → the answer
  function tunnelCommand (args) {
    const arg = args.join(' ')
    if (/^(on|켬|켜)$/i.test(arg)) return startTunnel('터미널')
    if (/^(off|끔|꺼)$/i.test(arg)) { stopTunnel(); return '터널을 껐어요' }
    const t = tunnel.info()
    return `터널: ${t.state === 'on' ? '켜짐 ' + t.url : t.state === 'off' ? '꺼짐' : STATE_KO[t.state]}${t.error ? ' (' + t.error + ')' : ''} (${prefix}tunnel on/off)`
  }
  return { guard, tunnel, startTunnel, stopTunnel, autoStart, tunnelPost, webpassCommand, tunnelCommand, webappCommand, appLink }
}

module.exports = { WebGuard, Tunnel, STATE_KO, LOGIN_PAGE, MIN_PASSWORD, sendJson, readJson, guardRequest, webSetup }
