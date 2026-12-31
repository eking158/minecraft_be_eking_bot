// Keeps a copy of the blocks around the bot, decoded from the chunk packets the server sends.
//
// How Bedrock 1.18+ sends terrain:
//   level_chunk  – one 16x16 column. If sub_chunk_count is -1/-2 the payload only holds biomes and we must ask for
//                  the 16x16x16 sections ourselves with subchunk_request; otherwise the sections are in the payload.
//   subchunk     – the answer to subchunk_request: one entry per requested section.
//   update_block / update_subchunk_blocks – single block changes (someone broke or placed a block, etc).
//
// prismarine-chunk only lists Bedrock up to 1.21, but its newest Bedrock format (1.18) reads 1.26 data, so it's
// loaded directly. Block ids on the wire ("runtime ids") are either indexes into the sorted block-state list or,
// when start_game says block_network_ids_are_hashes, a hash of the block state.
const fs = require('fs')
const path = require('path')

// ---- fixes for prismarine-chunk's Bedrock 1.18 section reader ----
// 1) a section made of a single block stores its network id, which the library used as a block-state index
//    directly (only right when ids are plain indexes, not hashes);
// 2) an id it doesn't know (e.g. a custom block) crashed the whole decode.
const SubChunk118 = require('prismarine-chunk/src/bedrock/1.18/SubChunk')
const PalettedStorage = require('prismarine-chunk/src/bedrock/common/PalettedStorage')
const { StorageType } = require('prismarine-chunk/src/bedrock/common/constants')
const stateForRuntime = (registry, rid) => {
  const e = registry.blocksByRuntimeId[rid]
  return e ? e.stateId : registry.blocksByName.air.defaultState // unknown id: treat as air rather than fail
}
const origLoadPaletted = SubChunk118.prototype.loadPalettedBlocks
SubChunk118.prototype.loadPalettedBlocks = function (storageLayer, stream, bitsPerBlock, format) {
  if (format === StorageType.Runtime && bitsPerBlock === 0) {
    this.palette[storageLayer] = []
    this.blocks[storageLayer] = new PalettedStorage(1)
    this.addToPalette(storageLayer, stateForRuntime(this.registry, stream.readZigZagVarInt()))
    return
  }
  return origLoadPaletted.apply(this, arguments)
}
SubChunk118.prototype.loadRuntimePalette = function (storageLayer, stream, paletteSize) {
  this.palette[storageLayer] = []
  for (let i = 0; i < paletteSize; i++) {
    const stateId = stateForRuntime(this.registry, stream.readZigZagVarInt())
    this.palette[storageLayer][i] = { stateId, ...this.registry.blocksByStateId[stateId], count: 0 }
  }
}

