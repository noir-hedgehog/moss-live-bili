import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const rel = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

export function loadEnv(file = rel('.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v && !process.env[m[1]]) process.env[m[1]] = v; // 已有的系统/用户环境变量优先
  }
}

export function loadConfig(file = rel('config.json')) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  return cfg;
}

export function readTextFile(p, maxChars, label) {
  if (!p) return '';
  const f = rel(p);
  if (!fs.existsSync(f)) { log('warn', `${label} 文件不存在: ${f}`); return ''; }
  let t = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').trim();
  const chars = [...t];
  if (maxChars && chars.length > maxChars) {
    log('warn', `${label} 超过 ${maxChars} 字，已截断（原 ${chars.length} 字）`);
    t = chars.slice(0, maxChars).join('');
  }
  return t;
}

export const clip = (s, n) => { const c = [...String(s ?? '')]; return c.length > n ? c.slice(0, n - 1).join('') + '…' : c.join(''); };

const C = { info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m', moss: '\x1b[35m', dm: '\x1b[32m', send: '\x1b[34m', dry: '\x1b[90m' };
export function log(kind, ...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`${C[kind] || ''}[${t}] [${kind}]\x1b[0m`, ...args);
}
