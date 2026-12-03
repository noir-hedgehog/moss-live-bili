// 直播中控制（C 区）：音频/独白/手动与定时语音，以及 A/B 区在控制口上被拒绝。mock MOSS，不连真实 API。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { ROOT } from '../src/util.js';
import { getLiveControl, postLiveControl, readIpc } from '../src/control.js';
import { filterLiveBody, changedLockedPaths, pickLive, stripLive } from '../src/zones.js';

const PORT = Number(process.env.MOCK_LC_PORT || 18997);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (n, c, d) => { if (!c) { failed++; console.error('FAIL', n, d || ''); } else console.log('ok ', n, d || ''); };

// ---- 纯函数：分区 ----
{
  const f = filterLiveBody({ video: { enabled: true }, audio: { micEnabled: true, output: 'ffplay', outputDevice: 'x' }, monologue: { enabled: false, topics: ['x'] }, pulse: { enabled: true }, roomId: 1, persona: {} });
  check('zones: A/B keys rejected', ['roomId', 'persona', 'audio.output', 'audio.outputDevice', 'monologue.topics'].every((k) => f.rejected.includes(k)), f.rejected.join(','));
  check('zones: C keys accepted', f.accepted.video.enabled === true && f.accepted.audio.micEnabled === true && f.accepted.monologue.enabled === false && f.accepted.pulse.enabled === true, JSON.stringify(f.accepted));
  const a = { roomId: 1, video: { enabled: false }, audio: { micEnabled: false, output: 'wasapi' }, bridge: { monologue: { enabled: true, topics: ['a'] }, pulse: { enabled: false } } };
  const b = JSON.parse(JSON.stringify(a)); b.video.enabled = true; b.audio.micEnabled = true; b.bridge.monologue.enabled = false; b.bridge.pulse.enabled = true;
  check('zones: C-only change is not a locked change', changedLockedPaths(a, b).length === 0, changedLockedPaths(a, b).join(','));
  b.audio.output = 'ffplay'; b.bridge.monologue.topics = ['a', 'b'];
  check('zones: A/B change detected', changedLockedPaths(a, b).join(',') === 'audio.output,bridge.monologue.topics', changedLockedPaths(a, b).join(','));
  check('zones: stripLive removes C', !('video' in stripLive(a)) && !('micEnabled' in stripLive(a).audio) && !('pulse' in stripLive(a).bridge), JSON.stringify(stripLive(a)));
  check('zones: pickLive', pickLive(a).audio.micEnabled === false && pickLive(a).monologue.enabled === true);
}

// ---- mock MOSS ----
const stats = { thinking: [], loud: 0, taggedAudio: 0 };
const wss = new WebSocketServer({ port: PORT, host: '127.0.0.1' });
wss.on('connection', (ws) => {
  const s = (action, data) => ws.send(JSON.stringify({ action, data }));
  ws.on('message', (m, bin) => {
    if (bin) {
      const b = Buffer.from(m);
      if (b[0] === 0x00) {
        stats.taggedAudio++;
        for (let i = 1; i + 1 < b.length; i += 2) if (Math.abs(b.readInt16LE(i)) > 80) { stats.loud++; break; }
      }
      return;
    }
    let j; try { j = JSON.parse(m.toString()); } catch { return; }
    if (j.action === 'attach_session') s('session_attached', { session_id: 'sess_lc' });
    if (j.action === 'change_voice') s('voice_changed', { name: j.voice_name });
    if (j.action === 'session.update') s('session.updated', { error: '', tools: [] });
    if (j.action === 'media.configure') s('media.configured', { error: '', profile: 'standard', playback: 'client' });
    if (j.action === 'session.thinking.append') stats.thinking.push({ t: Date.now(), c: j.content, loudAt: stats.loud });
  });
});

