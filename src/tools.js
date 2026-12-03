// 内置工具定义 + 自定义 webhook 工具
import { log, clip } from './util.js';

export const BUILTIN_TOOLS = {
  get_latest_danmaku: {
    type: 'function',
    name: 'get_latest_danmaku',
    description: '获取直播间最近的观众弹幕（已过滤刷屏和重复）。想看观众在聊什么、找问题回答时调用。',
    parameters: { type: 'object', properties: { limit: { type: 'integer', description: '条数，1-50，默认 10' } } },
    read_only: true,
  },
  get_room_stats: {
    type: 'function',
    name: 'get_room_stats',
    description: '获取直播间当前数据：标题、分区、累计观看、在线榜人数、弹幕数、礼物和 SC 统计。',
    parameters: { type: 'object', properties: {} },
    read_only: true,
  },
  search_kb: {
    type: 'function',
    name: 'search_kb',
    description: '在主播的知识库里检索资料（直播间规则、常见问题、主播设定、商品信息等）。观众问到相关事实时先查再答，不要编造。',
    parameters: { type: 'object', properties: { query: { type: 'string', description: '检索关键词或问题' }, top_k: { type: 'integer', description: '返回条数，默认 3' } }, required: ['query'] },
    read_only: true,
  },
};

export const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function builtinEnabled(cfg, name) {
  const b = cfg?.tools?.builtin;
  if (b && typeof b[name] === 'boolean') return b[name];
  return true; // 未配置时默认开启，兼容旧 config
}

export function buildTools(cfg, { kbEnabled, kbAsync } = {}) {
  const out = [];
  for (const name of Object.keys(BUILTIN_TOOLS)) {
    if (!builtinEnabled(cfg, name)) continue;
    if (name === 'search_kb' && !kbEnabled) continue;
    const t = { ...BUILTIN_TOOLS[name] };
    if (name === 'search_kb' && kbAsync) { t.execution_mode = 'async_query'; t.read_only = true; }
    out.push(t);
  }
  for (const c of cfg?.tools?.custom || []) {
    if (!c || c.enabled === false) continue;
    if (!NAME_RE.test(c.name || '')) { log('warn', `跳过非法自定义工具名: ${c.name}`); continue; }
    if (out.some((t) => t.name === c.name)) { log('warn', `跳过重名自定义工具: ${c.name}`); continue; }
    const item = {
      type: 'function',
      name: c.name,
      description: String(c.description || '').trim() || c.name,
      parameters: c.parameters && typeof c.parameters === 'object' ? c.parameters : { type: 'object', properties: {} },
    };
    if (c.execution_mode === 'async_query' || c.execution_mode === 'async_effect') {
      item.execution_mode = c.execution_mode;
      item.read_only = c.execution_mode === 'async_query';
    } else if (c.read_only) item.read_only = true;
    out.push(item);
  }
  return out;
}

export function findCustomTool(cfg, name) {
  return (cfg?.tools?.custom || []).find((c) => c && c.enabled !== false && c.name === name);
}

export async function runWebhookTool(tool, args, callId) {
  const url = String(tool.webhookUrl || tool.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(`工具 ${tool.name} 未配置合法的 http(s) webhook`);
  const timeoutMs = tool.timeoutMs || 8000;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tool.headers || {}) },
    body: JSON.stringify({ name: tool.name, arguments: args || {}, call_id: callId || '' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`webhook HTTP ${r.status}: ${clip(text, 200)}`);
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try { return JSON.parse(text); } catch { return text; }
  }
  return text || '{"ok":true}';
}
