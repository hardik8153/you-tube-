// Shared helpers: config, logging, retry, ffmpeg/ffprobe runners, filesystem paths.
import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(__dirname, '..');
export const TEMP_DIR = path.join(ROOT, 'temp');
export const ASSETS_DIR = path.join(ROOT, 'assets');
export const HISTORY_FILE = path.join(ROOT, 'history.json');

/* ------------------------------------------------------------------ */
/* Language presets (voice = Microsoft Edge neural voice, free)         */
/* ------------------------------------------------------------------ */
export const LANGUAGES = {
  english: {
    label: 'English',
    code: 'en',
    voice: 'en-US-AndrewNeural',
    font: 'Arial',
    trendsGeo: 'US',
  },
  hindi: {
    label: 'Hindi',
    code: 'hi',
    voice: 'hi-IN-MadhurNeural',
    font: 'Noto Sans Devanagari',
    trendsGeo: 'IN',
  },
  gujarati: {
    label: 'Gujarati',
    code: 'gu',
    voice: 'gu-IN-NiranjanNeural',
    font: 'Noto Sans Gujarati',
    trendsGeo: 'IN',
  },
};

export function getConfig() {
  const langKey = (process.env.LANGUAGE || 'English').trim().toLowerCase();
  const lang = LANGUAGES[langKey] || {
    label: process.env.LANGUAGE || 'English',
    code: 'en',
    voice: 'en-US-AndrewNeural',
    font: 'Arial',
    trendsGeo: 'US',
  };
  return {
    niche: process.env.NICHE || 'Amazing Facts',
    lang,
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    privacyStatus: (process.env.PRIVACY_STATUS || 'private').toLowerCase(),
    categoryId: process.env.YT_CATEGORY_ID || '27', // 27 = Education
    ttsVoice: process.env.TTS_VOICE || lang.voice,
    ttsRate: process.env.TTS_RATE || '+0%',
    captionFont: process.env.CAPTION_FONT || lang.font,
    rssFeeds: (process.env.RSS_FEEDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
    maxRetries: Number(process.env.MAX_RETRIES || 3),
    keepTemp: process.env.KEEP_TEMP === '1',
    youtube: {
      clientId: process.env.CLIENT_ID || '',
      clientSecret: process.env.CLIENT_SECRET || '',
      refreshToken: process.env.REFRESH_TOKEN || '',
    },
  };
}

/* ------------------------------------------------------------------ */
/* Logging                                                              */
/* ------------------------------------------------------------------ */
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
export const log = {
  info: (stage, msg) => console.log(`[${stamp()}] [${stage}] ${msg}`),
  warn: (stage, msg) => console.warn(`[${stamp()}] [${stage}] WARN  ${msg}`),
  error: (stage, msg) => console.error(`[${stamp()}] [${stage}] ERROR ${msg}`),
};

/* ------------------------------------------------------------------ */
/* Retry with exponential backoff                                       */
/* ------------------------------------------------------------------ */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {() => Promise<T>} fn
 * @param {{stage:string, label?:string, retries?:number, baseDelayMs?:number, shouldRetry?:(e:Error)=>boolean}} opts
 */
export async function withRetry(fn, opts) {
  const { stage, label = 'operation', retries = 3, baseDelayMs = 2000, shouldRetry = () => true } = opts;
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const retryable = shouldRetry(err);
      if (!retryable || attempt === retries) break;
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
      log.warn(stage, `${label} failed (attempt ${attempt}/${retries}): ${err.message}. Retrying in ${delay}ms...`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ */
/* Process runners                                                      */
/* ------------------------------------------------------------------ */
/** Run a binary with an args array (no shell => no quoting/escaping problems). */
export function run(bin, args, { cwd = ROOT, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${bin} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error(`Binary not found: "${bin}". Install it and make sure it is on your PATH (see README).`));
      } else reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited with code ${code}\n${stderr.split('\n').slice(-25).join('\n')}`));
    });
  });
}

export async function ffmpeg(args, opts) {
  const { ffmpeg: bin } = getConfig();
  return run(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], opts);
}

export async function probeDuration(file) {
  const { ffprobe } = getConfig();
  const { stdout } = await run(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    file,
  ]);
  const d = parseFloat(stdout.trim());
  if (!Number.isFinite(d)) throw new Error(`Could not read duration of ${file}`);
  return d;
}

export async function ffmpegHasFilter(name) {
  try {
    const { ffmpeg: bin } = getConfig();
    const { stdout } = await run(bin, ['-hide_banner', '-filters']);
    return new RegExp(`\\s${name}\\s`).test(stdout);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Misc                                                                 */
/* ------------------------------------------------------------------ */
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const countWords = (s) => (s.trim().match(/\S+/g) || []).length;

/** Path relative to ROOT with forward slashes (safe inside ffmpeg filter strings, no drive-letter colon). */
export function relForFilter(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

/** Escape a value used inside an ffmpeg filtergraph option (e.g. subtitles=filename). */
export function escapeFilterValue(v) {
  return String(v).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

export function listFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => exts.includes(path.extname(f).toLowerCase()))
    .map((f) => path.join(dir, f));
}

export function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}
