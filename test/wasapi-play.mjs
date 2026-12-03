// 不连 MOSS：测播放设备列举、CABLE Input 匹配、WASAPI 试音、ffplay 回退
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Player, ensureWasapiOut, listPlaybackDevices, pickPlaybackDevice, isCableInputName, CABLE_INPUT_HINT } from '../src/audio.js';

const fail = [];
function check(name, cond, detail) {
  if (!cond) fail.push(name + (detail ? ': ' + detail : ''));
  else console.log('ok', name);
}

function tone(seconds = 1, hz = 440, vol = 0.35) {
  const n = Math.floor(48000 * seconds);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * hz * i) / 48000) * vol * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, s)), i * 2);
  }
  return buf;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 纯逻辑：不会选到 Output / 16ch
{
  const devices = [
    { name: '扬声器 (Realtek High Definition Audio)', isDefault: true },
    { name: 'CABLE Input (VB-Audio Virtual Cable)', isDefault: false },
    { name: 'CABLE Output (VB-Audio Virtual Cable)', isDefault: false },
    { name: 'CABLE In 16ch (VB-Audio Virtual Cable)', isDefault: false },
  ];
  const auto = pickPlaybackDevice('', devices);
  check('auto picks CABLE Input', isCableInputName(auto?.name), auto?.name);
  check('auto is not default speakers', auto && !auto.isDefault, JSON.stringify(auto));
  check('explicit CABLE Input skips 16ch and Output', pickPlaybackDevice('CABLE Input', devices)?.name === 'CABLE Input (VB-Audio Virtual Cable)');
  check('isCableInputName rejects output', !isCableInputName('CABLE Output (VB-Audio Virtual Cable)'));
  check('isCableInputName rejects 16ch', !isCableInputName('CABLE In 16ch (VB-Audio Virtual Cable)'));
  check('missing device returns null', pickPlaybackDevice('___no_such_device___', devices) == null);
}

if (process.platform !== 'win32') {
  const play = listPlaybackDevices();
  check('non-windows list is not ok', play.ok === false);
  const p = new Player({ mode: 'wasapi', outputDevice: 'CABLE Input', fallback: 'none', volume: 0 });
  p.start();
  check('non-windows falls back without opening a device', p.backend === 'none');
  p.stop();
  if (fail.length) { console.error('FAILED:\n' + fail.map((x) => ' - ' + x).join('\n')); process.exit(1); }
  console.log('wasapi logic tests passed (Linux box; device I/O must run on Windows)');
  process.exit(0);
}

const exe = ensureWasapiOut();
check('compiled wasapi-out.exe', !!exe, 'ensureWasapiOut returned ' + exe);

const play = listPlaybackDevices();
check('listPlaybackDevices ok', play.ok, play.error);
const names = (play.devices || []).map((d) => d.name);
console.log('playback devices:');
for (const d of play.devices || []) console.log('  -', d.name, d.isDefault ? '[default]' : '', isCableInputName(d.name) ? '[cable input]' : '');
console.log('system default:', play.defaultName || '(none)');
check('list includes CABLE Input', (play.devices || []).some((d) => isCableInputName(d.name)), names.join(' | '));

const picked = pickPlaybackDevice('', play.devices);
check('resolver picks CABLE Input', isCableInputName(picked?.name), JSON.stringify(picked));
const speakers = (play.devices || []).find((d) => /扬声器|realtek|speaker/i.test(d.name || '') && !isCableInputName(d.name));
check('扬声器 is a different device from CABLE Input', !!(speakers && picked && speakers.id !== picked.id), `speakers=${speakers?.name} picked=${picked?.name}`);
if (picked?.isDefault) console.log('note: CABLE Input is also the current Windows default render device; we still open it by name, not via the default-endpoint shortcut.');