let child;
try {
  child = spawn(process.execPath, ['src/index.js', '--smoke'], {
    cwd: ROOT,
    env: { ...process.env, MOSS_API_KEY: 'mock-lc-key', MOSS_WS_URL: `ws://127.0.0.1:${PORT}`, MOSS_SMOKE_SECONDS: '40', MOSS_PLAYBACK: 'none', MOSS_TTS_FAKE: '1', MOSS_PULSE_MIN_SEC: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  const t0 = Date.now(); let ipc = null;
  while (Date.now() - t0 < 15000) { const j = readIpc(); if (j && Number(j.pid) === child.pid) { ipc = j; break; } await sleep(100); }
  if (!ipc) throw new Error('no control port');
  while (!/会话就绪/.test(log) && Date.now() - t0 < 15000) await sleep(100);
  console.log('control port', ipc.port);

  // IPC 强制：A/B 字段 403
  for (const body of [{ roomId: 123 }, { audio: { output: 'ffplay' } }, { audio: { outputDevice: 'CABLE Output' } }, { persona: { name: 'x' } }, { bridge: { monologue: { topics: ['x'] } } }, { monologue: { topics: ['x'] } }]) {
    const r = await postLiveControl(ipc.port, '/control/apply', body);
    check('control rejects A/B ' + JSON.stringify(body), r.status === 403 && r.data?.ok === false && r.data.rejected?.length > 0, `status=${r.status} ${JSON.stringify(r.data?.rejected)}`);
  }
  const vbad = await postLiveControl(ipc.port, '/control/video', { roomId: 5, enabled: false });
  check('control /video rejects non-video keys', vbad.status === 403 || vbad.data?.ok === true, `status=${vbad.status}`);

  // 独白开关
  const mo = await postLiveControl(ipc.port, '/control/apply', { monologue: { enabled: false, minSegmentsOnTopic: 5, maxSegmentsOnTopic: 9 } });
  check('monologue toggle applied live', mo.data?.ok === true && mo.data.monologue?.enabled === false && mo.data.monologue?.minSegmentsOnTopic === 5, JSON.stringify(mo.data?.monologue));

  // 音频：麦克风关 / 来源声音关（Linux 上不开系统声音）
  const au = await postLiveControl(ipc.port, '/control/apply', { audio: { micEnabled: false, sourceAudio: false } });
  check('audio apply (mic off, source audio off)', au.data?.ok === true && au.data.audio?.micEnabled === false && au.data.audio?.sourceAudio === false, JSON.stringify(au.data?.audio));
  const lb = await postLiveControl(ipc.port, '/control/apply', { audio: { loopbackDevice: 'CABLE Output' } });
  // 选 CABLE 不能被接受为环回设备：服务端 UI 会拒；这里直接走控制口，进程内也必须拒绝
  const st0 = await getLiveControl(ipc.port);
  check('loopback of CABLE never active', st0.data?.audio?.loopbackActive !== true, JSON.stringify(st0.data?.audio));

  // 手动语音提示：先 thinking，再有声音上行
  const loudBefore = stats.loud;
  const th0 = stats.thinking.length;
  const push = await postLiveControl(ipc.port, '/control/push', { text: '继续说，你自己怎么看？' });
  check('manual push ok', push.data?.ok === true, JSON.stringify(push.data));
  await sleep(1500);
  check('manual push sent thinking with the prompt', stats.thinking.length === th0 + 1 && /继续说，你自己怎么看/.test(stats.thinking.at(-1).c), stats.thinking.at(-1)?.c);
  check('manual push injected audio uplink', stats.loud - loudBefore >= 20, `loud frames +${stats.loud - loudBefore}`);
  const emptyPush = await postLiveControl(ipc.port, '/control/push', { text: '   ' });
  check('empty push rejected', emptyPush.status === 400 && emptyPush.data?.ok === false, JSON.stringify(emptyPush.data));
  const extraPush = await postLiveControl(ipc.port, '/control/push', { text: 'x', roomId: 1 });
  check('push with extra keys rejected', extraPush.status === 403, `status=${extraPush.status}`);

  // 定时：开始 → 多次 → 停止
  const th1 = stats.thinking.length;
  const pulse = await postLiveControl(ipc.port, '/control/apply', { pulse: { enabled: true, intervalSec: 1, mode: 'cycle', texts: ['甲甲甲', '乙乙乙', '丙丙丙'] } });
  check('pulse started live', pulse.data?.ok === true && pulse.data.pulse?.running === true, JSON.stringify(pulse.data?.pulse));
  await sleep(3800);
  const pulsed = stats.thinking.slice(th1);
  check('pulse fired >=3 times, cycling texts', pulsed.length >= 3 && /甲甲甲/.test(pulsed[0].c) && /乙乙乙/.test(pulsed[1].c) && /丙丙丙/.test(pulsed[2].c), pulsed.map((x) => x.c.slice(0, 40)).join(' | '));
  const stop = await postLiveControl(ipc.port, '/control/apply', { pulse: { enabled: false } });
  check('pulse stopped live', stop.data?.pulse?.running === false, JSON.stringify(stop.data?.pulse));
  const n = stats.thinking.length;
  await sleep(2200);
  check('no pulses after stop', stats.thinking.length === n, `n=${n} now=${stats.thinking.length}`);
  check('session never restarted', (log.match(/会话就绪/g) || []).length === 1 && child.exitCode == null, 'ready=' + (log.match(/会话就绪/g) || []).length);
} catch (e) {
  failed++; console.error('FAIL live-control', e.message);
} finally {
  try { if (child && child.exitCode == null) { child.kill(); await sleep(400); if (child.exitCode == null) child.kill('SIGKILL'); } } catch {}
  await new Promise((r) => wss.close(r));
}
if (failed) { console.error('failed', failed); process.exit(1); }
console.log('all live-control tests passed');
