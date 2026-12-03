// Windows 视频采集：ffmpeg 输出 IVF，解析出 VP8/VP9 编码帧后交给回调
// 屏幕：gdigrab desktop（无需额外软件）
// 窗口 / Chrome 标签页：默认把窗口在桌面上的区域裁下来（避免 gdigrab title= 在硬件加速窗口上黑屏）
// 摄像头：dshow（需填写设备名）
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIST_WINDOWS_PS1 = path.join(HERE, '..', 'tools', 'list-windows.ps1');

export const VIDEO_SOURCES = ['screen', 'camera', 'image', 'window', 'chrome-tab', 'file'];

export const CHROME_TITLE_SUFFIXES = [
  ' - Google Chrome',
  ' - Chrome',
  ' - Chromium',
  ' - Brave',
  ' - Microsoft Edge',
];

export function parseDshowDevices(ffmpeg = 'ffmpeg') {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { encoding: 'utf8', timeout: 15000 });
  const text = `${r.stderr || ''}\n${r.stdout || ''}`;
  const audio = [], video = [];
  let kind = null;
  for (const line of text.split(/\r?\n/)) {
    if (/DirectShow video devices|dshow.*video devices/i.test(line)) { kind = 'video'; continue; }
    if (/DirectShow audio devices|dshow.*audio devices/i.test(line)) { kind = 'audio'; continue; }
    const m = line.match(/^\s*\[dshow[^\]]*\]\s+"([^"]+)"/);
    if (m && kind === 'audio') audio.push(m[1]);
    else if (m && kind === 'video') video.push(m[1]);
    else if (m && /\(audio\)/i.test(line)) audio.push(m[1]);
    else if (m && /\(video\)/i.test(line)) video.push(m[1]);
  }
  // 兼容旧格式：行尾带 (audio)/(video)
  if (!audio.length || !video.length) {
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/"([^"]+)"/);
      if (!m) continue;
      if (/\(audio\)/i.test(line) && !audio.includes(m[1])) audio.push(m[1]);
      if (/\(video\)/i.test(line) && !video.includes(m[1])) video.push(m[1]);
    }
  }
  return { audio, video, raw: text };
}

// IVF：32 字节文件头 + 重复 [size u32le][pts u64le][payload]
export function extractIvfFrames(buf, state = { head: false, rest: Buffer.alloc(0) }) {
  let data = state.rest.length ? Buffer.concat([state.rest, buf]) : buf;
  const frames = [];
  if (!state.head) {
    if (data.length < 32) { state.rest = data; return { frames, state }; }
    if (data.toString('ascii', 0, 4) !== 'DKIF') {
      // 还没看到文件头就当裸流忽略，等对齐
      state.rest = data;
      return { frames, state };
    }
    state.head = true;
    data = data.subarray(32);
  }
  while (data.length >= 12) {
    const size = data.readUInt32LE(0);
    if (size > 4 * 1024 * 1024) { // 异常，重置
      state.head = false; state.rest = Buffer.alloc(0);
      return { frames, state };
    }
    if (data.length < 12 + size) break;
    const payload = Buffer.from(data.subarray(12, 12 + size));
    data = data.subarray(12 + size);
    if (payload.length) {
      // VP8: P 位在首字节 bit0，0=关键帧；VP9 更复杂，首字节 frame_type 也在 bit0 附近，同样 0 常为关键帧
      const key = (payload[0] & 1) === 0;
      frames.push({ payload, key });
    }
  }
  state.rest = data;
  return { frames, state };
}

