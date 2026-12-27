'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { profiles } = require('../skill-tools.json');

function config(ids = []) {
  if (ids.some(id => !Object.hasOwn(profiles, id))) throw Error('프로필 이름을 skill-tools.json에서 확인하세요.');
  const here = (...names) => path.resolve(__dirname, '..', ...names).replaceAll('\\', '/');
  const skills = ids.length ? ids.map(id => here('skills', id)) : [here('skills')];
  const server = {
    type: 'local', command: [process.execPath.replaceAll('\\', '/'), here('src', 'server.cjs')],
    protocol: 'legacy', timeout: { execution: 600000 },
    ...(ids.length && { environment: { OPENSKY_SKILLS: ids.join(',') } }),
  };
  return { $schema: 'https://opencode.ai/config.json', mcp: { servers: { opensky_home: server } }, skills };
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const ids = args.filter(id => id !== '--write');
  const contents = JSON.stringify(config(ids), null, 2) + '\n';
  if (args.includes('--write')) {
    const file = path.resolve(__dirname, '..', 'opencode.json');
    fs.writeFileSync(file, contents, { flag: 'wx' });
    console.log(file);
  } else process.stdout.write(contents);
}
module.exports = { config };
