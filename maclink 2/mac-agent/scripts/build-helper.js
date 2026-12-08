'use strict';
// Compiles helper/input-helper.swift -> bin/input-helper (needs Xcode Command Line Tools on a Mac).
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
if (process.platform !== 'darwin') { console.log('[helper] skipped: not macOS'); process.exit(0); }
const root = path.join(__dirname, '..');
fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
const r = spawnSync('swiftc', ['-O', '-o', path.join(root, 'bin', 'input-helper'), path.join(root, 'helper', 'input-helper.swift')], { stdio: 'inherit' });
if (r.status !== 0) {
  console.warn('\n[helper] Could not compile the input helper. Run:  xcode-select --install   then:  npm run build-helper');
}
process.exit(0);
