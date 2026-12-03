// 本机配置页：只绑定 127.0.0.1，读写项目文件，可启停直播进程
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, rel, loadEnv, loadConfig, log, clip } from './util.js';
import { createKB, formatHits } from './kb.js';
import { parseDshowDevices, listVideoSources, VideoSource, parseWindowKey, parseChromeTabValue, parseChromeWindowTitle, probeVideoFile } from './video.js';
import { readIpc, getLiveControl, postLiveControl } from './control.js';
import { listPlaybackDevices, isCableInputName, ensureWasapiOut, pickPlaybackDevice, listLoopbackDevices } from './audio.js';
import { pickLive, filterLiveBody, mergeLive, changedLockedPaths } from './zones.js';
import { writeClip } from './tts.js';
import { BUILTIN_TOOLS, NAME_RE, buildTools } from './tools.js';

// 启动前就在环境里的 Key 视为系统/用户变量，写入 .env 时不覆盖进程值；仅来自 .env 的可以在本页替换后立刻生效。
const KEY_FROM_HOST_ENV = !!process.env.MOSS_API_KEY;
loadEnv();

const HOST = '127.0.0.1';
const PORT = Number(process.env.UI_PORT || 8787);
const UI_DIR = rel('ui');
const LOG_MAX = 500;

const VOICES = [
  { id: '6c3152b1-1d4f-4e49-ade3-09f447712fec', name: '暖暖', note: '女声（官方示例）' },
  { id: '6cc93520-3207-4f7a-bca9-2d560b9c306b', name: '沐沐', note: '男声（官方示例）' },
];

function isLoopback(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}


function peekEnvFileOrigin() { return fs.existsSync(rel('.env')); }
function peekEnvFile(name) {
  const f = rel('.env');
  if (!fs.existsSync(f)) return '';
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || m[1] !== name) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  }
  return '';
}
function maskState() {
  const fileVal = peekEnvFile('MOSS_API_KEY');
  const procVal = process.env.MOSS_API_KEY || '';
  const val = procVal || fileVal || '';
  let source = 'none';
  if (KEY_FROM_HOST_ENV && procVal) source = 'process-environment';
  else if (fileVal) source = 'env-file';
  else if (procVal) source = 'process-environment';
  return {
    set: !!val,
    last4: val ? String(val).slice(-4) : '',
    source,
    processOverridesFile: !!(KEY_FROM_HOST_ENV && fileVal && procVal !== fileVal),
    hasEnvFile: peekEnvFileOrigin(),
  };
}

function readText(p) {
  const f = rel(p);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '') : '';
}

function atomicWrite(file, content, mode) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try { fs.renameSync(tmp, file); }
  catch {
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
  if (mode && process.platform !== 'win32') try { fs.chmodSync(file, mode); } catch {}
}

function writeEnvKey(value) {
  const f = rel('.env');
  let text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : (fs.existsSync(rel('.env.example')) ? fs.readFileSync(rel('.env.example'), 'utf8') : '');
  const line = `MOSS_API_KEY=${value}`;
  if (/^\s*MOSS_API_KEY\s*=/m.test(text)) text = text.replace(/^\s*MOSS_API_KEY\s*=.*$/m, line);
  else text = (text.replace(/\s*$/, '') + `\n${line}\n`);
  atomicWrite(f, text, 0o600);
  if (!KEY_FROM_HOST_ENV) process.env.MOSS_API_KEY = value;
}

