// 不连真实 MOSS：测独白节奏、弹幕插队、进场欢迎、话题去重
import { Bridge, DEFAULT_TOPICS } from '../src/bridge.js';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeBridge(over = {}, sinkExtra = {}) {
  const sent = [];
  let speaking = false;
  const speakMs = over._speakMs ?? 40;
  delete over._speakMs;
  const sink = {
    isSpeaking: () => speaking,
    thinking: (c) => sent.push({ kind: 'thinking', c, t: Date.now() }),
    commentary: (c) => {
      sent.push({ kind: 'commentary', c, t: Date.now(), speaking });
      speaking = true;
      setTimeout(() => { speaking = false; b.notifySpeechEnded(); }, speakMs);
    },
    ...sinkExtra,
  };
  const kb = {
    randomSnippet() {
      return { key: 'v1|探灵', title: '探灵直播通关', text: '穷举到天亮，打成 HE。' };
    },
  };
  const cfg = {
    batchIntervalMs: 200,
    batchMax: 8,
    respondIntervalMs: 800,
    minSpeakGapMs: 50,
    monologue: {
      enabled: true,
      idleGapMs: 120,
      firstDelayMs: 80,
      topicSource: 'list',
      topics: ['话题A', '话题B', '话题C', '话题D', '话题E'],
      avoidRepeatN: 3,
      maxSegmentHint: 3,
    },
    greetEntry: { enabled: true, mergeWindowMs: 200, minIntervalMs: 800, useNames: true },
    ...over,
    monologue: { enabled: true, idleGapMs: 120, firstDelayMs: 80, topicSource: 'list', topics: ['话题A', '话题B', '话题C', '话题D', '话题E'], avoidRepeatN: 3, maxSegmentHint: 3, ...(over.monologue || {}) },
    greetEntry: { enabled: true, mergeWindowMs: 200, minIntervalMs: 800, useNames: true, ...(over.greetEntry || {}) },
  };
  const b = new Bridge(cfg, sink, kb);
  return { b, sent, get speaking() { return speaking; } };
}

function topicsOf(sent) {
  return sent.filter((x) => x.kind === 'commentary' && x.c.includes('【主播独白】')).map((x) => (x.c.match(/当前话题：([^\n]+)/) || [,''])[1]);
}

const fail = [];
function check(name, cond, detail) { if (!cond) fail.push(name + (detail ? ': ' + detail : '')); else console.log('ok', name); }

// 1) 无弹幕：连续独白，说完+空档后下一段，不重叠
{
  const { b, sent } = makeBridge();
  b.start();
  await sleep(1500);
  b.stop();
  const mono = sent.filter((x) => x.kind === 'commentary');
  check('successive monologues', mono.length >= 3, 'got ' + mono.length);
  check('all monologue when no danmaku', mono.every((x) => x.c.includes('【主播独白】')), mono.map((x) => x.c.slice(0, 20)).join('|'));
  check('no overlap (speaking=false at send)', mono.every((x) => x.speaking === false));
  const gaps = mono.slice(1).map((x, i) => x.t - mono[i].t);
  check('spaced after speech+gap (~160ms+)', gaps.every((g) => g >= 140), String(gaps));
  const ts = topicsOf(sent);
  const last4 = ts.slice(0, 4);
  // first 4 keys shouldn't immediately cycle the same first topic within avoid 3 if we switched... continue same topic up to 2 segs is allowed
  const keys = [];
  let repeats = 0;
  for (const t of ts) {
    const window = keys.slice(-3);
    if (window.includes(t) && t !== keys[keys.length - 1]) repeats++; // switched back too soon
    keys.push(t);
  }
  check('avoidRepeatN when switching', repeats === 0, 'topics=' + ts.join(' → ') + ' early-repeats=' + repeats);
  console.log('  topics:', ts.join(' → '));
  console.log('  gaps ms:', gaps.join(', '));
}

