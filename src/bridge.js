// 弹幕 / 礼物 / 进场 / 独白 → MOSS-Live 桥
// 默认独白优先：没人说话时自己找话题聊；有弹幕、礼物、SC 时先回应，再回到话题。
import { log, clip } from './util.js';
import { formatHits } from './kb.js';

const now = () => Date.now();

export const DEFAULT_TOPICS = [
  '最近在看的新番和动画',
  '游戏实况和今天的翻车',
  '早起、打工人日常',
  '钓鱼',
  '抽卡欧气和非酋',
  '奇怪的食物和夜宵',
  '直播间里的名场面',
  '点名问问直播间的观众',
  '摸鱼日常',
  '最近听的歌',
  '闲聊',
  '最近的小确幸',
];

// 内置扩展话题库：和配置里的话题取并集，不会覆盖你自己写的话题。
export const EXTRA_TOPICS = [
  '最近一次特别离谱的网络冲浪', '如果能拥有一个超能力，会选哪个', '夏天和冬天更喜欢哪个', '深夜想吃的东西',
  '最近听的歌和单曲循环', '做过最尴尬的社死瞬间', '小时候的奇怪爱好', '摸鱼技巧和打工人哲学',
  '猫派还是狗派', '早餐到底该吃什么', '下雨天适合做的事', '奇怪的梦',
  '对未来三年的小目标', '手机里最常用的几个软件', '最想去旅行的地方', '最近一次被治愈的小事',
  '游戏里的离谱死法', '那些年追过的番', '角色扮演的乐趣', '为什么人会熬夜',
  '拖延症的自我救赎', '喜欢的天气和季节味道', '便利店新品测评的心态', '一个人吃火锅是什么体验',
  '最想拥有的一件小家电', '假如今天不用工作', '关于记忆力和忘事的小故事', '睡前习惯',
  '运气这件事到底存不存在', '抽卡保底的心理学', '直播间里最难忘的一次互动', '怎么给新朋友介绍自己',
  '想学但一直没学的技能', '运动三分钟热度', '最近买过最值的东西', '最近买过最后悔的东西',
  '如果有一天不用说话', '对陌生城市的第一印象', '奇妙的巧合', '二次元里最想住的世界',
  '网络用语的流行与消失', '为什么好吃的东西总是不健康', '写作业和打工的相似之处', '宠物的搞笑瞬间',
  '雨声、咖啡和白噪音', '假如能和过去的自己说一句话', '朋友之间的默契', '对「摆烂」的理解',
  '喜欢的颜色和它给人的感觉', '一首歌能唤起的回忆', '最想重来一次的游戏体验', '整理房间的玄学',
];

// 一个话题聊到第几段之后，换什么角度往下说（轮换，避免每段都是同一种说法）
export const FOLLOW_ANGLES = [
  '接着你刚才最后那句往下说，把没讲完的部分展开',
  '说说你自己的真实看法或小偏见，可以有点个性、有点倾向，不要只做中立总结',
  '讲一个具体的小例子、小经历，或者编一个有趣的小场景',
  '换个角度，比如反过来想、或者设想一个「如果……」',
  '吐槽一下相关的离谱之处，或者说说你最喜欢的一点',
  '把它和你之前聊过的别的东西联系起来',
  '问问自己「为什么会这样」，然后自己回答',
];

export const DEFAULT_PULSE = {
  enabled: false,
  intervalSec: 90,
  mode: 'cycle', // cycle 轮流 / random 随机
  texts: [
    '继续说，把刚才的话题再展开讲讲。',
    '你自己是怎么想的？说说你真实的看法吧。',
    '接着刚才的聊，顺便讲个相关的小故事。',
    '直播间有点安静，你想到什么就聊什么吧。',
    '换个角度再说说刚才的内容，然后自然引到下一个话题。',
  ],
};