const PID_FILE = rel('.live.pid');
const live = { proc: null, adoptedPid: 0, mode: '', startedAt: 0, exitCode: null, logs: [] };

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function readPidFile() {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || 0; } catch { return 0; }
}
function writePidFile(pid) {
  try { fs.writeFileSync(PID_FILE, String(pid)); } catch {}
}
function clearPidFile(pid) {
  try {
    if (!pid || readPidFile() === pid) fs.unlinkSync(PID_FILE);
  } catch {}
}
function currentLivePid() {
  if (live.proc && live.proc.exitCode == null) return live.proc.pid;
  const ad = live.adoptedPid || readPidFile();
  return pidAlive(ad) ? ad : 0;
}
function pushLog(line) {
  const t = new Date().toTimeString().slice(0, 8);
  for (const raw of String(line).split(/\r?\n/)) {
    if (!raw) continue;
    live.logs.push(`[${t}] ${raw.replace(/\x1b\[[0-9;]*m/g, '')}`);
    if (live.logs.length > LOG_MAX) live.logs.splice(0, live.logs.length - LOG_MAX);
  }
}
function liveStatus() {
  const pid = currentLivePid();
  const running = !!pid;
  const adopted = running && !(live.proc && live.proc.exitCode == null);
  if (adopted) live.adoptedPid = pid;
  return { running, pid: running ? pid : null, mode: live.mode, startedAt: live.startedAt, exitCode: running ? null : live.exitCode, logs: live.logs.slice(-200), adopted };
}
function stopLive() {
  return new Promise((resolve) => {
    const p = live.proc;
    const pid = (p && p.exitCode == null) ? p.pid : currentLivePid();
    if (!pid) { live.proc = null; live.adoptedPid = 0; clearPidFile(); return resolve({ ok: true, already: true }); }
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      live.proc = null; live.adoptedPid = 0; clearPidFile(pid);
      resolve({ ok: true });
    };
    if (p && p.exitCode == null) p.once('exit', done);
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }).on('exit', () => setTimeout(() => { try { p?.kill(); } catch {} done(); }, 500));
    else {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch {} done(); }, 2000);
    }
    setTimeout(done, 4000);
  });
}
function startLive(mode = 'live') {
  if (currentLivePid()) return { ok: false, error: '直播进程已在运行，请先停止' };
  const cfg = loadConfig();
  loadEnv();
  if (mode === 'live' && !process.env.MOSS_API_KEY && !peekEnvFile('MOSS_API_KEY')) return { ok: false, error: '还没有 MOSS_API_KEY，请先在本页填写或改用 dry-run' };
  if (mode !== 'smoke' && !Number(cfg.roomId)) return { ok: false, error: '请先填写并保存房间号 roomId' };
  const args = ['src/index.js'];
  if (mode === 'dry-run') args.push('--dry-run');
  if (mode === 'danmaku') args.push('--danmaku-only');
  if (mode === 'smoke') args.push('--smoke');
  live.logs = []; live.exitCode = null; live.mode = mode; live.startedAt = Date.now();
  pushLog(`启动 ${args.join(' ')}`);
  const env = { ...process.env };
  const fileKey = peekEnvFile('MOSS_API_KEY');
  if (fileKey && !env.MOSS_API_KEY) env.MOSS_API_KEY = fileKey;
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true });
  live.proc = child; live.adoptedPid = 0; writePidFile(child.pid);
  child.stdout.on('data', (d) => pushLog(d.toString()));
  child.stderr.on('data', (d) => pushLog(d.toString()));
  child.on('exit', (c) => { live.exitCode = c; pushLog(`进程退出 code=${c}`); if (live.proc === child) live.proc = null; clearPidFile(child.pid); });
  child.on('error', (e) => { pushLog(`启动失败: ${e.message}`); live.exitCode = -1; });
  return { ok: true, pid: child.pid, mode };
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache' });
  res.end(body);
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

function currentState() {
  const cfg = loadConfig();
  const personaFile = cfg.persona?.promptFile || 'persona.md';
  const instFile = cfg.instructionsFile || 'instructions.md';
  const kbEnabled = cfg.kb?.enabled !== false;
  const tools = buildTools(cfg, { kbEnabled: kbEnabled && (cfg.kb?.backend === 'http' ? !!cfg.kb?.http?.url : true), kbAsync: cfg.kb?.backend === 'http' || cfg.kb?.async });
  return {
    config: cfg,
    persona: readText(personaFile),
    personaFile,
    instructions: readText(instFile),
    instructionsFile: instFile,
    key: maskState(),
    voices: VOICES,
    builtinTools: Object.values(BUILTIN_TOOLS),
    effectiveTools: tools,
    live: liveStatus(),
    limits: { persona: 8000, instructions: 16000 },
    zones: { live: ['video', 'audio.micEnabled', 'audio.micDevice', 'audio.sourceAudio', 'audio.loopbackDevice', 'bridge.monologue.(enabled|trigger|replyTrigger|idleGapMs|minSegmentsOnTopic|maxSegmentsOnTopic)', 'bridge.pulse'], locked: 'A/B（其它所有字段、人设、指令）直播中只读' },
    bind: { host: HOST, port: PORT },
  };
}