// Bedrock biome network ids (used if the server's biome_definition_list hasn't arrived)
const BEDROCK_BIOMES = {
  0: 'ocean', 1: 'plains', 2: 'desert', 3: 'extreme_hills', 4: 'forest', 5: 'taiga', 6: 'swampland', 7: 'river', 8: 'hell',
  9: 'the_end', 10: 'legacy_frozen_ocean', 11: 'frozen_river', 12: 'ice_plains', 13: 'ice_mountains', 14: 'mushroom_island',
  15: 'mushroom_island_shore', 16: 'beach', 17: 'desert_hills', 18: 'forest_hills', 19: 'taiga_hills', 20: 'extreme_hills_edge',
  21: 'jungle', 22: 'jungle_hills', 23: 'jungle_edge', 24: 'deep_ocean', 25: 'stone_beach', 26: 'cold_beach', 27: 'birch_forest',
  28: 'birch_forest_hills', 29: 'roofed_forest', 30: 'cold_taiga', 31: 'cold_taiga_hills', 32: 'mega_taiga', 33: 'mega_taiga_hills',
  34: 'extreme_hills_plus_trees', 35: 'savanna', 36: 'savanna_plateau', 37: 'mesa', 38: 'mesa_plateau_stone', 39: 'mesa_plateau',
  40: 'warm_ocean', 41: 'deep_warm_ocean', 42: 'lukewarm_ocean', 43: 'deep_lukewarm_ocean', 44: 'cold_ocean', 45: 'deep_cold_ocean',
  46: 'frozen_ocean', 47: 'deep_frozen_ocean', 48: 'bamboo_jungle', 49: 'bamboo_jungle_hills', 129: 'sunflower_plains',
  130: 'desert_mutated', 131: 'extreme_hills_mutated', 132: 'flower_forest', 133: 'taiga_mutated', 134: 'swampland_mutated',
  140: 'ice_plains_spikes', 149: 'jungle_mutated', 151: 'jungle_edge_mutated', 155: 'birch_forest_mutated',
  156: 'birch_forest_hills_mutated', 157: 'roofed_forest_mutated', 158: 'cold_taiga_mutated', 160: 'redwood_taiga_mutated',
  161: 'redwood_taiga_hills_mutated', 162: 'extreme_hills_plus_trees_mutated', 163: 'savanna_mutated', 164: 'savanna_plateau_mutated',
  165: 'mesa_bryce', 166: 'mesa_plateau_stone_mutated', 167: 'mesa_plateau_mutated', 178: 'soulsand_valley', 179: 'crimson_forest',
  180: 'warped_forest', 181: 'basalt_deltas', 182: 'jagged_peaks', 183: 'frozen_peaks', 184: 'snowy_slopes', 185: 'grove',
  186: 'meadow', 187: 'lush_caves', 188: 'dripstone_caves', 189: 'stony_peaks', 190: 'deep_dark', 191: 'mangrove_swamp',
  192: 'cherry_grove', 193: 'pale_garden'
}
// Korean names (both the old internal names and the newer ones)
const BIOME_KO = {
  ocean: '바다', deep_ocean: '깊은 바다', warm_ocean: '따뜻한 바다', deep_warm_ocean: '깊고 따뜻한 바다', lukewarm_ocean: '미지근한 바다',
  deep_lukewarm_ocean: '깊고 미지근한 바다', cold_ocean: '차가운 바다', deep_cold_ocean: '깊고 차가운 바다', frozen_ocean: '얼어붙은 바다',
  deep_frozen_ocean: '깊고 얼어붙은 바다', legacy_frozen_ocean: '얼어붙은 바다', plains: '평원', sunflower_plains: '해바라기 평원',
  desert: '사막', desert_hills: '사막 언덕', desert_mutated: '사막', extreme_hills: '풍화된 언덕', extreme_hills_edge: '풍화된 언덕',
  extreme_hills_mutated: '풍화된 자갈 언덕', extreme_hills_plus_trees: '풍화된 숲', extreme_hills_plus_trees_mutated: '풍화된 숲',
  forest: '숲', forest_hills: '숲 언덕', flower_forest: '꽃 숲', taiga: '타이가', taiga_hills: '타이가 언덕', taiga_mutated: '타이가',
  swampland: '늪', swampland_mutated: '늪', mangrove_swamp: '맹그로브 늪', river: '강', frozen_river: '얼어붙은 강',
  hell: '네더 황무지', nether_wastes: '네더 황무지', the_end: '디 엔드', ice_plains: '눈 덮인 평원', ice_mountains: '눈 덮인 산',
  ice_plains_spikes: '역고드름', mushroom_island: '버섯 들판', mushroom_island_shore: '버섯 들판 해안', beach: '해변',
  stone_beach: '돌 해안', cold_beach: '눈 덮인 해변', jungle: '정글', jungle_hills: '정글 언덕', jungle_mutated: '정글',
  jungle_edge: '듬성듬성한 정글', jungle_edge_mutated: '듬성듬성한 정글', bamboo_jungle: '대나무 정글', bamboo_jungle_hills: '대나무 정글 언덕',
  birch_forest: '자작나무 숲', birch_forest_hills: '자작나무 숲 언덕', birch_forest_mutated: '원시 자작나무 숲', birch_forest_hills_mutated: '원시 자작나무 숲',
  roofed_forest: '어두운 숲', roofed_forest_mutated: '어두운 숲', cold_taiga: '눈 덮인 타이가', cold_taiga_hills: '눈 덮인 타이가 언덕',
  cold_taiga_mutated: '눈 덮인 타이가', mega_taiga: '원시 소나무 타이가', mega_taiga_hills: '원시 소나무 타이가',
  redwood_taiga_mutated: '원시 가문비나무 타이가', redwood_taiga_hills_mutated: '원시 가문비나무 타이가', savanna: '사바나',
  savanna_plateau: '사바나 고원', savanna_mutated: '풍화된 사바나', savanna_plateau_mutated: '풍화된 사바나', mesa: '악지',
  mesa_bryce: '침식된 악지', mesa_plateau: '악지 고원', mesa_plateau_stone: '나무가 우거진 악지', mesa_plateau_mutated: '악지 고원',
  mesa_plateau_stone_mutated: '나무가 우거진 악지', soulsand_valley: '영혼 모래 골짜기', crimson_forest: '진홍빛 숲',
  warped_forest: '뒤틀린 숲', basalt_deltas: '현무암 삼각주', jagged_peaks: '뾰족한 봉우리', frozen_peaks: '얼어붙은 봉우리',
  snowy_slopes: '눈 덮인 비탈', grove: '숲 지대', meadow: '목초지', lush_caves: '무성한 동굴', dripstone_caves: '점적석 동굴',
  stony_peaks: '바위 봉우리', deep_dark: '깊은 어둠', cherry_grove: '벚나무 숲', pale_garden: '창백한 정원'
}

