// 把文字合成成 16kHz 单声道 S16LE PCM（用作「用户一轮」的语音触发）。
// Windows：System.Speech（SAPI，本机离线）+ ffmpeg。非 Windows 仅用于测试：生成与字数成比例的提示音。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rel, log } from './util.js';

const CACHE_DIR = () => rel('assets/tts-cache');

export function ttsKey(text, voice = '') {
  return crypto.createHash('sha1').update(String(voice) + '\n' + String(text)).digest('hex').slice(0, 20);
}

function fakePcm(text) {
  const ms = Math.max(600, Math.min(8000, [...text].length * 160));
  const n = Math.floor(16000 * ms / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 16000 * 2 * Math.PI * 440) * 6000), i * 2);
  return b;
}

export function synthPcm(text, { ffmpeg = 'ffmpeg', voice = '', fake = process.env.MOSS_TTS_FAKE === '1' } = {}) {
  text = String(text || '').trim();
  if (!text) throw new Error('提示文字为空');
  if ([...text].length > 200) throw new Error('提示文字太长（最多 200 字）');
  fs.mkdirSync(CACHE_DIR(), { recursive: true });
  const key = ttsKey(text, voice);
  const cached = path.join(CACHE_DIR(), key + '.pcm');
  if (fs.existsSync(cached) && !fake) return { pcm: fs.readFileSync(cached), cached: true, key };
  if (fake || process.platform !== 'win32') return { pcm: fakePcm(text), cached: false, key, fake: true };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-tts-'));
  try {
    const txt = path.join(tmp, 'in.txt'), wav = path.join(tmp, 'out.wav');
    fs.writeFileSync(txt, text, 'utf8');
    const ps1 = rel('tools/speak-text.ps1');
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-TextFile', txt, '-Out', wav, '-Voice', voice], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (r.status !== 0 || !fs.existsSync(wav)) throw new Error('语音合成失败：' + String(r.stderr || r.stdout || '').slice(0, 300));
    const f = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true });
    if (f.status !== 0 || !f.stdout?.length) throw new Error('ffmpeg 转码失败：' + String(f.stderr || '').slice(0, 300));
    fs.writeFileSync(cached, f.stdout);
    log('info', `TTS 合成 ${[...text].length} 字 → ${f.stdout.length}B ≈${(f.stdout.length / 32).toFixed(0)}ms`);
    return { pcm: f.stdout, cached: false, key };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

// 重新生成独白/弹幕提示语音文件（直播前，B 区）
export function writeClip(text, outPath, opts = {}) {
  const r = synthPcm(text, { ...opts, fake: opts.fake });
  const abs = path.isAbsolute(outPath) ? outPath : rel(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, r.pcm);
  return { path: abs, bytes: r.pcm.length, ms: Math.round(r.pcm.length / 32) };
}
