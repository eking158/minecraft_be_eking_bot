// The world this PC hosts (asked for 2026-12-24: "open a world from its file, like the game does"): runs Mojang's
// Bedrock Dedicated Server (bin/bds, downloaded by hand, git-ignored) on a world folder in its worlds/, imports a
// .mcworld file there, and tells who is in. The bots join it by address (bdssignal.js), friends through the friends
// tab (hostlink.js).
// Used by manager.js; pure enough for tests: the program to run and the folder are options.
const fs = require('fs')
const path = require('path')
const { spawn, execFile } = require('child_process')
const net = require('net')
const WorldSettings = require('./worldsettings')

const NAME_RE = /^[^/\\\0]{1,64}$/
const cleanName = s => String(s || '').trim().replace(/[/\\\0:*?"<>|]/g, '_').slice(0, 64)

// server.properties: set keys (null → remove), keep everything else as it is
function setProps (file, values) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []
  const done = new Set()
  const out = []
  for (const line of lines) {
    const m = line.match(/^([a-z0-9-]+)=/i)
    if (m && m[1] in values) { done.add(m[1]); if (values[m[1]] !== null) out.push(`${m[1]}=${values[m[1]]}`); continue }
    out.push(line)
  }
  for (const [k, v] of Object.entries(values)) if (!done.has(k) && v !== null) out.splice(out.length && out.at(-1) === '' ? out.length - 1 : out.length, 0, `${k}=${v}`)
  fs.writeFileSync(file, out.join('\n'))
}
function getProps (file) {
  const o = {}
  try { for (const line of fs.readFileSync(file, 'utf8').split('\n')) { const m = line.match(/^([a-z0-9-]+)=(.*)$/i); if (m) o[m[1]] = m[2].trim() } } catch {}
  return o
}

// BDS opens its join port (TCP) without SO_REUSEADDR: a restart while old connections to it are still in TIME-WAIT
// came up with no listener at all (live 2026-12-24) — so wait for those (up to the usual 60 s)
const portBusy = port => new Promise(resolve => execFile('ss', ['-Htan', 'state', 'time-wait', `( sport = :${port} )`], (err, out) => resolve(err ? false : String(out).trim().length > 0)))
const portFree = port => new Promise(resolve => {
  const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)))
  s.listen(port, '0.0.0.0')
})
const joinPortUp = (port, ms = 8000) => new Promise(resolve => {
  const end = Date.now() + ms
  const tryOnce = () => fetch(`http://127.0.0.1:${port}/v1/join`, { signal: AbortSignal.timeout(1500) }).then(r => resolve(r.ok), () => Date.now() > end ? resolve(false) : setTimeout(tryOnce, 300))
  tryOnce()
})

class BdsHost {
  constructor ({ dir, program = 'bedrock_server', log = () => {}, onChange = () => {}, portWaitMs = 70000 }) {
    Object.assign(this, { dir, program, log, onChange, portWaitMs })
    this.proc = null; this.state = 'stopped'; this.world = null; this.players = new Map(); this.error = null; this.lastLines = []
  }

  get installed () { return fs.existsSync(path.join(this.dir, this.program)) }
  get props () { return path.join(this.dir, 'server.properties') }
  get port () { return Number(getProps(this.props)['server-port']) || 19132 }
  get address () { return `http://127.0.0.1:${this.port}` }

