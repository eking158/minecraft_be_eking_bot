// The Xbox (Microsoft) account the bot plays as, and logging in / out of it from the web page.
//
// - Tokens stay in auth-cache/ (prismarine-auth files named "<sha1(key) first 6>_<kind>-cache.json"). Nothing here
//   ever hands a token out: info() only reports whether a login exists, the gamertag, and a device-code login's
//   code + link while one is running.
// - One account at a time: when a new login succeeds, the old account's cache files are deleted.
// - Login uses the Microsoft device-code flow: the page shows a code, you open https://microsoft.com/link and enter it.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

// prismarine-auth's cache file prefix for a username
const cacheHash = name => crypto.createHash('sha1').update(name ?? '', 'binary').digest('hex').slice(0, 6)
const newKey = () => `web-${crypto.randomBytes(4).toString('hex')}`

class XboxAccount {
  // store: { get: () => { key, gamertag } | null, set: v => void }
  // makeAuthflow(key, onCode) -> Authflow; fetchProfile(authflow) -> Promise<{ gamertag, xuid }>
  // onLogin({ gamertag }) after a web login succeeded; onLogout() after logging out; onCancelBot() when the bot's own
  // pending login was cancelled from the web
  constructor ({ dir, store, defaultKey, makeAuthflow, fetchProfile, log, onLogin, onLogout, onCancelBot }) {
    Object.assign(this, { dir, store, defaultKey: defaultKey || 'bot', makeAuthflow, fetchProfile, log })
    this.onLogin = onLogin || (() => {}); this.onLogout = onLogout || (() => {}); this.onCancelBot = onCancelBot || (() => {})
    this.flow = null // the current / last device-code login
  }

  // the cache name the bot logs in with
  key () { return this.store.get()?.key || this.defaultKey }

  cacheFiles (key) {
    const prefix = cacheHash(key) + '_'
    try { return fs.readdirSync(this.dir).filter(f => f.startsWith(prefix) && f.endsWith('-cache.json')) } catch { return [] }
  }

  hasLogin (key = this.key()) { return this.cacheFiles(key).length > 0 }

  forget (key) {
    for (const f of this.cacheFiles(key)) { try { fs.unlinkSync(path.join(this.dir, f)) } catch {} }
  }

  pending () { return !!this.flow && (this.flow.state === 'waiting' || this.flow.state === 'code') }

  // safe to send to the web page: no tokens, only the code while it is needed
  info () {
    const a = this.store.get(); const key = this.key(); const f = this.flow
    return {
      loggedIn: this.hasLogin(key),
      gamertag: (a && (a.key || this.defaultKey) === key && a.gamertag) || null,
      login: f
        ? {
            state: f.state, // waiting (asking Microsoft for a code) | code | done | error | cancelled
            source: f.source, // web: started on the page | bot: the bot needed a login on its own
            code: f.state === 'code' ? f.code : null,
            url: f.state === 'code' ? f.url : null,
            expiresInSec: f.state === 'code' && f.expiresAt ? Math.max(0, Math.round((f.expiresAt - Date.now()) / 1000)) : null,
            gamertag: f.gamertag || null,
            error: f.error || null
          }
        : null
    }
  }

  static codeFields (d) {
    return { state: 'code', code: String(d.user_code || ''), url: String(d.verification_uri || 'https://microsoft.com/link'), expiresAt: Date.now() + (Number(d.expires_in) || 900) * 1000 }
  }

  // the bot itself found no (valid) login and Microsoft gave it a code: show that one on the page too
  noteBotCode (d, authflow) {
    if (this.flow?.source === 'web' && this.pending()) return // the page's own login is running; it wins
    this.flow = { source: 'bot', authflow, ...XboxAccount.codeFields(d) }
  }

  // the bot's own login finished (err = null when it worked)
  botLoginDone (err) {
    const f = this.flow
    if (!f || f.source !== 'bot' || !this.pending()) return
    if (err) Object.assign(f, { state: 'error', error: err.message || String(err) })
    else f.state = 'done'
    f.authflow = null
  }

  // after the bot logged in: remember the gamertag for the page if we don't know it yet
  async learnProfile (authflow, key) {
    const a = this.store.get()
    if (a?.gamertag && (a.key || this.defaultKey) === key) return
    try {
      const p = await this.fetchProfile(authflow)
      if (this.key() !== key || !p?.gamertag) return
      this.store.set({ key, gamertag: p.gamertag, xuid: p.xuid || null })
      if (this.flow?.source === 'bot' && this.flow.state === 'done') this.flow.gamertag = p.gamertag
    } catch {}
  }

  // start a device-code login for a (new) account. Resolves with info() once the code is known (or it failed).
  async startLogin (by) {
    if (this.pending()) return this.info() // one at a time (also reuses the bot's own pending code)
    const key = newKey()
    const flow = this.flow = { source: 'web', state: 'waiting', key }
    this.log('info', `Xbox 계정 로그인 시작 (${by})`)
    let gotCode
    const codeShown = new Promise(resolve => { gotCode = resolve })
    flow.authflow = this.makeAuthflow(key, d => {
      if (this.flow !== flow || flow.cancelled) return
      Object.assign(flow, XboxAccount.codeFields(d))
      this.log('auth', `웹에서 Xbox 로그인 중: ${flow.url} 에서 코드를 입력하세요 (코드는 웹 페이지에 표시돼요)`)
      gotCode()
    })
    flow.done = (async () => {
      try {
        await flow.authflow.getXboxToken()
        if (flow.cancelled) { this.forget(key); return }
        const p = await this.fetchProfile(flow.authflow).catch(() => null)
        if (flow.cancelled) { this.forget(key); return }
        const old = this.key()
        this.store.set({ key, gamertag: p?.gamertag || null, xuid: p?.xuid || null })
        if (old !== key) this.forget(old) // one account only: drop the old one's tokens
        Object.assign(flow, { state: 'done', gamertag: p?.gamertag || null, authflow: null })
        this.log('info', `Xbox 계정 로그인 완료: ${p?.gamertag || '(게이머태그 확인 실패)'}. 이 계정으로 다시 접속해요`)
        this.onLogin({ gamertag: p?.gamertag || null })
      } catch (err) {
        this.forget(key)
        if (flow.cancelled) return
        Object.assign(flow, { state: 'error', error: err.message || String(err), authflow: null })
        this.log('error', `Xbox 계정 로그인 실패: ${flow.error}`)
      } finally { gotCode() }
    })()
    await Promise.race([codeShown, new Promise(resolve => setTimeout(resolve, 15000))])
    return this.info()
  }

  cancel (by) {
    const f = this.flow
    if (!this.pending()) return false
    f.cancelled = true
    f.state = 'cancelled'
    if (f.authflow?.msa) f.authflow.msa.polling = false // stops prismarine-auth's device-code polling
    f.authflow = null
    this.log('info', `Xbox 로그인 취소 (${by})`)
    if (f.source === 'bot') this.onCancelBot()
    return true
  }

  // forget the current account's tokens; the bot leaves and waits for a new login
  logout (by) {
    if (this.pending()) this.cancel(by)
    const key = this.key()
    const a = this.store.get()
    this.onLogout() // leave the world first, so nothing writes the cache again
    this.forget(key)
    this.store.set({ key, gamertag: null, xuid: null })
    this.flow = null
    this.log('info', `Xbox 계정 로그아웃 (${by})${a?.gamertag ? `: ${a.gamertag}` : ''}`)
  }
}

module.exports = { XboxAccount, cacheHash }
