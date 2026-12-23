// Orchestrates the full daily pipeline:
//   research -> script (Gemini) -> TTS -> video (FFmpeg) -> upload (YouTube) -> history + cleanup
// Usage:
//   npm start                 full run, uploads 1 video (or VIDEO_COUNT from .env)
//   npm start -- --count=3    generate 3 videos in one run
//   npm run test-render       dry run: everything except the upload (keeps the MP4 in temp/)
import fs from 'node:fs';
import path from 'node:path';
import { LANGUAGES, TEMP_DIR, ensureDir, getConfig, log, probeDuration, sleep } from './utils.js';
import { getDailyTopic, saveHistoryEntry, loadHistory } from './research.js';
import { generateScript, sampleScript } from './script.js';
import { synthesizeVoiceover } from './tts.js';
import { renderVideo } from './video.js';
import { uploadShort } from './upload.js';

const STAGE = 'pipeline';
const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run') || process.env.DRY_RUN === '1';
const FORCE_SAMPLE = args.has('--sample');

// Parse --count=N or --videos=N from command line
const COUNT_ARG = [...args].find(a => a.startsWith('--count=') || a.startsWith('--videos='));
const VIDEO_COUNT = COUNT_ARG ? parseInt(COUNT_ARG.split('=')[1], 10) : 1;

