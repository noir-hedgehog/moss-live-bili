// 配置分区（服务端强制，不只是界面灰掉）
//   A 启动/环境：房间号、API/端点、音色、输出方式与设备等。直播中只读。
//   B 直播前内容：人设、会话指令、话题库、知识库/工具、语音触发文案、弹幕规则。直播中只读。
//   C 直播中控制：视频/音频来源与开关、麦克风、手动/定时语音、独白开关等。随时可改，直播中热应用。
// C 区之外的一切都算 A/B。

const LIVE_AUDIO = ['micEnabled', 'micDevice', 'sourceAudio', 'loopbackDevice'];
const LIVE_MONO = ['enabled', 'trigger', 'replyTrigger', 'idleGapMs', 'minSegmentsOnTopic', 'maxSegmentsOnTopic'];
export const LIVE_TOP_KEYS = ['video', 'audio', 'monologue', 'pulse'];

const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

// 从完整 config 里取出 C 区
export function pickLive(cfg = {}) {
  const out = { video: clone(cfg.video) || {}, audio: {}, monologue: {}, pulse: clone(cfg.bridge?.pulse) || {} };
  for (const k of LIVE_AUDIO) if (cfg.audio && k in cfg.audio) out.audio[k] = cfg.audio[k];
  const mo = cfg.bridge?.monologue || {};
  for (const k of LIVE_MONO) if (k in mo) out.monologue[k] = mo[k];
  return out;
}

// 去掉 C 区，剩下的就是 A/B（用来判断直播中是否有人想改 A/B）
export function stripLive(cfg = {}) {
  const c = clone(cfg) || {};
  delete c.video;
  if (c.audio) for (const k of LIVE_AUDIO) delete c.audio[k];
  if (c.bridge) {
    delete c.bridge.pulse;
    if (c.bridge.monologue) for (const k of LIVE_MONO) delete c.bridge.monologue[k];
  }
  return c;
}

const stable = (x) => JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((kk) => [kk, v[kk]])) : v));

// 比较两份完整配置的 A/B 部分，返回变化的顶层/二级路径
export function changedLockedPaths(a, b) {
  const out = [];
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const walk = (x, y, prefix, depth) => {
    for (const k of new Set([...Object.keys(x || {}), ...Object.keys(y || {})])) {
      const vx = x?.[k], vy = y?.[k];
      if (stable(vx) === stable(vy)) continue;
      const pth = prefix ? `${prefix}.${k}` : k;
      if (depth < 3 && isObj(vx) && isObj(vy)) walk(vx, vy, pth, depth + 1); else out.push(pth);
    }
  };
  walk(stripLive(a), stripLive(b), '', 0);
  return out;
}

// 直播控制口 / 直播中 API 的白名单过滤：只接受 C 区字段，其它一律拒绝
export function filterLiveBody(body = {}) {
  const accepted = {}, rejected = [];
  if (!body || typeof body !== 'object') return { accepted, rejected: ['(body)'] };
  for (const [k, v] of Object.entries(body)) {
    if (!LIVE_TOP_KEYS.includes(k)) { rejected.push(k); continue; }
    if (v == null || typeof v !== 'object') { rejected.push(k); continue; }
    if (k === 'video' || k === 'pulse') { accepted[k] = clone(v); continue; }
    const allow = k === 'audio' ? LIVE_AUDIO : LIVE_MONO;
    accepted[k] = {};
    for (const [kk, vv] of Object.entries(v)) {
      if (allow.includes(kk)) accepted[k][kk] = vv; else rejected.push(`${k}.${kk}`);
    }
  }
  return { accepted, rejected };
}

// 把 C 区更新合并进完整 config
export function mergeLive(cfg, live) {
  const out = clone(cfg) || {};
  if (live.video) out.video = { ...(out.video || {}), ...live.video };
  if (live.audio) out.audio = { ...(out.audio || {}), ...live.audio };
  out.bridge = out.bridge || {};
  if (live.monologue) out.bridge.monologue = { ...(out.bridge.monologue || {}), ...live.monologue };
  if (live.pulse) out.bridge.pulse = { ...(out.bridge.pulse || {}), ...live.pulse };
  return out;
}