export const DEFAULT_MONOLOGUE = {
  enabled: true,
  idleGapMs: 4500,
  firstDelayMs: 2500,
  topicSource: 'mixed',
  topics: DEFAULT_TOPICS.slice(),
  avoidRepeatN: 6,
  maxSegmentHint: 4,
  // 一个话题至少聊 min 段、最多 max 段；到点后不是硬停，而是用一句话自然过渡到下一个话题
  minSegmentsOnTopic: 4,
  maxSegmentsOnTopic: 8,
  useBuiltinTopics: true,
  voiceClipText: '接着往下说，讲讲你自己的想法吧。',
  replyVoiceClipText: '有弹幕了，回一下，然后接着刚才的话题继续。',
  // commentary 触发的语音常带空 turn_id/chunk_id，回执会被拒并 playback_timeout（官方 issue #4）。
  // voice：先 thinking 提示，再把缓存的 16kHz PCM 当麦克风上行，走正常用户轮次。
  trigger: 'voice',
  voiceClip: 'assets/prompt-idle.pcm',
  replyTrigger: 'voice',
  replyVoiceClip: 'assets/prompt-danmaku.pcm',
};

export const DEFAULT_GREET = {
  enabled: true,
  mergeWindowMs: 15000,
  minIntervalMs: 45000,
  useNames: true,
};

function usableName(uname) {
  const s = String(uname || '').trim();
  if (!s) return '';
  if (/[*＊·•]{2,}/.test(s)) return ''; // 匿名打码如「幻***」
  if (/^\*+$/.test(s)) return '';
  return s;
}

export class Bridge {
  constructor(cfg, sink, kb) {
    this.cfg = cfg; this.sink = sink; this.kb = kb;
    this.history = [];
    this.pending = [];
    this.replyBuf = [];
    this.events = [];
    this.enterBuf = [];
    this.giftAgg = new Map();
    this.userLast = new Map(); this.textSeen = new Map(); this.kbSeen = new Map();
    this.stats = { startedAt: now(), danmaku: 0, dropped: 0, gifts: 0, giftCoinGold: 0, superchats: 0, scYuan: 0, guards: 0, enters: 0, follows: 0, popularity: null, watched: null, online: null, likes: null, greetings: 0, monologues: 0 };
    this.lastSpokenAt = 0;
    this.lastEndedAt = 0;
    this.lastDanmakuReplyAt = 0;
    this.lastGreetAt = 0;
    this.recentTopics = [];
    this.currentTopic = null;
    this.segmentsOnTopic = 0;
    this.startedAt = now();
  }

  mono() { return { ...DEFAULT_MONOLOGUE, ...(this.cfg.monologue || {}) }; }
  greet() { return { ...DEFAULT_GREET, ...(this.cfg.greetEntry || {}) }; }
  busy() { return !!this.sink.isSpeaking(); }
  notifySpeechStarted() { this.lastSpokenAt = now(); this.pendingMonoAt = 0; }
  notifySpeechEnded() { this.lastEndedAt = now(); this.pendingMonoAt = 0; }

  gapOk(ms) {
    const ended = this.lastEndedAt || this.lastSpokenAt;
    if (!ended) return true; // 还没开口过：弹幕/欢迎可以马上接（独白另用 firstDelayMs）
    return now() - ended >= (ms ?? 0);
  }

  // ---------- 过滤 ----------
  accept(dm) {
    const f = this.cfg.filter || {};
    const text = String(dm.text || '').trim();
    const drop = (why) => { this.stats.dropped++; if (this.cfg.logDropped) log('dry', `丢弃(${why})`, dm.uname, text); return false; };
    if (!text) return drop('空');
    if (f.dropEmoticon !== false && dm.isEmoticon) return drop('表情');
    if (text.length < (f.minLen ?? 1)) return drop('过短');
    if ((f.blockWords || []).some((w) => w && text.includes(w))) return drop('屏蔽词');
    if ((f.blockUsers || []).includes(dm.uname)) return drop('屏蔽用户');
    if (/^(.)\1{4,}$/u.test(text) || /^[\d\s?？!！.。,，6]+$/u.test(text) && text.length > 3) return drop('刷屏');
    const key = text.replace(/\s+/g, '').toLowerCase();
    const seen = this.textSeen.get(key);
    if (seen && now() - seen < (f.dedupeWindowMs ?? 30000)) return drop('重复');
    this.textSeen.set(key, now());
    if (dm.uname && dm.uid) {
      const last = this.userLast.get(dm.uid);
      if (last && now() - last < (f.perUserIntervalMs ?? 5000)) return drop('单人限流');
      this.userLast.set(dm.uid, now());
    }
    if (this.textSeen.size > 5000) this.textSeen.clear();
    dm.text = clip(text, f.maxLen ?? 60);
    return true;
  }

