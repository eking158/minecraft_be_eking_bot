// The bot's skin (asked for 2026-12-23: change it from the web page). A classic skin picture (64×64, or 128×128 HD) as
// raw RGBA, with normal or slim arms, sent in the login (ClientData): a change takes a rejoin (bot.js /api/skin). The web
// page turns the PNG into RGBA in the browser, so nothing here decodes images.
// Pure (tests load it directly). A stored skin: { width, height, data: base64 RGBA, slim }
const crypto = require('crypto')

const SIZES = [[64, 64], [128, 128]]
const GEOMETRY = slim => (slim ? 'geometry.humanoid.customSlim' : 'geometry.humanoid.custom')

// a skin sent by the page → the one we keep, or throws (in Korean: the page shows it)
function checkSkin ({ width, height, data, slim } = {}) {
  width = Number(width); height = Number(height)
  if (!SIZES.some(([w, h]) => w === width && h === height)) throw new Error('스킨 그림은 64×64 또는 128×128 PNG 여야 해요')
  const raw = Buffer.from(String(data || ''), 'base64')
  if (raw.length !== width * height * 4) throw new Error('스킨 그림 데이터가 크기와 맞지 않아요')
  return { width, height, data: raw.toString('base64'), slim: !!slim }
}

const skinId = s => 'Custom' + crypto.createHash('sha1').update(s.data + (s.slim ? 's' : 'w')).digest('hex').slice(0, 16)

// the login's ClientData fields for this skin (in place of the library's default persona skin)
function loginSkin (s) {
  return {
    SkinId: skinId(s),
    SkinData: s.data,
    SkinImageWidth: s.width,
    SkinImageHeight: s.height,
    SkinResourcePatch: Buffer.from(JSON.stringify({ geometry: { default: GEOMETRY(s.slim) } })).toString('base64'),
    SkinGeometryData: '',
    SkinGeometryDataEngineVersion: Buffer.from('0.0.0').toString('base64'),
    SkinAnimationData: '',
    AnimatedImageData: [],
    PersonaSkin: false,
    PersonaPieces: [],
    PieceTintColors: [],
    PremiumSkin: false,
    ArmSize: s.slim ? 'slim' : 'wide',
    SkinColor: '#0',
    CapeData: '',
    CapeId: '',
    CapeImageHeight: 0,
    CapeImageWidth: 0,
    CapeOnClassicSkin: false
  }
}

module.exports = { checkSkin, loginSkin, SIZES }
