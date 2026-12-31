// !chop from a ledge with a drop on one side and a wall on the other (live 2026-12-31: it stood there passing over every tree there was).
// A scene of test/chop-area-test.js, a file of its own so both run at once. Run: node test/chop-ledge-test.js
process.env.CHOP_SCENE = 'ledge'
require('./chop-area-test')
