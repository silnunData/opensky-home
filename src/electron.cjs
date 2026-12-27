'use strict';
const { app, dialog } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { createSession } = require('./session.cjs');

const { OPENSKY_HOME_KEY: key, OPENSKY_HOME_PIPE: pipe, OPENSKY_HOME_SMOKE: smoke } = process.env;
for (const name of ['OPENSKY_HOME_KEY', 'OPENSKY_HOME_PIPE', 'OPENSKY_HOME_SMOKE']) delete process.env[name];
if (!key || !pipe) throw Error('Start with node src/server.cjs.');
app.setName('OpenSky Home');
const directory = smoke
  ? fs.mkdtempSync(path.join(app.getPath('temp'), 'opensky-home-smoke-'))
  : path.join(app.getPath('appData'), 'OpenSky Home');
fs.mkdirSync(directory, { recursive: true });
app.setPath('userData', directory);
app.setPath('sessionData', directory);
app.setAppUserModelId('home.opensky.mcp');

const socket = net.createConnection(pipe);
const send = info => { if (!socket.destroyed) socket.write(JSON.stringify(info) + '\n'); };
const tasks = new Map();
let session;
const host = globalThis.__openskyHome = {
  stopped() {},
  ready(api) {
    session = createSession(api, host, confirm);
    send({ ready: true });
  },
};
async function confirm(title, detail, signal) {
  signal.throwIfAborted();
  if (smoke) return false;
  if (typeof detail !== 'string' || detail.length > 2400 || detail.split('\n').length > 24 ||
      /[\u0000-\u0008\u000b-\u001f\u007f\p{Cf}]/u.test(title + detail)) {
    throw Error('확인 내용을 표시할 수 없습니다. 내용을 나누어 다시 요청하세요.');
  }
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
  const answer = await dialog.showMessageBox({
    type: 'question', title: 'OpenSky Home · MCP', message: title,
    detail, buttons: ['취소', '허용'], defaultId: 0, cancelId: 0, noLink: true, signal: timeout,
  });
  await delay(180, undefined, { signal });
  return !timeout.aborted && answer.response === 1;
}
function shutdown() {
  for (const task of tasks.values()) task.abort();
  session?.stop();
  app.quit();
}
socket.on('error', () => socket.destroy());
socket.on('close', shutdown);
socket.on('connect', () => {
  send({ key });
  require('../upstream/app/main.js');
});
process.on('uncaughtException', error => {
  if (smoke) console.error(error.stack);
  send({ fatal: error.name });
  socket.end();
  app.exit(1);
});
createInterface({ input: socket, crlfDelay: Infinity }).on('line', async line => {
  const { id, name, args, cancel } = JSON.parse(line);
  if (cancel) return tasks.get(cancel)?.abort();
  const controller = new AbortController();
  tasks.set(id, controller);
  try {
    const result = await session.dispatch(name, args, controller.signal);
    send({ id, result });
  } catch (error) {
    const message = String(error.message);
    // Do not forward driver output, local paths, request text or stack traces.
    const safe = /[가-힣]/.test(message) && !/[\\/\r\n]/.test(message) && message.length < 220;
    if (smoke && !safe) console.error(error.stack);
    send({ id, error: controller.signal.aborted ? '취소되었습니다.' : safe ? message :
      'OpenSky가 작업을 확인하지 못했습니다. 앱에서 상태를 확인하고 대상을 다시 선택하세요.' });
  } finally { tasks.delete(id); }
});