  // ---------- 输入 ----------
  onDanmaku(dm) {
    this.stats.danmaku++;
    if (!this.accept(dm)) return;
    log('dm', `${dm.uname || '观众'}：${dm.text}`);
    this.history.push(dm); if (this.history.length > 200) this.history.shift();
    this.pending.push(dm); if (this.pending.length > 100) this.pending.shift();
  }
  onGift(g) {
    this.stats.gifts += g.num || 1;
    if (g.coinType === 'gold') this.stats.giftCoinGold += g.totalCoin || 0;
    const key = `${g.uname}|${g.giftName}`;
    const a = this.giftAgg.get(key) || { ...g, num: 0, totalCoin: 0, first: now() };
    a.num += g.num || 1; a.totalCoin += g.totalCoin || 0; a.last = now();
    this.giftAgg.set(key, a);
    log('dm', `🎁 ${g.uname} 送出 ${g.giftName} x${g.num}`);
  }
  onSuperChat(sc) { this.stats.superchats++; this.stats.scYuan += sc.price || 0; log('dm', `💬 SC ¥${sc.price} ${sc.uname}：${sc.text}`); this.events.push({ kind: 'sc', ...sc, prio: 3 }); }
  onGuard(g) { this.stats.guards++; log('dm', `⚓ ${g.uname} 开通 ${g.giftName}`); this.events.push({ kind: 'guard', ...g, prio: 2 }); }
  onInteract(i) {
    if (i.type === 'follow') {
      this.stats.follows++;
      if (this.cfg.thankFollow && i.uname) this.events.push({ kind: 'follow', ...i, prio: 0 });
      return;
    }
    this.stats.enters++;
    if (this.greet().enabled) {
      this.enterBuf.push({ uname: i.uname || '', ts: i.ts || now() });
      if (this.enterBuf.length > 200) this.enterBuf.splice(0, this.enterBuf.length - 200);
    }
  }

  // ---------- 输出节拍 ----------
  start() {
    const c = this.cfg;
    this.startedAt = now();
    this.t1 = setInterval(() => this.flushDanmaku(), c.batchIntervalMs ?? 8000);
    this.t2 = setInterval(() => this.tick(), 400);
    if (this.pulseCfg().enabled) this.startPulse({});
    log('info', this.mono().enabled
      ? `独白优先已开启（空档 ${this.mono().idleGapMs}ms，话题源 ${this.mono().topicSource}）；有弹幕时先回弹幕，不打断当前这一段`
      : '独白已关闭：只在有弹幕/礼物时开口');
  }
  stop() { clearInterval(this.t1); clearInterval(this.t2); this.stopPulse(); }

