// 音频：麦克风采集（ffmpeg dshow）→ 16kHz PCM；模型语音 48kHz PCM → WASAPI 直接写到指定播放设备（默认 CABLE Input），必要时回退 ffplay
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { log, rel } from './util.js';
import { parseDshowDevices } from './video.js';

export const CABLE_INPUT_HINT = 'CABLE Input';

const CSC_CANDIDATES = [
  process.env.WINDIR && path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  process.env.WINDIR && path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
].filter(Boolean);

export function isCableInputName(name) {
  const n = String(name || '').toLowerCase();
  if (!n.includes('cable input')) return false;
  if (n.includes('16ch') || /\b16\s*ch\b/.test(n)) return false;
  if (n.includes('output')) return false;
  return true;
}

export function pickPlaybackDevice(query, devices) {
  const list = Array.isArray(devices) ? devices : [];
  const wanted = String(query || '').trim() || CABLE_INPUT_HINT;
  const q = wanted.toLowerCase();
  const cand = list.filter((d) => {
    const n = String(d.name || '').toLowerCase();
    if (!n.includes(q)) return false;
    if (!q.includes('16ch') && !q.includes('16 ch') && (n.includes('16ch') || /\b16\s*ch\b/.test(n))) return false;
    if (!q.includes('output') && n.includes('output') && !isCableInputName(d.name)) return false;
    return true;
  });
  if (!cand.length) return null;
  const score = (d) => {
    const n = d.name || '';
    if (n === wanted) return 1000;
    if (n.toLowerCase() === q) return 900;
    if (n.toLowerCase().startsWith(q)) return 800;
    if (isCableInputName(n)) return 700;
    return 100;
  };
  return cand.slice().sort((a, b) => score(b) - score(a))[0];
}

export function wasapiOutPaths() {
  return { cs: rel('tools/wasapi-out.cs'), exe: rel('tools/wasapi-out.exe') };
}

