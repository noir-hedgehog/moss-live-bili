import assert from 'node:assert/strict';
import { MicSource } from '../src/audio.js';

const FRAME = 640;
const tone = (frames, amp = 1000) => {
  const buf = Buffer.alloc(frames * FRAME);
  for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(amp, i * 2);
  return buf;
};
const silent = (buf) => {
  for (let i = 0; i < buf.length; i += 2) if (buf.readInt16LE(i) !== 0) return false;
  return true;
};

const mic = new MicSource({ enabled: false }, () => {});
let failed = 0;
function check(name, fn) {
  try { fn(); console.log('ok ', name); }
  catch (e) { failed++; console.error('FAIL', name, e.message); }
}

check('silence when empty', () => {
  const { frame, kind } = mic.takeFrame();
  assert.equal(kind, 'silence');
  assert.equal(frame.length, FRAME);
  assert.ok(silent(frame));
});

check('file audio after enable', () => {
  mic.setFileAudioEnabled(true);
  mic.pushFileAudio(tone(2, 1234));
  const a = mic.takeFrame();
  assert.equal(a.kind, 'file');
  assert.equal(a.frame.readInt16LE(0), 1234);
  const b = mic.takeFrame();
  assert.equal(b.kind, 'file');
});

check('inject takes priority and discards matching file audio', () => {
  mic.setFileAudioEnabled(true);
  mic.fileAudioBuf = Buffer.alloc(0);
  mic.injectBuf = Buffer.alloc(0);
  mic.pushFileAudio(tone(3, 2000));
  const n = mic.injectPcm(tone(2, 30000));
  assert.equal(n, 2 * FRAME);
  const first = mic.takeFrame();
  assert.equal(first.kind, 'inject');
  assert.equal(first.frame.readInt16LE(0), 30000);
  const second = mic.takeFrame();
  assert.equal(second.kind, 'inject');
  // two file frames discarded while inject played; one file frame remains
  const third = mic.takeFrame();
  assert.equal(third.kind, 'file');
  assert.equal(third.frame.readInt16LE(0), 2000);
  const fourth = mic.takeFrame();
  assert.equal(fourth.kind, 'silence');
});

check('disable file audio clears buffer', () => {
  mic.setFileAudioEnabled(true);
  mic.pushFileAudio(tone(1, 9));
  mic.setFileAudioEnabled(false);
  const { kind } = mic.takeFrame();
  assert.equal(kind, 'silence');
});

check('ignored push when file audio disabled', () => {
  mic.setFileAudioEnabled(false);
  assert.equal(mic.pushFileAudio(tone(1, 9)), 0);
  assert.equal(mic.takeFrame().kind, 'silence');
});

if (failed) { console.error('failed', failed); process.exit(1); }
console.log('all mic-uplink tests passed');
