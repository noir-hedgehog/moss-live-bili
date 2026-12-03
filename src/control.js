// 直播进程本机控制口：仅 127.0.0.1，供配置页在不重启会话的情况下切换视频
import http from 'node:http';
import fs from 'node:fs';
import { rel, log } from './util.js';
import { filterLiveBody } from './zones.js';

export const IPC_FILE = rel('.live.ipc');

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

export function readIpc() {
  try {
    const j = JSON.parse(fs.readFileSync(IPC_FILE, 'utf8'));
    if (!j || !j.port) return null;
    return j;
  } catch { return null; }
}

export function clearIpc(pid) {
  try {
    const cur = readIpc();
    if (!pid || !cur || Number(cur.pid) === Number(pid)) fs.unlinkSync(IPC_FILE);
  } catch {}
}

export function startControlServer(handlers = {}) {
  const server = http.createServer(async (req, res) => {
    const ip = req.socket.remoteAddress || '';
    if (!(ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) {
      res.writeHead(403); return res.end('forbidden');
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === 'GET' && url.pathname === '/control/status') {
        const st = handlers.status ? await handlers.status() : {};
        return json(200, { ok: true, pid: process.pid, ...st });
      }
      // 只接受 C 区（直播中控制）。任何 A/B 区字段（房间号、API、端点、输出设备、人设、话题库等）一律 403。
      if (req.method === 'POST' && url.pathname === '/control/video') {
        const raw = await readBody(req);
        const { accepted, rejected } = filterLiveBody({ video: (raw.video && typeof raw.video === 'object') ? raw.video : raw });
        if (rejected.length) return json(403, { ok: false, error: '直播中只能改 C 区（直播中控制）', rejected });
        if (!handlers.applyLive) return json(500, { ok: false, error: '未注册 applyLive' });
        const r = await handlers.applyLive(accepted);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && url.pathname === '/control/apply') {
        const { accepted, rejected } = filterLiveBody(await readBody(req));
        if (rejected.length) return json(403, { ok: false, error: '直播中只能改 C 区（直播中控制）；这些字段属于启动/环境(A)或直播前内容(B)，直播中只读', rejected });
        if (!handlers.applyLive) return json(500, { ok: false, error: '未注册 applyLive' });
        const r = await handlers.applyLive(accepted);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && url.pathname === '/control/push') {
        const body = await readBody(req);
        const extra = Object.keys(body).filter((k) => k !== 'text');
        if (extra.length) return json(403, { ok: false, error: '只接受 text', rejected: extra });
        if (!handlers.push) return json(500, { ok: false, error: '未注册 push' });
        const r = await handlers.push(String(body.text || ''));
        return json(r.ok ? 200 : 400, r);
      }
      res.writeHead(404); res.end('not found');
    } catch (e) {
      log('error', 'control', e.message);
      if (!res.headersSent) json(500, { ok: false, error: e.message });
    }
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      fs.writeFileSync(IPC_FILE, JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }));
      log('info', `直播控制口已启动 http://127.0.0.1:${port}/ （仅本机，用于直播中切换视频）`);
      resolve({
        server,
        port,
        close() {
          try { server.close(); } catch {}
          clearIpc(process.pid);
        },
      });
    });
    server.on('error', reject);
  });
}

export async function postLiveControl(port, pathName, body, timeoutMs = 8000) {
  const payload = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathName,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: timeoutMs,
    }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(d) }); }
        catch { resolve({ status: res.statusCode, data: d }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('控制口超时')); });
    req.end(payload);
  });
}

export async function getLiveControl(port, pathName = '/control/status', timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: timeoutMs }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(d) }); }
        catch { resolve({ status: res.statusCode, data: d }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('控制口超时')); });
  });
}
