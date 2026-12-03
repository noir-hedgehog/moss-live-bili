import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseChromeWindowTitle,
  isChromeProcess,
  windowKey,
  parseWindowKey,
  chromeTabValue,
  parseChromeTabValue,
  matchWindow,
  desktopCropArgs,
  cropEquals,
  buildChromeTabList,
  extractIvfFrames,
  listWindows,
  VideoSource,
  probeVideoFile,
  VIDEO_SOURCES,
} from '../src/video.js';

let failed = 0;
function check(name, fn) {
  try { fn(); console.log('ok ', name); }
  catch (e) { failed++; console.error('FAIL', name, e.message); }
}

check('parseChromeWindowTitle', () => {
  const p = parseChromeWindowTitle('MOSS-Live × B站 · 本机配置 - Google Chrome');
  assert.equal(p.tabTitle, 'MOSS-Live × B站 · 本机配置');
  assert.equal(p.browser, 'Google Chrome');
  assert.equal(parseChromeWindowTitle('Grok Bot'), null);
});

check('isChromeProcess', () => {
  assert.equal(isChromeProcess('chrome', 'x - Google Chrome'), true);
  assert.equal(isChromeProcess('Grok Bot', 'Grok Bot'), false);
  assert.equal(isChromeProcess('msedge', 'Inbox - Microsoft Edge'), false);
});

check('windowKey roundtrip', () => {
  const k = windowKey({ processName: 'chrome', title: 'A || B - Google Chrome' });
  assert.deepEqual(parseWindowKey(k), { processName: 'chrome', title: 'A || B - Google Chrome' });
  assert.deepEqual(parseWindowKey('only-title'), { processName: '', title: 'only-title' });
});

check('chromeTabValue roundtrip', () => {
  const cdp = chromeTabValue({ targetId: 'T1', processName: 'chrome', windowTitle: 'Docs' });
  assert.deepEqual(parseChromeTabValue(cdp), { kind: 'cdp', targetId: 'T1', processName: 'chrome', title: 'Docs' });
  const win = chromeTabValue({ processName: 'chrome', windowTitle: 'MOSS-Live - Google Chrome' });
  assert.deepEqual(parseChromeTabValue(win), { kind: 'win', processName: 'chrome', title: 'MOSS-Live - Google Chrome' });
});

check('desktopCropArgs clamps and evens', () => {
  const c = desktopCropArgs({ x: -3, y: 0, w: 1600, h: 952 });
  assert.deepEqual(c, { offset_x: 0, offset_y: 0, video_size: '1596x952', width: 1596, height: 952 });
  const d = desktopCropArgs({ x: 10, y: 20, w: 641, h: 481 });
  assert.equal(d.video_size, '640x480');
  assert.throws(() => desktopCropArgs({ x: 0, y: 0, w: 1, h: 1 }));
  assert.equal(cropEquals(c, { offset_x: 2, offset_y: 1, video_size: '1596x952' }), true);
  assert.equal(cropEquals(c, { offset_x: 0, offset_y: 0, video_size: '100x100' }), false);
});

check('matchWindow prefers exact title+process', () => {
  const windows = [
    { processName: 'ApplicationFrameHost', title: '设置', hwnd: '0x1' },
    { processName: 'SystemSettings', title: '设置', hwnd: '0x2' },
    { processName: 'chrome', title: 'MOSS-Live × B站 · 本机配置 - Google Chrome', hwnd: '0x3' },
  ];
  const a = matchWindow(windows, { title: '设置', processName: 'SystemSettings' });
  assert.equal(a.hwnd, '0x2');
  const b = matchWindow(windows, { tabTitle: 'MOSS-Live × B站 · 本机配置' });
  assert.equal(b.processName, 'chrome');
  assert.equal(matchWindow(windows, { title: '不存在的窗口' }), null);
});

check('buildChromeTabList from window titles', () => {
  const windows = [
    { processName: 'chrome', title: 'MOSS-Live × B站 · 本机配置 - Google Chrome', x: 0, y: 0, w: 800, h: 600 },
    { processName: 'livehime', title: '哔哩哔哩直播姬', x: 0, y: 0, w: 400, h: 300 },
  ];
  const { tabs, debug } = buildChromeTabList(windows, [], { available: false, hint: 'no debug' });
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].title, 'MOSS-Live × B站 · 本机配置');
  assert.equal(tabs[0].active, true);
  assert.equal(debug.available, false);
});

check('buildChromeTabList merges CDP tabs', () => {
  const windows = [{ processName: 'chrome', title: 'Active - Google Chrome', x: 0, y: 0, w: 800, h: 600 }];
  const debugTabs = [
    { targetId: 'a', title: 'Active', url: 'https://a.example/' },
    { targetId: 'b', title: 'Background', url: 'https://b.example/' },
  ];
  const { tabs, debug } = buildChromeTabList(windows, debugTabs, { available: true, port: 9222, browser: 'Chrome/130' });
  assert.equal(debug.available, true);
  assert.equal(tabs.length, 2);
  const bg = tabs.find((t) => t.targetId === 'b');
  assert.equal(bg.active, false);
  assert.equal(tabs.find((t) => t.targetId === 'a').active, true);
});

