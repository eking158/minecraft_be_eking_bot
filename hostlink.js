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
const dgram = require('dgram')
const { EventEmitter } = require('events')
const { SignalType, SignalStructure } = require('nethernet/src/signalling')
const { XboxClient } = require('prismarine-xbox-services')
const { title, createWorldProperties } = require('bedrock-protocol/src/client/xboxSession')
const { getRandomUint64 } = require('bedrock-protocol/src/datatypes/util')
const { bdsOffer } = require('./bdssignal')

// A way in from the internet (live 2026-12-25: BDS's answer names only its addresses on this network, a player on
// another one saw the world and couldn't connect). One socket of ours per friend: a STUN question from it tells its
// address on the internet, which goes into the answer; it sends to the friend's addresses first, so the router lets
// theirs back in; what comes is passed to BDS as it is, and back (encrypted end to end, BDS sees the real player).
// Not BDS's own port: it sends from every network address of this PC with the same port, and with Tailscale on, the
// router gave that port to the Tailscale one (live) — nothing for BDS got through.
// shortcut: needs a router that keeps one port for all destinations (most do), a TURN relay on our side when one doesn't
const STUN = [['stun.cloudflare.com', 3478], ['stun.l.google.com', 19302]]
const isPrivate = ip => /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)
const candidatesOf = lines => lines.map(l => String(l).replace(/^a=/, '').split(' ')).filter(p => p[0].startsWith('candidate:') && /^udp$/i.test(p[2]) && !p[4].includes(':') && Number(p[5]) > 0).map(p => ({ ip: p[4], port: Number(p[5]) }))

function mappedAddress (sock, servers) { // this socket's address on the internet: { ip, port }, or null
  return new Promise(resolve => {
    const id = crypto.randomBytes(12); const ask = Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), id])
    const send = () => { for (const [host, port] of servers) sock.send(ask, port, host, () => {}) }
    const end = r => { clearInterval(again); clearTimeout(t); sock.off('message', on); resolve(r) }
    const on = b => {
      if (b.length < 20 || !b.subarray(8, 20).equals(id)) return
      for (let o = 20; o + 12 <= b.length; o += 4 + ((b.readUInt16BE(o + 2) + 3) & ~3)) {
        if (b.readUInt16BE(o) === 0x20 && b[o + 5] === 1) return end({ port: b.readUInt16BE(o + 6) ^ 0x2112, ip: [...b.subarray(o + 8, o + 12)].map((x, i) => x ^ [0x21, 0x12, 0xa4, 0x42][i]).join('.') }) // XOR-MAPPED-ADDRESS, IPv4
      }
    }
    const again = setInterval(send, 700); const t = setTimeout(() => end(null), 3000)
    sock.on('message', on); send()
  })
}

// friend, bds: [{ ip, port }]; → { ip, port, close } or null (no way out to the internet)
async function openPath ({ friend, bds, servers = STUN, idleMs = 60000 }) {
  const lan = bds.find(c => !c.ip.startsWith('100.')) || bds[0]; if (!lan) return null // (not Tailscale's)
  const outer = dgram.createSocket('udp4')
  const bound = await new Promise(resolve => { outer.on('error', () => resolve(false)); outer.bind(0, lan.ip, () => resolve(true)) })
  const pub = bound && await mappedAddress(outer, servers)
  if (!pub) { outer.close(); return null }
  const inners = new Map(); let last = Date.now(); let closed = false
  const close = () => { if (closed) return; closed = true; clearInterval(watch); clearInterval(punch); for (const s of inners.values()) s.close(); outer.close() }
  const to = friend.filter(c => !isPrivate(c.ip)).slice(0, 12)
  const knock = () => { for (const c of to) outer.send(Buffer.from([0xff]), c.port, c.ip, () => {}) } // (not STUN, not DTLS: ignored there)
  let knocks = 0; const punch = setInterval(() => { if (++knocks > 40) clearInterval(punch); else knock() }, 500); knock()
  const watch = setInterval(() => { if (Date.now() - last > idleMs) close() }, 5000); watch.unref?.()
  outer.on('message', (b, from) => {
    const key = `${from.address}:${from.port}`; let inner = inners.get(key)
    if (!inner) { // (each of the friend's addresses its own socket toward BDS; a new one starts with a STUN check)
      if (b[0] > 1 || b.length < 20 || b.readUInt32BE(4) !== 0x2112a442 || b.readUInt16BE(0) !== 1 || inners.size >= 16) return
      inner = dgram.createSocket('udp4'); inners.set(key, inner)
      inner.on('error', () => {}); inner.on('message', x => { last = Date.now(); if (!closed) outer.send(x, from.port, from.address, () => {}) })
      inner.bind(0, lan.ip)
    }
    last = Date.now(); inner.send(b, lan.port, lan.ip, () => {})
  })
  return { ...pub, close, seen: () => inners.size }
}