// 内置试音 + 电平
const r = spawnSync(exe, ['--test-tone', '1.2', '--device', CABLE_INPUT_HINT, '--meter', '--volume', '80'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
const err = String(r.stderr || '');
const out = String(r.stdout || '');
console.log(err);
check('test-tone exit 0', r.status === 0, `status=${r.status} stderr=${err.slice(0, 400)}`);
check('WASAPI INIT_OK', /INIT_OK/.test(err), err.slice(0, 300));
const init = err.match(/INIT_OK device="([^"]*)".*isDefault=(true|false).*defaultDevice="([^"]*)".*speakerDevice="([^"]*)"/)
  || err.match(/INIT_OK device="([^"]*)".*isDefault=(true|false).*defaultDevice="([^"]*)"/);
check('init line parsed', !!init, err.split('\n').find((l) => l.includes('INIT_OK')) || '');
if (init) {
  check('opened device looks like CABLE Input', isCableInputName(init[1]), init[1]);
  check('destination is not 扬声器/Realtek', !/扬声器|realtek/i.test(init[1]), init[1]);
  if (init[4]) check('speaker meter is Realtek/扬声器', /扬声器|realtek|speaker/i.test(init[4]), init[4]);
}
const done = err.match(/DONE bytes=(\d+) peakTarget=([0-9.]+) peakCableOut=([0-9.]+) peakSpeakers=([0-9.]+)/)
  || err.match(/DONE bytes=(\d+) peakTarget=([0-9.]+) peakDefault=([0-9.]+) peakCableOut=([0-9.]+)/);
check('DONE bytes written', !!(done && Number(done[1]) > 80000), err.split('\n').find((l) => l.includes('DONE')) || `stdout=${out.slice(0, 100)}`);
if (done) {
  const bytes = Number(done[1]), pt = Number(done[2]), po = Number(done[3]), ps = Number(done[4] || 0);
  console.log(`peaks target=${pt} cableOut=${po} speakers=${ps} bytes=${bytes}`);
  check('CABLE Input (or Output) showed a peak', pt > 0.02 || po > 0.02, `target=${pt} cableOut=${po}`);
  check('扬声器 peak stayed near silent', ps < 0.05, `peakSpeakers=${ps}`);
}

// 通过 Player 再写一小段，确认走 wasapi 后端
{
  const player = new Player({ mode: 'wasapi', outputDevice: 'CABLE Input', volume: 80, fallback: 'none', leadMs: 80 });
  const receipts = { chunkDone() {} };
  player.receipts = receipts;
  player.start();
  check('Player backend is wasapi', player.backend === 'wasapi', player.backend);
  check('Player opened CABLE Input', isCableInputName(player.openedDevice?.name), JSON.stringify(player.openedDevice));
  check('Player destination is not 扬声器', !/扬声器|realtek/i.test(player.openedDevice?.name || ''), JSON.stringify(player.openedDevice));
  player.push({ run_id: 't1', turn_id: 't', chunk_id: 0 }, tone(1, 550, 0.3));
  await sleep(1600);
  player.stop();
  await sleep(200);
  check('Player wasapi wrote / stayed up', !/INIT_FAIL/.test(player.stderrLog), player.stderrLog.slice(0, 300));
}

// 找不到设备时回退，且 fallback=none 不会去打默认扬声器
{
  const player = new Player({ mode: 'wasapi', outputDevice: '___no_such_device___', fallback: 'none', volume: 100 });
  player.start();
  check('missing device falls back to none (not ffplay/speakers)', player.backend === 'none', player.backend);
  player.stop();
}

// ffplay 路径能启动（音量 0，避免从扬声器出声）
{
  const player = new Player({ mode: 'ffplay', volume: 0, fallback: 'none', leadMs: 50 });
  player.start();
  await sleep(200);
  const alive = player.proc && player.proc.exitCode == null;
  check('ffplay fallback process starts', player.backend === 'ffplay' && !!alive, `backend=${player.backend} exit=${player.proc?.exitCode}`);
  player.stop();
}


// 按直播同样的节奏（20ms 一块、约 120ms 提前量）把 PCM 写入 stdin，确认不会被静音填充打散
{
  const pcm = tone(2, 440, 0.35);
  const result = await new Promise((resolve) => {
    const proc = spawn(exe, ['--device', CABLE_INPUT_HINT, '--meter', '--volume', '80'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('exit', (c) => resolve({ code: c, err }));
    const BPMS = 96, chunk = BPMS * 20, leadMs = 120;
    let off = 0;
    const start = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      while (off < pcm.length && (start + (off / BPMS) - now) < leadMs) {
        const n = Math.min(chunk, pcm.length - off);
        proc.stdin.write(pcm.subarray(off, off + n));
        off += n;
      }
      if (off >= pcm.length) { clearInterval(timer); try { proc.stdin.end(); } catch {} }
    }, 10);
  });
  const done = result.err.match(/DONE bytes=(\d+) peakTarget=([0-9.]+) peakCableOut=([0-9.]+) peakSpeakers=([0-9.]+)/);
  check('chunked stdin exit 0', result.code === 0, `status=${result.code}`);
  check('chunked INIT_OK', /INIT_OK/.test(result.err), result.err.slice(0, 200));
  check('chunked wrote all bytes', !!(done && Number(done[1]) >= pcm.length), (done && done[0]) || result.err.slice(-200));
  if (done) {
    const pt = Number(done[2]), po = Number(done[3]), ps = Number(done[4] || 0);
    console.log(`chunked peaks target=${pt} cableOut=${po} speakers=${ps}`);
    check('chunked CABLE peak', pt > 0.02 || po > 0.02, `target=${pt} cableOut=${po}`);
    check('chunked speakers stayed silent', ps < 0.05, `peakSpeakers=${ps}`);
    const meters = [...result.err.matchAll(/METER (\{[^}]+\})/g)].map((m) => { try { return JSON.parse(m[1]); } catch { return null; } }).filter(Boolean);
    const mid = meters.filter((m) => (m.cableOut || 0) > 0.02 || (m.target || 0) > 0.02);
    check('chunked meters stayed hot (not chopped by silence padding)', mid.length >= Math.max(3, meters.length - 4), `hot=${mid.length} total=${meters.length}`);
  }
}

