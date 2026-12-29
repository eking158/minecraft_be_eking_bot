// !mine for diamonds in the overworld: stairs down to the tunnels' height, stone it dug for floors and seals, water shut
// out, planks in the way. In test/mine-test.js, a file of its own so all three run at once. Run: node test/mine-diamond-test.js
process.env.MINE_SCENE = 'diamond'
require('./mine-test')