// world height in 16-block sections, per dimension
const BOUNDS = { overworld: [-4, 20], nether: [0, 8], end: [0, 16] }
const SAMPLE_LIMIT = 4 // raw packets of each kind saved for troubleshooting

class World {
  constructor ({ version, log, sampleDir }) {
    this.registry = require('prismarine-registry')(`bedrock_${version}`)
    this.Block = require('prismarine-block')(this.registry)
    this.Chunk = require('prismarine-chunk/src/bedrock/1.18/chunk')(this.registry)
    this.log = log
    this.sampleDir = sampleDir
    this.samples = { level_chunk: 0, subchunk: 0 }
    this.columns = new Map() // "x,z" -> chunk column
    this.dimension = 'overworld'
    this.radiusChunks = null
    this.center = null
    this.errors = 0
    this.stats = { columns: 0, sections: 0, requested: 0 }
    this.runtimeToState = {} // network block id -> block state index
    this.biomeNames = new Map(Object.entries(BEDROCK_BIOMES).map(([id, n]) => [Number(id), n])) // id -> name
    this.airState = this.registry.blocksByName.air.defaultState
  }

  // ---- setup ----
  handleStartGame (p) {
    this.dimension = p.dimension || 'overworld'
    const states = this.registry.blockStates
    const map = {}
    if (p.block_network_ids_are_hashes) {
      for (let i = 0; i < states.length; i++) map[this.Block.getHash(states[i].name, states[i].states)] = i
    } else {
      for (let i = 0; i < states.length; i++) map[i] = i
    }
    this.runtimeToState = map
    // and back: the network id of a block state (needed when we click a block)
    this.stateToRuntime = {}
    for (const [rid, sid] of Object.entries(map)) this.stateToRuntime[sid] = Number(rid)
    // prismarine-chunk looks runtime ids up here when it decodes a section palette
    this.registry.blocksByRuntimeId = Object.fromEntries(Object.entries(map).map(([rid, sid]) => [rid, { stateId: sid, ...this.registry.blocksByStateId[sid] }]))
    if (p.block_properties?.length) {
      const names = p.block_properties.map(b => String(b.name))
      const own = names.filter(n => !n.startsWith('minecraft:')) // (minecraft: ones are the game's own, sent as data-driven blocks)
      this.log('world', `서버가 블록 정의 ${names.length}종을 따로 보냈어요 (게임 기본 ${names.length - own.length}종, 그 밖 ${own.length}종): ${names.map(n => n.replace(/^minecraft:/, '')).join(', ')}`)
    }
    this.log('world', `블록 ID 방식: ${p.block_network_ids_are_hashes ? '해시' : '순번'}, 차원: ${this.dimension}`)
  }

  // the server's own biome list: exact id -> name mapping (custom biomes included)
  handleBiomeDefinitions (p) {
    let n = 0
    for (const d of p.biome_definitions || []) {
      const name = p.string_list?.[d.name_index]
      if (name) { this.biomeNames.set(d.biome_id, String(name).replace(/^minecraft:/, '')); n++ }
    }
    if (n) this.log('world', `바이옴 목록 수신: ${n}종`)
  }

