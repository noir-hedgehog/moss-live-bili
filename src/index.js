import readline from 'node:readline';
import { readFileSync, existsSync } from 'node:fs';
import { loadEnv, loadConfig, readTextFile, log, clip } from './util.js';
import { BiliDanmaku } from './bili.js';
import { Bridge } from './bridge.js';
import { MossLive } from './moss.js';
import { MicSource, Player, listDevices, LoopbackCapture } from './audio.js';
import { synthPcm } from './tts.js';
import { createKB, formatHits } from './kb.js';
import { buildTools, findCustomTool, runWebhookTool } from './tools.js';
import { VideoSource } from './video.js';
import { startControlServer } from './control.js';

loadEnv();
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const cfg = loadConfig(argv.find((a) => a.endsWith('.json')) || undefined);
const DRY = has('--dry-run'), SMOKE = has('--smoke');
if (has('--room')) cfg.roomId = Number(argv[argv.indexOf('--room') + 1]);

if (has('--list-devices')) { listDevices(cfg.audio?.ffmpeg); process.exit(0); }

// 环境变量可临时打开视频上行，不改写 config.json（用于实验）
if (process.env.MOSS_VIDEO_ENABLED === '1') {
  cfg.video = {
    ...(cfg.video || {}),
    enabled: true,
    source: process.env.MOSS_VIDEO_SOURCE || cfg.video?.source || 'image',
    imagePath: process.env.MOSS_VIDEO_IMAGE || cfg.video?.imagePath || '',
    filePath: process.env.MOSS_VIDEO_FILE || cfg.video?.filePath || '',
    fileLoop: process.env.MOSS_VIDEO_FILE_LOOP !== '0',
    fileAudio: process.env.MOSS_VIDEO_FILE_AUDIO !== '0',
    tag: process.env.MOSS_VIDEO_TAG || cfg.video?.tag || (process.env.MOSS_VIDEO_SOURCE === 'camera' ? 'camera' : 'screen'),
    fps: Number(process.env.MOSS_VIDEO_FPS || cfg.video?.fps || 5) || 5,
    bitrate_kbps: Number(process.env.MOSS_VIDEO_BITRATE || cfg.video?.bitrate_kbps || 200) || 200,
  };
  log('info', `环境变量开启视频上行 source=${cfg.video.source} tag=${cfg.video.tag || ''} image=${cfg.video.imagePath || ''} file=${cfg.video.filePath || ''}`);
}


const kb = createKB(cfg.kb || {});
if (has('--kb-search')) {
  const q = argv.slice(argv.indexOf('--kb-search') + 1).filter((a) => !a.startsWith('--')).join(' ') || '开播时间';
  const hits = await kb.search(q, cfg.kb?.topK ?? 3);
  console.log(`查询「${q}」:\n${formatHits(hits) || '(无结果)'}`); process.exit(0);
}

// ---------- 工具定义（名称/描述保持稳定；由 config.tools 开关控制）----------
const kbAsync = cfg.kb?.backend === 'http' || cfg.kb?.async === true;
const tools = buildTools(cfg, { kbEnabled: !!kb, kbAsync });

// ---------- 人设与指令 ----------
const personaPrompt = readTextFile(cfg.persona?.promptFile, 8000, 'persona') || cfg.persona?.prompt || '';
const persona = cfg.persona?.name || personaPrompt ? { name: cfg.persona?.name, ...(cfg.persona?.aliases?.length ? { aliases: cfg.persona.aliases } : {}), ...(personaPrompt ? { prompt: personaPrompt } : {}) } : null;
const instructions = readTextFile(cfg.instructionsFile, 16000, 'instructions') || cfg.instructions || '';

// ---------- B站 ----------
const room = new BiliDanmaku(cfg.roomId);