function scaleFilter(maxLong) {
  const s = Math.max(128, Math.min(1920, maxLong || 960));
  // 保持比例、限制长边、宽高必须是偶数（libvpx）
  return `scale='min(iw\\,${s})':'min(ih\\,${s})':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
}

export function parseChromeWindowTitle(title) {
  const t = String(title || '');
  for (const s of CHROME_TITLE_SUFFIXES) {
    if (t.endsWith(s)) return { tabTitle: t.slice(0, -s.length), suffix: s, browser: s.replace(/^\s-\s/, '') };
  }
  return null;
}

export function isChromeProcess(processName = '', title = '') {
  if (/^(chrome|chromium|brave)$/i.test(processName)) return true;
  const parsed = parseChromeWindowTitle(title);
  return !!(parsed && parsed.browser && parsed.browser !== 'Microsoft Edge');
}

export function windowKey(w = {}) {
  return `${w.processName || ''}||${w.title || ''}`;
}

export function parseWindowKey(value) {
  const s = String(value || '');
  const i = s.indexOf('||');
  if (i < 0) return { processName: '', title: s };
  return { processName: s.slice(0, i), title: s.slice(i + 2) };
}

export function chromeTabValue(tab = {}) {
  if (tab.targetId) return `cdp||${tab.targetId}||${tab.processName || ''}||${tab.windowTitle || tab.title || ''}`;
  return `win||${tab.processName || ''}||${tab.windowTitle || tab.title || ''}`;
}

export function parseChromeTabValue(value) {
  const s = String(value || '');
  const p = s.split('||');
  if (p[0] === 'cdp') return { kind: 'cdp', targetId: p[1] || '', processName: p[2] || '', title: p.slice(3).join('||') };
  if (p[0] === 'win') return { kind: 'win', processName: p[1] || '', title: p.slice(2).join('||') };
  return { kind: 'win', processName: '', title: s };
}

function norm(s) {
  return String(s || '').trim().toLowerCase();
}

function titleScore(got, want) {
  if (!want) return 0;
  if (got === want) return 100;
  if (got.includes(want) || want.includes(got)) return 70;
  return 0;
}

export function matchWindow(windows = [], query = {}) {
  const list = Array.isArray(windows) ? windows : [];
  if (!list.length) return null;
  const wantTitle = String(query.title || '').trim();
  const wantProc = String(query.processName || '').trim();
  const wantTab = String(query.tabTitle || '').trim();
  const wantHwnd = String(query.hwnd || '').trim();
  let best = null, bestScore = 0;
  for (const w of list) {
    let score = 0;
    if (wantHwnd && String(w.hwnd || '') === wantHwnd) score += 200;
    if (wantProc && norm(w.processName) === norm(wantProc)) score += 25;
    score += titleScore(String(w.title || ''), wantTitle);
    if (wantTab) {
      const parsed = parseChromeWindowTitle(w.title) || { tabTitle: w.title };
      score += titleScore(String(parsed.tabTitle || ''), wantTab);
    }
    if (score > bestScore) { bestScore = score; best = w; }
  }
  // 至少要有标题或句柄对上，避免只靠进程名误匹配
  if (!best || bestScore < 70) return null;
  return best;
}

export function desktopCropArgs(rect = {}) {
  let x = Number(rect.x ?? rect.L ?? 0) || 0;
  let y = Number(rect.y ?? rect.T ?? 0) || 0;
  let w = Number(rect.w ?? rect.width ?? 0) || 0;
  let h = Number(rect.h ?? rect.height ?? 0) || 0;
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  x = Math.round(x);
  y = Math.round(y);
  w = Math.max(0, Math.round(w));
  h = Math.max(0, Math.round(h));
  w -= w % 2;
  h -= h % 2;
  if (w < 2 || h < 2) throw new Error(`窗口区域太小（${w}x${h}），无法采集`);
  return { offset_x: x, offset_y: y, video_size: `${w}x${h}`, width: w, height: h };
}

export function cropEquals(a, b, slop = 8) {
  if (!a || !b) return false;
  return Math.abs(a.offset_x - b.offset_x) <= slop
    && Math.abs(a.offset_y - b.offset_y) <= slop
    && a.video_size === b.video_size;
}

export function listWindows({ powershell = 'powershell', scriptPath } = {}) {
  if (process.platform !== 'win32') return { ok: true, windows: [], error: null };
  const ps1 = scriptPath || LIST_WINDOWS_PS1;
  if (!fs.existsSync(ps1)) return { ok: false, windows: [], error: '缺少 tools/list-windows.ps1' };
  const outFile = path.join(os.tmpdir(), `moss-live-windows-${process.pid}.json`);
  const r = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, outFile], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  let text = '';
  try { if (fs.existsSync(outFile)) text = fs.readFileSync(outFile, 'utf8').trim(); } catch {}
  if (!text) text = String(r.stdout || '').trim();
  try {
    const windows = JSON.parse(text);
    if (!Array.isArray(windows)) throw new Error('not array');
    return { ok: true, windows, error: null };
  } catch {
    const err = String(r.stderr || text || `exit ${r.status}`).replace(/\s+/g, ' ').slice(0, 400);
    return { ok: false, windows: [], error: err || '列出窗口失败' };
  }
}

function httpGetJson(port, urlPath, timeout = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve({ ok: res.statusCode < 400, status: res.statusCode, data: JSON.parse(d) }); }
        catch { resolve({ ok: false, status: res.statusCode, data: d }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message, data: null }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout', data: null }); });
  });
}

export async function findChromeDebugPort({ ports } = {}) {
  const set = new Set(ports || [9222, 9223, 9229]);
  const pfile = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'DevToolsActivePort');
  try {
    if (pfile && fs.existsSync(pfile)) {
      const n = Number(String(fs.readFileSync(pfile, 'utf8')).split(/\r?\n/)[0]);
      if (n > 0 && n < 65536) set.add(n);
    }
  } catch {}
  for (const port of set) {
    const r = await httpGetJson(port, '/json/version', 500);
    if (r.ok && r.data && (r.data.Browser || r.data.webSocketDebuggerUrl)) {
      return { available: true, port, browser: r.data.Browser || '', webSocketDebuggerUrl: r.data.webSocketDebuggerUrl || '' };
    }
  }
  return { available: false, port: 0, browser: '', hint: '未检测到 Chrome 调试端口。若要列出后台标签，请先完全退出 Chrome，再用配置页上的按钮以 --remote-debugging-port=9222 启动。' };
}

export async function listChromeDebugTabs(port) {
  const r = await httpGetJson(port, '/json/list', 800);
  const raw = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.value) ? r.data.value : []);
  return raw.filter((t) => t && (t.type === 'page' || t.type === 'webview') && t.title != null).map((t) => ({
    targetId: t.id || '',
    title: t.title || '',
    url: t.url || '',
    type: t.type || 'page',
    webSocketDebuggerUrl: t.webSocketDebuggerUrl || '',
  }));
}

export function activateChromeTab(port, targetId) {
  const id = String(targetId || '').trim();
  const p = Number(port);
  if (!id || !p) return { ok: false, error: '缺少调试端口或标签 id' };
  const r = spawnSync('curl', ['-s', '-o', '-', '-w', '%{http_code}', `http://127.0.0.1:${p}/json/activate/${id}`], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  const out = String(r.stdout || '');
  const code = out.slice(-3);
  const ok = r.status === 0 && /^20/.test(code);
  return { ok, status: code, error: ok ? null : (r.stderr || out || `exit ${r.status}`).slice(0, 200) };
}

