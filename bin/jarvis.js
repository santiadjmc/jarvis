#!/usr/bin/env node
// Launcher for the `jarvis` CLI: runs the TypeScript sources through tsx, like the server does.
require("tsx/cjs");
const { main } = require("../src/cli/index.ts");
main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e); process.exit(1); });
