// !mine: water nothing can be put into (what holds it back stays, right in the way the lane ends). In test/mine-test.js, a file of
// its own so they run at once. Run: node test/mine-stuck-test.js
process.env.MINE_SCENE = 'stuck'
require('./mine-test')