const claims = jwt => { try { return JSON.parse(Buffer.from(String(jwt).replace(/^MCToken /, '').split('.')[1], 'base64url')) } catch { return {} } }

class HostLink extends EventEmitter {
  // authflow: the host account's (prismarine-auth); bds: the server's address (http://127.0.0.1:19132)
  constructor ({ authflow, bds, version, log = () => {}, waitMs = 1500, stun = STUN }) {
    super()
    Object.assign(this, { authflow, bds, version, log, waitMs, stun, paths: new Set() })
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
        properties: ({ profile }) => { // (live 2026-12-25: read as the profile itself, the session had no ownerId — bots found the world, the game didn't list it)
          this.gamertag = world.hostName || profile.gamertag || profile.xuid
          const p = createWorldProperties(profile, this.networkId, { hostName: this.gamertag, name: world.name, version: world.version, protocol: world.protocol, memberCount: 1, maxMemberCount: world.maxMembers || 10 })
          p.custom.SupportedConnections[0].PmsgId = this.pmid
          p.custom.nonces = {}
          p.custom.levelId = crypto.createHash('sha256').update(String(world.name)).digest().subarray(0, 8).toString('base64') // (a real host's: 8 bytes, base64)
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
      this.pending.set(key, { offer: s, cands: this.pending.get(key)?.cands || [], timer: null }) // (an address may come before the offer)
    } else if (s.type === SignalType.CandidateAdd) {
      if (!this.pending.has(key)) this.pending.set(key, { offer: null, cands: [], timer: null })
      this.pending.get(key).cands.push(s.data)
    } else {
      if (s.type === SignalType.ConnectError) this.log('warn', `친구의 게임이 연결을 포기했어요 (NetherNet 오류 ${String(s.data).slice(0, 40)})`)
      return
    }
    const p = this.pending.get(key)
    clearTimeout(p.timer); p.timer = setTimeout(() => this.forward(key), this.waitMs)
  }

  async forward (key) {
    const p = this.pending.get(key); if (!p || p.sent || !p.offer) return
    p.sent = true; setTimeout(() => this.pending.delete(key), 60000)
    const { offer } = p
    const reply = (type, data) => { try { this.signal?.write(new SignalStructure(type, offer.connectionId, data, offer.networkId)) } catch (err) { this.log('warn', `신호 보내기 실패: ${err.message}`) } }
    try {
      const id = BigInt.asUintN(64, BigInt(offer.connectionId)).toString()
      const res = await fetch(`${this.bds}/v1/join/${id}`, { method: 'POST', headers: { 'content-type': 'application/sdp', 'user-agent': 'libhttpclient/1.0.0.0' }, body: bdsOffer(offer.data, p.cands), signal: AbortSignal.timeout(15000) })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (/^\d+$/.test(text.trim())) { reply(SignalType.ConnectError, text.trim()); throw new Error(`NetherNet 오류 ${text.trim()}`) }
      const lines = text.trim().split(/\r?\n/)
      const path = await openPath({ friend: candidatesOf([...offer.data.split(/\r?\n/), ...p.cands]), bds: candidatesOf(lines), servers: this.stun })
      if (path) {
        this.paths.add(path)
        lines.push(`a=candidate:1 1 udp 1685987071 ${path.ip} ${path.port} typ srflx raddr 0.0.0.0 rport 0 generation 0`)
      } else this.log('warn', '이 PC의 인터넷 주소를 못 알아내서, 같은 공유기 안의 친구만 들어올 수 있어요')
      // the way a game that hosts answers: its description without addresses, then each address on its own (live 2026-12-25:
      // all in one, the friend's game never sent a packet). BDS's own a=identity stays: it signs itself (idp 'self'), and
      // a game given the host account's instead said "not invited"
      const cands = lines.filter(l => l.startsWith('a=candidate:')).map(l => l.slice(2))
      const answer = lines.filter(l => !l.startsWith('a=candidate:')).join('\r\n') + '\r\n'
      reply(SignalType.ConnectResponse, answer)
      for (const c of cands) reply(SignalType.CandidateAdd, c)
      const kinds = l => ['host', 'srflx', 'relay'].map(k => `${k} ${l.filter(c => c.includes(` typ ${k}`)).length}`).join('/')
      this.joins++; this.log('info', `친구의 연결을 월드 서버에 이어 줬어요 (친구 주소: ${kinds([...offer.data.split(/\r?\n/), ...p.cands])}, 우리 주소: ${kinds(cands)})`); this.emit('change')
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
    for (const p of this.paths) p.close()
    this.paths.clear()
    const s = this.session; this.session = null; this.signal = null
    if (s) await s.close().catch(() => {})
    if (this.state !== 'stopped') { this.state = 'stopped'; this.emit('change') }
  }
}

module.exports = { HostLink, openPath, candidatesOf }