// ---------- 输出端（真实 MOSS 或 dry-run 打印）----------
let moss = null, player = null, mic = null, video = null, control = null, loopback = null;
const dryLog = (kind, c) => log('dry', `[会发送 ${kind}]\n${c}`);
const sink = {
  isSpeaking: () => !!moss?.speaking || !!(player && player.isBusy && player.isBusy()),
  thinking: (c) => (moss?.ready ? (log('send', `→ thinking (${[...c].length}字)`, clip(c.replace(/\n/g, ' / '), 160)), moss.thinking(c)) : DRY && dryLog('session.thinking.append', c)),
  commentary: (c) => {
    if (moss?.ready) { log('send', '→ commentary', clip(c.replace(/\n/g, ' / '), 160)); moss.commentary(c); }
    else if (DRY) dryLog('session.commentary.append', c);
    // dry-run 没有真实播放：把发送当成一段已经说完，独白空档从现在起算
    if (DRY || !moss) setTimeout(() => bridge.notifySpeechEnded(), 0);
  },
  injectVoice: (clipPath) => {
    if (DRY) { dryLog('mic.inject', clipPath); setTimeout(() => bridge.notifySpeechEnded(), 0); return; }
    if (!mic) { log('error', '麦克风源未就绪，无法注入触发语音'); return; }
    if (!existsSync(clipPath)) { log('error', '找不到语音触发文件', clipPath); return; }
    const pcm = readFileSync(clipPath);
    const n = mic.injectPcm(pcm);
    log('info', `上行注入触发语音 ${clipPath} ${pcm.length}B ≈${(pcm.length / 32).toFixed(0)}ms（对齐 ${n}B）`);
  },
};
sink.injectSpeech = async (text) => {
  if (DRY) { dryLog('tts.inject', text); setTimeout(() => bridge.notifySpeechEnded(), 0); return; }
  if (!mic) throw new Error('麦克风源未就绪');
  const r = synthPcm(text, { ffmpeg: cfg.audio?.ffmpeg || 'ffmpeg' });
  const n = mic.injectPcm(r.pcm);
  log('info', `上行注入合成语音「${clip(text, 30)}」${r.pcm.length}B ≈${(r.pcm.length / 32).toFixed(0)}ms${r.cached ? '（缓存）' : ''}${r.fake ? '（测试音）' : ''}（对齐 ${n}B）`);
};
const bridge = new Bridge(cfg.bridge || {}, sink, kb);

async function runTool(name, args, callId) {
  if (name === 'get_latest_danmaku') return bridge.latest(args.limit ?? 10);
  if (name === 'get_room_stats') return bridge.roomStats(room);
  if (name === 'search_kb') {
    if (!kb) return { error: '知识库未启用' };
    const hits = await kb.search(String(args.query || ''), Math.min(8, args.top_k ?? cfg.kb?.topK ?? 3));
    return hits.length ? formatHits(hits, 1800) : '知识库里没有找到相关内容。';
  }
  const custom = findCustomTool(cfg, name);
  if (custom) return runWebhookTool(custom, args, callId);
  return { error: `未知工具 ${name}` };
}

room.on('danmaku', (d) => bridge.onDanmaku(d));
room.on('gift', (g) => bridge.onGift(g));
room.on('superchat', (s) => bridge.onSuperChat(s));
room.on('guard', (g) => bridge.onGuard(g));
room.on('interact', (i) => bridge.onInteract(i));
room.on('popularity', (p) => (bridge.stats.popularity = p));
room.on('watched', (n) => (bridge.stats.watched = n));
room.on('online', (n) => (bridge.stats.online = n));
room.on('likes', (n) => (bridge.stats.likes = n));

// 终端输入：直接回车发送一条测试弹幕；"/sc 内容" 模拟 SC；"/gift" 模拟礼物；"/tool 名称" 本地测试工具
function stdinFake() {
  if (!process.stdin.isTTY && !SMOKE) return;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    line = line.trim(); if (!line) return;
    if (line.startsWith('/sc ')) bridge.onSuperChat({ uname: '测试观众', text: line.slice(4), price: 30, ts: Date.now() });
    else if (line === '/gift') bridge.onGift({ uname: '测试观众', giftName: '小花花', num: 5, coinType: 'gold', totalCoin: 500, ts: Date.now() });
    else if (line.startsWith('/tool ')) { const [n, ...q] = line.slice(6).split(' '); console.log(JSON.stringify(await runTool(n, { query: q.join(' '), limit: 5 }), null, 2)); }
    else if (line === '/flush') bridge.flushDanmaku();
    else if (line === '/enter' || line.startsWith('/enter ')) bridge.onInteract({ type: 'enter', uid: 0, uname: line.slice(6).trim(), ts: Date.now() });
    else bridge.onDanmaku({ uid: 0, uname: '测试观众', text: line, ts: Date.now() });
  });
  log('info', '终端可输入测试弹幕（回车发送）；/sc 内容 = 模拟SC；/gift = 模拟礼物；/enter 昵称 = 模拟进场（可空）；/tool search_kb 关键词 = 测试工具；/flush = 立刻注入');
}

