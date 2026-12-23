// Renders a 1080x1920, 30fps vertical MP4 (H.264 / yuv420p / AAC) with FFmpeg:
// animated gradient (or Ken-Burns image) background + timed ASS captions + progress bar + voiceover (+ optional music).
//
// Captions use an .ass subtitle file rendered by libass (with HarfBuzz shaping), which handles
// Hindi / Gujarati conjuncts, emoji-free punctuation, quotes, colons, percent signs etc. without any
// drawtext escaping hazards. The text never goes through the FFmpeg filter-string parser.
import fs from 'node:fs';
import path from 'node:path';
import {
  ASSETS_DIR,
  ROOT,
  ffmpeg,
  ffmpegHasFilter,
  getConfig,
  listFiles,
  log,
  pickRandom,
  relForFilter,
  escapeFilterValue,
} from './utils.js';

const STAGE = 'video';
const W = 1080;
const H = 1920;
const FPS = 30;
const TAIL_SECONDS = 0.8; // short silence after the narration ends
const MAX_VIDEO_SECONDS = 59.5;

const GRADIENTS = [
  ['0x0f2027', '0x2c5364'],
  ['0x42275a', '0x734b6d'],
  ['0x141e30', '0x243b55'],
  ['0x3a1c71', '0xd76d77'],
  ['0x0b486b', '0x7a3b1d'],
  ['0x232526', '0x414345'],
];