function validateAndSave(body) {
  const errors = [];
  const cfg = loadConfig();
  const next = body.config && typeof body.config === 'object' ? body.config : {};
  const roomId = Number(next.roomId);
  if (!Number.isInteger(roomId) || roomId < 0) errors.push('房间号必须是大于等于 0 的整数');
  const maxRun = Number(next.maxRunMinutes);
  if (!Number.isFinite(maxRun) || maxRun < 0) errors.push('最长运行时间不合法');
  const persona = String(body.persona ?? '');
  const instructions = String(body.instructions ?? '');
  if ([...persona].length > 8000) errors.push(`人设超过 8000 字（当前 ${[...persona].length}）`);
  if ([...instructions].length > 16000) errors.push(`会话指令超过 16000 字（当前 ${[...instructions].length}）`);

  const custom = Array.isArray(next.tools?.custom) ? next.tools.custom : [];
  const names = new Set();
  for (const t of custom) {
    if (!t || t.enabled === false && !t.name) continue;
    if (!NAME_RE.test(t.name || '')) errors.push(`自定义工具名不合法: ${t.name || '(空)'}（字母或下划线开头，仅字母数字下划线，最长 64）`);
    if (t.name && names.has(t.name)) errors.push(`自定义工具名重复: ${t.name}`);
    if (t.name) names.add(t.name);
    if (BUILTIN_TOOLS[t.name]) errors.push(`不能与内置工具重名: ${t.name}`);
    if (t.enabled !== false) {
      if (!String(t.description || '').trim()) errors.push(`工具 ${t.name} 缺少描述`);
      const url = String(t.webhookUrl || t.url || '');
      if (!/^https?:\/\//i.test(url)) errors.push(`工具 ${t.name} 需要 http(s) webhook 地址`);
      if (t.parameters && typeof t.parameters !== 'object') errors.push(`工具 ${t.name} 的参数 schema 必须是 JSON 对象`);
    }
  }
  if (next.video?.enabled && next.video?.source === 'camera' && !String(next.video.cameraDevice || '').trim()) {
    errors.push('启用摄像头时请选择或填写摄像头设备名');
  }
  if (next.video?.enabled && next.video?.source === 'window' && !String(next.video.windowTitle || '').trim()) {
    errors.push('启用窗口采集时请选择一个窗口');
  }
  if (next.video?.enabled && next.video?.source === 'chrome-tab' && !String(next.video.chromeTabTitle || next.video.windowTitle || '').trim()) {
    errors.push('启用 Chrome 标签页采集时请选择一个标签页');
  }
  if (next.video?.enabled && next.video?.source === 'file') {
    const fp = String(next.video.filePath || '').trim();
    if (!fp) errors.push('启用本地视频时请填写或选择一个视频文件');
    else {
      const abs = path.isAbsolute(fp) ? fp : rel(fp);
      if (!fs.existsSync(abs)) errors.push(`找不到视频文件：${abs}`);
    }
  }
  { const c = { audio: next.audio ? { loopbackDevice: next.audio.loopbackDevice } : undefined, pulse: next.bridge?.pulse, monologue: next.bridge?.monologue ? { minSegmentsOnTopic: next.bridge.monologue.minSegmentsOnTopic, maxSegmentsOnTopic: next.bridge.monologue.maxSegmentsOnTopic } : undefined }; for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k]; errors.push(...validateLive(c)); }
  if (errors.length) return { ok: false, errors };

  // 合并写入，保留未知字段
  const merged = { ...cfg, ...next };
  merged.roomId = roomId;
  merged.maxRunMinutes = maxRun;
  if (next.voice != null) merged.voice = String(next.voice);
  if (next.model) merged.model = next.model;
  if (next.persona) merged.persona = { ...(cfg.persona || {}), ...next.persona };
  if (next.audio) merged.audio = { ...(cfg.audio || {}), ...next.audio };
  if (next.bridge) {
    merged.bridge = { ...(cfg.bridge || {}), ...next.bridge };
    if (next.bridge.filter) merged.bridge.filter = { ...(cfg.bridge?.filter || {}), ...next.bridge.filter };
    if (next.bridge.proactiveRag) merged.bridge.proactiveRag = { ...(cfg.bridge?.proactiveRag || {}), ...next.bridge.proactiveRag };
    if (next.bridge.monologue) merged.bridge.monologue = { ...(cfg.bridge?.monologue || {}), ...next.bridge.monologue };
    if (next.bridge.greetEntry) merged.bridge.greetEntry = { ...(cfg.bridge?.greetEntry || {}), ...next.bridge.greetEntry };
  }
  if (next.kb) {
    merged.kb = { ...(cfg.kb || {}), ...next.kb };
    if (next.kb.local) merged.kb.local = { ...(cfg.kb?.local || {}), ...next.kb.local };
    if (next.kb.http) merged.kb.http = { ...(cfg.kb?.http || {}), ...next.kb.http };
  }
  if (next.tools) {
    merged.tools = {
      builtin: { get_latest_danmaku: true, get_room_stats: true, search_kb: true, ...(cfg.tools?.builtin || {}), ...(next.tools.builtin || {}) },
      custom,
    };
  }
  if (next.video) merged.video = { enabled: false, source: 'screen', codecs: ['vp8'], fps: 10, windowMethod: 'desktop-crop', ...(cfg.video || {}), ...next.video };

  const runningNow = !!currentLivePid();
  if (runningNow) {
    // 服务端强制：直播中 A（启动/环境）和 B（直播前内容）是只读的，只有 C（直播中控制）可以改。
    const changed = changedLockedPaths(cfg, merged);
    if (readText(cfg.persona?.promptFile || 'persona.md') !== persona) changed.push('persona.md');
    if (readText(cfg.instructionsFile || 'instructions.md') !== instructions) changed.push('instructions.md');
    if (changed.length) return { ok: false, status: 409, locked: true, changed, errors: ['直播中不能修改启动/环境(A)或直播前内容(B)：' + changed.join('、') + '。请先停止直播；直播中只能改「直播中控制」区。'] };
  }

  atomicWrite(rel('config.json'), JSON.stringify(merged, null, 2) + '\n');
  atomicWrite(rel(merged.persona?.promptFile || 'persona.md'), persona);
  atomicWrite(rel(merged.instructionsFile || 'instructions.md'), instructions);

  const running = !!(live.proc && live.proc.exitCode == null);
  return { ok: true, restartNeeded: running, message: running ? '已保存。这些改动要重启直播进程才会生效。' : '已保存。下次启动直播时生效。' };
}