export function buildChromeTabList(windows = [], debugTabs = [], debugInfo = null) {
  const winTabs = (windows || []).filter((w) => isChromeProcess(w.processName, w.title)).map((w) => {
    const parsed = parseChromeWindowTitle(w.title) || { tabTitle: w.title };
    return {
      id: chromeTabValue({ processName: w.processName, windowTitle: w.title }),
      title: parsed.tabTitle || w.title,
      windowTitle: w.title,
      processName: w.processName,
      url: '',
      active: true,
      source: 'window',
      targetId: '',
      hwnd: w.hwnd,
      x: w.x, y: w.y, w: w.w, h: w.h,
    };
  });
  const debug = debugInfo && debugInfo.available
    ? { available: true, port: debugInfo.port, browser: debugInfo.browser || '', hint: `已连接 127.0.0.1:${debugInfo.port}，可列出后台标签；采集时会把它切到前台。` }
    : { available: false, port: 0, browser: '', hint: (debugInfo && debugInfo.hint) || '未检测到调试端口，目前只能列出每个 Chrome 窗口正在显示的标签。' };
  if (!debug.available || !debugTabs.length) return { tabs: winTabs, debug };
  const tabs = debugTabs.map((t) => {
    const match = winTabs.find((w) => w.title && (w.title === t.title || t.title.includes(w.title) || w.title.includes(t.title)));
    return {
      id: chromeTabValue({ targetId: t.targetId, processName: match?.processName || 'chrome', windowTitle: t.title }),
      title: t.title || '(无标题)',
      windowTitle: match?.windowTitle || `${t.title} - Google Chrome`,
      processName: match?.processName || 'chrome',
      url: t.url || '',
      active: !!match,
      source: 'cdp',
      targetId: t.targetId,
      hwnd: match?.hwnd || '',
      x: match?.x, y: match?.y, w: match?.w, h: match?.h,
    };
  });
  return { tabs, debug };
}