  worlds () {
    const root = path.join(this.dir, 'worlds')
    try {
      return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'level.dat'))).map(d => {
        let title = d.name
        try { title = fs.readFileSync(path.join(root, d.name, 'levelname.txt'), 'utf8').trim() || d.name } catch {}
        return { folder: d.name, title }
      }).sort((a, b) => a.folder.localeCompare(b.folder))
    } catch { return [] }
  }

  info () {
    return { installed: this.installed, state: this.state, world: this.world, address: this.address, port: this.port, error: this.error, players: [...this.players.values()], worlds: this.worlds() }
  }

  // a .mcworld (a zip of the world folder) → worlds/<name>; refuses to overwrite a world that is open
  async importWorld (file, name) {
    name = cleanName(name)
    if (!NAME_RE.test(name)) throw new Error('월드 이름이 비어 있어요')
    if (this.state !== 'stopped' && this.world === name) throw new Error('지금 열려 있는 월드는 덮어쓸 수 없어요. 먼저 닫아 주세요')
    const root = path.join(this.dir, 'worlds'); const dest = path.join(root, name); const tmp = dest + '.importing'
    fs.mkdirSync(root, { recursive: true })
    fs.rmSync(tmp, { recursive: true, force: true })
    await new Promise((resolve, reject) => execFile('unzip', ['-q', '-o', file, '-d', tmp], err => err && err.code !== 1 /* (1: only warnings) */ ? reject(new Error(`월드 파일을 풀지 못했어요 (.mcworld 가 맞나요?): ${err.message.split('\n')[0]}`)) : resolve()))
    // the world is at the zip's root, or inside one folder
    let src = tmp
    if (!fs.existsSync(path.join(src, 'level.dat'))) {
      const subs = fs.readdirSync(tmp, { withFileTypes: true }).filter(d => d.isDirectory())
      if (subs.length === 1 && fs.existsSync(path.join(tmp, subs[0].name, 'level.dat'))) src = path.join(tmp, subs[0].name)
      else { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error('월드 파일 안에 level.dat 이 없어요 (.mcworld 가 맞나요?)') }
    }
    fs.rmSync(dest, { recursive: true, force: true })
    fs.renameSync(src, dest)
    fs.rmSync(tmp, { recursive: true, force: true })
    this.log('info', `월드 파일을 가져왔어요: ${name}`)
    this.onChange()
    return name
  }

  // a world's settings (worldsettings.js), and how many can be in (the server's own: the same for every world)
  worldDir (world) {
    const w = this.worlds().find(x => x.folder === world); if (!w) throw new Error(`'${world}' 월드가 없어요`)
    return path.join(this.dir, 'worlds', w.folder)
  }

  settings (world) { return { ...WorldSettings.readSettings(this.worldDir(world)), maxPlayers: Number(getProps(this.props)['max-players']) || 10 } }

  changeSettings (world, { maxPlayers, ...changes }) {
    const dir = this.worldDir(world)
    if (this.state !== 'stopped' && this.world === world) throw new Error('열려 있는 월드의 설정은 바꿀 수 없어요. 먼저 닫아 주세요')
    if (maxPlayers !== undefined && !(Number.isInteger(maxPlayers) && maxPlayers >= 1 && maxPlayers <= 30)) throw new Error('최대 인원은 1~30명이에요')
    WorldSettings.writeSettings(dir, changes)
    if (maxPlayers !== undefined) setProps(this.props, { 'max-players': maxPlayers })
    this.onChange()
    return this.settings(world)
  }

  async start (world) {
    if (!this.installed) throw new Error(`월드 서버 프로그램이 없어요 (${path.join(this.dir, this.program)})`)
    if (this.proc || this.state !== 'stopped') throw new Error(this.state === 'stopping' ? '월드를 닫는 중이에요. 잠시 뒤 다시 열어 주세요' : `이미 '${this.world}' 월드가 열려 있거나 여는 중이에요`)
    const w = this.worlds().find(x => x.folder === world || x.title === world)
    if (!w) throw new Error(`'${world}' 월드가 없어요. 먼저 월드 파일을 올려 주세요`)
    // friends come in without an allow list; LAN on; no nethernet-id (it isn't reachable through Mojang's online
    // signalling anyway, and LAN discovery packets crashed BDS with one set — live 2026-12-24)
    this.state = 'starting'; this.world = w.folder; this.error = null; this.onChange() // (a lock: a second open waits for nothing)
    try {
      setProps(this.props, { ...WorldSettings.serverProps(WorldSettings.readSettings(this.worldDir(w.folder))), 'level-name': w.folder, 'allow-list': 'false', 'online-mode': 'true', 'enable-lan-visibility': 'true', 'nethernet-id': null, 'nethernet-log-level': null })
      if (await portBusy(this.port)) this.log('info', `포트 ${this.port} 가 비기를 기다려요 (방금 닫은 서버의 연결, 최대 1분)`)
      for (const end = Date.now() + this.portWaitMs; Date.now() < end && ((await portBusy(this.port)) || !(await portFree(this.port)));) await new Promise(resolve => setTimeout(resolve, 500))
    } catch (err) { this.state = 'stopped'; this.onChange(); throw err }
    this.players.clear(); this.lastLines = []
    const proc = spawn(path.join(this.dir, this.program), [], { cwd: this.dir, env: { ...process.env, LD_LIBRARY_PATH: this.dir }, stdio: ['pipe', 'pipe', 'pipe'], detached: true }) // (its own process group: Ctrl-C on the manager reached it too and it quit before our "stop", live 2026-12-25)
    proc.stdin.on('error', () => {})
    this.proc = proc
    let buf = ''
    const onData = d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { this.line(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1) } }
    proc.stdout.on('data', onData); proc.stderr.on('data', onData)
    proc.on('error', err => { this.error = err.message; this.log('error', `월드 서버를 켜지 못했어요: ${err.message}`) })
    proc.on('exit', (code, sig) => {
      const was = this.state
      this.proc = null; this.state = 'stopped'; this.players.clear()
      if (was !== 'stopping' && !this.error) { this.error = `월드 서버가 멈췄어요 (${sig || code})`; this.log('error', `${this.error}: ${this.lastLines.slice(-3).join(' / ')}`) } else this.log('info', `'${this.world}' 월드를 닫았어요`)
      this.onChange()
    })
    this.log('info', `'${w.title}' 월드를 여는 중… (${this.address})`)
    return new Promise((resolve, reject) => {
      const t = setInterval(() => {
        if (this.state === 'running') { clearInterval(t); resolve(this.info()) } else if (!this.proc) { clearInterval(t); reject(new Error(this.error || '월드 서버가 켜지지 않았어요')) }
      }, 200)
    })
  }

  line (l) {
    if (!l.trim()) return
    this.lastLines.push(l); if (this.lastLines.length > 50) this.lastLines.shift()
    let m
    if (/Server started\./.test(l)) {
      joinPortUp(this.port).then(up => {
        if (!this.proc) return
        if (!up) { this.error = `서버가 접속 포트(TCP ${this.port})를 열지 못했어요. 잠시 뒤 다시 열어 주세요`; this.log('error', this.error); this.stop(); return }
        this.state = 'running'; this.log('info', `'${this.world}' 월드가 열렸어요 (${this.address})`); this.onChange()
      })
    } else if ((m = l.match(/Player connected: (.+?), xuid: (\d*)/))) { this.players.set(m[2] || m[1], { name: m[1], xuid: m[2] }); this.log('info', `${m[1]} 님이 들어왔어요`); this.onChange() } else if ((m = l.match(/Player disconnected: (.+?), xuid: (\d*)/))) { this.players.delete(m[2] || m[1]); this.log('info', `${m[1]} 님이 나갔어요`); this.onChange() } else if (/\b(ERROR|Crash)\b/.test(l)) this.log('warn', `월드 서버: ${l.replace(/^\[[^\]]*\]\s*/, '')}`)
  }

  // "stop" on its console saves the world; force it after 30 s
  stop () {
    const proc = this.proc
    if (!proc) return Promise.resolve(false)
    this.state = 'stopping'; this.onChange()
    try { proc.stdin.write('stop\n') } catch {}
    return new Promise(resolve => {
      const kill = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, 30000)
      proc.once('exit', () => { clearTimeout(kill); resolve(true) })
    })
  }

  command (line) { if (!this.proc || this.state !== 'running') throw new Error('열려 있는 월드가 없어요'); this.proc.stdin.write(String(line).replace(/[\r\n]/g, ' ') + '\n') }
}

module.exports = { BdsHost, setProps, getProps, cleanName }
