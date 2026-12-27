'use strict';
const { execFileSync } = require('node:child_process');
const path = require('node:path');
async function setup() {
  if (process.platform !== 'win32') throw Error('Windows 10/11 required.');
  execFileSync(process.execPath, [path.resolve(__dirname, '../node_modules/electron/install.js')],
    { stdio: 'inherit', windowsHide: true });
  require('../upstream/scripts/windows-helper.js').build();
  await require('../src/windows.cjs').selfTest();
  console.log('OpenSky Home · Electron and Windows helpers ready.');
}
setup().catch(error => { console.error(error.message); process.exitCode = 1; });
