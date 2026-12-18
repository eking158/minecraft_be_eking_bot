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
// With a token from a Cloudflare named tunnel (Zero Trust → Networks → Tunnels, public hostname pointing at
// http://localhost:<port>) the address never changes: `cloudflared tunnel run --token <token>`.
class Tunnel {
  constructor ({ port, bin, log, onChange, named }) {
    this.port = port; this.bin = bin; this.log = log; this.onChange = onChange || (() => {})
    this.named = named || (() => null) // () => { token, url } | null
    this.proc = null; this.url = null; this.want = false; this.state = 'off'; this.error = null; this.restarts = 0
  }

  static findBin (root, configured) {
    for (const p of [configured, path.join(root, 'bin', 'cloudflared')]) if (p && fs.existsSync(p)) return p
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      const p = path.join(dir, 'cloudflared')
      if (dir && fs.existsSync(p)) return p
    }
    return null
  }

  info () { return { state: this.state, url: this.url, error: this.error } }

  set (state, extra = {}) { Object.assign(this, { state }, extra); this.onChange(this.info()) }

  start () {
    if (this.proc) return
    if (!this.bin) { this.set('off', { error: 'cloudflared 프로그램이 없어요 (bin/cloudflared)' }); throw new Error(this.error) }
    this.want = true
    this.set('starting', { url: null, error: null })
    const named = this.named()
    // the token goes in through the environment (TUNNEL_TOKEN), so it doesn't show up in the process list
    const args = named?.token ? ['tunnel', '--no-autoupdate', 'run'] : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port}`]
    const env = named?.token ? { ...process.env, TUNNEL_TOKEN: named.token } : process.env
    const p = this.proc = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
    const scan = buf => {
      if (named?.token) { // fixed address: up once cloudflared has registered a connection
        if (/Registered tunnel connection/i.test(String(buf)) && this.state !== 'on') {
          this.restarts = 0
          this.set('on', { url: named.url || '(고정 주소: Cloudflare 에서 정한 주소)' })
          this.log('info', `외부 접속 주소(고정 터널): ${this.url}`)
        }
        return
      }
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(buf))
      if (m && this.url !== m[0]) {
        this.restarts = 0
        this.set('on', { url: m[0] })
        this.log('info', `외부 접속 주소(터널): ${m[0]}`)
      }
    }
    p.stdout.on('data', scan); p.stderr.on('data', scan)
    p.on('error', err => { this.log('error', `터널 실행 실패: ${err.message}`); this.error = err.message })
    p.on('exit', code => {
      this.proc = null
      if (!this.want) { this.set('off', { url: null }); return }
      // dropped by itself: try again a few times
      if (++this.restarts > 5) { this.want = false; this.set('off', { url: null, error: `터널이 계속 꺼져요 (코드 ${code})` }); this.log('error', this.error); return }
      this.set('starting', { url: null })
      this.log('warn', `터널이 꺼졌어요 (코드 ${code}). 10초 후 다시 켜요${this.named()?.token ? '' : ' (주소가 바뀌어요)'}`)
      setTimeout(() => { if (this.want && !this.proc) this.start() }, 10000)
    })
  }

  stop () {
    this.want = false
    if (this.proc) { try { this.proc.kill() } catch {} } else this.set('off', { url: null })
  }
}

module.exports = { WebGuard, Tunnel, LOGIN_PAGE, MIN_PASSWORD }
