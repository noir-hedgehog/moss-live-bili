// Mid-live video switch against a local mock MOSS server. Never hits api.mosi.cn.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { ROOT, rel } from '../src/util.js';
import { getLiveControl, postLiveControl, readIpc } from '../src/control.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MOCK_SWITCH_PORT || 18998);
const WS = `ws://127.0.0.1:${PORT}`;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeClip(dir) {
  const file = path.join(dir, 'clip.mp4');
  const gen = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
    '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ], { encoding: 'utf8', timeout: 30000 });
  if (gen.status !== 0 || !existsSync(file)) throw new Error('failed to generate test clip: ' + (gen.stderr || '').slice(-240));
  return file;
}

function startMock() {
  const stats = { taggedAudio: 0, silentAudio: 0, loudAudio: 0, audioBytes: 0, videoPkts: 0, videoKeys: 0, states: [] };
  const wss = new WebSocketServer({ port: PORT, host: '127.0.0.1' });
  wss.on('connection', (ws) => {
    const s = (action, data) => ws.send(JSON.stringify({ action, data }));
    ws.on('message', (m, bin) => {
      if (bin) {
        const b = Buffer.from(m);
        if (b[0] === 0x00) {
          stats.taggedAudio++;
          const pcm = b.subarray(1);
          stats.audioBytes += pcm.length;
          let loud = false;
          for (let i = 0; i < pcm.length; i += 2) {
            if (Math.abs(pcm.readInt16LE(i)) > 80) { loud = true; break; }
          }
          if (loud) stats.loudAudio++; else stats.silentAudio++;
        } else if (b[0] === 0x05 || b[0] === 0x06) {
          stats.videoPkts++;
          if (b[9] & 1) stats.videoKeys++;
        }
        return;
      }
      let j; try { j = JSON.parse(m.toString()); } catch { return; }
      if (j.action === 'attach_session') s('session_attached', { session_id: 'sess_switch' });
      if (j.action === 'change_voice') s('voice_changed', { name: j.voice_name });
      if (j.action === 'session.update') s('session.updated', { error: '', tools: (j.session?.tools || []).map((t) => t.name) });
      if (j.action === 'media.configure') {
        s('media.configured', {
          error: '',
          profile: 'standard',
          playback: j.playback || 'client',
          video: j.video ? { stream: { codec: (j.video.stream?.codecs || ['vp8'])[0], fps: j.video.stream?.fps || 10, bitrate_kbps: 400, keyframe_interval_ms: 2000, max_long_side: 640 } } : undefined,
        });
      }
      if (j.action === 'video.state') stats.states.push({ source: j.source, enabled: !!j.enabled, t: Date.now() });
    });
  });
  return { wss, stats, close: () => new Promise((res) => wss.close(res)) };
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error('timeout waiting for ' + (label || 'condition'));
}

const dir = mkdtempSync(path.join(tmpdir(), 'moss-switch-'));
const image = rel('assets/static-frame.png');
const ipcPath = rel('.live.ipc');
let child;
let mock;
let failed = 0;

function check(name, cond, detail) {
  if (!cond) { failed++; console.error('FAIL', name, detail || ''); }
  else console.log('ok ', name, detail || '');
}

