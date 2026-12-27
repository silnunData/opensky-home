'use strict';
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const Ajv = require('ajv/dist/2020');
const formats = require('ajv-formats');
const { profiles } = require('../skill-tools.json');
const { createBridge } = require('./bridge.cjs');
const { name, version } = require('../package.json');

function catalogue(filter) {
  const definitions = new Map();
  for (const tool of [...require('./base-tools.json'), ...require('./windows.cjs').tools]) {
    definitions.set(tool.name, tool);
  }
  if (filter == null) return [...definitions.values()];
  const allowed = new Set(['opensky_capabilities', 'opensky_status', 'opensky_cancel']);
  for (const id of filter.split(',').map(s => s.trim())) {
    if (!Object.hasOwn(profiles, id)) throw Error('Unknown OPENSKY_SKILLS profile.');
    for (const tool of profiles[id].tools) allowed.add(tool);
  }
  return [...definitions.values()].filter(tool => allowed.has(tool.name));
}

function createServer({ bridge = createBridge(), filter = process.env.OPENSKY_SKILLS } = {}) {
  const tools = catalogue(filter);
  const features = tools.map(t => t.name);
  const ajv = formats(new Ajv({ strict: false, ownProperties: true, validateFormats: true }));
  const validators = new Map(tools.map(t => [t.name, {
    input: ajv.compile(t.inputSchema), output: t.outputSchema && ajv.compile(t.outputSchema),
  }]));
  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));

  async function route(tool, args, signal) {
    if (tool === 'opensky_capabilities') {
      const state = bridge.active ? await bridge.call(tool, args, signal) :
        { runtime: 'idle', scopeMode: 'none', listening: false, sharing: false, engine: 'none' };
      return { ...state, platform: process.platform, features, upstream: '0.9.18' };
    }
    if (!bridge.active) {
      if (tool === 'opensky_scope' && ['current', 'release'].includes(args.action)) {
        if (bridge.starting && args.action === 'release') bridge.cancelStart();
        return { state: args.action === 'current' ? 'unbound' : 'released' };
      }
      if (tool === 'opensky_cancel') {
        if (args.target.current && bridge.starting) bridge.cancelStart();
        return { state: args.target.current ? 'cancelled' : 'unknown', released: true };
      }
      if (tool === 'opensky_status' || tool === 'opensky_resume') throw Error('현재 세션에 해당 작업이 없습니다.');
    }
    return bridge.call(tool, args, signal);
  }

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const args = params.arguments ?? {};
    const schema = validators.get(params.name);
    const fail = text => ({ isError: true, content: [{ type: 'text', text }] });
    if (!schema) return fail('현재 허용된 도구 목록에 없는 이름입니다.');
    if (!schema.input(args)) {
      const problem = schema.input.errors[0];
      return fail('입력 형식 오류 (' + problem.keyword + '). tools/list에서 인수 형식을 확인하세요.');
    }
    try {
      const { _image, ...structuredContent } = await route(params.name, args, signal);
      if (schema.output && !schema.output(structuredContent)) {
        return fail('결과 형식을 확인하지 못했습니다. 이미 실행한 동작을 자동으로 반복하지 마세요.');
      }
      const content = [{ type: 'text', text: JSON.stringify(structuredContent) }];
      if (_image) content.push({ type: 'image', data: _image.data, mimeType: _image.mimeType });
      return { content, structuredContent };
    } catch (e) {
      return fail(/[가-힣]/.test(e.message) && !/[\\/\r\n]/.test(e.message) ? e.message :
        'OpenSky 연결 또는 실행 오류입니다. 설치와 앱 상태를 확인하세요.');
    }
  });
  server.onclose = () => { void bridge.close(); };
  return server;
}

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  process.stdin.once('end', () => void server.close());
  for (const event of ['SIGINT', 'SIGTERM']) {
    process.once(event, () => { process.stdin.pause(); void server.close(); });
  }
  await server.connect(transport);
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { createServer, catalogue };
