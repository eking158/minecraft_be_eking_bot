// Joining a Bedrock Dedicated Server (1.26.71+) directly. BDS dropped RakNet: it takes a NetherNet (WebRTC) connection
// set up through HTTP on its server-port (TCP 19132): GET /v1/join (server info), then POST /v1/join/<our id> with the
// whole SDP offer (all candidates, a=identity), and the SDP answer comes back in the reply. The library only knows
// Mojang's online signalling, so this stands in for it when the client is created with
// nethernet._signallingProtocol 'http' and _signallingHost = the server's address (bot.js, target "http://…").
// Found live 2026-12-24 against BDS 1.26.71.1: werift's own offer layout is silently dropped (504 after 10 s);
// the layout of Mojang's guide example is answered at once.
const { EventEmitter } = require('events')

const isServerAddress = s => /^https?:\/\/[^/\s]+:\d+\/?$/i.test(String(s || '').trim())
const baseOf = s => String(s).trim().replace(/\/$/, '')

// an offer BDS answers: our offer's ufrag/pwd/fingerprint/identity and IPv4 UDP candidates, in the guide's order
function bdsOffer (raw, extraCandidates = []) {
  const L = String(raw).split(/\r?\n/).filter(Boolean).concat(extraCandidates.map(c => 'a=' + String(c).replace(/^a=/, '')))
  const g = p => L.filter(l => l.startsWith(p))
  const cands = [...new Set(g('a=candidate').map(c => c.replace(/ generation \d+.*/, ' generation 0')))]
    .filter(c => / udp /i.test(c) && !(c.split(' ')[4] || '').includes(':'))
  return ['v=0', `o=- ${Date.now()} 2 IN IP4 127.0.0.1`, 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=extmap-allow-mixed', 'a=msid-semantic: WMS', ...g('a=identity:'),
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', ...g('a=ice-ufrag:'), ...g('a=ice-pwd:'), 'a=ice-options:trickle', ...g('a=fingerprint:'),
    'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', ...cands, 'a=end-of-candidates'].join('\r\n') + '\r\n'
}

// GET /v1/join → { name, protocol, version, level, players, maxPlayers, gameType }
async function probe (address, timeoutMs = 5000) {
  const res = await fetch(`${baseOf(address)}/v1/join`, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'libhttpclient/1.0.0.0' } })
  if (!res.ok) throw new Error(`서버가 NetherNet 접속을 받지 않아요 (${res.status})`)
  const text = await res.text()
  try { return JSON.parse(text) } catch { return {} } // (an older BDS answers 200 with nothing)
}

// stands in for bedrock-protocol's NethernetSignal: collects the offer and its candidates, POSTs them once
class HttpSignal extends EventEmitter {
  constructor (address, { waitMs = 600 } = {}) { super(); this.base = baseOf(address); this.waitMs = waitMs; this.offer = null; this.cands = []; this.timer = null; this.sent = false }
  connect () { setImmediate(() => this.emit('credentials', [])); return Promise.resolve() } // (no STUN/TURN on a LAN)
  write (signal) {
    if (signal.type === 'CONNECTREQUEST') { this.offer = signal; this.cands = [] } else if (signal.type === 'CANDIDATEADD') this.cands.push(signal.data); else return
    clearTimeout(this.timer); this.timer = setTimeout(() => this.post(), this.waitMs) // (no trickle: wait for the candidates)
  }
  async post () {
    const s = this.offer; if (!s || this.sent || this.closed) return; this.sent = true
    const ourId = BigInt.asUintN(64, BigInt(s.connectionId)).toString()
    try {
      const res = await fetch(`${this.base}/v1/join/${ourId}`, { method: 'POST', headers: { 'content-type': 'application/sdp', 'user-agent': 'libhttpclient/1.0.0.0' }, body: bdsOffer(s.data, this.cands), signal: AbortSignal.timeout(15000) })
      const text = await res.text()
      if (!res.ok) throw new Error(`서버가 접속을 받지 않았어요 (HTTP ${res.status})`)
      if (/^\d+$/.test(text.trim())) throw new Error(`서버가 접속을 거절했어요 (NetherNet 오류 ${text.trim()})`)
      const answer = text.split(/\r?\n/).filter(l => !l.startsWith('a=identity:')).join('\r\n') // (our WebRTC doesn't take it)
      if (!this.closed) this.emit('signal', { type: 'CONNECTRESPONSE', connectionId: s.connectionId, data: answer, networkId: s.networkId })
    } catch (err) { if (!this.closed) this.emit('error', err) }
  }
  close () { this.closed = true; clearTimeout(this.timer) }
}

// route clients made with _signallingProtocol 'http' to HttpSignal; everything else keeps the library's own signalling
function install () {
  const mod = require('bedrock-protocol/src/nethernet/signalling')
  if (mod.NethernetSignal.__bds) return
  const Online = mod.NethernetSignal
  function Signal (networkId, authflow, version, opts = {}) {
    return opts.protocol === 'http' ? new HttpSignal(opts.host) : new Online(networkId, authflow, version, opts)
  }
  Signal.__bds = true
  mod.NethernetSignal = Signal
}

module.exports = { isServerAddress, bdsOffer, probe, HttpSignal, install }
