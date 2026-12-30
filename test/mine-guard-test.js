// !mine: something built in the way (nether bricks, blackstone in front of them) is never broken; !stop, carrying on,
// !mine cancel. The second half of test/mine-test.js, a file of its own so both run at once. Run: node test/mine-guard-test.js
process.env.MINE_SCENE = 'guard'
require('./mine-test')