  // biome at a world position: { id, name, ko } or null if the chunk isn't loaded
  biomeAt (x, y, z) {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z)
    const col = this.columns.get(`${x >> 4},${z >> 4}`)
    if (!col) return null
    let id
    try { id = col.getBiomeId({ x: x & 15, y: Math.max(col.minY, Math.min(col.maxY - 1, y)), z: z & 15 }) } catch { return null }
    if (id === undefined || id === null) return null
    const name = this.biomeNames.get(id) || `biome#${id}`
    return { id, name, ko: BIOME_KO[name] || name.replace(/_/g, ' ') }
  }

  changeDimension (dim) {
    this.dimension = dim
    this.columns.clear()
    this.stats.columns = 0
  }

  newColumn (x, z) {
    const col = new this.Chunk({ x, z })
    const [lo, hi] = BOUNDS[this.dimension] || BOUNDS.overworld
    col.setBounds(lo, hi)
    return col
  }

  saveSample (kind, packet) {
    if (!this.sampleDir || this.samples[kind] >= SAMPLE_LIMIT) return
    this.samples[kind]++
    try {
      fs.mkdirSync(this.sampleDir, { recursive: true })
      const json = JSON.stringify(packet, (k, v) => (Buffer.isBuffer(v) ? { base64: v.toString('base64') } : typeof v === 'bigint' ? v.toString() : v))
      fs.writeFileSync(path.join(this.sampleDir, `${kind}-${this.samples[kind]}.json`), json)
    } catch {}
  }

  // ---- packets ----
  // returns the subchunk_request to send, if the server wants us to ask for the sections
  async handleLevelChunk (p) {
    this.saveSample('level_chunk', p)
    if (p.cache_enabled) return null // we tell the server we have no cache, so this shouldn't happen
    let count = Number(p.sub_chunk_count)
    if (count > 0x7fffffff) count -= 0x100000000 // old style: -1 / -2 arrive as unsigned
    // Request mode ("ask for the sections yourself"): before 1.26.40 sub_chunk_count was -1 (whole height) or -2
    // (up to highest_subchunk_count). Since 1.26.40 it's 0, with highest_subchunk_count present when limited.
    const requestMode = count <= 0
    const col = this.newColumn(p.x, p.z)
    try {
      col.networkDecodeNoCache(p.payload, requestMode ? -1 : count) // -1: payload holds biomes only
    } catch (err) {
      this.fail(`청크 (${p.x}, ${p.z}) 해석 실패: ${err.message}`)
      if (!requestMode) return null
    }
    col.mapRev = 1
    this.columns.set(`${p.x},${p.z}`, col); col.at = Date.now()
    this.stats.columns = this.columns.size
    if (!requestMode) { this.stats.sections += count; return null }
    // ask for the sections: the whole height, or up to the highest non-empty one (+1 for safety) when given
    const [lo, hi] = BOUNDS[this.dimension] || BOUNDS.overworld
    const highest = p.highest_subchunk_count
    // (whether 'highest' counts from the bottom or is a section index isn't documented: cover both — asking for an
    //  empty section just returns "all air", asking for too few would lose mountains and trees)
    const top = highest != null && highest >= 0 ? Math.min(hi, Math.max(lo + highest + 1, highest + 1)) : hi
    const requests = []
    for (let y = lo; y < top; y++) requests.push({ x: 0, y, z: 0 }) // offsets from origin (field names are x/y/z)
    this.stats.requested += requests.length; col.waiting = requests.length
    return { dimension: { overworld: 0, nether: 1, end: 2 }[this.dimension] ?? 0, origin: { x: p.x, y: 0, z: p.z }, requests }
  }

  async handleSubChunk (p) {
    this.saveSample('subchunk', p)
    if (p.cache_enabled) return
    for (const e of p.entries || []) {
      const cx = p.origin.x + e.dx; const cy = p.origin.y + e.dy; const cz = p.origin.z + e.dz
      const col = this.columns.get(`${cx},${cz}`)
      if (!col) continue // column unloaded meanwhile
      if (e.result !== 'success' || !e.payload) { col.waiting--; continue } // ('success_all_air': reads as air)
      try {
        await col.networkDecodeSubChunkNoCache(cy, e.payload)
        this.stats.sections++
        col.mapRev = (col.mapRev || 0) + 1 // (the whole-world map looks at it again)
      } catch (err) {
        this.fail(`섹션 (${cx}, ${cy}, ${cz}) 해석 실패: ${err.message}`)
      }
      col.waiting--
    }
  }

  // single block changes; layer 0 = the block, layer 1 = water inside it (waterlogged)
  setRuntime (pos, runtimeId, layer = 0) {
    const col = this.columns.get(`${pos.x >> 4},${pos.z >> 4}`)
    const stateId = this.runtimeToState[runtimeId]
    if (!col || stateId === undefined) return
    try { col.setBlockStateId({ x: pos.x & 15, y: pos.y, z: pos.z & 15, l: layer }, stateId); col.mapRev = (col.mapRev || 0) + 1 } catch {}
  }

  handleUpdateBlock (p) { this.setRuntime(p.position, p.block_runtime_id, p.layer || 0) }
  // a block's own data (a banner's colours, a head's angle): with the sections, or on its own when placed or changed
  handleBlockEntity (p) {
    const col = this.columns.get(`${p.position.x >> 4},${p.position.z >> 4}`)
    if (!col) return
    col.setBlockEntity({ x: p.position.x & 15, y: p.position.y, z: p.position.z & 15 }, p.nbt)
    col.mapRev = (col.mapRev || 0) + 1 // (the 3D view draws from it)
  }

  blockEntityAt (x, y, z) {
    const tag = this.columns.get(`${x >> 4},${z >> 4}`)?.getBlockEntity({ x: x & 15, y, z: z & 15 })
    return tag ? require('prismarine-nbt').simplify(tag) : null
  }
  handleUpdateSubchunkBlocks (p) {
    for (const b of p.blocks || []) this.setRuntime(b.position, b.runtime_id, 0)
    for (const b of p.extra || []) this.setRuntime(b.position, b.runtime_id, 1)
  }

  // the server tells us which area it keeps loaded around us; forget columns outside it
  handlePublisherUpdate (p) {
    this.center = { x: p.coordinates.x >> 4, z: p.coordinates.z >> 4 }
    this.radiusChunks = Math.ceil(p.radius / 16) + 1
    for (const key of this.columns.keys()) {
      const [x, z] = key.split(',').map(Number)
      if (Math.max(Math.abs(x - this.center.x), Math.abs(z - this.center.z)) > this.radiusChunks + 2) this.columns.delete(key)
    }
    this.stats.columns = this.columns.size
  }

  fail (msg) {
    this.errors++
    if (this.errors <= 5 || this.errors % 100 === 0) this.log('warn', `${msg} (누적 ${this.errors}건)`)
  }

  // ---- reading ----
  // block at a world position, or null if that chunk isn't loaded
  blockAt (x, y, z) {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z)
    const col = this.columns.get(`${x >> 4},${z >> 4}`)
    if (!col) return null
    if (y < col.minY || y >= col.maxY) return { name: 'air', displayName: 'Air', loaded: true, outside: true }
    try {
      const b = col.getBlock({ x: x & 15, y, z: z & 15, l: 0 }, false)
      return { name: b.name, displayName: b.displayName, stateId: b.stateId, properties: b.getProperties?.() || {} }
    } catch { return null }
  }

  // names in both block layers at a position (layer 1 holds the water of waterlogged blocks), for diagnostics
  layersAt (x, y, z) {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z)
    const col = this.columns.get(`${x >> 4},${z >> 4}`)
    if (!col) return null
    const one = l => { try { return col.getBlock({ x: x & 15, y, z: z & 15, l }, false)?.name || '?' } catch { return '?' } }
    return [one(0), one(1)]
  }

  // first non-air block at or below y (e.g. what someone is standing on)
  groundBelow (x, y, z, maxDepth = 6) {
    for (let d = 0; d <= maxDepth; d++) {
      const b = this.blockAt(x, y - d, z)
      if (!b) return null
      if (!isAirLike(b.name)) return { ...b, y: Math.floor(y) - d }
    }
    return { name: 'air', y: Math.floor(y) - maxDepth }
  }

  // block names matching a search term: exact id, or every id containing it ("diamond" -> diamond_ore, deepslate_diamond_ore, ...)
  matchNames (term) {
    const t = String(term || '').toLowerCase().replace(/^minecraft:/, '').trim().replace(/\s+/g, '_')
    if (!t) return []
    const names = Object.keys(this.registry.blocksByName)
    if (names.includes(t)) return [t]
    return names.filter(n => n.includes(t))
  }

  // nearest blocks whose name is in `names`, within `radius` blocks (horizontal) of `from`
  find (names, from, radius = 32, limit = 2000) {
    const want = new Set(names)
    const results = []
    const r2 = radius * radius
    const cx0 = Math.floor(from.x) >> 4; const cz0 = Math.floor(from.z) >> 4; const cr = Math.ceil(radius / 16)
    for (let cx = cx0 - cr; cx <= cx0 + cr; cx++) {
      for (let cz = cz0 - cr; cz <= cz0 + cr; cz++) {
        const col = this.columns.get(`${cx},${cz}`)
        if (!col) continue
        for (let i = 0; i < col.sections.length; i++) {
          const sec = col.sections[i]
          if (!sec) continue
          // skip sections whose palette has none of the wanted blocks (cheap)
          const palette = sec.palette?.[0]
          if (!palette || !palette.some(e => e && want.has(e.name))) continue
          const baseY = (i - col.co) * 16 // section y from its slot (the section's own y byte is unsigned: -1 reads as 255)
          for (let y = 0; y < 16; y++) {
            for (let z = 0; z < 16; z++) {
              for (let x = 0; x < 16; x++) {
                const wx = cx * 16 + x; const wz = cz * 16 + z
                const dx = wx + 0.5 - from.x; const dz = wz + 0.5 - from.z
                if (dx * dx + dz * dz > r2) continue
                let b
                try { b = sec.getBlock(0, x, y, z) } catch { continue }
                if (!want.has(b.name)) continue
                const wy = baseY + y
                results.push({ name: b.name, x: wx, y: wy, z: wz, distance: Math.hypot(dx, wy + 0.5 - from.y, dz) })
                if (results.length >= limit) return results.sort((a, b) => a.distance - b.distance)
              }
            }
          }
        }
      }
    }
    return results.sort((a, b) => a.distance - b.distance)
  }

  // the cells of one chunk, from (x1, y1, z1) to (x2, y2, z2), whose block's name fits re; null if it isn't loaded. Only the sections
  // that have such a block are gone through
  cellsIn (cx, cz, re, { x1, y1, z1, x2, y2, z2 }) {
    const col = this.columns.get(`${cx},${cz}`); if (!col) return null
    const out = []; const x0 = cx * 16; const z0 = cz * 16
    for (let i = 0; i < col.sections.length; i++) {
      const sec = col.sections[i]; const y0 = (i - col.co) * 16; if (!sec || y0 > y2 || y0 + 15 < y1) continue
      const want = new Set((sec.palette?.[0] || []).filter(e => e && re.test(e.name)).map(e => e.stateId)); if (!want.size) continue
      for (let y = Math.max(y1, y0); y <= Math.min(y2, y0 + 15); y++) for (let x = Math.max(x1, x0); x <= Math.min(x2, x0 + 15); x++) for (let z = Math.max(z1, z0); z <= Math.min(z2, z0 + 15); z++) if (want.has(sec.getBlockStateId(0, x & 15, y & 15, z & 15))) out.push({ x, y, z })
    }
    return out
  }

  // the server has sent all the blocks of this chunk (or it has had half a minute to)
  isWhole (cx, cz) { const col = this.columns.get(`${cx},${cz}`); return !!col && !(col.waiting > 0 && Date.now() - col.at < 30000) }

  // fast block-state lookup for the pathfinder: state id, or null if the chunk isn't loaded (layer 1 = water inside)
  stateIdAt (x, y, z, l = 0) {
    const col = this.columns.get(`${x >> 4},${z >> 4}`)
    if (!col) return null
    if (y < col.minY || y >= col.maxY) return this.airState
    const sec = col.sections[col.co + (y >> 4)]
    if (!sec || !sec.blocks?.[l]) return this.airState
    try { return sec.getBlockStateId(l, x & 15, y & 15, z & 15) } catch { return this.airState }
  }

  runtimeIdAt (x, y, z) {
    const b = this.blockAt(x, y, z)
    return b && b.stateId !== undefined ? this.stateToRuntime[b.stateId] : undefined
  }

  summary () {
    return { dimension: this.dimension, columns: this.columns.size, sections: this.stats.sections, errors: this.errors, radiusChunks: this.radiusChunks }
  }
}

const isAirLike = name => ['air', 'cave_air', 'void_air', 'light_block'].includes(name) || /^light_block/.test(name)

module.exports = { World, isAirLike }