  // —— 手动 / 定时语音提示：合成一句话，当作「用户说的话」上行，服务端会走正常用户轮次（ID 有效） ——
  pulseCfg() { return { ...DEFAULT_PULSE, ...(this.cfg.pulse || {}) }; }
  pulseStatus() {
    const p = this.pulseCfg();
    return { running: !!this.pulseTimer, enabled: !!p.enabled, intervalSec: p.intervalSec, mode: p.mode, count: this.pulseCount || 0, lastAt: this.pulseLastAt || 0, lastText: this.pulseLastText || '', pushed: this.pushCount || 0 };
  }
  nextPulseText() {
    const p = this.pulseCfg();
    const list = (p.texts || []).map((t) => String(t).trim()).filter(Boolean);
    const use = list.length ? list : DEFAULT_PULSE.texts;
    if (p.mode === 'random') return use[Math.floor(Math.random() * use.length)];
    this.pulseIdx = ((this.pulseIdx ?? -1) + 1) % use.length;
    return use[this.pulseIdx];
  }
  startPulse(opts = {}) {
    this.cfg.pulse = { ...(this.cfg.pulse || {}), ...opts, enabled: true };
    this.stopPulse(true);
    const sec = Math.max(Number(process.env.MOSS_PULSE_MIN_SEC) || 10, Number(this.pulseCfg().intervalSec) || 90);
    this.pulseTimer = setInterval(() => this.pulseTick(), sec * 1000);
    log('info', `定时语音提示已开始：每 ${sec}s 一次（${this.pulseCfg().mode}）`);
    return this.pulseStatus();
  }
  stopPulse(keepFlag = false) {
    if (this.pulseTimer) { clearInterval(this.pulseTimer); this.pulseTimer = null; if (!keepFlag) log('info', '定时语音提示已停止'); }
    if (!keepFlag) this.cfg.pulse = { ...(this.cfg.pulse || {}), enabled: false };
    return this.pulseStatus();
  }
  // 直播中改了 pulse 配置：只在运行时重启定时器
  applyPulse(p = {}) {
    const was = !!this.pulseTimer;
    this.cfg.pulse = { ...(this.cfg.pulse || {}), ...p };
    const want = p.enabled !== undefined ? !!p.enabled : was;
    if (want) return this.startPulse({});
    return this.stopPulse();
  }
  pulseTick() {
    if (this.busy()) { this.pulseSkipped = (this.pulseSkipped || 0) + 1; return; } // 她还在说，就等下一次
    this.pushPrompt(this.nextPulseText(), 'pulse').catch((e) => log('error', '定时语音提示失败：' + e.message));
  }
  async pushPrompt(text, source = 'manual') {
    text = String(text || '').trim();
    if (!text) throw new Error('提示文字为空');
    if (!this.sink.injectSpeech) throw new Error('当前没有可用的语音上行');
    const topic = this.currentTopic ? `（你们刚才在聊「${this.currentTopic.label}」）` : '';
    this.sink.thinking(`【导播/观众提示】有人对你说了一句：「${clip(text, 80)}」${topic}。把它当作自然的插话，按这个意思接着聊，口语化说几句，不要复读这句话，也不要突然结束话题。`);
    await this.sink.injectSpeech(text);
    this.lastSpokenAt = now(); this.pendingMonoAt = now();
    this.pushCount = (this.pushCount || 0) + 1;
    if (source === 'pulse') this.pulseCount = (this.pulseCount || 0) + 1;
    this.pulseLastAt = now(); this.pulseLastText = text;
    log('send', `→ ${source === 'pulse' ? '定时' : '手动'}语音提示「${clip(text, 40)}」`);
    return { ok: true, text, source };
  }

  tick() {
    if (this.busy()) return;
    this.flushGiftAgg();
    if (this.events.length) { this.flushEvents(); return; }
    if (this.tryReplyDanmaku()) return;
    if (this.tryGreet()) return;
    this.tryMonologue();
  }

  flushGiftAgg(force = false) {
    const combo = this.cfg.giftComboMs ?? 4000;
    for (const [k, a] of this.giftAgg) {
      if (force || now() - a.last > combo) {
        this.giftAgg.delete(k);
        const gold = a.coinType === 'gold';
        if (!gold && !this.cfg.thankFreeGifts) continue;
        this.events.push({ kind: 'gift', ...a, prio: gold ? 1 : 0 });
      }
    }
  }

  flushEvents() {
    this.flushGiftAgg();
    if (!this.events.length) return false;
    if (this.busy()) return false;
    // 礼物/SC：等当前这段说完再接，不硬切；SC 排在队首，说完立刻回，不等独白空档
    const hasSc = this.events.some((e) => e.kind === 'sc');
    if (!this.gapOk(hasSc ? 400 : (this.cfg.minSpeakGapMs ?? 3000))) return false;
    this.events.sort((a, b) => b.prio - a.prio);
    const batch = this.events.splice(0, 5);
    const lines = batch.map((e) => {
      if (e.kind === 'sc') return `观众「${e.uname}」发了 ¥${e.price} 的醒目留言（SC）：「${e.text}」`;
      if (e.kind === 'guard') return `观众「${e.uname}」开通了${e.giftName}${e.num > 1 ? ' x' + e.num : ''}`;
      if (e.kind === 'gift') return `观众「${e.uname}」送了 ${e.num} 个${e.giftName}`;
      return `观众「${e.uname}」关注了直播间`;
    });
    const content = `【直播间互动】\n${lines.join('\n')}\n请用主播口吻真诚感谢${batch.some((e) => e.kind === 'sc') ? '，并认真回应 SC 内容' : ''}，简短一点。说完可以回到刚才的话题。`;
    this.speak(content, 'event');
    return true;
  }