function mime(p) {
  if (p.endsWith('.html')) return 'text/html; charset=utf-8';
  if (p.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (p.endsWith('.css')) return 'text/css; charset=utf-8';
  if (p.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}


function findChromeExe() {
  const candidates = [
    process.env.CHROME_PATH,
    path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  try {
    const r = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe', '/ve'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const m = String(r.stdout || '').match(/REG_SZ\s+(.+\.exe)/i);
    if (m && fs.existsSync(m[1].trim())) return m[1].trim();
  } catch {}
  return '';
}

function chromeIsRunning() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  return /chrome\.exe/i.test(r.stdout || '');
}

function startChromeDebug() {
  if (process.platform !== 'win32') return { ok: false, error: '仅支持在 Windows 上启动 Chrome' };
  if (chromeIsRunning()) {
    return {
      ok: false,
      running: true,
      error: 'Chrome 已经在运行。请先完全退出（托盘里也要退出），再点这个按钮。不会自动关闭你现有的窗口。',
      command: 'chrome.exe --remote-debugging-port=9222',
    };
  }
  const exe = findChromeExe();
  if (!exe) return { ok: false, error: '找不到 chrome.exe。请确认已安装 Google Chrome。' };
  const child = spawn(exe, ['--remote-debugging-port=9222'], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { ok: true, started: true, port: 9222, message: '已用调试端口 9222 启动 Chrome。稍等一两秒后刷新标签页列表。' };
}


function liveControlBase() {
  const pid = currentLivePid();
  const ipc = readIpc();
  if (!pid || !ipc || !ipc.port || Number(ipc.pid) !== Number(pid)) return null;
  return { pid, port: ipc.port };
}

async function liveControlStatus() {
  const base = liveControlBase();
  if (!base) return { available: false };
  try {
    const r = await getLiveControl(base.port);
    return { available: true, port: base.port, ...(r.data && typeof r.data === 'object' ? r.data : {}) };
  } catch (e) {
    return { available: false, error: e.message };
  }
}

async function applyVideoToLive(video) {
  const base = liveControlBase();
  if (!base) return { ok: false, skipped: true, error: '当前直播进程没有控制口（可能是升级前启动的，需要重启一次直播才能在直播中切换）' };
  try {
    const r = await postLiveControl(base.port, '/control/video', video || {}, 20000);
    const data = r.data && typeof r.data === 'object' ? r.data : { raw: r.data };
    return { ok: !!(data.ok), status: r.status, ...data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function applyLiveToLive(body) {
  const base = liveControlBase();
  if (!base) return { ok: false, skipped: true, error: '当前直播进程没有控制口（可能是升级前启动的，需要重启一次直播才能在直播中切换）' };
  try {
    const r = await postLiveControl(base.port, '/control/apply', body || {}, 25000);
    const data = r.data && typeof r.data === 'object' ? r.data : { raw: r.data };
    return { ok: !!data.ok, status: r.status, ...data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function validateLive(live) {
  const errors = [];
  const v = live.video;
  if (v?.enabled && v.source === 'file') {
    const fp = String(v.filePath || '').trim();
    if (!fp) errors.push('启用本地视频时请填写或选择一个视频文件');
    else if (!fs.existsSync(path.isAbsolute(fp) ? fp : rel(fp))) errors.push('找不到视频文件：' + fp);
  }
  if (v?.enabled && v.source === 'window' && !String(v.windowTitle || '').trim()) errors.push('启用窗口采集时请选择一个窗口');
  if (v?.enabled && v.source === 'chrome-tab' && !String(v.chromeTabTitle || v.windowTitle || '').trim()) errors.push('启用 Chrome 标签页采集时请选择一个标签页');
  if (v?.enabled && v.source === 'camera' && !String(v.cameraDevice || '').trim()) errors.push('启用摄像头时请选择设备');
  if (live.audio?.loopbackDevice && /cable/i.test(String(live.audio.loopbackDevice))) errors.push('系统声音采集不能选 CABLE（会把模型下行声音回灌给模型）');
  const p = live.pulse;
  if (p) {
    const minSec = Number(process.env.MOSS_PULSE_MIN_SEC) || 10;
    if (p.intervalSec != null && !(Number(p.intervalSec) >= minSec && Number(p.intervalSec) <= 3600)) errors.push(`定时提示间隔需在 ${minSec}–3600 秒之间`);
    if (p.texts != null && !Array.isArray(p.texts)) errors.push('定时提示文字必须是列表');
    if (Array.isArray(p.texts) && p.texts.some((t) => [...String(t)].length > 200)) errors.push('单条提示文字最多 200 字');
  }
  const mo = live.monologue;
  if (mo && mo.minSegmentsOnTopic != null && mo.maxSegmentsOnTopic != null && Number(mo.maxSegmentsOnTopic) < Number(mo.minSegmentsOnTopic)) errors.push('每个话题最多段数不能小于最少段数');
  return errors;
}

function pickVideoFile() {
  if (process.platform !== 'win32') return { ok: false, error: '浏览文件对话框仅在 Windows 上可用，请直接填写路径' };
  const ps1 = rel('tools/pick-video.ps1');
  if (!fs.existsSync(ps1)) return { ok: false, error: '缺少 tools/pick-video.ps1' };
  const r = spawnSync('powershell', ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], {
    encoding: 'utf8', timeout: 120000, windowsHide: false,
  });
  const pathName = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  if (!pathName) return { ok: false, cancelled: true, error: '没有选择文件' };
  return { ok: true, path: pathName };
}

async function handle(req, res) {
  if (!isLoopback(req)) { res.writeHead(403); return res.end('forbidden'); }
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(UI_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (req.method === 'GET' && p.startsWith('/ui/')) {
      const f = path.join(UI_DIR, path.normalize(p.slice(4)));
      if (!f.startsWith(UI_DIR) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': mime(f), 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(f));
    }
    if (req.method === 'GET' && p === '/api/state') {
      const st = currentState();
      st.live = { ...st.live, control: await liveControlStatus() };
      return json(res, 200, st);
    }
    if (req.method === 'GET' && p === '/api/live') {
      return json(res, 200, { ...liveStatus(), control: await liveControlStatus() });
    }
    if (req.method === 'GET' && p === '/api/devices') {
      // Re-enumerate every call (no cache): dshow + WASAPI --list, so newly plugged devices show up.
      const cfg = loadConfig();
      const d = parseDshowDevices(cfg.audio?.ffmpeg || 'ffmpeg');
      const play = listPlaybackDevices();
      const recommended = (play.devices || []).find((x) => isCableInputName(x.name));
      return json(res, 200, {
        audio: d.audio,
        video: d.video,
        screen: 'gdigrab: desktop',
        playback: play.devices || [],
        playbackDefault: play.defaultName || '',
        playbackRecommended: recommended?.name || '',
        playbackError: play.ok ? null : (play.error || '无法列出播放设备'),
        enumeratedAt: Date.now(),
      });
    }
    if (req.method === 'POST' && p === '/api/audio/test-tone') {
      if (currentLivePid()) return json(res, 409, { ok: false, locked: true, error: '直播中不能试音（会把试音写进 CABLE 听感里）。请先停止直播。' });
      const body = await readBody(req);
      const exe = ensureWasapiOut();
      if (!exe) return json(res, 400, { ok: false, error: 'WASAPI 播放器不可用（编译失败或缺少源码）' });
      const play = listPlaybackDevices();
      const picked = pickPlaybackDevice(body.device || body.outputDevice || '', play.devices);
      if (!picked) return json(res, 400, { ok: false, error: `找不到播放设备「${body.device || body.outputDevice || 'CABLE Input'}」` });
      const r = spawnSync(exe, ['--test-tone', '1.0', '--device', picked.name, '--meter', '--volume', String(body.volume || 80)], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      const err = String(r.stderr || '');
      const done = err.match(/DONE bytes=(\d+) peakTarget=([0-9.]+) peakCableOut=([0-9.]+) peakSpeakers=([0-9.]+)/);
      return json(res, 200, {
        ok: r.status === 0 && !!done,
        device: picked.name,
        isDefault: !!picked.isDefault,
        cableInput: isCableInputName(picked.name),
        defaultDevice: play.defaultName || '',
        init: (err.match(/INIT_OK[^\r\n]*/) || [''])[0],
        peakTarget: done ? Number(done[2]) : 0,
        peakCableOut: done ? Number(done[3]) : 0,
        peakSpeakers: done ? Number(done[4]) : 0,
        bytes: done ? Number(done[1]) : 0,
        status: r.status,
        error: r.status !== 0 ? err.slice(0, 500) : null,
        hint: isCableInputName(picked.name)
          ? '声音已写入 CABLE Input，扬声器电平应为 0（这是正常的）。请看 CABLE Output 电平，或在「录音设备 → CABLE Output → 侦听此设备」里用耳机听。'
          : '声音已写入所选播放设备。若这是系统默认扬声器，你会直接听到试音。',
      });
    }
    if (req.method === 'POST' && p === '/api/save') {
      const body = await readBody(req);
      const r = validateAndSave(body);
      if (!r.ok) return json(res, r.status || 400, r);
      let applied = null;
      const running = !!currentLivePid();
      if (running) {
        const cfgNow = loadConfig();
        applied = await applyLiveToLive(pickLive(cfgNow));
      }
      const videoApplied = !!(applied && applied.ok);
      let message = r.message;
      if (running && videoApplied) message = '已保存，并已把「直播中控制」区（视频/音频/独白/定时提示）应用到当前直播，不用重启。';
      else if (running && applied && applied.skipped) message = '已保存，但没能热应用：' + (applied.error || '控制口不可用');
      else if (running && applied && !applied.ok) message = '已保存，但应用到直播失败：' + (applied.error || '未知错误');
      else if (!running) message = '已保存。下次启动直播时生效。';
      return json(res, 200, { ...r, restartNeeded: running && !videoApplied, videoApplied, applied, message });
    }
    if (req.method === 'POST' && p === '/api/live/apply') {
      // C 区：直播中控制。白名单之外的字段一律 403；直播中热应用，不在直播时只保存。
      const raw = await readBody(req).catch(() => ({}));
      const { accepted, rejected } = filterLiveBody(raw);
      if (rejected.length) return json(res, 403, { ok: false, locked: true, rejected, error: '这里只接受「直播中控制」区的字段；启动/环境(A)和直播前内容(B)直播中只读：' + rejected.join('、') });
      const errors = validateLive(accepted);
      if (errors.length) return json(res, 400, { ok: false, errors, error: errors.join('；') });
      const cfgNow = loadConfig();
      const merged = mergeLive(cfgNow, accepted);
      atomicWrite(rel('config.json'), JSON.stringify(merged, null, 2) + '\n');
      const running = !!currentLivePid();
      if (!running) return json(res, 200, { ok: true, saved: true, applied: false, message: '已保存。当前没有直播，下次启动时生效。' });
      const applied = await applyLiveToLive(accepted);
      return json(res, applied.ok ? 200 : 400, { ok: !!applied.ok, saved: true, applied: !!applied.ok, result: applied, message: applied.ok ? '已应用到当前直播（不用重启）。' : '已保存，但应用到直播失败：' + (applied.error || '未知') });
    }
    if (req.method === 'POST' && p === '/api/live/push') {
      const body = await readBody(req).catch(() => ({}));
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { ok: false, error: '请先填写要说的提示文字' });
      if ([...text].length > 200) return json(res, 400, { ok: false, error: '提示文字最多 200 字' });
      const base = liveControlBase();
      if (!base) return json(res, 409, { ok: false, error: '当前没有运行中的直播，无法推送提示语音' });
      try {
        const r = await postLiveControl(base.port, '/control/push', { text }, 30000);
        return json(res, r.status === 200 ? 200 : 400, r.data);
      } catch (e) { return json(res, 502, { ok: false, error: e.message }); }
    }
    if (req.method === 'POST' && p === '/api/clips/regenerate') {
      if (currentLivePid()) return json(res, 409, { ok: false, locked: true, error: '直播中不能重新生成提示语音文件（直播前内容 B 区）' });
      const body = await readBody(req).catch(() => ({}));
      const cfgNow = loadConfig();
      const mo = cfgNow.bridge?.monologue || {};
      try {
        const idle = writeClip(String(body.voiceClipText || mo.voiceClipText || '接着往下说，讲讲你自己的想法吧。'), mo.voiceClip || 'assets/prompt-idle.pcm', { ffmpeg: cfgNow.audio?.ffmpeg });
        const reply = writeClip(String(body.replyVoiceClipText || mo.replyVoiceClipText || '有弹幕了，回一下，然后接着刚才的话题继续。'), mo.replyVoiceClip || 'assets/prompt-danmaku.pcm', { ffmpeg: cfgNow.audio?.ffmpeg });
        return json(res, 200, { ok: true, idle, reply });
      } catch (e) { return json(res, 500, { ok: false, error: e.message }); }
    }
    if (req.method === 'GET' && p === '/api/audio/loopback-devices') {
      return json(res, 200, listLoopbackDevices());
    }
    if (req.method === 'POST' && p === '/api/video/apply') {
      const body = await readBody(req).catch(() => ({}));
      const video = (body.video && typeof body.video === 'object') ? body.video : body;
      const applied = await applyVideoToLive(video);
      return json(res, applied.ok ? 200 : 400, applied);
    }
    if (req.method === 'POST' && p === '/api/video/browse') {
      const r = pickVideoFile();
      if (r.ok && r.path) {
        const info = probeVideoFile(r.path, (loadConfig().audio?.ffmpeg) || 'ffmpeg');
        return json(res, 200, { ...r, ...info, path: r.path });
      }
      return json(res, r.cancelled ? 200 : 400, r);
    }
    if (req.method === 'GET' && p === '/api/video/probe-file') {
      const u = new URL(req.url, `http://${HOST}:${PORT}`);
      const fp = u.searchParams.get('path') || '';
      if (!fp) return json(res, 400, { ok: false, error: '缺少 path' });
      const abs = path.isAbsolute(fp) ? fp : rel(fp);
      return json(res, 200, probeVideoFile(abs, (loadConfig().audio?.ffmpeg) || 'ffmpeg'));
    }
    if (req.method === 'POST' && p === '/api/key') {
      if (currentLivePid()) return json(res, 409, { ok: false, locked: true, error: '直播中不能更换 API Key（启动/环境 A 区）。请先停止直播。' });
      const body = await readBody(req);
      const val = String(body.key ?? '').trim();
      if (!val) return json(res, 400, { ok: false, error: '请填写新的 API Key（留空表示不修改）' });
      if (val.length < 8) return json(res, 400, { ok: false, error: 'Key 看起来太短了' });
      writeEnvKey(val);
      const st = maskState();
      const warn = st.processOverridesFile ? '已写入 .env，但当前进程/系统环境变量里已有另一把 Key，实际启动仍会用环境变量里的那把。要改的话请先清掉用户/系统环境变量。' : '已写入 .env。';
      return json(res, 200, { ok: true, key: st, message: warn });
    }
    if (req.method === 'POST' && p === '/api/kb-search') {
      const body = await readBody(req);
      const cfg = loadConfig();
      const kb = createKB(cfg.kb || {});
      if (!kb) return json(res, 400, { ok: false, error: '知识库未启用或配置不完整' });
      const q = String(body.query || '').trim();
      if (!q) return json(res, 400, { ok: false, error: '请输入查询' });
      const hits = await kb.search(q, body.top_k ?? cfg.kb?.topK ?? 3);
      return json(res, 200, { ok: true, query: q, hits, text: formatHits(hits) || '(无结果)' });
    }
    if (req.method === 'POST' && p === '/api/live/start') {
      if (currentLivePid()) return json(res, 409, { ok: false, error: '已经有直播在运行' });
      const body = await readBody(req).catch(() => ({}));
      const r = startLive(body.mode || 'live');
      return json(res, r.ok ? 200 : 400, { ...r, live: liveStatus() });
    }
    if (req.method === 'POST' && p === '/api/live/stop') {
      const r = await stopLive();
      return json(res, 200, { ...r, live: liveStatus() });
    }
    if (req.method === 'GET' && p === '/api/video/sources') {
      const src = await listVideoSources();
      return json(res, 200, { ok: !src.windowsError, ...src, enumeratedAt: Date.now() });
    }
    if (req.method === 'POST' && p === '/api/chrome/debug-start') {
      const r = startChromeDebug();
      return json(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && p === '/api/video/probe') {
      const cfg = loadConfig();
      const body = await readBody(req).catch(() => ({}));
      const allowed = new Set(['screen', 'camera', 'image', 'window', 'chrome-tab', 'file']);
      const source = allowed.has(body.source) ? body.source : 'screen';
      const cameraDevice = body.cameraDevice || cfg.video?.cameraDevice || '';
      const imagePath = body.imagePath || cfg.video?.imagePath || '';
      const filePath = body.filePath || cfg.video?.filePath || '';
      const fileLoop = body.fileLoop !== false && body.fileLoop !== 0 && body.fileLoop !== '0';
      const fileAudio = body.fileAudio !== false && body.fileAudio !== 0 && body.fileAudio !== '0';
      const windowMethod = body.windowMethod === 'title' ? 'title' : 'desktop-crop';
      let windowTitle = body.windowTitle || cfg.video?.windowTitle || '';
      let windowProcess = body.windowProcess || cfg.video?.windowProcess || '';
      let chromeTabTitle = body.chromeTabTitle || cfg.video?.chromeTabTitle || '';
      let chromeTargetId = body.chromeTargetId || cfg.video?.chromeTargetId || '';
      if (body.windowKey) {
        const k = parseWindowKey(body.windowKey);
        windowProcess = k.processName || windowProcess;
        windowTitle = k.title || windowTitle;
      }
      if (body.chromeTab) {
        const k = parseChromeTabValue(body.chromeTab);
        if (k.targetId) chromeTargetId = k.targetId;
        if (k.processName) windowProcess = k.processName;
        if (k.title) {
          windowTitle = k.title;
          chromeTabTitle = (parseChromeWindowTitle(k.title) || {}).tabTitle || k.title;
        }
      }
      if (source === 'camera' && !cameraDevice) return json(res, 400, { ok: false, error: '未指定摄像头设备' });
      if (source === 'image' && !imagePath) return json(res, 400, { ok: false, error: '未指定静态图路径' });
      if (source === 'window' && !windowTitle) return json(res, 400, { ok: false, error: '未选择窗口' });
      if (source === 'chrome-tab' && !chromeTabTitle && !windowTitle) return json(res, 400, { ok: false, error: '未选择 Chrome 标签页' });
      if (source === 'file' && !filePath) return json(res, 400, { ok: false, error: '未指定本地视频文件' });
      const got = [];
      const audio = [];
      let audioBytes = 0;
      const vs = new VideoSource({
        ffmpeg: cfg.audio?.ffmpeg || 'ffmpeg',
        source, cameraDevice, imagePath, filePath, fileLoop, fileAudio,
        windowTitle, windowProcess, chromeTabTitle, chromeTargetId, windowMethod,
        followWindow: false,
        onAudio: (pcm) => { audioBytes += pcm.length; if (audio.length < 3) audio.push(pcm.length); },
      }, (f) => got.push({ bytes: f.payload.length, key: !!f.key }));
      try { vs.start({ codec: 'vp8', fps: 8, bitrate_kbps: 600, max_long_side: 640, keyframe_interval_ms: 2000 }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      await new Promise((r) => setTimeout(r, 2500));
      vs.stop();
      const fileInfo = source === 'file' ? (vs.fileInfo || probeVideoFile(filePath, cfg.audio?.ffmpeg || 'ffmpeg')) : undefined;
      return json(res, 200, {
        ok: got.length > 0,
        source,
        method: source === 'window' || source === 'chrome-tab' ? windowMethod : undefined,
        window: vs.resolvedTitle || windowTitle || '',
        file: vs.resolvedFile || filePath || '',
        frames: got.length,
        keyframes: got.filter((f) => f.key).length,
        bytes: got.reduce((a, f) => a + f.bytes, 0),
        sample: got.slice(0, 3),
        audioBytes,
        audioFrames: Math.floor(audioBytes / 640),
        hasAudio: audioBytes > 0 || !!(fileInfo && fileInfo.hasAudio),
        fileInfo,
      });
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    log('error', 'ui', e.message);
    if (!res.headersSent) json(res, 500, { ok: false, error: e.message });
  }
}

const server = http.createServer(handle);
server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/`;
  log('info', `配置页已启动（仅本机可访问） ${url}`);
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, stdio: 'ignore' });
});

// 关掉配置页时不要顺带杀掉直播进程（直播请用页面上的「停止」）
const existingPid = readPidFile();
if (pidAlive(existingPid)) {
  live.adoptedPid = existingPid;
  live.mode = live.mode || 'live';
  pushLog(`检测到已在运行的直播进程 pid=${existingPid}，已接管状态（不会重复启动）`);
}

function shutdown() {
  server.close();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
