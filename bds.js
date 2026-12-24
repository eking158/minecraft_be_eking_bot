// The world this PC hosts (asked for 2026-12-24: "open a world from its file, like the game does"): runs Mojang's
// Bedrock Dedicated Server (bin/bds, downloaded by hand, git-ignored) on a world folder in its worlds/, imports a
// .mcworld file there, and tells who is in. The bots join it by address (bdssignal.js); friends join it through the
// friends tab later (an Xbox session + relay, not here yet).
// Used by manager.js; pure enough for tests: the program to run and the folder are options.
const fs = require('fs')
const path = require('path')
const { spawn, execFile } = require('child_process')
const net = require('net')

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

const portFree = port => new Promise(resolve => {
  const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)))
  s.listen(port, '0.0.0.0')
})

class BdsHost {
  constructor ({ dir, program = 'bedrock_server', log = () => {}, onChange = () => {} }) {
    Object.assign(this, { dir, program, log, onChange })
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
    await new Promise((resolve, reject) => execFile('unzip', ['-q', '-o', file, '-d', tmp], err => err ? reject(new Error(`월드 파일을 풀지 못했어요 (.mcworld 가 맞나요?): ${err.message.split('\n')[0]}`)) : resolve()))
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

  async start (world) {
    if (!this.installed) throw new Error(`월드 서버 프로그램이 없어요 (${path.join(this.dir, this.program)})`)
    if (this.proc) throw new Error(`이미 '${this.world}' 월드가 열려 있어요`)
    const w = this.worlds().find(x => x.folder === world || x.title === world)
    if (!w) throw new Error(`'${world}' 월드가 없어요. 먼저 월드 파일을 올려 주세요`)
    // friends come in without an allow list; LAN on; no nethernet-id (it isn't reachable through Mojang's online
    // signalling anyway, and LAN discovery packets crashed BDS with one set — live 2026-12-24)
    setProps(this.props, { 'level-name': w.folder, 'allow-list': 'false', 'online-mode': 'true', 'enable-lan-visibility': 'true', 'nethernet-id': null, 'nethernet-log-level': null })
    for (let i = 0; i < 20 && !(await portFree(this.port)); i++) await new Promise(resolve => setTimeout(resolve, 500)) // (a just-closed server's port)
    this.world = w.folder; this.players.clear(); this.error = null; this.lastLines = []
    this.state = 'starting'; this.onChange()
    const proc = spawn(path.join(this.dir, this.program), [], { cwd: this.dir, env: { ...process.env, LD_LIBRARY_PATH: this.dir }, stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc = proc
    let buf = ''
    const onData = d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { this.line(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1) } }
    proc.stdout.on('data', onData); proc.stderr.on('data', onData)
    proc.on('error', err => { this.error = err.message; this.log('error', `월드 서버를 켜지 못했어요: ${err.message}`) })
    proc.on('exit', (code, sig) => {
      const was = this.state
      this.proc = null; this.state = 'stopped'; this.players.clear()
      if (was !== 'stopping') { this.error = `월드 서버가 멈췄어요 (${sig || code})`; this.log('error', `${this.error}: ${this.lastLines.slice(-3).join(' / ')}`) } else this.log('info', `'${this.world}' 월드를 닫았어요`)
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
    if (/Server started\./.test(l)) { this.state = 'running'; this.log('info', `'${this.world}' 월드가 열렸어요 (${this.address})`); this.onChange() } else if ((m = l.match(/Player connected: (.+?), xuid: (\d*)/))) { this.players.set(m[2] || m[1], { name: m[1], xuid: m[2] }); this.log('info', `${m[1]} 님이 들어왔어요`); this.onChange() } else if ((m = l.match(/Player disconnected: (.+?), xuid: (\d*)/))) { this.players.delete(m[2] || m[1]); this.log('info', `${m[1]} 님이 나갔어요`); this.onChange() } else if (/\b(ERROR|Crash)\b/.test(l)) this.log('warn', `월드 서버: ${l.replace(/^\[[^\]]*\]\s*/, '')}`)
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