export function ensureWasapiOut() {
  if (process.platform !== 'win32') return null;
  const { cs, exe } = wasapiOutPaths();
  if (!fs.existsSync(cs)) { log('error', '缺少 tools/wasapi-out.cs，无法使用 WASAPI 播放'); return null; }
  const need = !fs.existsSync(exe) || fs.statSync(cs).mtimeMs > fs.statSync(exe).mtimeMs;
  if (need) {
    const csc = CSC_CANDIDATES.find((p) => fs.existsSync(p));
    if (!csc) { log('error', '找不到 csc.exe（.NET Framework 4），无法编译 WASAPI 播放器'); return null; }
    const r = spawnSync(csc, ['/nologo', '/t:exe', `/out:${exe}`, '/codepage:65001', cs], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (r.status !== 0 || !fs.existsSync(exe)) {
      log('error', '编译 WASAPI 播放器失败', String(r.stdout || ''), String(r.stderr || ''));
      return null;
    }
    log('info', `已编译 WASAPI 播放器：${exe}`);
  }
  return exe;
}

export function ensureLoopbackExe() {
  if (process.platform !== 'win32') return null;
  const cs = rel('tools/wasapi-loopback.cs'), exe = rel('tools/wasapi-loopback.exe');
  if (!fs.existsSync(cs)) { log('error', '缺少 tools/wasapi-loopback.cs'); return null; }
  const need = !fs.existsSync(exe) || fs.statSync(cs).mtimeMs > fs.statSync(exe).mtimeMs;
  if (need) {
    const csc = CSC_CANDIDATES.find((p) => fs.existsSync(p));
    if (!csc) { log('error', '找不到 csc.exe，无法编译 WASAPI 环回采集器'); return null; }
    const r = spawnSync(csc, ['/nologo', '/t:exe', `/out:${exe}`, '/codepage:65001', cs], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (r.status !== 0 || !fs.existsSync(exe)) { log('error', '编译环回采集器失败', String(r.stdout || ''), String(r.stderr || '')); return null; }
    log('info', `已编译 WASAPI 环回采集器：${exe}`);
  }
  return exe;
}

export function listLoopbackDevices() {
  if (process.platform !== 'win32') return { ok: false, devices: [], defaultName: '', error: '系统声音采集仅在 Windows 可用' };
  const exe = ensureLoopbackExe();
  if (!exe) return { ok: false, devices: [], defaultName: '', error: '环回采集器不可用（编译失败）' };
  const r = spawnSync(exe, ['--list'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) return { ok: false, devices: [], defaultName: '', error: String(r.stderr || r.stdout || `exit ${r.status}`).trim() };
  try {
    const j = JSON.parse(String(r.stdout || '').trim());
    return { ok: true, defaultName: j.defaultName || '', devices: (j.devices || []).map((d) => ({ ...d, usable: !d.cable })) };
  } catch (e) { return { ok: false, devices: [], defaultName: '', error: '解析失败: ' + e.message }; }
}

// 采集「某个播放设备正在播放的声音」（窗口/Chrome 标签页/整桌面的声音）→ 16kHz 单声道 S16LE。
// 绝不采集 CABLE（那是模型下行，采了会回环）；exe 自己也会拒绝。
export class LoopbackCapture {
  constructor({ device = '' } = {}, onPcm) { this.device = device; this.onPcm = onPcm; this.bytes = 0; this.ok = false; this.error = ''; this.deviceName = ''; }
  start() {
    if (/cable/i.test(this.device || '')) { this.error = '不能采集 CABLE（会把模型下行声音回灌给模型）'; log('error', this.error); return false; }
    const exe = ensureLoopbackExe();
    if (!exe) { this.error = '环回采集器不可用'; return false; }
    const args = this.device ? ['--device', this.device] : [];
    this.proc = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stdout.on('data', (d) => { if (this.stopped) return; this.bytes += d.length; this.onPcm(d); });
    this.proc.stderr.on('data', (d) => {
      const t = d.toString().trim();
      const m = t.match(/LOOPBACK_OK device="([^"]*)"/);
      if (m) { this.ok = true; this.deviceName = m[1]; log('info', `系统声音采集已开启：${m[1]}（只采该设备播放的声音，不含 CABLE）`); }
      else if (/LOOPBACK_ERR/.test(t)) { this.error = t.replace(/^.*LOOPBACK_ERR\s*/, ''); log('error', '系统声音采集失败：' + this.error); }
    });
    this.proc.on('exit', (c) => { if (!this.stopped) { this.ok = false; if (!this.error) this.error = `采集进程退出(${c})`; } });
    return true;
  }
  stop() { this.stopped = true; try { this.proc?.kill(); } catch {} }
}

export function listPlaybackDevices() {
  if (process.platform !== 'win32') return { ok: false, devices: [], defaultName: '', defaultId: '', error: 'WASAPI 仅在 Windows 可用' };
  const exe = ensureWasapiOut();
  if (!exe) return { ok: false, devices: [], defaultName: '', defaultId: '', error: 'WASAPI 播放器不可用（编译失败或缺少源码）' };
  const r = spawnSync(exe, ['--list'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) return { ok: false, devices: [], defaultName: '', defaultId: '', error: String(r.stderr || r.stdout || `exit ${r.status}`).trim() };
  try {
    const j = JSON.parse(String(r.stdout || '').trim());
    return { ok: true, devices: j.devices || [], defaultName: j.defaultName || '', defaultId: j.defaultId || '' };
  } catch (e) {
    return { ok: false, devices: [], defaultName: '', defaultId: '', error: `解析设备列表失败: ${e.message}` };
  }
}

export function listDevices(ffmpeg = 'ffmpeg') {
  const { audio, video, raw } = parseDshowDevices(ffmpeg);
  console.log('\n可用的麦克风（填到 config.json 的 audio.micDevice）：');
  audio.forEach((a) => console.log('  -', a));
  console.log('\n可用的摄像头（填到 config.json 的 video.cameraDevice；屏幕采集不用填，走 gdigrab）：');
  video.forEach((a) => console.log('  -', a));
  if (!audio.length && !video.length) console.log(raw);

  console.log('\n可用的播放设备（WASAPI 渲染端，填到 audio.outputDevice；默认直接写到 CABLE Input，不走系统扬声器）：');
  const play = listPlaybackDevices();
  if (!play.ok) {
    console.log('  （无法列出：' + (play.error || '未知错误') + '。将回退到 ffplay / 系统默认设备。）');
  } else if (!play.devices.length) {
    console.log('  （没有活动的播放设备）');
  } else {
    for (const d of play.devices) {
      const tags = [];
      if (d.isDefault) tags.push('系统默认');
      if (isCableInputName(d.name)) tags.push('推荐：OBS 采 CABLE Output');
      console.log('  -', d.name + (tags.length ? `  [${tags.join('，')}]` : ''));
    }
    if (play.defaultName) console.log('  当前系统默认输出：', play.defaultName);
    const cable = play.devices.find((d) => isCableInputName(d.name));
    if (cable) console.log('  自动选择：', cable.name);
    else console.log('  未找到 CABLE Input。若要干净地进 OBS，请安装 VB-Audio Virtual Cable。');
  }
  console.log('  想自己听：在「声音控制面板 → 录制 → CABLE Output → 属性 → 侦听」勾选「侦听此设备」，回放到耳机。\n');
  return { audio, video, playback: play.devices, playbackDefault: play.defaultName };
}

// 上行：持续以实时速度输出 16kHz/单声道/S16LE，每 20ms 一帧（640 字节）
export class MicSource {
  constructor({ device, ffmpeg = 'ffmpeg', enabled = false }, onFrame) {
    this.device = device; this.ffmpeg = ffmpeg; this.enabled = enabled && !!device; this.onFrame = onFrame;
    this.FRAME = 640; this.sent = 0; this.buf = Buffer.alloc(0); this.injectBuf = Buffer.alloc(0);
    this.fileAudioBuf = Buffer.alloc(0); this.fileAudioEnabled = false;
  }
  // 把一段 16kHz 单声道 S16LE PCM 插入上行（代替当前的麦/静音/视频声轨），播完后继续。用于触发服务端「用户一轮」。
  injectPcm(pcm) {
    if (!pcm?.length) return 0;
    const pad = this.FRAME - (pcm.length % this.FRAME || this.FRAME);
    const chunk = pad ? Buffer.concat([pcm, Buffer.alloc(pad)]) : pcm;
    this.injectBuf = Buffer.concat([this.injectBuf, chunk]);
    return chunk.length;
  }
  setFileAudioEnabled(on) {
    this.fileAudioEnabled = !!on;
    if (!this.fileAudioEnabled) this.fileAudioBuf = Buffer.alloc(0);
  }
  // 本地视频的 16kHz 单声道 S16LE 声轨。提示音播放时 takeFrame 会丢掉同期声轨帧，提示音优先。
  pushFileAudio(buf) {
    if (!buf?.length || !this.fileAudioEnabled) return 0;
    this.fileAudioBuf = Buffer.concat([this.fileAudioBuf, buf]);
    if (this.fileAudioBuf.length > this.FRAME * 50) this.fileAudioBuf = this.fileAudioBuf.subarray(this.fileAudioBuf.length - this.FRAME * 10);
    return buf.length;
  }
  takeFrame() {
    if (this.injectBuf.length >= this.FRAME) {
      const f = this.injectBuf.subarray(0, this.FRAME);
      this.injectBuf = this.injectBuf.subarray(this.FRAME);
      if (this.fileAudioBuf.length >= this.FRAME) this.fileAudioBuf = this.fileAudioBuf.subarray(this.FRAME);
      return { frame: f, kind: 'inject' };
    }
    if (this.fileAudioEnabled && this.fileAudioBuf.length >= this.FRAME) {
      let f = this.fileAudioBuf.subarray(0, this.FRAME);
      this.fileAudioBuf = this.fileAudioBuf.subarray(this.FRAME);
      if (this.enabled && this.buf.length >= this.FRAME) { // 麦克风和来源声音同时开：混音，不互相饿死
        const m = this.buf.subarray(0, this.FRAME);
        this.buf = this.buf.subarray(this.FRAME);
        const o = Buffer.alloc(this.FRAME);
        for (let i = 0; i < this.FRAME; i += 2) o.writeInt16LE(Math.max(-32768, Math.min(32767, f.readInt16LE(i) + m.readInt16LE(i))), i);
        return { frame: o, kind: 'file+mic' };
      }
      return { frame: f, kind: 'file' };
    }
    if (this.enabled && this.buf.length >= this.FRAME) {
      const f = this.buf.subarray(0, this.FRAME);
      this.buf = this.buf.subarray(this.FRAME);
      return { frame: f, kind: 'mic' };
    }
    return { frame: Buffer.alloc(this.FRAME), kind: 'silence' };
  }
  // 直播中改麦克风：开/关、换设备。不动上行时钟，也不影响提示音注入。
  reconfigure({ enabled, device } = {}) {
    const dev = device !== undefined ? device : this.device;
    const want = (enabled !== undefined ? !!enabled : this.enabled) && !!dev;
    const changed = dev !== this.device || want !== this.enabled || (want && !this.proc);
    this.device = dev;
    if (!changed) return { ok: true, enabled: this.enabled, device: this.device, changed: false };
    try { this.proc?.kill(); } catch {}
    this.proc = null; this.buf = Buffer.alloc(0);
    this.enabled = want;
    if (this.started) this._startMicProc();
    return { ok: true, enabled: this.enabled, device: this.device, changed: true };
  }
  _startMicProc() {
    if (!this.enabled) { log('info', '麦克风关闭：上行静音/视频声轨/系统声音'); return; }
    {
      const proc = spawn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'dshow', '-audio_buffer_size', '20', '-i', `audio=${this.device}`, '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = proc;
      proc.stdout.on('data', (d) => { if (this.proc === proc) this.buf = Buffer.concat([this.buf, d]); });
      proc.stderr.on('data', (d) => log('warn', '[ffmpeg mic]', d.toString().trim()));
      proc.on('exit', (c) => { if (!this.stopped && this.proc === proc) { log('error', `麦克风 ffmpeg 退出(${c})，改为静音上行`); this.enabled = false; } });
      log('info', `麦克风已开启：${this.device}`);
    }
  }
  start() {
    this.t0 = Date.now(); this.sent = 0; this.started = true;
    this._startMicProc();
    // 时钟驱动：按真实经过时间补足帧数，有麦克风数据用数据，不够就补静音
    this.timer = setInterval(() => {
      const due = Math.floor((Date.now() - this.t0) / 20);
      let n = due - this.sent;
      if (n > 50) { this.sent = due - 5; n = 5; } // 卡顿后不要一次性灌太多
      while (n-- > 0) {
        const { frame } = this.takeFrame();
        if (this.buf.length > this.FRAME * 25) this.buf = this.buf.subarray(this.buf.length - this.FRAME * 5); // 防止积压
        this.onFrame(frame); this.sent++;
      }
    }, 20);
  }
  stop() { this.stopped = true; clearInterval(this.timer); this.proc?.kill(); }
}

// 下行：48kHz/单声道/S16LE。自己控制节奏（领先约 lead ms 写给播放器），这样被打断时能立刻清空队列并回报实际播放进度
export class Player {
  constructor({ mode = 'wasapi', ffplay = 'ffplay', leadMs = 120, saveFile = '', volume = 100, outputDevice = '', fallback = 'ffplay' } = {}, receipts) {
    this.mode = mode; this.ffplay = ffplay; this.leadMs = leadMs; this.receipts = receipts; this.volume = volume;
    this.outputDevice = outputDevice || '';
    this.fallback = fallback || 'ffplay';
    this.queue = []; // {run_id, turn_id, chunk_id, pcm, off}
    this.BPMS = 96; // 48000 * 2 / 1000 字节每毫秒
    this.backend = 'none';
    this.openedDevice = null;
    this.stderrLog = '';
    if (saveFile) this.file = fs.createWriteStream(rel(saveFile));
  }
  start() {
    if (this.mode === 'wasapi') this.startWasapiOrFallback();
    else if (this.mode === 'ffplay') this.startFfplay();
    this.clock = Date.now(); // 播放头（墙钟）
    this.timer = setInterval(() => this.pump(), 10);
  }
  startWasapiOrFallback() {
    const play = listPlaybackDevices();
    const picked = pickPlaybackDevice(this.outputDevice, play.devices);
    if (!picked) {
      const want = this.outputDevice || CABLE_INPUT_HINT;
      log('warn', `找不到播放设备「${want}」，回退到 ${this.fallback === 'none' ? '不播放' : 'ffplay（系统默认扬声器）'}。装了 VB-Cable 的话，请确认设备名里有 CABLE Input，且不是 CABLE Output / CABLE In 16ch。`);
      if (this.fallback === 'ffplay') this.startFfplay();
      else this.backend = 'none';
      return;
    }
    const exe = ensureWasapiOut();
    if (!exe) {
      log('warn', `WASAPI 播放器不可用，回退到 ${this.fallback === 'none' ? '不播放' : 'ffplay（系统默认扬声器）'}`);
      if (this.fallback === 'ffplay') this.startFfplay();
      else this.backend = 'none';
      return;
    }
    const args = ['--device', picked.name, '--volume', String(this.volume)];
    this.proc = spawn(exe, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    this.proc.stderr.on('data', (d) => {
      const s = d.toString();
      this.stderrLog += s;
      for (const line of s.split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (line.startsWith('INIT_OK') || line.startsWith('DONE') || line.startsWith('METER')) log('info', '[wasapi]', line);
        else if (line.startsWith('INIT_FAIL') || /error|fail/i.test(line)) log('warn', '[wasapi]', line);
        else log('info', '[wasapi]', line);
      }
    });
    this.proc.stdin.on('error', () => {});
    this.proc.on('exit', (c) => { if (!this.stopped) log('error', `WASAPI 播放器退出(${c})`); });
    this.backend = 'wasapi';
    this.openedDevice = picked;
    if (isCableInputName(picked.name)) {
      const extra = picked.isDefault ? '（它目前也是系统默认输出，这没问题：是按名称打开的 CABLE Input，不是扬声器）' : `，不走系统默认${play.defaultName ? `（当前默认是「${play.defaultName}」）` : '扬声器'}`;
      log('info', `语音由 WASAPI 直接写到「${picked.name}」${extra}。扬声器不出声是正常的：请让直播姬/OBS 只采 CABLE Output，或在「侦听此设备」里回放到耳机。`);
    } else if (picked.isDefault) {
      log('warn', `语音写到「${picked.name}」，这是系统默认输出，声音会从默认设备出来`);
    } else {
      log('info', `语音由 WASAPI 直接写到「${picked.name}」`);
    }
  }
  startFfplay() {
    const args = ['-hide_banner', '-loglevel', 'error', '-nodisp', '-autoexit', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-f', 's16le', '-ar', '48000', '-ch_layout', 'mono', '-volume', String(this.volume), '-i', 'pipe:0'];
    this.proc = spawn(this.ffplay, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    this.proc.stderr.on('data', (d) => log('warn', '[ffplay]', d.toString().trim()));
    this.proc.stdin.on('error', () => {});
    this.proc.on('exit', (c) => { if (!this.stopped) log('error', `ffplay 退出(${c})`); });
    this.backend = 'ffplay';
    this.openedDevice = { name: '(system default via ffplay)', isDefault: true };
    log('info', '语音由 ffplay 播放（Windows 默认输出设备）。要避免从扬声器出来，请改用 wasapi + CABLE Input');
  }
  push(ctx, pcm) { this.queue.push({ ...ctx, pcm, off: 0 }); }
  pump() {
    const now = Date.now();
    if (this.clock < now) this.clock = now; // 空闲时播放头追上墙钟
    while (this.queue.length && this.clock - now < this.leadMs) {
      const c = this.queue[0];
      const n = Math.min(c.pcm.length - c.off, this.BPMS * 20);
      const piece = c.pcm.subarray(c.off, c.off + n);
      c.off += n; this.clock += n / this.BPMS;
      if (this.proc?.stdin.writable) this.proc.stdin.write(piece);
      this.file?.write(piece);
      if (!c.startedAt) c.startedAt = now;
      if (c.off >= c.pcm.length) {
        this.queue.shift();
        const doneAt = this.clock; const ctx = { run_id: c.run_id, turn_id: c.turn_id, chunk_id: c.chunk_id };
        this.current = { ...ctx, endAt: doneAt, durMs: c.pcm.length / this.BPMS };
        setTimeout(() => this.receipts?.chunkDone?.(ctx), Math.max(0, doneAt - now));
      }
    }
  }
  isBusy() { return this.queue.length > 0 || this.drainTimeFor() > 80; }
  pendingFor(run_id) { return this.queue.some((c) => c.run_id === run_id); }
  drainTimeFor() { return Math.max(0, this.clock - Date.now()); }
  // 打断：丢弃该回复未写出的音频，返回当前片段已播放的毫秒数（估算）
  stopRun(run_id) {
    const head = this.queue.find((c) => c.run_id === run_id);
    let played = 0;
    if (head && head.off > 0) played = Math.max(0, head.off / this.BPMS - this.drainTimeFor());
    else if (!head && this.current && this.current.run_id === run_id) {
      // 当前片段已整块写出但还没播完：用剩余时长倒推已播
      const remain = this.current.endAt - Date.now();
      if (remain > 0) played = Math.max(0, this.current.durMs - remain);
    }
    this.queue = this.queue.filter((c) => c.run_id !== run_id);
    return Math.round(played);
  }
  stop() { this.stopped = true; clearInterval(this.timer); try { this.proc?.stdin.end(); } catch {} this.proc?.kill(); this.file?.end(); }
}