// 2) 弹幕插队：下一次开口是弹幕回应，然后独白恢复
{
  const { b, sent } = makeBridge({ respondIntervalMs: 200, minSpeakGapMs: 50 });
  b.start();
  await sleep(250); // 至少一段独白
  const before = sent.filter((x) => x.kind === 'commentary').length;
  b.onDanmaku({ uid: 0, uname: '小明', text: '主播今天播什么？', ts: Date.now() });
  await b.flushDanmaku();
  await sleep(400);
  const after = sent.filter((x) => x.kind === 'commentary');
  const idx = after.findIndex((x, i) => i >= before - 1 && x.c.includes('主播今天播什么'));
  // first commentary after injection should be danmaku (maybe one in-flight monologue already speaking)
  const newOnes = after.slice(before);
  check('danmaku produced a commentary', newOnes.some((x) => x.c.includes('主播今天播什么')), newOnes.map((x) => x.c.slice(0, 40)).join(' || '));
  const firstNew = newOnes[0];
  check('next send after danmaku is danmaku response (not monologue)', !!(firstNew && firstNew.c.includes('主播今天播什么')), firstNew ? firstNew.c.slice(0, 60) : 'no new commentary');
  await sleep(500);
  const later = sent.filter((x) => x.kind === 'commentary' && x.t > (firstNew?.t || 0) && x.c.includes('【主播独白】'));
  check('monologue resumes after danmaku', later.length >= 1, 'later mono ' + later.length);
  b.stop();
}

// 3) 进场欢迎：可用昵称点名；打码用通用欢迎；合并窗口；不硬切
{
  const { b, sent } = makeBridge({ greetEntry: { mergeWindowMs: 180, minIntervalMs: 2000, useNames: true }, monologue: { firstDelayMs: 5000, enabled: true } });
  // delay first monologue so greet can happen first
  b.start();
  b.onInteract({ type: 'enter', uname: '小红', ts: Date.now() });
  b.onInteract({ type: 'enter', uname: '小刚', ts: Date.now() });
  b.onInteract({ type: 'enter', uname: '幻***', ts: Date.now() });
  await sleep(700);
  const greets = sent.filter((x) => x.c.includes('【有朋友进来了】'));
  check('merged entry greeting', greets.length === 1, 'count=' + greets.length);
  check('named greet includes usable names', greets[0] && greets[0].c.includes('小红') && greets[0].c.includes('小刚'), greets[0]?.c);
  check('does not speak masked name', greets[0] && !greets[0].c.includes('幻***'), greets[0]?.c);
  // rate limit：第一句已经发出后再进场，应被最短间隔拦住
  b.onInteract({ type: 'enter', uname: '阿强', ts: Date.now() });
  await sleep(500);
  check('rate-limited second greet', sent.filter((x) => x.c.includes('【有朋友进来了】')).length === 1);
  // masked only → generic
  b.stop();
  const { b: b2, sent: s2 } = makeBridge({ greetEntry: { mergeWindowMs: 120, minIntervalMs: 100, useNames: true }, monologue: { enabled: false } });
  b2.start();
  b2.onInteract({ type: 'enter', uname: '幻***', ts: Date.now() });
  b2.onInteract({ type: 'enter', uname: '', ts: Date.now() });
  await sleep(600);
  const g2 = s2.filter((x) => x.c.includes('【有朋友进来了】'));
  check('generic welcome for masked/count-only', g2.length === 1 && /欢迎/.test(g2[0].c) && !g2[0].c.includes('幻***'), g2[0]?.c);
  b2.stop();
}

// 4) 进场低于弹幕：同时有弹幕时先回弹幕
{
  const { b, sent } = makeBridge({ greetEntry: { mergeWindowMs: 80, minIntervalMs: 100 }, monologue: { firstDelayMs: 8000, enabled: true }, minSpeakGapMs: 30, respondIntervalMs: 50, batchIntervalMs: 10000 });
  b.start();
  b.onInteract({ type: 'enter', uname: '小蓝', ts: Date.now() - 100 });
  b.onDanmaku({ uid: 0, uname: '观众', text: '你好呀？', ts: Date.now() });
  await b.flushDanmaku();
  await sleep(80);
  const spoken = sent.filter((x) => x.kind === 'commentary');
  check('danmaku before greet', spoken.length >= 1 && spoken[0].c.includes('你好呀'), spoken.map((x) => x.c.slice(0, 30)).join(' || '));
  b.stop();
}