export async function listVideoSources() {
  const win = listWindows();
  const debugInfo = await findChromeDebugPort();
  let debugTabs = [];
  if (debugInfo.available) {
    try { debugTabs = await listChromeDebugTabs(debugInfo.port); }
    catch (e) { debugInfo.hint = `调试端口已开，但列出标签失败：${e.message}`; }
  }
  const chrome = buildChromeTabList(win.windows, debugTabs, debugInfo);
  return {
    windows: win.windows,
    windowsError: win.error,
    chromeTabs: chrome.tabs,
    chromeDebug: chrome.debug,
  };
}


export function ffprobeBin(ffmpeg = 'ffmpeg') {
  return String(ffmpeg).replace(/ffmpeg(\.exe)?$/i, (m, ext) => 'ffprobe' + (ext || ''));
}

export function probeVideoFile(filePath, ffmpeg = 'ffmpeg') {
  const file = String(filePath || '');
  if (!file) return { ok: false, error: '未填写文件路径', hasVideo: false, hasAudio: false };
  if (!fs.existsSync(file)) return { ok: false, error: `找不到文件：${file}`, hasVideo: false, hasAudio: false };
  const bin = ffprobeBin(ffmpeg);
  const r = spawnSync(bin, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], {
    encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  let info = null;
  try { info = JSON.parse(r.stdout || ''); } catch {}
  if (!info || !Array.isArray(info.streams)) {
    const err = String(r.stderr || r.stdout || `ffprobe exit ${r.status}`).replace(/\s+/g, ' ').slice(0, 300);
    return { ok: false, error: err || '无法解析这个文件', hasVideo: false, hasAudio: false };
  }
  const streams = info.streams || [];
  const vs = streams.find((s) => s.codec_type === 'video');
  const as_ = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(info.format?.duration || vs?.duration || as_?.duration || 0) || 0;
  return {
    ok: true,
    path: file,
    duration,
    hasVideo: !!vs,
    hasAudio: !!as_,
    width: Number(vs?.width || 0) || 0,
    height: Number(vs?.height || 0) || 0,
    videoCodec: vs?.codec_name || '',
    audioCodec: as_?.codec_name || '',
    audioChannels: Number(as_?.channels || 0) || 0,
    audioRate: Number(as_?.sample_rate || 0) || 0,
  };
}

function sourceLabel(src, extra = '') {
  if (src === 'camera') return '摄像头';
  if (src === 'image') return `静态图(${extra})`;
  if (src === 'window') return `窗口(${extra})`;
  if (src === 'chrome-tab') return `Chrome 标签(${extra})`;
  if (src === 'file') return `本地视频(${extra})`;
  return '屏幕';
}

export class VideoSource {
  constructor({
    ffmpeg = 'ffmpeg',
    source = 'screen',
    cameraDevice = '',
    imagePath = '',
    filePath = '',
    fileLoop = true,
    fileAudio = true,
    windowTitle = '',
    windowProcess = '',
    chromeTabTitle = '',
    chromeTargetId = '',
    windowMethod = 'desktop-crop',
    followWindow = true,
    extraInputArgs = [],
    onAudio,
  } = {}, onFrame) {
    this.ffmpeg = ffmpeg;
    this.source = VIDEO_SOURCES.includes(source) ? source : 'screen';
    this.cameraDevice = cameraDevice;
    this.imagePath = imagePath;
    this.filePath = filePath;
    this.fileLoop = fileLoop !== false;
    this.fileAudio = fileAudio !== false;
    this.windowTitle = windowTitle;
    this.windowProcess = windowProcess;
    this.chromeTabTitle = chromeTabTitle;
    this.chromeTargetId = chromeTargetId;
    this.windowMethod = windowMethod === 'title' ? 'title' : 'desktop-crop';
    this.followWindow = followWindow !== false;
    this.extraInputArgs = extraInputArgs;
    this.onFrame = onFrame;
    this.onAudio = onAudio;
    this.ivf = { head: false, rest: Buffer.alloc(0) };
  }

  start(stream = {}) {
    this.stream = stream;
    this.stopped = false;
    const input = this._buildInput(stream, { activate: true });
    this._spawn(stream, input, this._label());
    if (this.followWindow && (this.source === 'window' || this.source === 'chrome-tab') && this.windowMethod === 'desktop-crop') {
      this._followTimer = setInterval(() => this._followMove(), 1500);
      if (this._followTimer.unref) this._followTimer.unref();
    }
  }

  _label() {
    if (this.source === 'image') return this.imagePath;
    if (this.source === 'file') return this.resolvedFile || this.filePath || '';
    if (this.source === 'window' || this.source === 'chrome-tab') return this.resolvedTitle || this.windowTitle || this.chromeTabTitle || '';
    return '';
  }

  _buildInput(stream = {}, { activate = false } = {}) {
    const fps = Math.max(1, Math.min(30, stream.fps || 10));
    if (this.source === 'camera') {
      if (!this.cameraDevice) throw new Error('未填写摄像头设备名（config.video.cameraDevice）');
      return ['-f', 'dshow', '-framerate', String(fps), '-i', `video=${this.cameraDevice}`];
    }
    if (this.source === 'image') {
      if (!this.imagePath) throw new Error('未填写静态图路径（config.video.imagePath）');
      // -re 按设定帧率实时产出，避免一张图被一下子灌完；循环同一张图
      return ['-re', '-loop', '1', '-framerate', String(fps), '-i', this.imagePath];
    }
    if (this.source === 'file') return this._fileInput();
    if (this.source === 'window' || this.source === 'chrome-tab') {
      return this._windowInput(fps, { activate });
    }
    return ['-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1', '-i', 'desktop'];
  }

  _fileInput() {
    const raw = String(this.filePath || '').trim();
    if (!raw) throw new Error('未填写本地视频路径（config.video.filePath）');
    const abs = path.isAbsolute(raw) ? raw : path.join(HERE, '..', raw);
    if (!fs.existsSync(abs)) throw new Error(`找不到视频文件：${abs}`);
    const info = probeVideoFile(abs, this.ffmpeg);
    if (!info.ok) throw new Error(info.error || '无法读取这个视频文件');
    if (!info.hasVideo) throw new Error('这个文件没有视频轨');
    this.resolvedFile = abs;
    this.fileInfo = info;
    this._fileAudioPresent = !!info.hasAudio;
    const args = [];
    if (this.fileLoop !== false) args.push('-stream_loop', '-1');
    args.push('-re', '-i', abs);
    return args;
  }

  _windowInput(fps, { activate = false } = {}) {
    if (activate && this.source === 'chrome-tab' && this.chromeTargetId) {
      const dbg = this._syncDebugPort();
      if (dbg) {
        const act = activateChromeTab(dbg, this.chromeTargetId);
        if (!act.ok) log('warn', '激活 Chrome 标签失败：', act.error || act.status);
      }
    }
    const found = this._resolveWindow();
    if (!found) {
      const want = this.windowTitle || this.chromeTabTitle || '';
      throw new Error(`找不到要采集的窗口「${want}」。请确认窗口没有最小化，并在配置页刷新列表。`);
    }
    this.resolvedTitle = found.title;
    this.resolvedProcess = found.processName;
    if (this.windowMethod === 'title') {
      this.currentCrop = null;
      return ['-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1', '-i', `title=${found.title}`];
    }
    const crop = desktopCropArgs(found);
    this.currentCrop = crop;
    return [
      '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1',
      '-offset_x', String(crop.offset_x), '-offset_y', String(crop.offset_y),
      '-video_size', crop.video_size, '-i', 'desktop',
    ];
  }

  _syncDebugPort() {
    for (const port of [9222, 9223, 9229]) {
      const r = spawnSync('curl', ['-s', '-m', '0.4', `http://127.0.0.1:${port}/json/version`], { encoding: 'utf8', timeout: 1000, windowsHide: true });
      if (r.status === 0 && /webSocketDebuggerUrl|Browser/i.test(r.stdout || '')) return port;
    }
    return 0;
  }

  _resolveWindow() {
    const { windows } = listWindows();
    const tabTitle = this.chromeTabTitle || (parseChromeWindowTitle(this.windowTitle) || {}).tabTitle || '';
    return matchWindow(windows, {
      title: this.windowTitle,
      processName: this.windowProcess,
      tabTitle: this.source === 'chrome-tab' ? tabTitle : '',
    });
  }

  _followMove() {
    if (this.stopped || this.restarting) return;
    try {
      const found = this._resolveWindow();
      if (!found || this.windowMethod !== 'desktop-crop') return;
      const crop = desktopCropArgs(found);
      if (cropEquals(crop, this.currentCrop)) return;
      log('info', `窗口位置变化，重新裁剪 ${crop.offset_x},${crop.offset_y} ${crop.video_size}`);
      this._restartWithInput(this._buildInput(this.stream || {}, { activate: false }));
    } catch (e) {
      log('warn', '跟踪窗口位置失败：', e.message);
    }
  }

  _wantFileAudio() {
    return this.source === 'file' && this.fileAudio !== false && !!this.onAudio && !!this._fileAudioPresent;
  }

  _spawn(stream, input, label) {
    const fps = Math.max(1, Math.min(30, stream.fps || 10));
    const br = Math.max(16, Math.min(4000, stream.bitrate_kbps || 1200));
    const long = stream.max_long_side || 960;
    const g = Math.max(1, Math.round((stream.keyframe_interval_ms || 2000) / 1000 * fps));
    const codec = (stream.codec || 'vp8').toLowerCase();
    const vcodec = codec === 'vp9' ? 'libvpx-vp9' : 'libvpx';
    const videoEncode = [
      '-vf', scaleFilter(long),
      '-c:v', vcodec,
      '-deadline', 'realtime', '-cpu-used', '8',
      '-lag-in-frames', '0', '-auto-alt-ref', '0',
      '-b:v', `${br}k`, '-minrate', `${Math.floor(br / 2)}k`, '-maxrate', `${br}k`,
      '-g', String(g), '-keyint_min', String(g),
      '-f', 'ivf', 'pipe:1',
    ];
    if (codec === 'h264') {
      videoEncode.splice(0, videoEncode.length,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
        '-profile:v', 'baseline', '-bf', '0', '-g', String(g), '-keyint_min', String(g),
        '-x264-params', 'repeat-headers=1:scenecut=0',
        '-b:v', `${br}k`, '-f', 'h264', 'pipe:1');
      log('warn', '当前协商为 H.264，改用 Annex B 裸流（关键帧检测较粗）');
      this.annexB = true;
    }
    const wantAudio = this._wantFileAudio();
    const args = ['-hide_banner', '-loglevel', 'warning', ...input, ...this.extraInputArgs];
    if (this.source === 'file') { args.push('-map', '0:v:0'); if (!wantAudio) args.push('-an'); }
    else args.push('-an');
    args.push(...videoEncode);
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (wantAudio) {
      args.push('-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:3');
      stdio.push('pipe');
    }
    const audioHint = wantAudio ? ' + 声轨上行' : (this.source === 'file' && this.fileAudio && !this._fileAudioPresent ? '（文件无音轨）' : '');
    log('info', `开始采集${sourceLabel(this.source, label)} → ${codec} ${fps}fps 长边${long} ${br}k${audioHint}${this.source === 'file' && this.fileLoop === false ? ' 播完暂停' : ''}`);
    this.proc = spawn(this.ffmpeg, args, { stdio, windowsHide: true });
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', (d) => {
      const s = d.toString().trim();
      if (s) log('warn', '[ffmpeg video]', s.slice(0, 300));
    });
    if (wantAudio && this.proc.stdio[3]) {
      this.proc.stdio[3].on('data', (d) => this.onAudio?.(d));
    } else if (wantAudio) {
      this._startFileAudioFallback();
    }
    this.proc.on('exit', (c) => {
      if (this.stopped || this.restarting) return;
      if (this.source === 'file' && this.fileLoop === false) log('info', '本地视频已播放到结尾（播完暂停，不再上行声轨）');
      else log('error', `视频 ffmpeg 退出(${c})`);
    });
  }

  _startFileAudioFallback() {
    const file = this.resolvedFile || this.filePath;
    if (!file) return;
    const args = ['-hide_banner', '-loglevel', 'warning'];
    if (this.fileLoop !== false) args.push('-stream_loop', '-1');
    args.push('-re', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1');
    log('warn', '本机 ffmpeg 不能走额外管道，改用单独进程提取声轨');
    this.audioProc = spawn(this.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.audioProc.stdout.on('data', (d) => this.onAudio?.(d));
    this.audioProc.stderr.on('data', (d) => {
      const s = d.toString().trim();
      if (s) log('warn', '[ffmpeg file-audio]', s.slice(0, 200));
    });
  }

  _restartWithInput(input) {
    this.restarting = true;
    try { this.proc?.kill(); } catch {}
    try { this.audioProc?.kill(); } catch {}
    this.proc = null; this.audioProc = null;
    this.ivf = { head: false, rest: Buffer.alloc(0) };
    this.annexBuf = null;
    this._spawn(this.stream || {}, input, this._label());
    this.restarting = false;
  }

  _onData(d) {
    if (this.stopped) return;
    if (this.annexB) { this._onAnnexB(d); return; }
    const { frames, state } = extractIvfFrames(d, this.ivf);
    this.ivf = state;
    for (const f of frames) this.onFrame?.(f);
  }

  _onAnnexB(d) {
    this.annexBuf = this.annexBuf ? Buffer.concat([this.annexBuf, d]) : d;
    const buf = this.annexBuf;
    const starts = [];
    for (let i = 0; i < buf.length - 3; i++) {
      if (buf[i] === 0 && buf[i + 1] === 0 && ((buf[i + 2] === 1) || (buf[i + 2] === 0 && buf[i + 3] === 1))) starts.push(i);
    }
    if (starts.length < 2) return;
    for (let i = 0; i < starts.length - 1; i++) {
      const nal = buf.subarray(starts[i], starts[i + 1]);
      const sc = nal[2] === 1 ? 3 : 4;
      const typ = nal[sc] & 0x1f;
      this.onFrame?.({ payload: Buffer.from(nal), key: typ === 5 || typ === 7 });
    }
    this.annexBuf = buf.subarray(starts[starts.length - 1]);
  }

  stop() {
    this.stopped = true;
    if (this._followTimer) { clearInterval(this._followTimer); this._followTimer = null; }
    try { this.proc?.stdout?.destroy(); } catch {}
    try { this.proc?.stdio?.[3]?.destroy(); } catch {}
    try { this.proc?.kill(); } catch {}
    try { this.audioProc?.stdout?.destroy(); } catch {}
    try { this.audioProc?.kill(); } catch {}
    this.audioProc = null;
  }
}
