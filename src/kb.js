// 知识库检索（RAG 钩子）。backend: "local"（默认，./kb 下 .md/.txt 的 BM25）或 "http"（自定义接口）
import fs from 'node:fs';
import path from 'node:path';
import { rel, log, clip } from './util.js';

function tokenize(text, unigrams = true) {
  const t = String(text).toLowerCase();
  const toks = [];
  for (const w of t.match(/[a-z0-9_]+/g) || []) toks.push(w);
  // 中文：单字 + 双字（bigram），无需分词词典
  for (const seg of t.match(/[\u3400-\u9fff]+/g) || []) {
    const cs = [...seg];
    for (let i = 0; i < cs.length; i++) { if (unigrams) toks.push(cs[i]); if (i + 1 < cs.length) toks.push(cs[i] + cs[i + 1]); }
  }
  return toks;
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return /\.(md|txt)$/i.test(e.name) ? [p] : [];
  });
}

function chunkText(text, size) {
  const paras = text.replace(/^\uFEFF/, '').split(/\n\s*\n|\n(?=#)/).map((s) => s.trim()).filter(Boolean);
  const out = []; let cur = ''; let heading = '';
  const len = (x) => [...x].length;
  for (const p of paras) {
    if (/^#/.test(p)) heading = p.split('\n')[0];
    if (len(p) > size) { // 过长的段落（如时间线列表）按行切，每块都带上所属标题
      if (cur) { out.push(cur); cur = ''; }
      let buf = '';
      for (const line of p.split('\n')) {
        if (buf && len(buf) + len(line) > size) { out.push(buf); buf = heading && !line.startsWith('#') ? heading + '\n' : ''; }
        if (len(line) > size) { const cs = [...line]; for (let i = 0; i < cs.length; i += size) out.push((heading && i ? heading + '\n' : '') + cs.slice(i, i + size).join('')); }
        else buf = buf ? buf + '\n' + line : line;
      }
      if (buf) out.push(buf);
      continue;
    }
    if (cur && (/^#/.test(p) || len(cur) + len(p) > size)) { out.push(cur); cur = ''; }
    cur = cur ? `${cur}\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out.filter((c) => c.split('\n').some((l) => l.trim() && !/^#/.test(l.trim()))); // 去掉只有标题的片段
}

export class LocalKB {
  constructor(opts = {}) { this.dir = rel(opts.dir || 'kb'); this.chunkSize = opts.chunkChars || 400; this.k1 = 1.5; this.b = 0.75; this.load(); }
  load() {
    this.docs = [];
    for (const f of walk(this.dir)) {
      const name = path.relative(this.dir, f);
      for (const c of chunkText(fs.readFileSync(f, 'utf8'), this.chunkSize)) {
        const toks = tokenize(c); const tf = new Map();
        for (const x of toks) tf.set(x, (tf.get(x) || 0) + 1);
        this.docs.push({ source: name, text: c, tf, len: toks.length });
      }
    }
    this.df = new Map();
    for (const d of this.docs) for (const k of d.tf.keys()) this.df.set(k, (this.df.get(k) || 0) + 1);
    this.avgLen = this.docs.reduce((a, d) => a + d.len, 0) / (this.docs.length || 1);
    log('info', `知识库已加载：${this.dir}，${this.docs.length} 个片段`);
  }
  // strict=true 时只用双字/英文词匹配（主动检索用，减少单字误命中）
  async search(query, topK = 3, { strict = false } = {}) {
    const q = [...new Set(tokenize(query, !strict))]; const N = this.docs.length;
    const scored = [];
    for (const d of this.docs) {
      let s = 0;
      for (const t of q) {
        const f = d.tf.get(t); if (!f) continue;
        const df = this.df.get(t); const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += idf * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * d.len / this.avgLen));
      }
      if (s > 0) scored.push({ source: d.source, text: d.text, score: +s.toFixed(3) });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }
  // 独白话题素材：随机抽一段摘要，不要整段照念
  randomSnippet() {
    const docs = (this.docs || []).filter((d) => d.text && [...d.text].length > 40);
    if (!docs.length) return null;
    const d = docs[Math.floor(Math.random() * docs.length)];
    const titleLine = d.text.split('\n').find((l) => l.replace(/^#+\s*/, '').trim()) || d.source;
    const title = titleLine.replace(/^#+\s*/, '').replace(/（\d{4}-\d{2}）/, '').trim().slice(0, 40);
    const body = d.text.replace(/^#.*\n+/, '');
    return { key: d.source + '|' + d.text.slice(0, 24), title: title || d.source, text: clip(body, 200), source: d.source };
  }
}

// HTTP 后端：POST {query, top_k} → 期望返回 {results:[{text, source?, score?}]} 或直接数组
export class HttpKB {
  constructor(opts = {}) { this.url = opts.url; this.headers = opts.headers || {}; this.timeoutMs = opts.timeoutMs || 8000; if (opts.authEnv && process.env[opts.authEnv]) this.headers.Authorization = `Bearer ${process.env[opts.authEnv]}`; }
  randomSnippet() { return null; }
  async search(query, topK = 3) {
    const r = await fetch(this.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.headers }, body: JSON.stringify({ query, top_k: topK }), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!r.ok) throw new Error(`知识库接口 HTTP ${r.status}`);
    const j = await r.json(); const arr = Array.isArray(j) ? j : j.results || [];
    return arr.slice(0, topK).map((x) => ({ source: x.source || '', text: String(x.text ?? x.content ?? ''), score: x.score ?? null }));
  }
}

export function createKB(cfg = {}) {
  if (cfg.enabled === false) return null;
  if (cfg.backend === 'http') { if (!cfg.http?.url) { log('warn', 'kb.backend=http 但未配置 kb.http.url，知识库关闭'); return null; } return new HttpKB(cfg.http); }
  return new LocalKB(cfg.local || {});
}

export function formatHits(hits, maxChars = 1800) {
  let out = '';
  for (const [i, h] of hits.entries()) {
    const piece = `[${i + 1}] (${h.source}) ${h.text}\n`;
    if ([...out].length + [...piece].length > maxChars) { out += clip(piece, Math.max(0, maxChars - [...out].length)); break; }
    out += piece;
  }
  return out.trim();
}
