// Bedrock 1.26.70 (protocol 2259) on top of minecraft-data's 1.26.60 data, until minecraft-data /
// bedrock-protocol ship it (PrismarineJS/bedrock-protocol#848). Delete this file and its require in
// bot.js once `require('minecraft-data').versions.bedrock` lists 1.26.70.
//
// Must be required BEFORE bedrock-protocol / minecraft-data / prismarine-* so their version
// tables pick the new version up.
//
// Packet changes copied from CloudburstMC/Protocol "26.70 protocol & fixes" (3d772e0, Bedrock_v2259):
//   network_settings      + u8 sctp recovery profile
//   resource_pack_stack   has_editor_packs bool → u8 editor pack type bits
//   start_game            server join info + optional managed-chat bool
//   text                  translation/popup/jukebox_popup + queue bool
//   command_output        each message + optional raw message string
//   play_sound (+ clientbound_play_audio_content)  + optional start delay, optional attach-to-entity
//   transfer              + optional UI options
//   set_passenger_of_block data + block type (li64) + pack uuid
//   command_block_update / structure_block_update  + one bool each
//   clientbound/serverbound data store  values reworked (no property/path)
//   attribute layer data  + string attribute
//   InputData bit 65      internal_update → swap_offhand
//   WindowType            38 disc_press, 39 virtual_container
//   new packets 361–367   chat, online music playback, armor visibility, virtual containers
// Packets this file may still get wrong are skipped (logged once each) instead of dropping the
// connection — see the tolerant deserializer at the bottom.

const V = '1.26.70'
const PROTOCOL = 2259
const BASE = '1.26.60'

const MD = 'minecraft-data/minecraft-data/data/bedrock'
const protocolVersions = require(`${MD}/common/protocolVersions.json`)
const supportedVersions = require(`${MD}/common/versions.json`)
const data = require('minecraft-data/data.js')

function patchProtocol (base) {
  const p = structuredClone(base)
  const t = p.types
  const field = (container, name) => container[1].find(f => f.name === name)

  t.packet_network_settings[1].push({ name: 'sctp_recovery_profile', type: 'u8' })

  const editor = field(t.packet_resource_pack_stack, 'has_editor_packs')
  editor.name = 'editor_pack_types'; editor.type = 'u8'

  t.ServerJoinInformation[1].push({ name: 'managed_chat', type: ['option', 'bool'] })

  const textCases = t.packet_text[1].find(f => f.anon)?.type[1].fields
  for (const k of ['translation', 'popup', 'jukebox_popup']) textCases[k][1].push({ name: 'queue', type: 'bool' })

  field(t.packet_command_output, 'output').type[1].type[1].push({ name: 'raw_message', type: ['option', 'string'] })

  for (const k of ['packet_play_sound', 'packet_clientbound_play_audio_content']) {
    t[k][1].push({ name: 'start_delay_seconds', type: ['option', 'lf32'] }, { name: 'attach_to_entity_runtime_id', type: ['option', 'varint64'] })
  }

  t.packet_transfer[1].push({
    name: 'ui_options',
    type: ['option', ['container', [
      { name: 'title_text', type: ['option', 'string'] },
      { name: 'body_text', type: ['option', 'string'] },
      { name: 'title_visible', type: ['option', 'bool'] },
      { name: 'body_visible', type: ['option', 'bool'] },
      { name: 'cancel_button_text', type: ['option', 'string'] },
      { name: 'cancel_button_visible', type: ['option', 'bool'] },
      { name: 'cancel_button_delay_seconds', type: ['option', 'lf32'] }
    ]]]
  })

  t.PassengerOfBlockData[1].push({ name: 'block_type', type: 'li64' }, { name: 'pack_id', type: 'uuid' })
  t.packet_command_block_update[1].push({ name: 'last_output_is_raw_message', type: 'bool' })
  t.packet_structure_block_update[1].push({ name: 'keep_structure_void', type: 'bool' })

  // data store: a value is now varint type + double/bool/string
  t.DataStoreValue2259 = ['container', [
    { name: 'type', type: ['mapper', { type: 'varint', mappings: { 0: 'double', 1: 'bool', 2: 'string' } }] },
    { name: 'value', type: ['switch', { compareTo: 'type', fields: { double: 'lf64', bool: 'bool', string: 'string' } }] }
  ]]
  t.DataStoreChangeEntry = ['container', [
    { name: 'change_type', type: ['mapper', { type: 'varint', mappings: { 0: 'update', 1: 'change', 2: 'removal' } }] },
    {
      anon: true,
      type: ['switch', {
        compareTo: 'change_type',
        fields: {
          update: ['container', [{ name: 'name', type: 'string' }, { name: 'data', type: 'DataStoreValue2259' }, { name: 'update_count', type: 'lu32' }]],
          change: ['container', [{ name: 'name', type: 'string' }, { name: 'update_count', type: 'lu32' }, { name: 'new_value', type: 'DataStoreValue2259' }]],
          removal: ['container', [{ name: 'name', type: 'string' }]]
        }
      }]
    }
  ]]
  t.packet_serverbound_data_store = ['container', [
    { name: 'name', type: 'string' },
    { name: 'data', type: 'DataStoreValue2259' },
    { name: 'update_count', type: 'lu32' }
  ]]

  const attr = t.AttributeData[1]
  attr[0].type[1].mappings[3] = 'string'
  attr[1].type[1].fields.string = ['container', [{ name: 'string_value', type: 'string' }, { name: 'string_operation', type: 'string' }]]

  const input = JSON.stringify(t.InputData)
  if (input.includes('"internal_update"')) t.InputData = JSON.parse(input.replace('"internal_update"', '"swap_offhand"'))

  Object.assign(t.WindowType[1].mappings, { 38: 'disc_press', 39: 'virtual_container' })

  // new packets
  const optString = { type: ['option', 'string'] }
  const added = {
    361: ['chat', ['container', [
      ...['key_id', 'sender_id', 'message_id', 'scan_text', 'redacted_text', 'author_name', 'signature'].map(name => ({ name, type: 'string' })),
      { name: 'room_id', ...optString },
      { name: 'formatting', type: ['option', ['container', ['name_prefix', 'name_postfix', 'message_prefix', 'message_postfix'].map(name => ({ name, ...optString }))]] }
    ]]],
    362: ['serverbound_request_online_music_playback', ['container', [{ name: 'request_id', type: 'li32' }, { name: 'sound_event_name', type: 'string' }]]],
    363: ['clientbound_online_music_playback_response', ['container', [{ name: 'request_id', type: 'li32' }, { name: 'state', type: 'string' }, { name: 'shared_metadata', type: 'string' }, { name: 'playback_content', type: 'string' }]]],
    364: ['player_toggle_armor_visibility_request', ['container', [{ name: 'hide_armor', type: 'bool' }]]],
    365: ['clientbound_music_playback_failure', ['container', [{ name: 'failures', type: ['array', { countType: 'varint', type: ['container', [{ name: 'state', type: 'string' }, { name: 'description', type: 'string' }]] }] }]]],
    366: ['virtual_container_open', ['container', [{ name: 'container_id', type: 'u8' }, { name: 'session_id', type: 'varint64' }, { name: 'title', type: 'string' }, { name: 'slots', type: 'ItemV4s' }]]],
    367: ['virtual_container_close', ['container', [{ name: 'session_id', type: 'varint64' }, { name: 'kind', type: 'u8' }, { name: 'cause', type: 'u8' }]]]
  }
  const [nameField, paramsField] = t.mcpe_packet[1]
  for (const [id, [name, def]] of Object.entries(added)) {
    nameField.type[1].mappings[id] = name
    paramsField.type[1].fields[name] = `packet_${name}`
    t[`packet_${name}`] = def
  }
  return p
}