  async flushDanmaku() {
    if (this.pending.length) {
      const max = this.cfg.batchMax ?? 8;
      const batch = this.pending.splice(0).slice(-max);
      const lines = batch.map((d) => `${d.uname || '观众'}${d.medal ? `[${d.medal}]` : ''}：${d.text}`);
      const header = `【最新弹幕 ${new Date().toTimeString().slice(0, 5)}，共 ${batch.length} 条】`;
      const textBlock = `${header}\n${lines.join('\n')}`;
      if (this.kb && this.cfg.proactiveRag?.enabled) await this.proactiveRag(batch).catch((e) => log('warn', '主动检索失败', e.message));
      this.sink.thinking(textBlock);
      if ((this.cfg.danmakuMode || 'mixed') !== 'thinking') {
        this.replyBuf.push(...batch);
        if (this.replyBuf.length > 80) this.replyBuf = this.replyBuf.slice(-80);
      }
    }
    if (!this.busy()) this.tryReplyDanmaku();
  }

  tryReplyDanmaku() {
    if (!this.replyBuf.length) return false;
    if (this.busy()) return false;
    const mode = this.cfg.danmakuMode || 'mixed';
    if (mode === 'thinking') { this.replyBuf = []; return false; }
    // 独白刚结束时不必等满 respondInterval，先回弹幕；两条弹幕回应之间仍受 respondIntervalMs 限制
    if (this.lastDanmakuReplyAt && now() - this.lastDanmakuReplyAt < (this.cfg.respondIntervalMs ?? 15000)) return false;
    if (!this.gapOk(this.cfg.minSpeakGapMs ?? 3000)) return false;
    const max = this.cfg.batchMax ?? 8;
    const batch = this.replyBuf.splice(0).slice(-max);
    const pick = [...batch].reverse().find((d) => /[?？吗呢么啥怎什谁哪几]/.test(d.text)) || batch[batch.length - 1];
    const others = batch.length > 1 ? '也可以顺带提一下其他弹幕，' : '';
    this.speak(`观众「${pick.uname || '观众'}」在弹幕里说：「${pick.text}」。请自然地回应这条弹幕，${others}简短口语化。回完可以回到刚才的话题。`, 'danmaku');
    this.lastDanmakuReplyAt = now();
    return true;
  }

  tryGreet() {
    const g = this.greet();
    if (!g.enabled || !this.enterBuf.length) return false;
    if (this.busy()) return false;
    if (this.replyBuf.length) return false; // 弹幕优先
    if (this.events.length) return false;
    if (this.lastGreetAt && now() - this.lastGreetAt < g.minIntervalMs) return false;
    const first = this.enterBuf[0].ts;
    if (now() - first < g.mergeWindowMs) return false;
    if (!this.gapOk(this.cfg.minSpeakGapMs ?? 3000)) return false;
    const batch = this.enterBuf.splice(0);
    const names = [];
    if (g.useNames) {
      for (const e of batch) {
        const n = usableName(e.uname);
        if (n && !names.includes(n)) names.push(n);
      }
    }
    const count = batch.length;
    let line;
    if (names.length === 1 && count === 1) line = `欢迎「${names[0]}」来到直播间，打个招呼就好，一句就够。`;
    else if (names.length) {
      const shown = names.slice(0, 3).map((n) => `「${n}」`).join('、');
      const extra = count > names.length ? `，还有 ${count - names.length} 位朋友` : (names.length > 3 ? ` 等 ${names.length} 位` : '');
      line = `欢迎${shown}${extra}来到直播间，一起简短打个招呼，一两句即可。`;
    } else {
      line = count > 1 ? `又有 ${count} 位朋友进来了，请用一句通用的欢迎打个招呼（不要念打码昵称）。` : '有朋友进来了，请用一句通用的欢迎打个招呼。';
    }
    this.speak(`【有朋友进来了】\n${line}`, 'greet');
    this.lastGreetAt = now();
    this.stats.greetings++;
    log('dm', `👋 欢迎进场 ×${count}${names.length ? '（' + names.join('、') + '）' : '（匿名/打码，用通用欢迎）'}`);
    return true;
  }

