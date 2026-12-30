// The phone shortcut: a fixed page (webapp/index.html, served by GitHub Pages from a repository of its own) that
// finds the tunnel's address of the moment. The address goes up encrypted; the key is only in the link handed out.
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const { Resolver } = require('dns').promises

const PAGE = ['index.html', 'icon.png']
const OURS = ['.git', 'README.md', 'address.json', ...PAGE]

const repoOf = url => /^(?:git@github\.com:|https:\/\/github\.com\/)([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url)

function pageUrl (repo) {
  const [, owner, name] = repoOf(repo); const host = `${owner.toLowerCase()}.github.io`
  return name.toLowerCase() === host ? `https://${host}/` : `https://${host}/${name}/`
}

const newKey = () => crypto.randomBytes(32).toString('base64url')

// AES-GCM, the tag after the text (what the browser's crypto.subtle expects)
function seal (key, text) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv)
  const data = Buffer.concat([c.update(text), c.final(), c.getAuthTag()])
  return { iv: iv.toString('base64'), data: data.toString('base64') }
}

const git = (args, cwd) => new Promise((resolve, reject) => execFile('git', args, { cwd, timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } },
  (err, out, errOut) => err ? reject(new Error(errOut.trim().split('\n').pop() || err.message)) : resolve(out)))

// one commit on the repository's main with the page and address.json = payload. Never forced, and only into a
// repository that holds nothing else.
async function publish (repo, payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-webapp-'))
  try {
    await git(['clone', '-q', repo, dir])
    if (fs.readdirSync(dir).some(f => !OURS.includes(f))) throw new Error('다른 파일이 있는 저장소예요. 바로가기만 담을 새 저장소를 써주세요')
    for (const f of PAGE) fs.copyFileSync(path.join(__dirname, 'webapp', f), path.join(dir, f))
    fs.writeFileSync(path.join(dir, 'address.json'), JSON.stringify(payload))
    await git(['add', '-A'], dir)
    await git(['-c', 'user.name=bot', '-c', 'user.email=bot@localhost', 'commit', '--allow-empty', '-qm', 'update'], dir) // (not the owner's name and email: the repository is public)
    await git(['push', '-q', 'origin', 'HEAD:main'], dir)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

// A new quick tunnel's name takes a while to resolve. Wait before handing it out, and ask a public resolver so
// this PC doesn't remember "no such name". false = given up, or stale() said so.
async function waitForName (host, stale, { resolver, every = 5000, tries = 240 } = {}) {
  if (!resolver) { resolver = new Resolver(); resolver.setServers(['1.1.1.1']) }
  for (let i = 0; i < tries && !stale(); i++) {
    try { await resolver.resolve4(host); return true } catch {}
    await new Promise(resolve => setTimeout(resolve, every))
  }
  return false
}

module.exports = { repoOf, pageUrl, newKey, seal, publish, waitForName }
