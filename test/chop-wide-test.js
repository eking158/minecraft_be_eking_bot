// !chop in a box far wider than what the server keeps loaded round us: every part of it is looked at once, and the job ends.
// A scene of test/chop-area-test.js, a file of its own so both run at once. Run: node test/chop-wide-test.js
process.env.CHOP_SCENE = 'wide'
require('./chop-area-test')
