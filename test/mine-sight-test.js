// !mine: ore in reach only from a cell it can't be seen from. In test/mine-test.js, a file of its own so they run at once.
// Run: node test/mine-sight-test.js
process.env.MINE_SCENE = 'sight'
require('./mine-test')
