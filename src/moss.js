// MOSS-Live 实时会话客户端（wss://api.mosi.cn/v1/realtime）
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { log, clip } from './util.js';

const URL_BASE = process.env.MOSS_WS_URL || 'wss://api.mosi.cn/v1/realtime';

const hasIds = (c) => !!(c && c.run_id && c.turn_id && c.chunk_id !== undefined && c.chunk_id !== null && c.chunk_id !== '');
const hasTurn = (c) => !!(c && c.run_id && c.turn_id);

export class MossLive extends EventEmitter {
  constructor({ apiKey, model = 'moss-live-1.0', user, voice, persona, instructions, tools, playback = 'client', outputVolumeDb, maxConnMinutes = 58, timeZone = 'Asia/Shanghai', video } = {}) {
    super();
    Object.assign(this, { apiKey, model, user, voice, persona, instructions, tools, playback, outputVolumeDb, maxConnMinutes, timeZone, video: video || {} });
    this.sessionId = null; this.ready = false; this.closed = false; this.speaking = false;
    this.pendingCalls = new Map(); this.seenCalls = new Set(); this.audioCtx = null; this.attempt = 0;
    this.tagged = false; this.videoStream = null;
  }

  send(obj) {
    if (this.ws?.readyState !== 1) return;
    if (obj && typeof obj.action === 'string' && obj.action.startsWith('playback.')) { this.lastSent = obj; this.sentLog = (this.sentLog || []).concat({ t: Date.now(), obj }).slice(-8); }
    this.ws.send(JSON.stringify(obj));
  }
  sendAudio(buf) {
    if (!this.ready || this.ws?.readyState !== 1) return;
    const payload = this.tagged ? Buffer.concat([Buffer.from([0x00]), buf]) : buf;
    this.ws.send(payload, { binary: true });
  }
  // 视频包：10 字节头（类型 + 16kHz 采样计数 + 标志）+ 编码帧；过大则分片
  sendVideo(source, encodedFrame, captureSamples, keyFrame) {
    if (!this.ready || this.ws?.readyState !== 1 || !encodedFrame?.length) return 0;
    const tag = source === 'screen' ? 0x06 : 0x05;
    const samples = typeof captureSamples === 'bigint' ? captureSamples : BigInt(Math.max(0, Math.floor(Number(captureSamples) || 0)));
    const MAX = 48 * 1024;
    const chunks = [];
    if (encodedFrame.length <= MAX) chunks.push({ data: encodedFrame, first: true, last: true });
    else {
      for (let i = 0; i < encodedFrame.length; i += MAX) chunks.push({ data: encodedFrame.subarray(i, i + MAX), first: i === 0, last: i + MAX >= encodedFrame.length });
    }
    for (const c of chunks) {
      const header = Buffer.alloc(10);
      header[0] = tag;
      header.writeBigUInt64LE(samples, 1);
      let flags = (c.first && keyFrame) ? 1 : 0;
      if (!c.last) flags |= 2;
      if (!c.first) flags |= 4;
      header[9] = flags;
      this.ws.send(Buffer.concat([header, c.data]), { binary: true });
    }
    return encodedFrame.length;
  }
  captureSamples() { return BigInt(Math.max(0, Math.floor((Date.now() - (this.attachedAt || Date.now())) * 16))); }

  _videoConfigureBody(video) {
    const v = video || this.video || {};
    const codecs = Array.isArray(v.codecs) && v.codecs.length ? v.codecs : ['vp8'];
    const stream = { codecs };
    if (v.fps) stream.fps = v.fps;
    if (v.bitrate_kbps) stream.bitrate_kbps = v.bitrate_kbps;
    if (v.max_long_side) stream.max_long_side = v.max_long_side;
    if (v.keyframe_interval_ms) stream.keyframe_interval_ms = v.keyframe_interval_ms;
    return { stream };
  }