// 5) 话题续聊：不再 2 段就换题；每个话题至少 min 段、最多 max 段，换题时有过渡；多数段落是「继续/加观点」而不是收尾
{
  const { b, sent } = makeBridge({ _speakMs: 5, monologue: { idleGapMs: 20, firstDelayMs: 10, minSegmentsOnTopic: 4, maxSegmentsOnTopic: 6, useBuiltinTopics: false, topics: ['甲话题', '乙话题', '丙话题', '丁话题', '戊话题'], avoidRepeatN: 2 }, minSpeakGapMs: 5 });
  b.start();
  await sleep(9000);
  b.stop();
  const mono = sent.filter((x) => x.kind === 'commentary' && x.c.includes('【主播独白】'));
  const ts = mono.map((x) => (x.c.match(/当前话题：([^（\n]+)/) || [,''])[1]);
  const runs = [];
  for (const t of ts) { if (runs.length && runs.at(-1).t === t) runs.at(-1).n++; else runs.push({ t, n: 1 }); }
  console.log('  runs:', runs.map((r) => r.t + '×' + r.n).join(' → '));
  const full = runs.slice(0, -1); // 最后一个可能还没聊完
  check('enough segments generated', mono.length >= 12, 'n=' + mono.length);
  check('each finished topic ran at least 4 segments', full.length >= 2 && full.every((r) => r.n >= 4), runs.map((r) => r.n).join(','));
  check('no topic exceeds maxSegmentsOnTopic (6)', runs.every((r) => r.n <= 6), runs.map((r) => r.n).join(','));
  const switches = mono.filter((x, i) => i > 0 && ts[i] !== ts[i - 1]);
  check('topic switch includes a segue from previous topic', switches.length >= 2 && switches.every((x) => /先用一两句把它自然收个尾[\s\S]*过渡到新话题/.test(x.c)), switches.length + ' switches');
  const conts = mono.filter((x, i) => i > 0 && ts[i] === ts[i - 1]);
  check('continuation segments say keep going, not wrap up', conts.length >= 6 && conts.every((x) => /继续聊这个话题，不要换题，也不要收尾/.test(x.c)), conts.length + ' conts');
  check('instructions forbid closing phrases', mono.every((x) => /不要说“今天就聊到这”/.test(x.c)));
  const angles = new Set(conts.map((x) => (x.c.match(/这一段请([^；]+)；/) || [,''])[1]));
  check('continuation angles vary (opinion / example / follow-on)', angles.size >= 3, [...angles].join(' | '));
}

// 6) 内置扩展话题库：和用户话题取并集，不会覆盖
{
  const { b } = makeBridge({ monologue: { topicSource: 'list', topics: ['我自己的话题'], avoidRepeatN: 0 } });
  const seen = new Set();
  for (let i = 0; i < 400; i++) seen.add(b.pickTopic().label);
  check('topic pool larger than the user list', seen.size >= 30, 'distinct=' + seen.size);
  check('user topics still present', seen.has('我自己的话题'));
  const { b: b2 } = makeBridge({ monologue: { topicSource: 'list', topics: ['只用我的'], useBuiltinTopics: false, avoidRepeatN: 0 } });
  const s2 = new Set(); for (let i = 0; i < 50; i++) s2.add(b2.pickTopic().label);
  check('useBuiltinTopics=false keeps only user topics', s2.size === 1 && s2.has('只用我的'), [...s2].join(','));
}

if (fail.length) {
  console.error('FAILED:\n' + fail.map((x) => ' - ' + x).join('\n'));
  process.exit(1);
}
console.log('all monologue/greet tests passed');
