import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const exe = 'D:\\moss-live-bili\\tools\\wasapi-out.exe';
const device = 'CABLE Input';

function tone(seconds = 2, hz = 440, vol = 0.35) {
  const n = Math.floor(48000 * seconds);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * hz * i) / 48000) * vol * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, s)), i * 2);
  }
  return buf;
}

function parse(err) {
  const init = (String(err).match(/INIT_OK[^\n]*/) || [''])[0];
  const done = (String(err).match(/DONE[^\n]*/) || [''])[0];
  const peaks = [...String(err).matchAll(/METER (\{[^}]+\})/g)].map(m => {
    try { return JSON.parse(m[1]); } catch { return null; }
  }).filter(Boolean);
  return { init, done, meters: peaks.length, first: peaks[0], last: peaks[peaks.length-1] };
}

async function playAllAtOnce(pcm) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ['--device', device, '--meter', '--volume', '80'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d.toString(); });
    p.on('exit', c => resolve({ code: c, ...parse(err), err }));
    p.stdin.write(pcm);
    p.stdin.end();
  });
}

async function playChunked(pcm, chunkMs = 20, intervalMs = 20, leadMs = 120) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ['--device', device, '--meter', '--volume', '80'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d.toString(); });
    p.on('exit', c => resolve({ code: c, ...parse(err), err }));
    const BPMS = 96;
    const chunk = BPMS * chunkMs;
    let off = 0;
    const start = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      // write enough to stay ~leadMs ahead, like Player.pump
      while (off < pcm.length && (start + (off / BPMS) - now) < leadMs) {
        const n = Math.min(chunk, pcm.length - off);
        const ok = p.stdin.write(pcm.subarray(off, off + n));
        off += n;
        if (!ok) break;
      }
      if (off >= pcm.length) {
        clearInterval(timer);
        try { p.stdin.end(); } catch {}
      }
    }, 10);
  });
}

const pcm = tone(2.0, 440, 0.35);
console.log('pcm bytes', pcm.length, 'ms', pcm.length / 96);

console.log('\n=== ALL-AT-ONCE ===');
const a = await playAllAtOnce(pcm);
console.log('code', a.code);
console.log(a.init);
console.log(a.done);
console.log('meters', a.meters, 'first', JSON.stringify(a.first), 'last', JSON.stringify(a.last));

await new Promise(r => setTimeout(r, 800));

console.log('\n=== CHUNKED 20ms like Player ===');
const b = await playChunked(pcm);
console.log('code', b.code);
console.log(b.init);
console.log(b.done);
console.log('meters', b.meters, 'first', JSON.stringify(b.first), 'last', JSON.stringify(b.last));

// also dump a few meter lines for chunked
const meterLines = b.err.split(/\r?\n/).filter(l => l.startsWith('METER')).slice(0, 15);
console.log('chunked first meters:\n' + meterLines.join('\n'));
const late = b.err.split(/\r?\n/).filter(l => l.startsWith('METER')).slice(-5);
console.log('chunked last meters:\n' + late.join('\n'));
