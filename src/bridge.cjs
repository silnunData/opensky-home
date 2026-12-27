'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Each stdio session owns exactly one local desktop process. No HTTP listener.
function createBridge({ smoke = false } = {}) {
  let worker, connecting, generation = 0;
  async function connect() {
    if (worker) return worker;
    if (connecting) return connecting;
    if (process.platform !== 'win32') throw Error('OpenSky Home 데스크톱 도구에는 Windows가 필요합니다.');
    const bin = require('electron');
    if (!fs.existsSync(bin)) throw Error('npm run setup으로 Electron을 먼저 설치하세요.');
    connecting = new Promise((resolve, reject) => {
      const pipe = '\\\\.\\pipe\\opensky-home-' + randomUUID();
      const key = randomBytes(32).toString('hex');
      const pending = new Map();
      let child, peer, ended = false;
      const listener = net.createServer(socket => {
        socket.on('error', () => socket.destroy());
        const lines = createInterface({ input: socket, crlfDelay: Infinity });
        lines.on('line', line => {
          let packet;
          try { packet = JSON.parse(line); } catch { return socket.destroy(); }
          if (socket !== peer) {
            if (peer || packet?.key !== key) return socket.destroy();
            peer = socket;
            listener.close();
            return;
          }
          if (packet.ready) {
            clearTimeout(startup);
            worker = { send, close: () => peer.end() };
            resolve(worker);
            return;
          }
          if (packet.fatal) return finish(Error('OpenSky 앱 초기화 실패 (' + packet.fatal + ')'));
          const req = pending.get(packet.id);
          if (req) {
            pending.delete(packet.id);
            req.cleanup();
            if (packet.error) req.reject(Error(packet.error));
            else req.resolve(packet.result);
          }
        });
        socket.on('close', () => { if (socket === peer) finish(); });
      });
      function finish(error = Error('OpenSky 앱과의 연결이 종료됐습니다. 중복 실행 여부와 설치 상태를 확인하세요.')) {
        if (ended) return;
        ended = true;
        worker = connecting = undefined;
        clearTimeout(startup);
        if (listener.listening) listener.close();
        peer?.destroy();
        if (child && child.exitCode === null) {
          const proc = child;
          setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 2500).unref();
        }
        reject(error);
        for (const req of pending.values()) { req.cleanup(); req.reject(error); }
        pending.clear();
      }
      function send(name, args, signal) {
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
          const id = randomUUID();
          const abort = () => {
            if (!peer.destroyed) peer.write(JSON.stringify({ cancel: id }) + '\n');
            pending.delete(id);
            reject(Error('요청이 취소되었습니다.'));
          };
          pending.set(id, { resolve, reject, cleanup: () => signal.removeEventListener('abort', abort) });
          signal.addEventListener('abort', abort, { once: true });
          peer.write(JSON.stringify({ id, name, args }) + '\n');
        });
      }
      const startup = setTimeout(() => finish(Error('OpenSky 시작 시간이 초과됐습니다.')), 30000);
      listener.on('error', finish);
      listener.listen(pipe, () => {
        const env = { ...process.env, OPENSKY_HOME_PIPE: pipe, OPENSKY_HOME_KEY: key };
        for (const name of Object.keys(env)) {
          if (/(_API_KEY|_TOKEN|_PASSWORD|_SECRET)$|^OPENSKY_(MODEL|CUSTOM_BASE_URL|WHISPER_PORT)$/i.test(name)) delete env[name];
        }
        delete env.ELECTRON_RUN_AS_NODE;
        delete env.NODE_OPTIONS;
        if (smoke) env.OPENSKY_HOME_SMOKE = '1';
        else delete env.OPENSKY_HOME_SMOKE;
        child = spawn(bin, [path.join(__dirname, 'electron.cjs')], {
          cwd: path.resolve(__dirname, '..'), env, windowsHide: true,
          stdio: ['ignore', 'ignore', smoke ? 'inherit' : 'ignore'],
        });
        child.once('error', () => finish());
        child.once('exit', () => finish());
      });
    });
    return connecting;
  }
  return {
    get active() { return !!worker; },
    get starting() { return !!connecting && !worker; },
    cancelStart() { generation++; },
    async call(name, args, signal = new AbortController().signal) {
      signal.throwIfAborted();
      const current = generation;
      const channel = await connect();
      if (current !== generation) throw Error('앱을 시작하는 동안 요청이 취소되었습니다.');
      return channel.send(name, args, signal);
    },
    async close() {
      generation++;
      const channel = worker || await connecting?.catch(() => undefined);
      channel?.close();
    },
  };
}
module.exports = { createBridge };
