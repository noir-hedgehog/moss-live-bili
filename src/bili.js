// B站直播弹幕客户端（匿名、免登录）
// 流程：room_init 拿真实房间号 → finger/spi 拿匿名 buvid3 → nav 拿 WBI 密钥 → 签名调用 getDanmuInfo 拿 token/host
// → wss://host/sub 发认证包 → 每 30s 心跳 → 解析 brotli/zlib 压缩的消息包
// 注意：匿名连接下 B 站会把用户名打码（如 "用***"）、uid 为 0，这是平台限制。
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import WebSocket from 'ws';
import { log } from './util.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIXIN = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
const OP = { HEARTBEAT: 2, HEARTBEAT_REPLY: 3, MESSAGE: 5, AUTH: 7, AUTH_REPLY: 8 };

async function getJson(url, cookie) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://live.bilibili.com/', Origin: 'https://live.bilibili.com', ...(cookie ? { Cookie: cookie } : {}) } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

function wbiSign(params, imgKey, subKey) {
  const raw = imgKey + subKey;
  const mixin = MIXIN.map((i) => raw[i]).join('').slice(0, 32);
  const p = { ...params, wts: Math.floor(Date.now() / 1000) };
  const q = Object.keys(p).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`).join('&');
  return `${q}&w_rid=${crypto.createHash('md5').update(q + mixin).digest('hex')}`;
}

function packet(op, body = '') {
  const b = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = Buffer.alloc(16);
  h.writeUInt32BE(16 + b.length, 0); h.writeUInt16BE(16, 4); h.writeUInt16BE(1, 6); h.writeUInt32BE(op, 8); h.writeUInt32BE(1, 12);
  return Buffer.concat([h, b]);
}

function* unpack(buf) {
  let off = 0;
  while (off + 16 <= buf.length) {
    const len = buf.readUInt32BE(off), hl = buf.readUInt16BE(off + 4), ver = buf.readUInt16BE(off + 6), op = buf.readUInt32BE(off + 8);
    const body = buf.subarray(off + hl, off + len);
    off += len;
    if (op === OP.MESSAGE && ver === 2) yield* unpack(zlib.inflateSync(body));
    else if (op === OP.MESSAGE && ver === 3) yield* unpack(zlib.brotliDecompressSync(body));
    else yield { op, ver, body };
    if (len === 0) break;
  }
}

export class BiliDanmaku extends EventEmitter {
  constructor(roomId) { super(); this.inputRoomId = roomId; this.closed = false; this.retry = 0; }

  async resolve() {
    const init = await getJson(`https://api.live.bilibili.com/room/v1/Room/room_init?id=${this.inputRoomId}`);
    if (init.code !== 0) throw new Error(`room_init 失败: ${init.message}`);
    this.roomId = init.data.room_id; this.anchorUid = init.data.uid; this.liveStatus = init.data.live_status;
    try {
      const info = await getJson(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${this.roomId}`);
      if (info.code === 0) { this.title = info.data.title; this.areaName = info.data.area_name; this.liveTime = info.data.live_time; }
    } catch {}
    if (!this.buvid) {
      const spi = await getJson('https://api.bilibili.com/x/frontend/finger/spi');
      this.buvid = spi?.data?.b_3 || `${crypto.randomUUID().toUpperCase()}infoc`;
    }
    this.cookie = `buvid3=${this.buvid}`;
    let token = '', hosts = [];
    try {
      const nav = await getJson('https://api.bilibili.com/x/web-interface/nav', this.cookie);
      const stem = (u) => u.split('/').pop().split('.')[0];
      const qs = wbiSign({ id: this.roomId, type: 0, web_location: '444.8' }, stem(nav.data.wbi_img.img_url), stem(nav.data.wbi_img.sub_url));
      const di = await getJson(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${qs}`, this.cookie);
      if (di.code !== 0) throw new Error(`getDanmuInfo code=${di.code} ${di.message}`);
      token = di.data.token; hosts = di.data.host_list || [];
    } catch (e) { log('warn', `getDanmuInfo 失败，改用默认服务器、无 token 连接: ${e.message}`); }
    this.token = token;
    this.hosts = hosts.length ? hosts.map((h) => `wss://${h.host}:${h.wss_port}/sub`) : ['wss://broadcastlv.chat.bilibili.com/sub'];
  }

  async connect() {
    await this.resolve();
    const url = this.hosts[this.retry % this.hosts.length];
    log('info', `连接 B站弹幕服务器 ${url}（房间 ${this.roomId}${this.title ? ' · ' + this.title : ''}，${this.liveStatus === 1 ? '直播中' : '未开播'}）`);
    const ws = new WebSocket(url, { headers: { 'User-Agent': UA, Origin: 'https://live.bilibili.com' } });
    this.ws = ws;
    ws.on('open', () => {
      ws.send(packet(OP.AUTH, { uid: 0, roomid: this.roomId, protover: 3, buvid: this.buvid, platform: 'web', type: 2, key: this.token }));
    });
    ws.on('message', (data) => { try { this.onData(Buffer.from(data)); } catch (e) { log('warn', '弹幕包解析失败', e.message); } });
    ws.on('close', () => { clearInterval(this.hb); if (!this.closed) this.reconnect(); });
    ws.on('error', (e) => log('warn', 'B站 WS 错误', e.message));
  }

  reconnect() {
    const delay = Math.min(30000, 2000 * 2 ** Math.min(this.retry++, 4));
    log('warn', `B站弹幕连接断开，${delay / 1000}s 后重连`);
    setTimeout(() => this.connect().catch((e) => { log('error', e.message); this.reconnect(); }), delay);
  }

  close() { this.closed = true; clearInterval(this.hb); this.ws?.close(); }

  onData(buf) {
    for (const p of unpack(buf)) {
      if (p.op === OP.AUTH_REPLY) {
        const r = JSON.parse(p.body.toString());
        if (r.code !== 0) { log('error', 'B站认证失败', r); continue; }
        this.retry = 0;
        log('info', 'B站弹幕认证成功，开始接收');
        this.ws.send(packet(OP.HEARTBEAT, '[object Object]'));
        this.hb = setInterval(() => this.ws?.readyState === 1 && this.ws.send(packet(OP.HEARTBEAT, '[object Object]')), 30000);
        this.emit('ready');
      } else if (p.op === OP.HEARTBEAT_REPLY) {
        if (p.body.length >= 4) this.emit('popularity', p.body.readUInt32BE(0));
      } else if (p.op === OP.MESSAGE) {
        let m; try { m = JSON.parse(p.body.toString()); } catch { continue; }
        this.dispatch(m);
      }
    }
  }

  dispatch(m) {
    const cmd = String(m.cmd || '').split(':')[0];
    const d = m.data || {};
    this.emit('raw', cmd, m);
    switch (cmd) {
      case 'DANMU_MSG': {
        const info = m.info || [];
        let uname = info[2]?.[1] || '';
        try { uname = info[0][15].user.base.name || uname; } catch {}
        const medal = info[3]?.length ? `${info[3][1]}${info[3][0]}` : '';
        const isEmoticon = !!(info[0]?.[13] && typeof info[0][13] === 'object' && info[0][13].emoticon_unique);
        this.emit('danmaku', { type: 'danmaku', uid: info[2]?.[0] || 0, uname, text: String(info[1] ?? ''), medal, isEmoticon, ts: Date.now() });
        break;
      }
      case 'SEND_GIFT':
        this.emit('gift', { type: 'gift', uid: d.uid, uname: d.uname, giftName: d.giftName, num: d.num, coinType: d.coin_type, totalCoin: d.total_coin, ts: Date.now() });
        break;
      case 'SUPER_CHAT_MESSAGE':
        this.emit('superchat', { type: 'superchat', uid: d.uid, uname: d.user_info?.uname, text: d.message, price: d.price, ts: Date.now() });
        break;
      case 'GUARD_BUY':
        this.emit('guard', { type: 'guard', uid: d.uid, uname: d.username, giftName: d.gift_name, num: d.num, level: d.guard_level, ts: Date.now() });
        break;
      case 'INTERACT_WORD':
        this.emit('interact', { type: d.msg_type === 2 ? 'follow' : 'enter', uid: d.uid, uname: d.uname, ts: Date.now() });
        break;
      case 'INTERACT_WORD_V2': // 新版为 protobuf，这里只计数不解析用户名
        this.emit('interact', { type: 'enter', uid: 0, uname: '', ts: Date.now() });
        break;
      case 'WATCHED_CHANGE': this.emit('watched', d.num); break;
      case 'ONLINE_RANK_COUNT': this.emit('online', d.online_count ?? d.count); break;
      case 'LIKE_INFO_V3_UPDATE': this.emit('likes', d.click_count); break;
      case 'ROOM_CHANGE': this.title = d.title || this.title; break;
      case 'LIVE': this.liveStatus = 1; break;
      case 'PREPARING': this.liveStatus = 0; break;
    }
  }
}