  tryMonologue() {
    const m = this.mono();
    if (!m.enabled) return false;
    if (this.busy()) return false;
    // 已发出、还没开口的独白算「在途」，20 秒内不再发第二条（被打断/超时后也不会双发）
    if (this.pendingMonoAt && now() - this.pendingMonoAt < 20000) return false;
    if (this.events.length || this.replyBuf.length) return false;
    if (this.enterBuf.length && this.greet().enabled) {
      // 进场还在合并窗口里，先等欢迎，不要抢着独白
      if (!this.lastGreetAt || now() - this.lastGreetAt >= this.greet().minIntervalMs) {
        if (now() - this.enterBuf[0].ts >= this.greet().mergeWindowMs * 0.5) return false;
      }
    }
    const first = !this.lastSpokenAt && !this.lastEndedAt;
    const wait = first ? (m.firstDelayMs ?? 2500) : (m.idleGapMs ?? 4500);
    if (first) { if (now() - this.startedAt < wait) return false; }
    else if (!this.gapOk(wait)) return false;

    const minSeg = Math.max(1, m.minSegmentsOnTopic ?? 4);
    const maxSeg = Math.max(minSeg, m.maxSegmentsOnTopic ?? 8);
    const prevTopic = this.currentTopic;
    let switchTopic = !prevTopic;
    // 聊够 max 段一定换；聊过 min 段后才有一点概率自然换题。弹幕插话不计入，也不会触发换题。
    if (!switchTopic && this.segmentsOnTopic >= maxSeg) switchTopic = true;
    else if (!switchTopic && this.segmentsOnTopic >= minSeg && Math.random() < 0.25) switchTopic = true;
    if (switchTopic) this.currentTopic = this.pickTopic();
    this.segmentsOnTopic = switchTopic ? 1 : this.segmentsOnTopic + 1;
    const hint = Math.max(2, Math.min(6, m.maxSegmentHint ?? 4));
    const snippet = this.currentTopic.snippet ? `\n【话题素材，不要照念】${clip(this.currentTopic.snippet, 180)}` : '';
    let start;
    if (switchTopic && prevTopic) {
      start = `刚才在聊「${prevTopic.label}」。先用一两句把它自然收个尾（不用总结、不要说“聊完了”），然后顺势过渡到新话题，最好能找到两者之间的一个联系；`;
    } else if (switchTopic) {
      start = '这是一个新话题，先自然起个头，直接带上你自己的看法；';
    } else {
      this.followIdx = ((this.followIdx ?? -1) + 1) % FOLLOW_ANGLES.length;
      start = `继续聊这个话题，不要换题，也不要收尾。这一段请${FOLLOW_ANGLES[this.followIdx]}；`;
    }
    this.speak(`【主播独白】当前话题：${this.currentTopic.label}（第 ${this.segmentsOnTopic} 段）${snippet}\n${start}像直播间自己找话吹水，说 ${hint} 句左右，口语化。要有你自己的观点和态度，可以顺着上一段说过的内容往下接，不要复读上一段。不要说“今天就聊到这”“先说到这里”之类结束语；多数时候直接说下去，偶尔才抛一个小问题给观众。`, 'monologue');
    this.stats.monologues++;
    return true;
  }