async function stage(name, fn) {
  const t0 = Date.now();
  log.info(STAGE, `▶ ${name}...`);
  try {
    const result = await fn();
    log.info(STAGE, `✔ ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return result;
  } catch (err) {
    err.stageName = name;
    throw err;
  }
}

/** Remove leftovers of crashed/old runs (older than 2 days) so temp/ never grows. */
function pruneOldRuns() {
  if (!fs.existsSync(TEMP_DIR)) return;
  const cutoff = Date.now() - 2 * 24 * 3600 * 1000;
  for (const name of fs.readdirSync(TEMP_DIR)) {
    if (!name.startsWith('run-')) continue;
    const p = path.join(TEMP_DIR, name);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Run a single video pipeline with retry */
async function runSingleVideo(videoIndex, totalVideos, cfg, runDir) {
  const videoStart = Date.now();
  const videoLabel = totalVideos > 1 ? `Video ${videoIndex}/${totalVideos}` : 'Video';
  const maxRetries = Math.max(cfg.maxRetries, 2); // At least 2 retries for multi-video
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      log.info(STAGE, `=== ${videoLabel} ${attempt > 1 ? `(retry ${attempt}/${maxRetries})` : ''} ===`);

      // 1. Topic - get fresh topic each time (history deduplication ensures uniqueness)
      const research = await stage(`${videoLabel} - Research topic`, getDailyTopic);
      if (!research.topic) {
        log.warn(STAGE, `${videoLabel}: No fresh topic found, Gemini will invent one.`);
      }

      // 2. Script
      let script;
      let voice = cfg.ttsVoice;
      let font = cfg.captionFont;
      let langCode = cfg.lang.code;
      if (FORCE_SAMPLE || (DRY_RUN && !cfg.geminiApiKey)) {
        log.warn(STAGE, `${videoLabel}: Using built-in English sample script.`);
        script = sampleScript();
        voice = LANGUAGES.english.voice;
        font = LANGUAGES.english.font;
        langCode = 'en';
      } else {
        script = await stage(`${videoLabel} - Generate script (Gemini)`, () => generateScript(research));
      }
      
      const videoRunDir = ensureDir(path.join(runDir, `video-${videoIndex}`));
      fs.writeFileSync(path.join(videoRunDir, 'script.json'), JSON.stringify(script, null, 2), 'utf8');

      // 3. Voiceover
      const tts = await stage(`${videoLabel} - Text-to-speech`, () =>
        synthesizeVoiceover(script.voiceoverScript, { outDir: videoRunDir, voice, langCode }),
      );

      // 4. Video
      const videoFile = path.join(videoRunDir, 'short.mp4');
      await stage(`${videoLabel} - Render video (FFmpeg)`, () =>
        renderVideo({
          audioFile: tts.audioFile,
          audioDuration: tts.duration,
          captionLines: script.captionLines,
          title: script.title,
          topic: script.topic,
          outDir: videoRunDir,
          outFile: videoFile,
          font,
        }),
      );
      const finalDuration = await probeDuration(videoFile);
      if (finalDuration >= 60) throw new Error(`${videoLabel}: Rendered video is ${finalDuration.toFixed(1)}s; Shorts must be under 60s.`);
      log.info(STAGE, `${videoLabel}: Final video ${finalDuration.toFixed(1)}s, 1080x1920 -> ${videoFile}`);

      // 5. Upload
      if (DRY_RUN) {
        log.info(STAGE, `${videoLabel}: DRY RUN - skipping upload. File: ${videoFile}`);
      } else {
        const uploaded = await stage(`${videoLabel} - Upload to YouTube`, () =>
          uploadShort({ videoFile, title: script.title, description: script.description, tags: script.tags }),
        );
        saveHistoryEntry({ topic: script.topic, title: script.title, videoId: uploaded.id, url: uploaded.url });
        log.info(STAGE, `${videoLabel}: Uploaded ${uploaded.url} (${uploaded.privacyStatus})`);
      }

      log.info(STAGE, `${videoLabel} completed in ${((Date.now() - videoStart) / 1000).toFixed(1)}s`);
      return { topic: script.topic, title: script.title, videoFile };
      
    } catch (err) {
      if (attempt === maxRetries) throw err;
      const waitMs = 10000 * attempt; // 10s, 20s, 30s...
      log.warn(STAGE, `${videoLabel} failed (attempt ${attempt}/${maxRetries}): ${err.message}. Retrying in ${waitMs/1000}s...`);
      await sleep(waitMs);
    }
  }
}

async function main() {
  const cfg = getConfig();
  const started = Date.now();
  
  // Allow VIDEO_COUNT from .env, overridden by --count flag
  const envCount = parseInt(process.env.VIDEO_COUNT || '1', 10);
  const totalVideos = Math.max(1, Math.min(VIDEO_COUNT || envCount, 10)); // Cap at 10 for safety
  
  log.info(STAGE, `Mode: ${DRY_RUN ? 'DRY RUN (no upload)' : 'FULL RUN'} | Videos: ${totalVideos} | niche="${cfg.niche}" | language=${cfg.lang.label} | privacy=${cfg.privacyStatus}`);

  ensureDir(TEMP_DIR);
  pruneOldRuns();
  const runDir = ensureDir(path.join(TEMP_DIR, `run-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  let allSuccess = true;
  const results = [];

  try {
    for (let i = 1; i <= totalVideos; i++) {
      try {
        const result = await runSingleVideo(i, totalVideos, cfg, runDir);
        results.push(result);
        
        // Longer delay between videos to avoid rate limits (Gemini, TTS, YouTube API)
        if (i < totalVideos) {
          const delayMs = 15000; // 15 seconds
          log.info(STAGE, `Waiting ${delayMs/1000}s before next video...`);
          await sleep(delayMs);
        }
      } catch (err) {
        log.error(STAGE, `Video ${i}/${totalVideos} failed after retries: ${err.message}`);
        allSuccess = false;
        if (process.env.DEBUG) console.error(err.stack);
        // Continue with next video instead of stopping entirely
        
        // Extra delay after a failure to let APIs recover
        if (i < totalVideos) {
          log.info(STAGE, `Extra 10s cooldown after failure...`);
          await sleep(10000);
        }
      }
    }
    
    if (results.length > 0) {
      log.info(STAGE, `=== SUMMARY: ${results.length}/${totalVideos} videos completed ===`);
      results.forEach((r, i) => log.info(STAGE, `  ${i+1}. ${r.title} (${r.topic})`));
    }
    
    if (!allSuccess && results.length === 0) {
      throw new Error('All videos failed');
    }
  } catch (err) {
    log.error(STAGE, `Pipeline failed: ${err.message}`);
    if (process.env.DEBUG) console.error(err.stack);
    process.exitCode = 1;
  } finally {
    // Clean temp artifacts after a real run. Keep them for dry runs, failures (for debugging) or KEEP_TEMP=1.
    if (allSuccess && !DRY_RUN && !cfg.keepTemp) {
      try {
        fs.rmSync(runDir, { recursive: true, force: true });
        log.info(STAGE, 'Temp files cleaned up.');
      } catch (e) {
        log.warn(STAGE, `Could not clean temp dir: ${e.message}`);
      }
    } else {
      log.info(STAGE, `Temp files kept at ${runDir}`);
    }
    log.info(STAGE, `Total time: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}

process.on('unhandledRejection', (e) => {
  log.error(STAGE, `Unhandled rejection: ${e?.message || e}`);
  process.exit(1);
});

main();