// 通过 Player 推一段真实 MOSS PCM（若有 smoke-output.pcm），节奏与直播相同
{
  const smoke = ['smoke-output.pcm', path.join('..', 'smoke-output.pcm')].map((f) => path.resolve(f)).find((f) => fs.existsSync(f));
  let pcm = tone(1.5, 550, 0.3);
  let label = 'synthetic tone';
  if (smoke) {
    const all = fs.readFileSync(smoke);
    pcm = all.subarray(0, Math.min(all.length, 48000 * 2 * 3));
    label = `smoke-output.pcm first ${(pcm.length / 96).toFixed(0)}ms`;
  }
  console.log('Player stream sample:', label, 'bytes', pcm.length);
  const player = new Player({ mode: 'wasapi', outputDevice: 'CABLE Input', volume: 80, fallback: 'none', leadMs: 120 });
  player.start();
  check('Player stream backend is wasapi', player.backend === 'wasapi', player.backend);
  player.push({ run_id: 'stream', turn_id: 't', chunk_id: 0 }, pcm);
  await sleep(Math.min(4000, pcm.length / 96 + 800));
  const stillUp = player.proc && player.proc.exitCode == null;
  check('Player stayed up during stream', stillUp, `exit=${player.proc?.exitCode}`);
  check('Player stream no INIT_FAIL', !/INIT_FAIL/.test(player.stderrLog), player.stderrLog.slice(0, 300));
  player.stop();
  await sleep(200);
}

if (fail.length) {
  console.error('FAILED:\n' + fail.map((x) => ' - ' + x).join('\n'));
  process.exit(1);
}
console.log('all wasapi playback tests passed');
