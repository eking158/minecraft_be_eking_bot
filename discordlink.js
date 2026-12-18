// Discord link without extra packages: Node 22's built-in WebSocket for the gateway (incoming messages) and
// fetch for the REST API (sending). One channel: the bot posts its alerts and the game chat there, and reads
// commands / chat from it.
//
// Setup (terminal): !discord token <bot token>, !discord channel <channel id>. The token lives in data.json only.
// The bot needs the "Message Content Intent" (Developer Portal → Bot) to read what people type.

const GATEWAY = process.env.DISCORD_GATEWAY || 'wss://gateway.discord.gg/?v=10&encoding=json'
const API = process.env.DISCORD_API || 'https://discord.com/api/v10'
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15) // GUILDS, GUILD_MESSAGES, MESSAGE_CONTENT

// game text → Discord: no markdown surprises (mentions are blocked separately with allowed_mentions)
const escapeMd = s => String(s).replace(/([\\*_~`|>#[\]()-])/g, '\\$1')

class DiscordLink {
  // getConfig: () => ({ token, channelId, enabled }); onMessage({ author, authorId, content })
  constructor ({ getConfig, log, onMessage }) {
    this.getConfig = getConfig; this.log = log; this.onMessage = onMessage
    this.ws = null; this.state = 'off'; this.error = null; this.me = null
    this.seq = null; this.hb = null; this.retry = null; this.fails = 0
    this.queue = []; this.flushing = null; this.closing = false
  }

  info () { return { state: this.state, error: this.error, user: this.me?.username || null, channelId: this.getConfig().channelId || null } }

  start () {
    const c = this.getConfig()
    this.stop(true)
    if (!c.enabled) { this.state = 'off'; return }
    if (!c.token || !c.channelId) { this.state = 'off'; this.error = '토큰과 채널을 먼저 정해주세요'; return }
    this.closing = false; this.error = null; this.state = 'connecting'
    let ws
    try { ws = this.ws = new WebSocket(GATEWAY) } catch (err) { this.fail(`연결 실패: ${err.message}`); return }
    ws.onmessage = ev => {
      let p; try { p = JSON.parse(ev.data) } catch { return }
      if (p.s != null) this.seq = p.s
      if (p.op === 10) { // hello: start heartbeats, identify
        clearInterval(this.hb)
        this.hb = setInterval(() => this.sendWs({ op: 1, d: this.seq }), p.d.heartbeat_interval)
        this.sendWs({ op: 2, d: { token: this.getConfig().token, intents: INTENTS, properties: { os: 'linux', browser: 'be-friend-bot', device: 'be-friend-bot' } } })
      } else if (p.op === 7 || p.op === 9) { // server asks us to reconnect / session invalid
        this.reconnect(p.op === 9 ? 5000 : 1000)
      } else if (p.op === 0 && p.t === 'READY') {
        this.me = p.d.user; this.state = 'on'; this.fails = 0; this.error = null
        this.log('discord', `디스코드에 연결했어요 (${this.me.username})`)
      } else if (p.op === 0 && p.t === 'MESSAGE_CREATE') {
        const m = p.d
        if (m.channel_id !== this.getConfig().channelId || m.author?.bot || m.webhook_id) return
        if (!m.content) return
        this.onMessage({ author: m.member?.nick || m.author.global_name || m.author.username, authorId: m.author.id, content: m.content })
      }
    }
    ws.onclose = ev => {
      clearInterval(this.hb); this.hb = null
      if (this.closing) return
      // codes that won't get better by retrying
      if (ev.code === 4004) return this.fail('토큰이 틀렸어요 (!discord token 으로 다시 넣어주세요)', true)
      if (ev.code === 4014) return this.fail('Developer Portal → Bot 에서 "Message Content Intent" 를 켜주세요', true)
      this.fail(`연결이 끊겼어요 (코드 ${ev.code})`)
    }
    ws.onerror = () => {}
  }

  sendWs (obj) { try { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj)) } catch {} }

  fail (msg, final = false) {
    this.error = msg; this.state = final ? 'error' : 'connecting'
    this.log('discord', msg)
    if (!final) this.reconnect(Math.min(60000, 5000 * 2 ** this.fails++))
  }

  reconnect (ms) {
    this.stop(true)
    if (!this.getConfig().enabled) return
    this.state = 'connecting'
    clearTimeout(this.retry)
    this.retry = setTimeout(() => this.start(), ms)
  }

  stop (quiet = false) {
    this.closing = true
    clearInterval(this.hb); this.hb = null
    clearTimeout(this.retry); this.retry = null
    try { this.ws?.close() } catch {}
    this.ws = null
    if (!quiet) { this.state = 'off'; this.me = null }
  }

  // queue a line for the channel; lines arriving close together go out as one message (rate limits)
  // everyone: the line goes out as its own message that pings @everyone (the bot needs the "Mention @everyone" permission)
  send (text, { everyone = false } = {}) {
    const c = this.getConfig()
    if (!c.enabled || !c.token || !c.channelId) return
    const t = String(text).slice(0, 1900)
    this.queue.push(everyone ? { everyone: true, text: `@everyone ${t}` } : t)
    if (!this.flushing) this.flushing = setTimeout(() => this.flush(), 700)
  }

  async flush () {
    this.flushing = null
    if (!this.queue.length) return
    let content = ''; let item = null
    if (typeof this.queue[0] === 'object') { item = this.queue.shift(); content = item.text } else {
      while (this.queue.length && typeof this.queue[0] === 'string' && (content.length + this.queue[0].length + 1) <= 1900) content += (content ? '\n' : '') + this.queue.shift()
      if (!content) content = this.queue.shift()
    }
    const c = this.getConfig()
    try {
      const r = await fetch(`${API}/channels/${c.channelId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bot ${c.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ content, allowed_mentions: { parse: item ? ['everyone'] : [] } })
      })
      if (r.status === 429) { // rate limited: put it back and wait
        const j = await r.json().catch(() => ({}))
        this.queue.unshift(item || content)
        this.flushing = setTimeout(() => this.flush(), Math.ceil((j.retry_after || 1) * 1000))
        return
      }
      if (!r.ok) {
        // say why once (not every second while it keeps failing)
        const j = await r.json().catch(() => ({}))
        const why = r.status === 404 ? '채널 ID 가 틀렸어요 (서버 ID 를 넣었을 수 있어요: 채널을 우클릭 → 채널 ID 복사)'
          : r.status === 403 ? '봇에게 그 채널의 "채널 보기"·"메시지 보내기" 권한을 주세요'
            : r.status === 401 ? '토큰이 틀렸어요' : `${j.message || '알 수 없는 오류'}`
        if (this.lastSendError !== why || Date.now() - (this.lastSendErrorAt || 0) > 60000) {
          this.lastSendError = why; this.lastSendErrorAt = Date.now()
          this.log('discord', `메시지를 못 보냈어요 (${r.status}): ${why}`)
        }
        this.error = why
        this.queue.length = 0 // don't pile up messages that can't go out
        return
      }
      this.lastSendError = null
    } catch (err) { this.log('discord', `메시지를 못 보냈어요: ${err.message}`) }
    if (this.queue.length) this.flushing = setTimeout(() => this.flush(), 1100)
  }
}