if (!data.bedrock[V]) {
  const top = protocolVersions[0]
  protocolVersions.unshift({ version: PROTOCOL, minecraftVersion: V, majorVersion: '1.26', releaseType: 'release', dataVersion: (typeof top.dataVersion === 'number' ? top.dataVersion : 0) + 1 })
  if (!supportedVersions.includes(V)) supportedVersions.push(V)

  const base = data.bedrock[BASE]
  const entry = {}
  let protocol = null
  for (const key of Object.keys(base)) {
    if (key === 'protocol') Object.defineProperty(entry, key, { enumerable: true, get: () => (protocol ||= patchProtocol(base.protocol)) })
    else if (key === 'version') entry.version = { version: PROTOCOL, minecraftVersion: V, majorVersion: '1.26' }
    else Object.defineProperty(entry, key, { enumerable: true, get: () => base[key] })
  }
  data.bedrock[V] = entry

  // in case minecraft-data / bedrock-protocol were already loaded (tests): add to their indexes too
  const mcData = require('minecraft-data')
  mcData.versionsByMinecraftVersion.bedrock[V] = protocolVersions[0]
  require('bedrock-protocol/src/options').Versions[V] = PROTOCOL
}

// Tolerant deserializer for the hand-made 1.26.70 schema: a packet we can't read is skipped (and
// reported once per packet name) instead of emitting 'error', which makes the bot reconnect.
// Login-phase packets still fail loudly: without them nothing works anyway.
const CRITICAL = new Set(['network_settings', 'server_to_client_handshake', 'play_status', 'disconnect', 'resource_packs_info', 'resource_pack_stack', 'start_game'])
const reported = new Set()
let reporter = (name, err) => console.warn(`[1.26.70] couldn't read packet ${name}: ${err.message}`)
const serializer = require('bedrock-protocol/src/transforms/serializer')
const originalCreateDeserializer = serializer.createDeserializer
serializer.createDeserializer = function (version) {
  const des = originalCreateDeserializer.apply(this, arguments)
  if (version !== V) return des
  const names = data.bedrock[V].protocol.types.mcpe_packet[1][0].type[1].mappings
  const parse = des.parsePacketBuffer.bind(des)
  des.parsePacketBuffer = buf => {
    try {
      return parse(buf)
    } catch (err) {
      let id = 0; let shift = 0; let i = 0
      while (i < buf.length && i < 5) { const b = buf[i++]; id |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) break }
      const name = names[id & 0x3ff] || `id_${id & 0x3ff}`
      if (CRITICAL.has(name)) throw err
      if (!reported.has(name)) { reported.add(name); reporter(name, err) }
      return { data: { name: 'unreadable_packet', params: { name, size: buf.length } }, metadata: { size: buf.length }, buffer: buf, fullBuffer: buf }
    }
  }
  return des
}

module.exports = {
  VERSION: V,
  PROTOCOL,
  onUnreadablePacket (fn) { reporter = fn },
  // the protocol version to use for a world whose session says `version` (e.g. '1.26.70')
  pickVersion (version) {
    const known = require('bedrock-protocol/src/options').Versions
    if (!version) return undefined // let the library use its default
    if (known[version]) return version
    // a newer hotfix we have no data for (e.g. 1.26.71): the newest version we know is the best guess
    const num = v => v.split('.').map(Number)
    const newer = (a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false }
    if (!/^\d+\.\d+\.\d+$/.test(version)) return undefined
    const newest = Object.keys(known).reduce((a, b) => (newer(b, a) ? b : a))
    return newer(version, newest) ? newest : undefined
  }
}
