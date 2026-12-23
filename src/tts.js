// Text-to-speech with free methods:
//   1) Microsoft Edge neural voices via `msedge-tts` (free, no API key, many languages incl. Hindi & Gujarati)
//   2) Fallback: local OS TTS (Windows System.Speech, macOS `say`, Linux `espeak-ng`/`espeak`)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { getConfig, log, withRetry, run, ffmpeg, probeDuration, ensureDir } from './utils.js';

const STAGE = 'tts';
const MAX_AUDIO_SECONDS = 57; // keep the final Short safely below 60s

/* ------------------------------ Edge TTS ------------------------------ */
async function edgeTts(text, voice, rate, outDir) {
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioFilePath } = await tts.toFile(outDir, text, { rate });
    if (!fs.existsSync(audioFilePath) || fs.statSync(audioFilePath).size < 2000) {
      throw new Error('Edge TTS returned an empty audio file');
    }
    return audioFilePath;
  } finally {
    try {
      tts.close();
    } catch {
      /* ignore */
    }
  }
}

/** Split narration into sentence-based chunks. Short requests are far more reliable on the free Edge endpoint. */
export function splitForTts(text, maxChars = 220) {
  const sentences = text.match(/[^.!?।॥…]+[.!?।॥…]*\s*/gu) || [text];
  const chunks = [];
  let cur = '';
  for (const sentence of sentences) {
    if (cur && (cur + sentence).length > maxChars) {
      chunks.push(cur.trim());
      cur = '';
    }
    cur += sentence;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

/** Synthesize each chunk with its own retries, then join them into a single MP3. */
async function edgeTtsChunked(text, voice, rate, outDir, retries) {
  const chunks = splitForTts(text);
  log.info(STAGE, `Edge TTS: ${chunks.length} chunk(s).`);
  const files = [];
  for (let i = 0; i < chunks.length; i++) {
    const dir = ensureDir(path.join(outDir, `chunk-${i}`));
    const file = await withRetry(() => edgeTts(chunks[i], voice, rate, dir), {
      stage: STAGE,
      label: `Edge TTS chunk ${i + 1}/${chunks.length}`,
      retries,
      baseDelayMs: 2500,
    });
    files.push(file);
  }
  if (files.length === 1) return files[0];
  const joined = path.join(outDir, 'voiceover_edge.mp3');
  const inputs = files.flatMap((f) => ['-i', f]);
  const graph = files.map((_, i) => `[${i}:a]`).join('') + `concat=n=${files.length}:v=0:a=1[a]`;
  await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[a]', '-c:a', 'libmp3lame', '-b:a', '128k', joined]);
  return joined;
}

/* ------------------------------ OS fallback ------------------------------ */
async function commandExists(bin) {
  try {
    await run(process.platform === 'win32' ? 'where' : 'which', [bin]);
    return true;
  } catch {
    return false;
  }
}

/** Text is always handed over through a UTF-8 file so no quoting/escaping issue can occur. */
async function osTts(text, langCode, outDir) {
  const txtFile = path.join(outDir, 'voiceover.txt');
  fs.writeFileSync(txtFile, text, 'utf8');
  const raw = path.join(outDir, 'voiceover_os');

  if (process.platform === 'win32') {
    const wav = `${raw}.wav`;
    const ps = [
      'Add-Type -AssemblyName System.Speech;',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
      '$s.Rate = 0;',
      `$s.SetOutputToWaveFile('${wav.replace(/'/g, "''")}');`,
      `$t = Get-Content -Raw -Encoding UTF8 -LiteralPath '${txtFile.replace(/'/g, "''")}';`,
      '$s.Speak($t); $s.Dispose();',
    ].join(' ');
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    return wav;
  }
  if (process.platform === 'darwin') {
    const aiff = `${raw}.aiff`;
    await run('say', ['-f', txtFile, '-o', aiff]);
    return aiff;
  }
  // Linux
  const wav = `${raw}.wav`;
  const bin = (await commandExists('espeak-ng')) ? 'espeak-ng' : (await commandExists('espeak')) ? 'espeak' : null;
  if (!bin) throw new Error('No local TTS engine found (install espeak-ng: sudo apt install espeak-ng)');
  await run(bin, ['-v', langCode, '-s', '150', '-f', txtFile, '-w', wav]);
  return wav;
}

/* ------------------------------ post-processing ------------------------------ */
/** Normalise to 44.1kHz mono-ish MP3 and speed up slightly if the narration is too long for a Short. */
async function finalizeAudio(inputFile, outFile) {
  const duration = await probeDuration(inputFile);
  const filters = ['aresample=44100', 'loudnorm=I=-16:TP=-1.5:LRA=11'];
  if (duration > MAX_AUDIO_SECONDS) {
    const tempo = Math.min(duration / MAX_AUDIO_SECONDS, 1.5);
    log.warn(STAGE, `Narration is ${duration.toFixed(1)}s (> ${MAX_AUDIO_SECONDS}s). Speeding up x${tempo.toFixed(2)} to fit.`);
    filters.unshift(`atempo=${tempo.toFixed(3)}`);
  }
  await ffmpeg(['-i', inputFile, '-vn', '-af', filters.join(','), '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', outFile]);
  const finalDuration = await probeDuration(outFile);
  if (finalDuration > 59) throw new Error(`Narration is still ${finalDuration.toFixed(1)}s; script is too long for a Short.`);
  return finalDuration;
}

/**
 * @param {string} voiceoverScript
 * @param {{outDir: string, voice?: string, langCode?: string}} opts
 * @returns {Promise<{audioFile: string, duration: number, engine: string}>}
 */
export async function synthesizeVoiceover(voiceoverScript, { outDir, voice, langCode }) {
  const cfg = getConfig();
  const useVoice = voice || cfg.ttsVoice;
  const code = langCode || cfg.lang.code;
  const finalFile = path.join(outDir, 'voiceover.mp3');
  let rawFile;
  let engine = 'edge-tts';

  try {
    log.info(STAGE, `Synthesizing with Edge neural voice "${useVoice}" (${voiceoverScript.length} chars)...`);
    // More retries for multi-video runs where TTS might be flaky
    rawFile = await edgeTtsChunked(voiceoverScript, useVoice, cfg.ttsRate, outDir, Math.max(cfg.maxRetries, 8));
  } catch (err) {
    const reason = err.message.split('\n')[0];
    // For non-English, allow OS fallback by default (set TTS_FALLBACK=0 to disable)
    // OS voices on Windows/macOS can speak Hindi/Gujarati with varying quality
    const allowFallback = process.env.TTS_FALLBACK !== '0';
    if (code !== 'en' && !allowFallback) {
      throw new Error(
        `Edge TTS failed (${reason}) and TTS fallback is disabled. ` +
          'Set TTS_FALLBACK=1 in .env to use local OS voice as backup (quality varies).',
      );
    }
    log.warn(STAGE, `Edge TTS failed (${reason}). Falling back to local OS TTS (${os.platform()}).`);
    engine = `os-${process.platform}`;
    rawFile = await osTts(voiceoverScript, code, outDir);
  }

  const duration = await finalizeAudio(rawFile, finalFile);
  log.info(STAGE, `Voiceover ready: ${duration.toFixed(1)}s via ${engine} -> ${path.relative(process.cwd(), finalFile)}`);
  return { audioFile: finalFile, duration, engine };
}