// terminal: !discord ... (shared by bot.js and manager.js)
function discordSettingsCommand ({ args, reply, d, save, link, send, prefix: PREFIX }) {
  const [sub = '', val = ''] = args
  const discord = link; const saveData = save
  const onoff = v => (/^(on|켬|켜)$/i.test(v) ? true : /^(off|끔|꺼)$/i.test(v) ? false : null)
  switch (sub.toLowerCase()) {
    case 'token':
      if (!val || val.length < 50) return reply(`사용법: ${PREFIX}discord token <봇 토큰> (Developer Portal → Bot → Reset Token)`)
      if (/^[0-9a-f]{64}$/i.test(val)) return reply('이건 "공개 키(Public Key)" 예요. 봇 토큰은 왼쪽 "봇(Bot)" 메뉴의 "토큰 재설정(Reset Token)" 으로 받아요')
      if (val.split('.').length !== 3) return reply('봇 토큰 모양이 아니에요 (점 두 개로 나뉜 긴 문자열이에요). "봇(Bot)" 메뉴 → "토큰 재설정(Reset Token)" 으로 받아주세요')
      d.token = val; saveData(); reply('디스코드 봇 토큰을 저장했어요 (data.json 에만 저장돼요)'); break
    case 'channel':
      if (!/^\d{15,25}$/.test(val)) return reply(`사용법: ${PREFIX}discord channel <채널 ID> (디스코드 설정 → 고급 → 개발자 모드 켜고, 채널 우클릭 → ID 복사)`)
      d.channelId = val; saveData(); reply('디스코드 채널을 정했어요'); break
    case 'on': d.enabled = true; saveData(); discord.start(); reply('디스코드 연결을 켰어요'); break
    case 'off': d.enabled = false; saveData(); discord.stop(); reply('디스코드 연결을 껐어요'); break
    case 'alerts': case 'chat': case 'commands': {
      const v = onoff(val)
      if (v === null) return reply(`사용법: ${PREFIX}discord ${sub} on|off`)
      d[sub.toLowerCase()] = v; saveData(); reply(`디스코드 ${{ alerts: '알림', chat: '채팅 중계', commands: '명령어' }[sub.toLowerCase()]}: ${v ? '켬' : '끔'}`); break
    }
    case 'test': send('테스트 메시지예요 👋'); reply('테스트 메시지를 보냈어요'); break
    default: {
      const i = discord.info()
      reply(`디스코드: ${i.state === 'on' ? `연결됨 (${i.user})` : i.state === 'connecting' ? '연결하는 중' : i.state === 'error' ? '오류' : '꺼짐'}${i.error ? ` - ${i.error}` : ''} / 토큰 ${d.token ? '있음' : '없음'}, 채널 ${d.channelId || '없음'} / 알림 ${d.alerts ? '켬' : '끔'}, 채팅 ${d.chat ? '켬' : '끔'}, 명령어 ${d.commands ? '켬' : '끔'}`)
      reply(`설정: ${PREFIX}discord token <토큰>, ${PREFIX}discord channel <채널ID>, ${PREFIX}discord on|off, ${PREFIX}discord alerts|chat|commands on|off, ${PREFIX}discord test`)
    }
  }
}

module.exports = { DiscordLink, escapeMd, discordSettingsCommand }