  pickTopic() {
    const m = this.mono();
    const source = m.topicSource || 'mixed';
    const own = (Array.isArray(m.topics) && m.topics.length) ? m.topics.map((t) => String(t).trim()).filter(Boolean) : DEFAULT_TOPICS.slice();
    const list = m.useBuiltinTopics === false ? own : [...new Set([...own, ...EXTRA_TOPICS])];
    const n = m.avoidRepeatN ?? 4;
    const avoid = new Set(this.recentTopics.slice(-n));
    const candidates = [];
    if (source === 'list' || source === 'mixed') {
      for (const t of list) {
        const key = 'list:' + t;
        if (!avoid.has(key)) candidates.push({ key, label: t, snippet: '' });
      }
    }
    if ((source === 'kb' || source === 'mixed') && this.kb?.randomSnippet) {
      const seen = new Set();
      for (let i = 0; i < 6; i++) {
        const snip = this.kb.randomSnippet();
        if (!snip) break;
        if (seen.has(snip.key) || avoid.has('kb:' + snip.key)) continue;
        seen.add(snip.key);
        candidates.push({ key: 'kb:' + snip.key, label: snip.title || '录播里的一段回忆', snippet: snip.text });
      }
    }
    const pool = candidates.length ? candidates : list.map((t) => ({ key: 'list:' + t, label: t, snippet: '' }));
    const pick = pool[Math.floor(Math.random() * pool.length)];
    this.recentTopics.push(pick.key);
    if (this.recentTopics.length > 30) this.recentTopics.splice(0, this.recentTopics.length - 30);
    return pick;
  }

  triggerFor(kind) {
    const m = this.mono();
    if (kind === 'monologue') return m.trigger || 'voice';
    return m.replyTrigger || m.trigger || 'voice';
  }
  clipFor(kind) {
    const m = this.mono();
    if (kind === 'monologue') return m.voiceClip || 'assets/prompt-idle.pcm';
    return m.replyVoiceClip || 'assets/prompt-danmaku.pcm';
  }
  speak(content, kind) {
    const trig = this.triggerFor(kind);
    if (trig === 'voice' && this.sink.injectVoice) {
      this.sink.thinking(content);
      this.sink.injectVoice(this.clipFor(kind));
    } else {
      this.sink.commentary(content);
    }
    this.lastSpokenAt = now();
    if (kind === 'monologue') this.pendingMonoAt = now();
    if (kind === 'monologue') log('send', `→ 独白「${this.currentTopic?.label || ''}」${trig === 'voice' ? '（语音触发）' : ''}`);
  }

  async proactiveRag(batch) {
    const pr = this.cfg.proactiveRag;
    const best = new Map();
    for (const d of batch) {
      if ([...d.text].length < 4) continue;
      for (const h of await this.kb.search(d.text, pr.topK ?? 2, { strict: true })) {
        if (h.score != null && h.score < (pr.minScore ?? 2)) continue;
        const k = h.source + '|' + h.text.slice(0, 40);
        if (!best.has(k) || (best.get(k).score ?? 0) < (h.score ?? 0)) best.set(k, { ...h, q: d.text });
      }
    }
    const fresh = [...best.entries()].sort((a, b) => (b[1].score ?? 0) - (a[1].score ?? 0)).slice(0, pr.topK ?? 2)
      .filter(([k]) => { const t = this.kbSeen.get(k); if (t && now() - t < (pr.cooldownMs ?? 300000)) return false; this.kbSeen.set(k, now()); return true; })
      .map(([, h]) => h);
    if (!fresh.length) return;
    log('info', `主动检索命中 ${fresh.length} 条（弹幕：${fresh.map((h) => h.q).join(' / ')}）`);
    this.sink.thinking(`【知识库参考（与弹幕「${clip(fresh[0].q, 30)}」相关；仅在相关时使用，不要照念）】\n${formatHits(fresh, 1700)}`);
  }

  latest(limit = 10) {
    return this.history.slice(-Math.min(50, Math.max(1, limit))).map((d) => ({ user: d.uname || '观众', text: d.text, seconds_ago: Math.round((now() - d.ts) / 1000) }));
  }
  roomStats(room) {
    const s = this.stats;
    return { title: room?.title, area: room?.areaName, live: room?.liveStatus === 1, bridge_uptime_min: Math.round((now() - s.startedAt) / 60000), danmaku_received: s.danmaku, danmaku_filtered_out: s.dropped, gifts: s.gifts, gift_gold_yuan: +(s.giftCoinGold / 1000).toFixed(2), superchats: s.superchats, superchat_yuan: s.scYuan, new_guards: s.guards, follows: s.follows, enters: s.enters, greetings: s.greetings, monologues: s.monologues, watched_total: s.watched, online_rank_count: s.online, likes: s.likes };
  }
}