  async ensureVideo(video) {
    if (video) this.video = { ...(this.video || {}), ...video };
    if (this.videoStream) return this.videoStream;
    if (this.ws?.readyState !== 1) throw new Error('MOSS 尚未连接');
    if (!this.tagged) {
      this.send({ action: 'media.mode', binary_protocol: 'tagged-v1' });
      this.tagged = true;
    }
    this.send({ action: 'media.configure', video: this._videoConfigureBody(this.video) });
    const mc = await this.waitFor('media.configured', 15000);
    if (mc.error) throw new Error(mc.error);
    const stream = mc.video?.stream;
    if (!stream?.codec) throw new Error('服务端未返回可用的视频编码');
    this.videoStream = stream;
    log('moss', `视频协商成功 codec=${stream.codec} ${stream.fps}fps 长边${stream.max_long_side} ${stream.bitrate_kbps}k`);
    return stream;
  }

  setVideoState(source, enabled) {
    if (!this.ready || this.ws?.readyState !== 1) return;
    this.send({ action: 'video.state', source, enabled: !!enabled });
  }

  waitFor(action, ms = 15000) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.off('evt:' + action, h); rej(new Error(`等待 ${action} 超时`)); }, ms);
      const h = (d) => { clearTimeout(t); res(d); };
      this.once('evt:' + action, h);
    });
  }

  async connect() {
    const q = new URLSearchParams({ model: this.model }); if (this.user) q.set('user', this.user);
    const ws = new WebSocket(`${URL_BASE}?${q}`, { headers: { Authorization: `Bearer ${this.apiKey}` } });
    this.ws = ws; this.ready = false; this.tagged = false; this.videoStream = null;
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    ws.on('close', (code, reason) => {
      this.ready = false; clearTimeout(this.rotateTimer); clearInterval(this.pingTimer);
      log('warn', `MOSS 连接关闭 code=${code} ${reason || ''}`);
      this.emit('disconnected');
      if (!this.closed) this.reconnect();
    });
    ws.on('error', (e) => log('error', 'MOSS WS 错误:', e.message));
    ws.on('unexpected-response', (req, res) => log('error', `MOSS 握手被拒 HTTP ${res.statusCode}（检查 MOSS_API_KEY / 余额 / 并发上限）`));
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); ws.once('close', () => rej(new Error('连接被关闭'))); });

    this.send({ action: 'attach_session', session_id: this.sessionId });
    const att = await this.waitFor('session_attached');
    const resumed = !!this.sessionId && this.sessionId === att.session_id;
    this.sessionId = att.session_id; this.attachedAt = Date.now();
    log('moss', `会话就绪 session_id=${this.sessionId}${resumed ? '（续接）' : ''} — 从现在开始计费`);

    this.send({ action: 'client_context.update', context: { time_zone: this.timeZone } });
    if (this.outputVolumeDb) this.send({ action: 'media.output.configure', volume_db: this.outputVolumeDb });
    if (this.voice) { this.send({ action: 'change_voice', voice_name: this.voice }); await this.waitFor('voice_changed').then((d) => log('moss', '音色已设置', d.name)).catch((e) => log('warn', '音色设置失败：', e.message)); }
    const session = { tools: this.tools };
    if (this.persona) session.persona = this.persona;
    if (this.instructions) session.instructions = this.instructions;
    this.send({ action: 'session.update', session });
    const up = await this.waitFor('session.updated');
    if (up.error) throw new Error(`session.update 失败: ${up.error}`);
    log('moss', `人设/指令/工具已配置（工具: ${(up.tools || this.tools.map((t) => t.name)).join(', ')}）`);
    this.videoStream = null;
    // 默认预先协商视频通道，这样直播中开关/切换来源不必重连。video.negotiate === false 时仅在 enabled 时协商。
    const wantVideo = this.video?.negotiate === false ? !!this.video?.enabled : this.video?.negotiate !== false;
    const media = { action: 'media.configure' };
    if (this.playback !== 'client') media.playback = this.playback;
    if (wantVideo) {
      this.send({ action: 'media.mode', binary_protocol: 'tagged-v1' });
      this.tagged = true;
      media.video = this._videoConfigureBody();
      log('moss', `已启用 tagged-v1，协商视频编码 ${(media.video.stream.codecs || []).join(', ')}（采集可在直播中开关）`);
    }
    if (media.playback || media.video) {
      this.send(media);
      const mc = await this.waitFor('media.configured');
      if (mc.error) log('warn', 'media.configure 未生效:', mc.error);
      const stream = mc.video?.stream;
      if (wantVideo && !mc.error && stream?.codec) {
        this.videoStream = stream;
        log('moss', `视频协商成功 codec=${stream.codec} ${stream.fps}fps 长边${stream.max_long_side} ${stream.bitrate_kbps}k`);
      } else if (wantVideo) {
        log('warn', '视频不可用，继续纯语音（若已切 tagged-v1，上行音频仍带 0x00 前缀）');
      }
    }
    this.send({ action: 'mic_state', enabled: true });
    this.ready = true; this.attempt = 0;
    this.pingTimer = setInterval(() => this.send({ action: 'ping', timestamp: Date.now() }), 20000);
    // 单连接最长 60 分钟：提前主动断开并用同一 session_id 重连
    this.rotateTimer = setTimeout(() => { log('info', '接近 60 分钟上限，主动换连接（同一 session_id）'); this.ws.close(1000, 'rotate'); }, this.maxConnMinutes * 60000);
    this.emit('ready', { resumed });
  }

  reconnect() {
    if (this.reconnTimer || this.closed) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5));
    log('warn', `${delay / 1000}s 后重连 MOSS（session_id=${this.sessionId}）`);
    this.reconnTimer = setTimeout(() => { this.reconnTimer = null; if (this.closed) return; this.connect().catch((e) => { log('error', 'MOSS 重连失败:', e.message); try { this.ws?.terminate(); } catch {} this.reconnect(); }); }, delay);
  }

  close() { this.logCtxSummary?.('close'); this.closed = true; clearTimeout(this.rotateTimer); clearInterval(this.pingTimer); this.ws?.close(1000, 'bye'); }

  onMessage(data, isBinary) {
    if (isBinary) { this.emit('audio', this.audioCtx, Buffer.from(data)); return; }
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    const a = m.action, d = m.data || {};
    this.emit('evt:' + a, d);
    switch (a) {
      case 'response.audio.context':
        this.audioCtx = { run_id: d.run_id, turn_id: d.turn_id, chunk_id: d.chunk_id };
        this.ctxN = (this.ctxN || 0) + 1;
        const ok = hasIds(d);
        if (ok) this.ctxValid = (this.ctxValid || 0) + 1; else this.ctxEmpty = (this.ctxEmpty || 0) + 1;
        if (this.ctxN <= 3 || (ok && this.ctxValid <= 3) || (!ok && this.ctxEmpty <= 3)) log('moss', 'audio.context', JSON.stringify(d), ok ? 'IDs=OK' : 'IDs=EMPTY');
        break;
      case 'response.audio.started': this.speaking = true; this.emit('speaking', true, d); break;
      case 'response.audio.done': log('moss', 'audio.done', JSON.stringify(d).slice(0, 200)); this.emit('audioDone', d); break;
      case 'response.audio.stop': this.emit('audioStop', d); break;
      case 'response.ended': case 'response.interrupted':
        log('moss', a, JSON.stringify(d).slice(0, 200));
        this.speaking = false; this.emit('speaking', false, d);
        if (a === 'response.interrupted') log('moss', `回复被打断${d.reason ? '：' + d.reason : ''}`);
        this.logCtxSummary(a);
        break;
      case 'output.transcript.done': log('moss', '🗣 ', d.text); this.emit('said', d.text); break;
      case 'input.transcript.done': log('moss', '🎤 听到：', d.text); break;
      case 'response.function_call_arguments.done': this.handleCall(d); break;
      case 'response.done': for (const o of d.response?.output || []) if (o.type === 'function_call') this.handleCall(o); break;
      case 'conversation.item.created': {
        const id = d.item?.call_id; if (id && this.pendingCalls.has(id)) { this.pendingCalls.delete(id); this.send({ action: 'response.create', response: { call_ids: [id] } }); }
        break;
      }
      case 'session.closing': log('warn', 'MOSS 即将关闭连接', d); break;
      case 'error': {
        log('error', 'MOSS 错误', JSON.stringify(m).slice(0, 400), '最近回执:', JSON.stringify((this.sentLog || []).slice(-2).map((x) => x.obj)));
        this.errCount = (this.errCount || 0) + 1;
        break;
      }
      case 'pong': case 'session.thinking.appended': case 'session.commentary.appended': case 'session.instructions.appended': break;
      default:
        if (a && a !== 'ping') log('moss', 'evt', a, JSON.stringify(d).slice(0, 240));
        break;
    }
  }

  handleCall(d) {
    if (!d.call_id || this.seenCalls.has(d.call_id)) return;
    this.seenCalls.add(d.call_id);
    let args = {}; try { args = d.arguments ? JSON.parse(d.arguments) : {}; } catch {}
    log('moss', `🔧 工具调用 ${d.name}(${clip(JSON.stringify(args), 120)})`);
    // 不阻塞 WebSocket：异步执行，完成后回传
    Promise.resolve().then(() => this.emit('toolcall', d.name, args, d))
      .then(() => {});
  }

  // 由宿主执行完工具后调用
  submitToolResult(call_id, output) {
    this.pendingCalls.set(call_id, true);
    this.send({ action: 'conversation.item.create', item: { type: 'function_call_output', call_id, output: typeof output === 'string' ? output : JSON.stringify(output) } });
  }

  // 播放回执。commentary 触发的语音，服务端下发的 audio.context 里 turn_id / chunk_id 为空（官方 issue OpenMOSS/MOSS-Live#4），
  // 原样回传空 ID 会被拒绝（invalid_public_request）。MOSS_EMPTY_ID_MODE: skip（默认，不发）| omit（省略空字段）| send（原样发，仅测试）
  logCtxSummary(when) {
    log('moss', `回执摘要@${when || 'end'} contexts=${this.ctxN || 0} validIds=${this.ctxValid || 0} emptyIds=${this.ctxEmpty || 0} skippedReceipts=${this.skipped || 0} errors=${this.errCount || 0}`);
  }
  emptyMode() { return process.env.MOSS_EMPTY_ID_MODE || 'skip'; }
  receiptBody(action, ctx, extra = {}) {
    const body = { action, ...extra };
    for (const k of ['run_id', 'turn_id', 'chunk_id']) {
      if (k === 'chunk_id' && action !== 'playback.chunk.completed') continue;
      const v = ctx[k];
      const empty = v === undefined || v === null || v === '';
      if (empty) { const m = this.emptyMode(); if (m === 'send') body[k] = v ?? ''; else if (m === 'fake') body[k] = k === 'chunk_id' ? 'chunk-' + (this.fakeN = (this.fakeN || 0) + 1) : (k === 'turn_id' ? ctx.run_id : ''); else if (m === 'omit') continue; else return null; }
      else body[k] = v;
    }
    return body;
  }
  chunkDone(ctx) {
    if (this.playback !== 'client') return;
    const b = this.receiptBody('playback.chunk.completed', ctx);
    if (b) this.send(b); else this.skipped = (this.skipped || 0) + 1;
  }
  playbackCompleted(ctx) {
    if (this.playback !== 'client') return;
    const b = this.receiptBody('playback.completed', ctx);
    if (b) this.send(b); else this.skipped = (this.skipped || 0) + 1;
  }
  playbackStopped(ctx, played) {
    if (this.playback !== 'client') return;
    const b = this.receiptBody('playback.stopped', ctx, { played_audio_ms: played });
    if (b) this.send(b); else this.skipped = (this.skipped || 0) + 1;
  }

  thinking(content) { this.send({ action: 'session.thinking.append', content: clip(content, 2000) }); }
  commentary(content) {
    const st = process.env.MOSS_COMMENTARY_STATUS === undefined ? 'completed' : process.env.MOSS_COMMENTARY_STATUS;
    const m = { action: 'session.commentary.append', content: clip(content, 2000) };
    if (st) m.status = st;
    this.send(m);
  }
  appendInstructions(content) { this.send({ action: 'session.instructions.append', content: clip(content, 2000) }); }
}