async function main() {
  if (!SMOKE && !has('--list-devices') && !Number(cfg.roomId)) { log('error', '请先在 config.json 填写 roomId（你的直播间号），或加参数 --room 房间号'); process.exit(1); }
  if (!has('--danmaku-only') && !has('--list-devices') && !has('--kb-search')) {
    control = await startControlServer({
      status: () => ({ ...videoStatus(), ...audioStatus() }),
      applyLive: (body) => applyLive(body || {}),
      push: (text) => pushManual(text),
    });
  }
  if (has('--danmaku-only')) {
    room.on('raw', (cmd) => { if (has('--raw')) log('dry', cmd); });
    await room.connect(); bridge.start = () => {}; // 只看弹幕，不做注入
    return;
  }
  if (!DRY) {
    const apiKey = process.env.MOSS_API_KEY;
    if (!apiKey) { log('error', '没有找到 MOSS_API_KEY：请在 .env 里填写，或先用 npm run dry-run 试运行'); process.exit(1); }
    const a = cfg.audio || {};
    moss = new MossLive({ apiKey, model: cfg.model, user: cfg.user, voice: cfg.voice, persona, instructions, tools, playback: process.env.MOSS_PLAYBACK || a.playback || 'client', outputVolumeDb: a.outputVolumeDb, maxConnMinutes: cfg.maxConnMinutes ?? 58, video: cfg.video });
    const defaultOut = process.platform === 'win32' ? 'wasapi' : 'ffplay';
    player = new Player({
      mode: SMOKE ? (a.output === 'none' ? 'none' : (a.output || defaultOut)) : (a.output || defaultOut),
      ffplay: a.ffplay,
      leadMs: a.leadMs,
      saveFile: SMOKE ? 'smoke-output.pcm' : a.saveFile,
      volume: a.playerVolume ?? 100,
      outputDevice: a.outputDevice || '',
      fallback: a.fallback || 'ffplay',
    }, moss);
    mic = new MicSource({ device: a.micDevice, ffmpeg: a.ffmpeg, enabled: !SMOKE && !!a.micEnabled }, (f) => moss.sendAudio(f));
    moss.on('audio', (ctx, pcm) => ctx && player.push(ctx, pcm));
    moss.on('audioDone', (ctx) => {
      const wait = () => (player.pendingFor(ctx.run_id) ? setTimeout(wait, 50) : setTimeout(() => { moss.playbackCompleted(ctx); bridge.notifySpeechEnded(); }, player.drainTimeFor() + 30));
      wait();
    });
    moss.on('audioStop', (ctx) => { const played = player.stopRun(ctx.run_id); moss.playbackStopped(ctx, played); log('moss', `停止播放 run=${ctx.run_id} 已播 ${played}ms`); bridge.notifySpeechEnded(); });
    moss.on('speaking', (on) => { if (on) bridge.notifySpeechStarted(); else if (!player || !player.isBusy()) bridge.notifySpeechEnded(); });
    moss.on('toolcall', async (name, args, d) => {
      let out; try { out = await runTool(name, args, d.call_id); } catch (e) { out = { error: e.message }; }
      log('moss', `🔧 ${name} → ${clip(typeof out === 'string' ? out : JSON.stringify(out), 160)}`);
      moss.submitToolResult(d.call_id, out);
    });
    let started = false;
    moss.on('ready', () => {
      if (!started) { started = true; player.start(); mic.start(); }
      if (process.env.MOSS_VIDEO_AFTER_COMMENTARY !== '1') startVideoIfNeeded();
      if (cfg.audio?.sourceAudio) startLoopback();
    });
    await moss.connect();
    const maxMin = SMOKE ? (Number(process.env.MOSS_SMOKE_SECONDS) || cfg.smokeSeconds || 45) / 60 : cfg.maxRunMinutes;
    if (maxMin) setTimeout(() => { log('info', `达到运行上限 ${Math.round(maxMin * 60)}s，自动退出（控制费用）`); shutdown(); }, maxMin * 60000);
  } else {
    log('info', 'dry-run：不连接 MOSS，只演示弹幕处理与将要注入的内容');
    log('dry', `[会发送 session.update] persona=${persona ? `${persona.name || ''}(${[...(persona.prompt || '')].length}字)` : '默认'} instructions=${[...instructions].length}字 tools=${tools.map((t) => t.name + (t.execution_mode ? `[${t.execution_mode}]` : '')).join(',') || '(无)'}`);
    if (cfg.video?.enabled) {
      const src = videoTagSource(cfg.video);
      log('dry', `[会发送] media.mode tagged-v1 → media.configure video.stream.codecs=${JSON.stringify(cfg.video.codecs || ['vp8'])} → video.state source=${src} enabled=true（采集=${cfg.video.source}；首帧关键帧；上行 PCM 加 0x00 前缀）`);
    }
  }

  if (SMOKE) {
    // 冒烟测试：不接 B 站，直接注入一条假弹幕，看能否收到语音
    const delay = Number(process.env.MOSS_SMOKE_DELAY_MS || (cfg.video?.enabled ? 3000 : 1000));
    log('info', `冒烟测试：${delay}ms 后注入一条测试弹幕${process.env.MOSS_TEXT_PATH === '1' ? '（尝试 conversation.item.create + response.create）' : ''}`);
    setTimeout(() => {
      if (process.env.MOSS_VOICE_TRIGGER === '1' && moss?.ready) {
        const hint = process.env.MOSS_VOICE_HINT || '【主播独白】当前没有弹幕。请自己找点话题聊聊，口语化说 2–5 句，可以抛一个小问题给观众。';
        log('send', '→ thinking（话题提示，随后上行语音触发）', clip(hint, 160));
        moss.thinking(hint);
        const clipPath = process.env.MOSS_VOICE_CLIP || 'assets/prompt-idle.pcm';
        if (!existsSync(clipPath)) { log('error', '找不到语音触发文件', clipPath); }
        else {
          const pcm = readFileSync(clipPath);
          const n = mic.injectPcm(pcm);
          log('info', `上行注入触发语音 ${clipPath} ${pcm.length}B ≈${(pcm.length/32).toFixed(0)}ms（已按帧对齐 ${n}B）`);
        }
      } else if (process.env.MOSS_TEXT_PATH === '1' && moss?.ready) {
        const text = '观众「小明」在弹幕里说：「主播你好呀，第一次来，今天播什么？」请简短热情地回应。';
        log('send', '→ conversation.item.create + response.create', text.slice(0, 80));
        moss.send({ action: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
        moss.send({ action: 'response.create' });
      } else {
        sink.commentary('观众「小明」在弹幕里说：「主播你好呀，第一次来，今天播什么？」请简短热情地回应。');
      }
      if (process.env.MOSS_VIDEO_AFTER_COMMENTARY === '1') startVideoIfNeeded();
    }, delay);
    let bytes = 0; moss.on('audio', (c, p) => (bytes += p.length));
    moss.on('said', () => log('info', `已收到语音 ${(bytes / 96000).toFixed(1)} 秒`));
    return;
  }
  bridge.start();
  stdinFake();
  // 弹幕 HTTP/WS 失败不应把已经开始计费的 MOSS 会话一起杀掉
  try {
    await room.connect();
  } catch (e) {
    log('error', 'B站弹幕首次连接失败，稍后重试：', e.message);
    if (!room.closed) room.reconnect();
  }
}

function videoTagSource(v = {}) {
  if (v.tag === 'camera' || v.tag === 'screen') return v.tag;
  return v.source === 'camera' ? 'camera' : 'screen';
}

function videoStatus() {
  const v = cfg.video || {};
  return {
    video: {
      enabled: !!v.enabled,
      source: v.source || 'screen',
      filePath: v.filePath || '',
      fileLoop: v.fileLoop !== false,
      fileAudio: v.fileAudio !== false,
      windowTitle: v.windowTitle || '',
      chromeTabTitle: v.chromeTabTitle || '',
      cameraDevice: v.cameraDevice || '',
      capturing: !!video && !video.stopped,
      negotiated: !!moss?.videoStream,
      tagged: !!moss?.tagged,
    },
  };
}

// 来源声音（本地视频声轨 / 系统声音环回）统一走 mic 的「来源声音」通道；提示音注入时会被丢掉，提示音优先。
function refreshSourceAudio() {
  const fileOn = !!video && !video.stopped && !!video.opts?.fileAudio;
  const loopOn = !!loopback && !loopback.stopped;
  try { mic?.setFileAudioEnabled(fileOn || loopOn); } catch {}
}

function audioStatus() {
  const a = cfg.audio || {};
  return {
    audio: {
      micEnabled: !!mic?.enabled, micDevice: mic?.device ?? a.micDevice ?? '',
      sourceAudio: !!a.sourceAudio, loopbackDevice: a.loopbackDevice || '',
      loopbackActive: !!loopback && !loopback.stopped && !!loopback.ok, loopbackDeviceName: loopback?.deviceName || '', loopbackBytes: loopback?.bytes || 0, loopbackError: loopback?.error || '',
      fileAudioActive: !!video && !video.stopped && !!video.opts?.fileAudio,
    },
    monologue: { ...(bridge.mono()), topics: undefined },
    pulse: bridge.pulseStatus(),
  };
}

function stopLoopback() {
  try { loopback?.stop(); } catch {}
  loopback = null;
  refreshSourceAudio();
}

// 窗口/标签页/整桌面的声音：采集默认播放设备正在播放的声音（不是 CABLE）。模型说话时丢弃，避免把下行回灌给模型。
function startLoopback() {
  stopLoopback();
  const a = cfg.audio || {};
  const cap = cfg.video?.enabled ? cfg.video?.source : '';
  if (cap === 'file' && cfg.video?.fileAudio !== false) return { ok: true, skipped: '本地视频已有声轨，不再重复采集系统声音' };
  if (DRY) { dryLog('loopback.start', a.loopbackDevice || '(默认播放设备)'); return { ok: true, dryRun: true }; }
  const lb = new LoopbackCapture({ device: a.loopbackDevice || '' }, (pcm) => {
    if (sink.isSpeaking()) return;
    mic?.pushFileAudio(pcm);
  });
  if (!lb.start()) return { ok: false, error: lb.error };
  loopback = lb;
  refreshSourceAudio();
  return { ok: true };
}

function stopVideoCapture({ notify = true } = {}) {
  try { video?.stop(); } catch {}
  video = null;
  refreshSourceAudio();
  const v = cfg.video || {};
  if (notify && moss?.ready) {
    moss.setVideoState(videoTagSource(v), false);
    log('info', `video.state source=${videoTagSource(v)} enabled=false`);
  }
}

function startVideoIfNeeded() {
  stopVideoCapture({ notify: false });
  const v = cfg.video || {};
  if (!v.enabled) {
    if (moss?.ready && moss.videoStream) moss.setVideoState(videoTagSource(v), false);
    return { ok: true, enabled: false };
  }
  if (!moss?.videoStream) {
    log('warn', '视频已请求但未协商成功，跳过采集');
    return { ok: false, error: '视频通道尚未协商成功' };
  }
  const cap = ['camera', 'image', 'window', 'chrome-tab', 'file'].includes(v.source) ? v.source : 'screen';
  const tag = videoTagSource(v);
  moss.setVideoState(tag, true);
  log('info', `video.state source=${tag} enabled=true（采集=${cap}）`);
  const useFileAudio = cap === 'file' && v.fileAudio !== false;
  let sent = 0, keys = 0, audioBytes = 0;
  video = new VideoSource({
    ffmpeg: cfg.audio?.ffmpeg || 'ffmpeg',
    source: cap,
    cameraDevice: v.cameraDevice,
    imagePath: v.imagePath,
    filePath: v.filePath,
    fileLoop: v.fileLoop !== false,
    fileAudio: useFileAudio,
    windowTitle: v.windowTitle,
    windowProcess: v.windowProcess,
    chromeTabTitle: v.chromeTabTitle,
    chromeTargetId: v.chromeTargetId,
    windowMethod: v.windowMethod,
    onAudio: useFileAudio ? (pcm) => { audioBytes += pcm.length; mic?.pushFileAudio(pcm); } : undefined,
  }, (frame) => {
    if (!video || video.stopped) return;
    moss.sendVideo(tag, frame.payload, moss.captureSamples(), frame.key);
    sent++; if (frame.key) keys++;
    if (sent <= 3 || (frame.key && keys <= 3)) log('info', `上行视频帧 #${sent} ${frame.payload.length}B key=${!!frame.key} tag=${tag}`);
  });
  try { video.start(moss.videoStream); }
  catch (e) {
    log('error', '视频采集启动失败：', e.message);
    video = null;
    refreshSourceAudio();
    return { ok: false, error: e.message };
  }
  video.opts = { fileAudio: useFileAudio };
  refreshSourceAudio();
  return { ok: true, enabled: true, source: cap, fileAudio: useFileAudio };
}

async function applyLive(body = {}) {
  const out = { ok: true };
  if (body.audio) {
    cfg.audio = { ...(cfg.audio || {}), ...body.audio };
    const a = cfg.audio;
    if (!DRY && mic && ('micEnabled' in body.audio || 'micDevice' in body.audio)) {
      out.mic = mic.reconfigure({ enabled: !!a.micEnabled, device: a.micDevice });
      if (a.micEnabled && !a.micDevice) out.mic = { ...out.mic, warn: '没有选择麦克风设备，保持关闭' };
    }
    if ('sourceAudio' in body.audio || 'loopbackDevice' in body.audio) {
      if (a.sourceAudio) out.loopback = startLoopback(); else { stopLoopback(); out.loopback = { ok: true, stopped: true }; }
    }
  }
  if (body.monologue) {
    cfg.bridge = cfg.bridge || {};
    cfg.bridge.monologue = { ...(cfg.bridge.monologue || {}), ...body.monologue };
    bridge.cfg.monologue = cfg.bridge.monologue;
    log('info', '直播中应用独白开关', JSON.stringify(body.monologue));
  }
  if (body.pulse) {
    cfg.bridge = cfg.bridge || {};
    out.pulse = bridge.applyPulse(body.pulse);
    cfg.bridge.pulse = bridge.cfg.pulse;
  }
  if (body.video) {
    const r = await applyVideoConfig(body.video);
    out.videoResult = r;
    if (!r.ok) out.ok = false, out.error = r.error;
    // 视频来源变了：来源声音要重新判断（比如从 file 切到 window）
    if (cfg.audio?.sourceAudio) { const lb = startLoopback(); out.loopback = lb; }
  }
  return { ...out, ...videoStatus(), ...audioStatus() };
}

async function pushManual(text) {
  if (!DRY && !moss?.ready) return { ok: false, error: 'MOSS 会话还没就绪' };
  try { return await bridge.pushPrompt(text, 'manual'); }
  catch (e) { return { ok: false, error: e.message }; }
}

async function applyVideoConfig(next = {}) {
  const prev = cfg.video || {};
  const incoming = (next.video && typeof next.video === 'object') ? next.video : next;
  cfg.video = { ...prev, ...incoming };
  const v = cfg.video;
  log('info', `直播中应用视频配置 enabled=${!!v.enabled} source=${v.source || 'screen'}${v.source === 'file' ? ' file=' + (v.filePath || '') : ''}`);
  if (DRY) {
    log('dry', `[会${v.enabled ? '开启' : '关闭'}视频采集] source=${v.source || 'screen'}`);
    return { ok: true, applied: true, dryRun: true, ...videoStatus() };
  }
  if (!moss?.ready) return { ok: false, error: 'MOSS 会话还没就绪', ...videoStatus() };
  if (v.enabled && !moss.videoStream) {
    try { await moss.ensureVideo(v); }
    catch (e) { return { ok: false, error: '视频通道协商失败：' + e.message, ...videoStatus() }; }
  }
  const r = v.enabled ? startVideoIfNeeded() : (stopVideoCapture({ notify: true }), { ok: true, enabled: false });
  return { ...r, applied: !!r.ok, ...videoStatus() };
}

function shutdown() {
  log('info', '退出中…');
  try { room.close(); bridge.stop(); video?.stop(); loopback?.stop(); mic?.stop(); player?.stop(); moss?.close(); control?.close(); } catch {}
  setTimeout(() => process.exit(0), 800);
}
process.on('SIGINT', shutdown);
main().catch((e) => { log('error', e.stack || e.message); shutdown(); });