try {
  if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 8000 }).status !== 0) {
    console.log('skip video-switch: no ffmpeg');
    process.exit(0);
  }
  if (!existsSync(image)) throw new Error('missing ' + image);
  const clip = makeClip(dir);
  mock = startMock();
  await sleep(200);

  const env = {
    ...process.env,
    MOSS_API_KEY: 'mock-switch-key',
    MOSS_WS_URL: WS,
    MOSS_SMOKE_SECONDS: '25',
    MOSS_VIDEO_ENABLED: '1',
    MOSS_VIDEO_SOURCE: 'file',
    MOSS_VIDEO_FILE: clip,
    MOSS_VIDEO_FILE_LOOP: '1',
    MOSS_VIDEO_FILE_AUDIO: '1',
    MOSS_VIDEO_FPS: '6',
    MOSS_VIDEO_BITRATE: '300',
    MOSS_PLAYBACK: 'none',
  };
  // Do not inherit a real API URL; force mock.
  child = spawn(process.execPath, ['src/index.js', '--smoke'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });

  const ipc = await waitFor(() => {
    const j = readIpc();
    return j && Number(j.pid) === child.pid ? j : null;
  }, 15000, '.live.ipc for smoke pid');
  console.log('control port', ipc.port, 'pid', ipc.pid);

  await waitFor(() => /视频协商成功|开始采集本地视频/.test(log), 15000, 'video start log');
  await sleep(2500);
  const snap1 = { ...mock.stats, states: mock.stats.states.slice() };
  check('file source produced video packets', snap1.videoPkts >= 3, `videoPkts=${snap1.videoPkts} keys=${snap1.videoKeys}`);
  check('file soundtrack reached mock as tagged non-silent audio', snap1.loudAudio >= 10, `loud=${snap1.loudAudio} silent=${snap1.silentAudio} audioBytes=${snap1.audioBytes}`);

  const st1 = await getLiveControl(ipc.port);
  check('control status enabled file', st1.data?.video?.enabled === true && st1.data?.video?.source === 'file', JSON.stringify(st1.data?.video));

  const toImage = await postLiveControl(ipc.port, '/control/video', { enabled: true, source: 'image', imagePath: image, fileAudio: false });
  check('switch to image without restart', toImage.data?.ok === true && toImage.data?.video?.source === 'image', JSON.stringify(toImage.data));
  const pktsAfterSwitch = mock.stats.videoPkts;
  await sleep(2000);
  check('image source continued sending video on same ws', mock.stats.videoPkts > pktsAfterSwitch, `before=${pktsAfterSwitch} after=${mock.stats.videoPkts}`);
  check('child still running after switch', child.exitCode == null, 'exit=' + child.exitCode);

  const off = await postLiveControl(ipc.port, '/control/video', { enabled: false });
  check('turn video off mid-live', off.data?.ok === true && off.data?.video?.enabled === false, JSON.stringify(off.data?.video));
  await sleep(400);
  const pktsOff = mock.stats.videoPkts;
  await sleep(800);
  check('no new video after off settled', mock.stats.videoPkts - pktsOff <= 1, `delta=${mock.stats.videoPkts - pktsOff}`);
  const offState = mock.stats.states.find((s) => s.enabled === false);
  check('video.state enabled=false was sent', !!offState, JSON.stringify(mock.stats.states.slice(-4)));

  const onAgain = await postLiveControl(ipc.port, '/control/video', { enabled: true, source: 'file', filePath: clip, fileLoop: true, fileAudio: true });
  check('turn file back on mid-live', onAgain.data?.ok === true && onAgain.data?.video?.source === 'file', JSON.stringify(onAgain.data?.video));
  const loudBefore = mock.stats.loudAudio;
  const pktsBefore = mock.stats.videoPkts;
  await sleep(2000);
  check('file video resumed', mock.stats.videoPkts > pktsBefore, `before=${pktsBefore} after=${mock.stats.videoPkts}`);
  check('file audio resumed', mock.stats.loudAudio > loudBefore, `before=${loudBefore} after=${mock.stats.loudAudio}`);
  check('websocket/session was not restarted', !/会话就绪 session_id=sess_switch/.test(log) || (log.match(/会话就绪/g) || []).length === 1, 'ready count=' + (log.match(/会话就绪/g) || []).length);

  console.log('mock totals', JSON.stringify({ ...mock.stats, states: mock.stats.states }));
} catch (e) {
  failed++;
  console.error('FAIL video-switch', e.message);
} finally {
  try { if (child && child.exitCode == null) { child.kill(); await sleep(400); if (child.exitCode == null) child.kill('SIGKILL'); } } catch {}
  try { await mock?.close(); } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (failed) { console.error('failed', failed); process.exit(1); }
console.log('all video-switch tests passed');