/* ------------------------------ ASS captions ------------------------------ */
function assTime(sec) {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s - h * 3600 - m * 60;
  const whole = Math.floor(rest);
  const cs = Math.min(99, Math.round((rest - whole) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/** Make arbitrary text safe for an ASS "Text" field. */
export function escapeAssText(text) {
  return String(text)
    .replace(/\\/g, '/') // backslash starts override codes in ASS
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Relative speaking-time weight of a caption line (characters + pauses at punctuation). */
function lineWeight(line) {
  const chars = [...line.replace(/\s+/g, '')].length;
  const strong = (line.match(/[.!?।॥…]/g) || []).length * 5;
  const soft = (line.match(/[,;:—]/g) || []).length * 2.5;
  return Math.max(3, chars + strong + soft);
}

export function buildAss({ captionLines, title, duration, audioDuration, font }) {
  const safeFont = String(font).replace(/,/g, ' ');
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,${safeFont},78,&H00FFFFFF,&H000000FF,&H00101010,&H96000000,-1,0,0,0,100,100,0,0,1,8,3,2,90,90,540,1
Style: Title,${safeFont},50,&H0000D7FF,&H000000FF,&H00101010,&H96000000,-1,0,0,0,100,100,0,0,1,5,2,8,80,80,230,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = [];
  events.push(`Dialogue: 0,${assTime(0)},${assTime(duration)},Title,,0,0,0,,{\\fad(400,0)}${escapeAssText(title)}`);

  // Distribute captions across the narration proportionally to their spoken length.
  const lead = 0.2;
  const span = Math.max(1, audioDuration - lead);
  const weights = captionLines.map(lineWeight);
  const total = weights.reduce((a, b) => a + b, 0);
  let cursor = lead;
  captionLines.forEach((line, i) => {
    const start = cursor;
    const end = i === captionLines.length - 1 ? duration - 0.1 : cursor + (weights[i] / total) * span;
    cursor = end;
    const pop = '{\\fscx88\\fscy88\\t(0,130,\\fscx100\\fscy100)\\fad(90,40)}';
    events.push(`Dialogue: 1,${assTime(start)},${assTime(end)},Caption,,0,0,0,,${pop}${escapeAssText(line)}`);
  });
  return header + events.join('\n') + '\n';
}

/* ------------------------------ render ------------------------------ */
async function findAndDownloadStockVideo(topic, outDir) {
  const queries = [topic, 'space stars astronomy', 'nature documentary'];
  for (const query of queries) {
    if (!query) continue;
    try {
      const apiUrl =
        'https://commons.wikimedia.org/w/api.php?' +
        new URLSearchParams({
          action: 'query',
          generator: 'search',
          gsrsearch: `file:${query}`,
          gsrnamespace: '6',
          gsrlimit: '20',
          prop: 'imageinfo',
          iiprop: 'url|mime|extmetadata',
          iiurlwidth: '1920',
          format: 'json',
          origin: '*',
        });
      const response = await fetch(apiUrl, { headers: { 'User-Agent': 'yt-shorts-automation/1.0' } });
      if (!response.ok) throw new Error(`Wikimedia search returned HTTP ${response.status}`);
      const data = await response.json();
      const pages = Object.values(data?.query?.pages || {});
      const candidates = pages
        .map((page) => ({ page, info: page.imageinfo?.[0] }))
        .filter(({ info }) => {
          const mime = String(info?.mime || '').toLowerCase();
          return mime.startsWith('video/') && /mp4|webm|ogg/i.test(info?.mime || '');
        })
        .sort((a, b) => {
          const score = (item) => (String(item.info?.url || '').toLowerCase().includes('.mp4') ? 2 : 1);
          return score(b) - score(a);
        });

      if (!candidates.length) continue;
      const selected = candidates[0];
      const url = selected.info.url;
      const mime = selected.info.mime || '';
      const ext = /\.mp4(?:$|\?)/i.test(url) ? '.mp4' : /\.webm(?:$|\?)/i.test(url) ? '.webm' : '.ogv';
      const stockFile = path.join(outDir, `stock-footage${ext}`);
      const download = await fetch(url, { headers: { 'User-Agent': 'yt-shorts-automation/1.0' } });
      if (!download.ok) throw new Error(`Stock download returned HTTP ${download.status}`);
      const bytes = Buffer.from(await download.arrayBuffer());
      if (bytes.length < 100_000) throw new Error('Downloaded stock file is unexpectedly small');
      fs.writeFileSync(stockFile, bytes);

      const metadata = selected.info.extmetadata || {};
      fs.writeFileSync(
        path.join(outDir, 'stock-source.json'),
        JSON.stringify(
          {
            title: selected.page.title,
            pageUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(selected.page.title.replace(/^File:/, ''))}`,
            downloadUrl: url,
            mime,
            artist: metadata.Artist?.value || '',
            license: metadata.LicenseShortName?.value || '',
            licenseUrl: metadata.LicenseUrl?.value || '',
          },
          null,
          2,
        ),
        'utf8',
      );
      return { file: stockFile, title: selected.page.title };
    } catch (err) {
      log.warn(STAGE, `Could not fetch stock footage for "${query}": ${err.message}`);
    }
  }
  return null;
}

/**
 * @param {{audioFile:string, audioDuration:number, captionLines:string[], title:string, topic?:string, outDir:string, outFile:string, font?:string}} opts
 * @returns {Promise<{file:string, duration:number}>}
 */
export async function renderVideo({ audioFile, audioDuration, captionLines, title, topic, outDir, outFile, font }) {
  const cfg = getConfig();
  const useFont = font || cfg.captionFont;
  const duration = Math.min(MAX_VIDEO_SECONDS, +(audioDuration + TAIL_SECONDS).toFixed(3));
  const dur = duration.toFixed(3);

  // 1. captions
  const assFile = path.join(outDir, 'captions.ass');
  fs.writeFileSync(assFile, buildAss({ captionLines, title, duration, audioDuration, font: useFont }), 'utf8');
  log.info(STAGE, `Wrote ${captionLines.length} timed captions (font: ${useFont}).`);

  // 2. inputs (background, progress bar, voice, optional music)
  const images = listFiles(path.join(ASSETS_DIR, 'backgrounds'), ['.jpg', '.jpeg', '.png', '.webp']);
  const music = listFiles(path.join(ASSETS_DIR, 'music'), ['.mp3', '.wav', '.m4a', '.ogg']);
  const inputs = [];
  let bgFilter;

  const stock = await findAndDownloadStockVideo(topic || title, outDir);
  if (stock) {
    log.info(STAGE, `Background: Wikimedia stock footage ${stock.title}.`);
    inputs.push('-stream_loop', '-1', '-i', stock.file);
    bgFilter =
      `[0:v]trim=duration=${dur},setpts=PTS-STARTPTS,` +
      `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},` +
      `eq=brightness=-0.15:saturation=1.08,setsar=1,format=yuv420p[bg0]`;
  } else if (images.length) {
    const img = pickRandom(images);
    log.info(STAGE, `Background: image ${path.basename(img)} (Ken Burns zoom).`);
    inputs.push('-loop', '1', '-framerate', String(FPS), '-t', dur, '-i', img);
    bgFilter =
      `[0:v]scale=${Math.round(W * 1.1)}:${Math.round(H * 1.1)}:force_original_aspect_ratio=increase,` +
      `crop=${Math.round(W * 1.1)}:${Math.round(H * 1.1)},` +
      `zoompan=z='min(zoom+0.0004,1.1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${FPS},` +
      `eq=brightness=-0.2:saturation=1.1,setsar=1,format=yuv420p[bg0]`;
  } else {
    const [c0, c1] = pickRandom(GRADIENTS);
    if (await ffmpegHasFilter('gradients')) {
      log.info(STAGE, `Background: animated gradient ${c0} -> ${c1}.`);
      inputs.push('-f', 'lavfi', '-i', `gradients=s=${W}x${H}:r=${FPS}:d=${dur}:c0=${c0}:c1=${c1}:x0=0:y0=0:x1=${W}:y1=${H}:speed=0.015`);
    } else {
      log.warn(STAGE, 'FFmpeg has no "gradients" filter; using a static colour background. Upgrade FFmpeg for animated gradients.');
      inputs.push('-f', 'lavfi', '-i', `color=c=${c0}:s=${W}x${H}:r=${FPS}:d=${dur}`);
    }
    bgFilter = `[0:v]setsar=1,format=yuv420p[bg0]`;
  }

  inputs.push('-f', 'lavfi', '-i', `color=c=white@0.9:s=${W}x12:r=${FPS}:d=${dur}`); // 1: progress bar
  inputs.push('-i', audioFile); // 2: voiceover
  let audioFilter = `[2:a]aresample=44100,apad=pad_dur=${TAIL_SECONDS + 1}[a]`;
  if (music.length) {
    const track = pickRandom(music);
    log.info(STAGE, `Mixing background music: ${path.basename(track)} (low volume).`);
    inputs.push('-stream_loop', '-1', '-i', track); // 3: music
    audioFilter =
      `[2:a]aresample=44100,apad=pad_dur=${TAIL_SECONDS + 1}[voice];` +
      `[3:a]aresample=44100,volume=0.09,afade=t=in:d=1.5[music];` +
      `[voice][music]amix=inputs=2:duration=first:dropout_transition=0,volume=1.9[a]`;
  }

  // 3. filter graph
  const assRel = escapeFilterValue(relForFilter(assFile));
  const fontsRel = escapeFilterValue(relForFilter(path.join(ASSETS_DIR, 'fonts')));
  const filterComplex = [
    bgFilter,
    `[bg0]drawbox=x=0:y=0:w=iw:h=ih:color=black@0.25:t=fill[bg1]`,
    `[1:v]format=yuva420p[bar]`,
    `[bg1][bar]overlay=x='-w+w*t/${dur}':y=96:eval=frame:shortest=1[bg2]`,
    // `ass` rather than `subtitles`: only it can force complex shaping, which Hindi/Gujarati vowel signs need.
    `[bg2]ass=filename=${assRel}:fontsdir=${fontsRel}:shaping=complex,format=yuv420p[v]`,
    audioFilter,
  ].join(';');

  const args = [
    ...inputs,
    '-filter_complex', filterComplex,
    '-map', '[v]',
    '-map', '[a]',
    '-t', dur,
    '-r', String(FPS),
    '-c:v', 'libx264',
    '-preset', process.env.X264_PRESET || 'medium',
    '-crf', '20',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '44100',
    '-movflags', '+faststart',
    outFile,
  ];

  log.info(STAGE, `Rendering ${W}x${H} @${FPS}fps, ${dur}s ...`);
  const started = Date.now();
  await ffmpeg(args, { cwd: ROOT, timeoutMs: 15 * 60 * 1000 });
  const size = fs.statSync(outFile).size / (1024 * 1024);
  log.info(STAGE, `Render finished in ${((Date.now() - started) / 1000).toFixed(1)}s -> ${path.relative(ROOT, outFile)} (${size.toFixed(1)} MB)`);
  return { file: outFile, duration };
}