check('VIDEO_SOURCES includes file', () => {
  assert.ok(VIDEO_SOURCES.includes('file'));
});

check('extractIvfFrames still parses a header+empty wait', () => {
  const head = Buffer.alloc(32);
  head.write('DKIF', 0);
  const { frames, state } = extractIvfFrames(head);
  assert.equal(frames.length, 0);
  assert.equal(state.head, true);
});

if (process.platform === 'win32') {
  check('listWindows returns chrome or other titled windows', () => {
    const r = listWindows();
    assert.equal(r.ok, true, r.error);
    assert.ok(Array.isArray(r.windows));
    console.log('   windows:', r.windows.map((w) => `${w.processName}:${w.title} ${w.w}x${w.h}`).join(' | '));
    assert.ok(r.windows.length >= 1, 'expected at least one visible window');
    const chrome = r.windows.filter((w) => w.processName === 'chrome');
    if (chrome.length) assert.ok(chrome[0].title.includes('Chrome') || chrome[0].w > 100);
  });
}

async function captureIfWindows() {
  if (process.platform !== 'win32') return;
  const r = listWindows();
  if (!r.ok || !r.windows.length) {
    console.log('skip integration capture: no windows');
    return;
  }
  const pick = () => {
    const cur = listWindows();
    if (!cur.ok || !cur.windows.length) return null;
    return cur.windows.find((w) => w.processName === 'chrome')
      || cur.windows.find((w) => /Grok Bot|livehime/i.test(w.processName || ''))
      || cur.windows[0];
  };
  const preferred = pick();
  if (!preferred) {
    console.log('skip integration capture: no windows');
    return;
  }
  const got = [];
  const make = (w) => new VideoSource({
    source: w.processName === 'chrome' ? 'chrome-tab' : 'window',
    windowTitle: w.title,
    windowProcess: w.processName,
    chromeTabTitle: (parseChromeWindowTitle(w.title) || {}).tabTitle || '',
    windowMethod: 'desktop-crop',
    followWindow: false,
  }, (f) => got.push({ bytes: f.payload.length, key: !!f.key }));
  let vs = make(preferred);
  let target = preferred;
  try { vs.start({ codec: 'vp8', fps: 6, bitrate_kbps: 400, max_long_side: 640, keyframe_interval_ms: 2000 }); }
  catch (e) {
    const again = pick();
    if (!again) throw e;
    target = again;
    vs = make(again);
    vs.start({ codec: 'vp8', fps: 6, bitrate_kbps: 400, max_long_side: 640, keyframe_interval_ms: 2000 });
  }
  await new Promise((res) => setTimeout(res, 2500));
  vs.stop();
  const keys = got.filter((x) => x.key).length;
  const bytes = got.reduce((a, x) => a + x.bytes, 0);
  console.log(`capture ${target.title} frames=${got.length} keyframes=${keys} bytes=${bytes}`);
  assert.ok(got.length >= 3, `expected frames, got ${got.length}`);
  assert.ok(keys >= 1, 'expected at least one keyframe');
  assert.ok(bytes > 500, `payload too small (${bytes}), might be black/empty`);
  console.log('ok  integration window/tab desktop-crop capture');
}

await captureIfWindows().catch((e) => { failed++; console.error('FAIL integration capture', e.message); });

async function captureFileIfFfmpeg() {
  const has = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 8000 });
  if (has.status !== 0) { console.log('skip file capture: no ffmpeg'); return; }
  const dir = mkdtempSync(path.join(tmpdir(), 'moss-file-'));
  const file = path.join(dir, 'clip.mp4');
  const gen = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
    '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ], { encoding: 'utf8', timeout: 30000 });
  if (gen.status !== 0 || !existsSync(file)) {
    console.log('skip file capture: failed to generate clip', (gen.stderr || '').slice(-240));
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    return;
  }
  const info = probeVideoFile(file);
  assert.equal(info.ok, true, info.error);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  console.log('ok  probeVideoFile', info.width + 'x' + info.height, 'audio=' + info.audioCodec, 'dur=' + Number(info.duration).toFixed(2));
  const got = [];
  let audioBytes = 0;
  const vs = new VideoSource({
    source: 'file', filePath: file, fileLoop: true, fileAudio: true,
    followWindow: false,
    onAudio: (pcm) => { audioBytes += pcm.length; },
  }, (f) => got.push({ bytes: f.payload.length, key: !!f.key }));
  vs.start({ codec: 'vp8', fps: 8, bitrate_kbps: 400, max_long_side: 640, keyframe_interval_ms: 2000 });
  await new Promise((res) => setTimeout(res, 2500));
  vs.stop();
  const keys = got.filter((x) => x.key).length;
  console.log(`file capture frames=${got.length} keyframes=${keys} audioBytes=${audioBytes}`);
  assert.ok(got.length >= 3, `expected video frames, got ${got.length}`);
  assert.ok(keys >= 1, 'expected keyframe');
  assert.ok(audioBytes >= 640 * 20, `expected soundtrack bytes, got ${audioBytes}`);
  console.log('ok  integration local-file video+audio capture');
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

await captureFileIfFfmpeg().catch((e) => { failed++; console.error('FAIL file capture', e.message); });


if (failed) {
  console.error(`failed: ${failed}`);
  process.exit(1);
}
console.log('all tests passed');
