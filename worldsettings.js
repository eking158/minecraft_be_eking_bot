// A Bedrock world's own settings, in its level.dat (name, game mode, difficulty, cheats, game rules): read and changed
// for the world this PC hosts (asked for 2026-12-24). The file: 4 bytes version, 4 bytes length, little-endian NBT.
// Everything not listed here is written back byte for byte. Only while the world is closed (the server rewrites it).
const fs = require('fs')
const path = require('path')
const nbt = require('prismarine-nbt')

const MODES = ['survival', 'creative', 'adventure']
const DIFFICULTIES = ['peaceful', 'easy', 'normal', 'hard']
const PERMISSIONS = ['visitor', 'member', 'operator']
// setting → level.dat's byte (0 / 1)
const FLAGS = {
  forceGamemode: 'ForceGameType',
  cheats: 'commandsEnabled',
  coordinates: 'showcoordinates',
  keepInventory: 'keepinventory',
  daylightCycle: 'dodaylightcycle',
  weatherCycle: 'doweathercycle',
  mobSpawning: 'domobspawning',
  mobGriefing: 'mobgriefing',
  fireSpread: 'dofiretick',
  pvp: 'pvp',
  immediateRespawn: 'doimmediaterespawn'
}
const CHOICES = { gamemode: ['GameType', MODES], difficulty: ['Difficulty', DIFFICULTIES], permission: ['playerPermissionsLevel', PERMISSIONS] }

function load (dir) {
  const raw = fs.readFileSync(path.join(dir, 'level.dat'))
  if (raw.length < 9 || raw.readUInt32LE(4) !== raw.length - 8) throw new Error('level.dat 의 크기가 맞지 않아요')
  return { version: raw.readUInt32LE(0), root: nbt.parseUncompressed(raw.subarray(8), 'little') }
}

function readSettings (dir) {
  let v
  try { v = load(dir).root.value } catch (err) { throw new Error(`월드 설정(level.dat)을 읽지 못했어요: ${err.message}`) }
  const out = { name: v.LevelName?.value || '' }
  for (const [k, [tag, names]] of Object.entries(CHOICES)) out[k] = names[v[tag]?.value] || null // (null: a value we don't offer, kept)
  for (const [k, tag] of Object.entries(FLAGS)) out[k] = !!v[tag]?.value
  return out
}

// only the settings given are changed; anything wrong → throws before the file is touched
function writeSettings (dir, changes) {
  const { version, root } = load(dir); const v = root.value
  for (const [k, value] of Object.entries(changes)) {
    if (k === 'name') {
      const name = String(value).replace(/[\x00-\x1f]/g, '').trim() // eslint-disable-line no-control-regex
      if (!name || name.length > 64) throw new Error('월드 이름은 1~64글자여야 해요')
      v.LevelName = { type: 'string', value: name }
    } else if (CHOICES[k]) {
      const [tag, names] = CHOICES[k]
      if (!names.includes(value)) throw new Error(`알 수 없는 값이에요 (${k}: ${value})`)
      v[tag] = { type: 'int', value: names.indexOf(value) }
    } else if (FLAGS[k]) {
      if (typeof value !== 'boolean') throw new Error(`켜기/끄기 값이어야 해요 (${k})`)
      v[FLAGS[k]] = { type: 'byte', value: value ? 1 : 0 }
      if (k === 'cheats') v.cheatsEnabled = { type: 'byte', value: value ? 1 : 0 }
    } else throw new Error(`바꿀 수 없는 설정이에요 (${k})`)
  }
  const body = nbt.writeUncompressed(root, 'little')
  const head = Buffer.alloc(8); head.writeUInt32LE(version, 0); head.writeUInt32LE(body.length, 4)
  const file = path.join(dir, 'level.dat')
  fs.copyFileSync(file, file + '.bak') // (as it was before this change)
  fs.writeFileSync(file + '.new', Buffer.concat([head, body])); fs.renameSync(file + '.new', file)
  if ('name' in changes) fs.writeFileSync(path.join(dir, 'levelname.txt'), v.LevelName.value)
  return readSettings(dir)
}

// BDS takes these from server.properties over the world's own (live 2026-12-24): set from the world at each opening
function serverProps (s) {
  return {
    gamemode: s.gamemode || 'survival',
    'force-gamemode': String(!!(s.gamemode && s.forceGamemode)),
    difficulty: s.difficulty || 'easy',
    'allow-cheats': String(s.cheats),
    'default-player-permission-level': s.permission || 'member'
  }
}

module.exports = { readSettings, writeSettings, serverProps }
