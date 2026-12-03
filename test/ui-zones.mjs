// 配置分区的服务端强制：在临时拷贝里起配置页 + dry-run 直播（免费，不连 MOSS），验证直播中 A/B 只读、C 热应用。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const PORT = Number(process.env.UI_ZONES_PORT || 18787);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (n, c, d) => { if (!c) { failed++; console.error('FAIL', n, d || ''); } else console.log('ok ', n, d || ''); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-zones-'));
for (const d of ['src', 'ui', 'tools', 'assets', 'kb']) if (fs.existsSync(path.join(SRC, d))) fs.cpSync(path.join(SRC, d), path.join(tmp, d), { recursive: true, filter: (f) => !/\.(pcm|exe)$/.test(f) });
for (const f of ['package.json', 'persona.md', 'instructions.md']) if (fs.existsSync(path.join(SRC, f))) fs.copyFileSync(path.join(SRC, f), path.join(tmp, f));
const cfg = JSON.parse(fs.readFileSync(path.join(SRC, fs.existsSync(path.join(SRC, 'config.json')) ? 'config.json' : 'config.example.json'), 'utf8'));
cfg.roomId = 12345; cfg.video = { ...(cfg.video || {}), enabled: false };
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg, null, 2));
fs.symlinkSync(path.join(SRC, 'node_modules'), path.join(tmp, 'node_modules'), 'junction');

const ui = spawn(process.execPath, ['src/ui-server.js'], { cwd: tmp, env: { ...process.env, UI_PORT: String(PORT), MOSS_API_KEY: 'mock-zones-key', MOSS_PULSE_MIN_SEC: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let uilog = '';
ui.stdout.on('data', (d) => { uilog += d; }); ui.stderr.on('data', (d) => { uilog += d; });
const base = `http://127.0.0.1:${PORT}`;
const call = async (m, p, body) => {
  const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let j; try { j = await r.json(); } catch { j = {}; }
  return { status: r.status, j };
};

try {
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/api/live'); break; } catch { await sleep(200); } }
  const st = (await call('GET', '/api/state')).j;
  const full = (over = {}) => ({ config: { ...st.config, ...over }, persona: st.persona, instructions: st.instructions });

  // 未开播：A/B/C 都能改
  let r = await call('POST', '/api/save', full({ roomId: 12346 }));
  check('idle: A change (roomId) allowed', r.status === 200 && r.j.ok, JSON.stringify(r.j).slice(0, 100));
  r = await call('POST', '/api/live/apply', { monologue: { enabled: true }, pulse: { enabled: false, intervalSec: 30, texts: ['a'] } });
  check('idle: C apply only saves', r.status === 200 && r.j.saved && r.j.applied === false, JSON.stringify(r.j).slice(0, 120));
  r = await call('POST', '/api/live/push', { text: '你好' });
  check('idle: push refused (no live)', r.status === 409, 'status=' + r.status);

  // 开播（dry-run，免费）
  r = await call('POST', '/api/live/start', { mode: 'dry-run' });
  check('start dry-run live', r.status === 200 && r.j.ok, JSON.stringify(r.j).slice(0, 100));
  let ctl = null;
  for (let i = 0; i < 60; i++) { const s = (await call('GET', '/api/live')).j; if (s.control?.available) { ctl = s.control; break; } await sleep(250); }
  check('live control port available', !!ctl, JSON.stringify(ctl));

  // 直播中：A/B 被服务端拒绝
  const locked = [
    ['A roomId', () => call('POST', '/api/save', full({ roomId: 99999 }))],
    ['A audio.output', () => call('POST', '/api/save', full({ audio: { ...st.config.audio, output: 'ffplay' } }))],
    ['B monologue.topics', () => call('POST', '/api/save', full({ bridge: { ...st.config.bridge, monologue: { ...st.config.bridge.monologue, topics: ['新话题'] } } }))],
    ['B persona text', () => call('POST', '/api/save', { ...full(), persona: st.persona + '\n改一下' })],
    ['B instructions text', () => call('POST', '/api/save', { ...full(), instructions: st.instructions + '\n改一下' })],
    ['B kb', () => call('POST', '/api/save', full({ kb: { ...(st.config.kb || {}), topK: 7 } }))],
  ];
  for (const [name, fn] of locked) { const x = await fn(); check('live: save rejects ' + name, x.status === 409 && x.j.locked === true, `status=${x.status} ${(x.j.changed || []).join(',')}`); }
  for (const [name, fn] of [
    ['api key', () => call('POST', '/api/key', { key: 'sk-testtesttest' })],
    ['test tone', () => call('POST', '/api/audio/test-tone', {})],
    ['regen clips', () => call('POST', '/api/clips/regenerate', {})],
    ['second start', () => call('POST', '/api/live/start', { mode: 'dry-run' })],
  ]) { const x = await fn(); check('live: ' + name + ' blocked', x.status === 409, 'status=' + x.status); }
  for (const body of [{ roomId: 1 }, { audio: { output: 'ffplay' } }, { bridge: { monologue: { topics: ['x'] } } }, { persona: {} }]) {
    const x = await call('POST', '/api/live/apply', body);
    check('live: /api/live/apply rejects ' + JSON.stringify(body), x.status === 403 && x.j.locked, `status=${x.status}`);
  }
  const cfgAfter = (await call('GET', '/api/state')).j.config;
  check('config.json A/B untouched after rejected writes', cfgAfter.roomId === 12346 && cfgAfter.audio.output === st.config.audio.output, `roomId=${cfgAfter.roomId}`);

  // 直播中：C 热应用
  r = await call('POST', '/api/live/apply', { monologue: { enabled: false, minSegmentsOnTopic: 5, maxSegmentsOnTopic: 9 }, audio: { micEnabled: false, sourceAudio: false }, pulse: { enabled: true, intervalSec: 1, texts: ['甲', '乙'] } });
  check('live: C apply applied to running process', r.status === 200 && r.j.applied && r.j.result?.monologue?.enabled === false && r.j.result?.pulse?.running === true, JSON.stringify(r.j).slice(0, 160));
  r = await call('POST', '/api/live/push', { text: '继续说，你自己怎么看？' });
  check('live: manual push', r.status === 200 && r.j.ok, JSON.stringify(r.j).slice(0, 100));
  await sleep(1800);
  const status = (await call('GET', '/api/live')).j.control;
  check('live: status shows pulse running and count', status.pulse?.running === true && status.pulse.pushed >= 2, JSON.stringify(status.pulse));
  r = await call('POST', '/api/live/apply', { pulse: { enabled: false } });
  check('live: pulse stopped', r.j.result?.pulse?.running === false, JSON.stringify(r.j.result?.pulse));
  // C-only 保存（A/B 原样）也可以
  const cur = (await call('GET', '/api/state')).j;
  r = await call('POST', '/api/save', { config: { ...cur.config, audio: { ...cur.config.audio, micEnabled: false } }, persona: cur.persona, instructions: cur.instructions });
  check('live: save with only C changed is accepted', r.status === 200 && r.j.ok, JSON.stringify(r.j).slice(0, 120));
  const stopped = await call('POST', '/api/live/stop', {});
  check('stop live', stopped.status === 200);
} catch (e) {
  failed++; console.error('FAIL ui-zones', e.message);
} finally {
  try { await call('POST', '/api/live/stop', {}); } catch {}
  await sleep(500);
  ui.kill();
  await sleep(300);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
if (failed) { console.error('failed', failed); console.error(uilog.slice(-1500)); process.exit(1); }
console.log('all ui-zones tests passed');
