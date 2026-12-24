// Friends join the world this PC hosts from their Xbox friends tab (asked for 2026-12-24). BDS can't be reached through
// Mojang's online signalling, so a host account (the manager's choice) publishes the world as its own Xbox session —
// the way a game that opens a world does — and passes each friend's connection setup on to BDS: their offer (with their
// own a=identity) goes to BDS over HTTP (bdssignal.js), BDS's answer goes back to them. The game then talks to BDS
// directly over WebRTC (through Mojang's TURN relay when not on this network), so BDS sees the real player.
// (A byte pipe through us was tried first: BDS kicks with not_authenticated, because the connection's identity — ours —
// isn't the player's login. Live 2026-12-24.)
// A live 1.26.71 host advertises PmsgId (its services token's `pmid` claim) next to NetherNetId and is reached on the
// JSON-RPC signalling, and writes a nonce per member into the session (custom.nonces[xuid]) — done the same here.
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { SignalType, SignalStructure } = require('nethernet/src/signalling')
const { XboxClient } = require('prismarine-xbox-services')
const { title, createWorldProperties } = require('bedrock-protocol/src/client/xboxSession')
const { getRandomUint64 } = require('bedrock-protocol/src/datatypes/util')
const { bdsOffer } = require('./bdssignal')

const claims = jwt => { try { return JSON.parse(Buffer.from(String(jwt).replace(/^MCToken /, '').split('.')[1], 'base64url')) } catch { return {} } }

class HostLink extends EventEmitter {
  // authflow: the host account's (prismarine-auth); bds: the server's address (http://127.0.0.1:19132)
  constructor ({ authflow, bds, version, log = () => {}, waitMs = 800 }) {
    super()
    Object.assign(this, { authflow, bds, version, log, waitMs })
    this.state = 'stopped'; this.error = null; this.pending = new Map(); this.session = null; this.gamertag = null; this.joins = 0
  }

  info () { return { state: this.state, error: this.error, host: this.gamertag, joins: this.joins } }

  // world: { hostName, name, version, protocol, maxMembers }
  async start (world) {
    if (this.state !== 'stopped') throw new Error('이미 친구 탭에 띄워져 있어요')
    this.state = 'starting'; this.error = null; this.emit('change')
    try {
      const services = await this.authflow.getMinecraftBedrockServicesToken({ version: this.version })
      this.pmid = claims(services.mcToken).pmid
      if (!this.pmid) throw new Error('호스트 계정의 메시지 ID(pmid)를 못 받았어요')
      this.networkId = String(getRandomUint64())

      const { NethernetSignal } = require('bedrock-protocol/src/nethernet/signalling')
      this.signal = new NethernetSignal(this.networkId, this.authflow, this.version, { protocol: 'jsonrpc' })
      this.signal.on('error', err => this.log('warn', `신호 연결 오류: ${err.message}`))
      this.signal.on('signal', s => this.onSignal(s))
      await this.signal.connect()

      // the friends tab: our Xbox session, with PmsgId as a live host has it
      const xbox = new XboxClient(this.authflow, title)
      this.session = await xbox.createSession({
        properties: profile => {
          this.gamertag = world.hostName || profile.gamertag || profile.xuid
          const p = createWorldProperties(profile, this.networkId, { hostName: this.gamertag, name: world.name, version: world.version, protocol: world.protocol, memberCount: 1, maxMemberCount: world.maxMembers || 10 })
          p.custom.SupportedConnections[0].PmsgId = this.pmid
          p.custom.nonces = {}
          return p
        }
      })
      this.session.on('memberJoin', m => this.giveNonce(m))
      this.session.on('error', err => { this.error = `친구 탭 세션이 끊겼어요: ${err.message}`; this.log('warn', this.error); this.stop() })
      await this.session.setActivity()
      this.state = 'running'; this.emit('change')
      this.log('info', `친구 탭에 '${world.name}' 월드를 띄웠어요 (${this.gamertag} 님의 친구들에게 보여요)`)
    } catch (err) {
      this.error = err.message
      await this.stop()
      throw err
    }
  }

  // a friend's offer and its candidates (trickled): collect them, then one POST to BDS with all of it
  onSignal (s) {
    const key = `${s.networkId}/${s.connectionId}`
    if (s.type === SignalType.ConnectRequest) {
      this.pending.set(key, { offer: s, cands: [], timer: null })
    } else if (s.type === SignalType.CandidateAdd) {
      const p = this.pending.get(key); if (!p) return
      p.cands.push(s.data)
    } else return
    const p = this.pending.get(key)
    clearTimeout(p.timer); p.timer = setTimeout(() => this.forward(key), this.waitMs)
  }

  async forward (key) {
    const p = this.pending.get(key); if (!p || p.sent) return
    p.sent = true; setTimeout(() => this.pending.delete(key), 60000)
    const { offer } = p
    const reply = (type, data) => { try { this.signal?.write(new SignalStructure(type, offer.connectionId, data, offer.networkId)) } catch (err) { this.log('warn', `신호 보내기 실패: ${err.message}`) } }
    try {
      const id = BigInt.asUintN(64, BigInt(offer.connectionId)).toString()
      const res = await fetch(`${this.bds}/v1/join/${id}`, { method: 'POST', headers: { 'content-type': 'application/sdp', 'user-agent': 'libhttpclient/1.0.0.0' }, body: bdsOffer(offer.data, p.cands), signal: AbortSignal.timeout(15000) })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (/^\d+$/.test(text.trim())) { reply(SignalType.ConnectError, text.trim()); throw new Error(`NetherNet 오류 ${text.trim()}`) }
      reply(SignalType.ConnectResponse, text.replace(/\r?\n$/, ''))
      this.joins++; this.log('info', '친구의 연결을 월드 서버에 이어 줬어요'); this.emit('change')
    } catch (err) {
      this.log('warn', `친구 연결을 월드 서버에 잇지 못했어요: ${err.message}`)
      if (!/NetherNet/.test(err.message)) reply(SignalType.ConnectError, '0')
    }
  }

  // a member of our session gets a nonce (the game reads it before connecting and puts it in its login)
  giveNonce (member) {
    const xuid = String(member?.constants?.system?.xuid || '')
    if (!xuid || !this.session) return
    this.session.updateProperties({ custom: { nonces: { [xuid]: crypto.randomBytes(16).toString('hex') } } }).catch(err => this.log('warn', `nonce 쓰기 실패: ${err.message}`))
  }

  async stop () {
    for (const p of this.pending.values()) clearTimeout(p.timer)
    this.pending.clear()
    try { this.signal?.close() } catch {}
    const s = this.session; this.session = null; this.signal = null
    if (s) await s.close().catch(() => {})
    if (this.state !== 'stopped') { this.state = 'stopped'; this.emit('change') }
  }
}

module.exports = { HostLink }
