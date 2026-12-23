// Generates the structured Short content with Gemini (free tier) and enforces strict JSON.
import { GoogleGenAI, Type } from '@google/genai';
import { getConfig, countWords, log, withRetry } from './utils.js';
import { loadHistory } from './research.js';

const STAGE = 'script';

export const MIN_WORDS = 85;
export const MAX_WORDS = 125;
const MAX_CAPTION_WORDS = 7;

const responseSchema = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: 'Catchy title, max 70 characters, no hashtags.' },
    description: { type: Type.STRING, description: '2-3 sentence description for YouTube, no hashtags.' },
    tags: { type: Type.ARRAY, items: { type: Type.STRING }, description: '8-12 relevant tags without # symbol.' },
    voiceoverScript: { type: Type.STRING, description: 'Narration text, 90-120 words, plain text only.' },
    captionLines: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'The voiceoverScript split in order into short on-screen caption chunks (max 7 words each).',
    },
  },
  required: ['title', 'description', 'tags', 'voiceoverScript', 'captionLines'],
  propertyOrdering: ['title', 'description', 'tags', 'voiceoverScript', 'captionLines'],
};

function buildPrompt({ niche, language, topic, context, recentTitles, feedback }) {
  const topicBlock = topic
    ? `TOPIC (from today's trending/news feed): "${topic}"\n${context ? `Background snippet: "${context}"\n` : ''}Turn this into a fascinating, accurate, evergreen-friendly Short for the niche "${niche}". If the topic is a poor fit, use the closest interesting angle within the niche.`
    : `No topic was supplied. Choose ONE fresh, specific, surprising topic within the niche "${niche}".`;
  const avoid = recentTitles.length
    ? `\nDo NOT repeat or closely resemble these previously used topics:\n- ${recentTitles.join('\n- ')}\n`
    : '';
  return `You are a top YouTube Shorts scriptwriter for the niche "${niche}".
Write EVERYTHING (title, description, tags, voiceoverScript, captionLines) in ${language}.

${topicBlock}
${avoid}
Rules:
- voiceoverScript: between 90 and 120 words (about 35-45 seconds when spoken). Plain, conversational spoken language (like talking to a friend, short sentences of 6-12 words, no difficult words). No emojis, no hashtags, no markdown, no stage directions.
- STRUCTURE FOR MAXIMUM WATCH TIME (very important):
  1. HOOK (first sentence, max 12 words): a surprising claim, a number, or a question that creates curiosity. Never start with greetings or "Did you know" style openers.
  2. TEASE: in sentence 2 promise a payoff that is revealed LATER (a short line saying the biggest surprise comes later).
  3. BUILD: 3 quick, concrete facts, each one more surprising than the last. One idea per sentence. No filler.
  4. RE-HOOK in the middle: add one short line meaning "but the real secret is still coming" to stop people from swiping away.
  5. PAYOFF: deliver the biggest surprise in the last third.
  6. LOOP ENDING: the last sentence must NOT be "like/subscribe/follow" and must not sound like an ending. End with a line that flows back into the first sentence (so the Short replays smoothly), or with a cliffhanger question about the hook.
- SCRIPT LANGUAGE: write in the native script of ${language} (for example Devanagari for Hindi, Gujarati script for Gujarati). Do NOT write the language in Roman/English letters (no Hinglish transliteration); keep only unavoidable English acronyms or brand names.
- Only state facts you are confident are true. No made-up statistics. Never exaggerate or overclaim, especially for health, medicine, money or science news: use careful wording like "could", "may" or "early research suggests", and never promise cures or guaranteed results in the title or script.
- captionLines: split voiceoverScript IN ORDER into short chunks of at most ${MAX_CAPTION_WORDS} words each, so that joining them with spaces reproduces the voiceoverScript word-for-word.
- title: max 70 characters, creates a curiosity gap (hint at the surprise without giving it away), no hashtags.
- description: 2-3 sentences, no hashtags.
- tags: 8-12 short tags without the # symbol.
${feedback ? `\nIMPORTANT FIX FROM PREVIOUS ATTEMPT: ${feedback}\n` : ''}
Respond with a single JSON object only.`;
}

/* ----------------------- parsing & validation ----------------------- */
function parseJsonStrict(raw) {
  let s = String(raw ?? '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first === -1 || last === -1) throw new Error('Model response contained no JSON object');
  return JSON.parse(s.slice(first, last + 1));
}

const cleanText = (s) =>
  String(s)
    .replace(/[*_`#>]+/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Split text into caption chunks of <= maxWords words, preferring punctuation boundaries. */
export function splitIntoCaptionLines(text, maxWords = MAX_CAPTION_WORDS) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = [];
  for (const w of words) {
    cur.push(w);
    const endsSentence = /[.!?।॥…]$/.test(w);
    const endsClause = /[,;:—-]$/.test(w);
    if (cur.length >= maxWords || endsSentence || (endsClause && cur.length >= 4)) {
      lines.push(cur.join(' '));
      cur = [];
    }
  }
  if (cur.length) {
    if (cur.length <= 2 && lines.length) lines[lines.length - 1] += ' ' + cur.join(' ');
    else lines.push(cur.join(' '));
  }
  return lines;
}

export function validateAndNormalize(obj) {
  const problems = [];
  const out = {};

  out.title = cleanText(obj.title || '').replace(/#\w+/g, '').trim();
  if (!out.title) problems.push('title is missing');
  if (out.title.length > 90) out.title = out.title.slice(0, 87).trimEnd() + '...';

  out.description = cleanText(obj.description || '').replace(/#\w+/g, '').trim();
  if (!out.description) problems.push('description is missing');

  out.tags = Array.isArray(obj.tags)
    ? [...new Set(obj.tags.map((t) => cleanText(t).replace(/^#/, '').replace(/,/g, ' ')).filter((t) => t && t.length <= 30))].slice(0, 15)
    : [];
  if (out.tags.length < 3) problems.push('tags must contain at least 3 items');

  out.voiceoverScript = cleanText(obj.voiceoverScript || '').replace(/#\w+/g, '');
  const wc = countWords(out.voiceoverScript);
  if (wc < MIN_WORDS || wc > MAX_WORDS) {
    problems.push(`voiceoverScript has ${wc} words but MUST be between 90 and 120 words (currently ${wc < MIN_WORDS ? 'too short' : 'too long'})`);
  }

  // captionLines: trust the model only if they faithfully cover the script; otherwise rebuild locally.
  let lines = Array.isArray(obj.captionLines) ? obj.captionLines.map(cleanText).filter(Boolean) : [];
  const captionWords = lines.reduce((n, l) => n + countWords(l), 0);
  const tooLong = lines.some((l) => countWords(l) > MAX_CAPTION_WORDS + 3);
  if (!lines.length || tooLong || Math.abs(captionWords - wc) > Math.max(4, wc * 0.1)) {
    lines = splitIntoCaptionLines(out.voiceoverScript);
  }
  out.captionLines = lines;

  return { value: out, problems, wordCount: wc };
}

/* ----------------------------- generation ----------------------------- */
function isRetryableApiError(err) {
  const msg = String(err?.message || err);
  // Don't retry auth/config errors
  if (/API key|permission|PERMISSION_DENIED|INVALID_ARGUMENT|not found|NOT_FOUND/i.test(msg) && !/429|quota|RESOURCE_EXHAUSTED/i.test(msg)) {
    return false;
  }
  // DO retry 503 (overloaded), 429 (rate limit), network errors
  if (/503|UNAVAILABLE|429|quota|RESOURCE_EXHAUSTED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|aborted/i.test(msg)) {
    return true;
  }
  return true; // Retry most other errors by default
}

/**
 * @param {{topic: string|null, context?: string}} research
 * @returns {Promise<{title,description,tags,voiceoverScript,captionLines,topic}>}
 */
export async function generateScript(research) {
  const cfg = getConfig();
  if (!cfg.geminiApiKey) throw new Error('GEMINI_API_KEY is not set (see .env.example).');
  const ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
  const recentTitles = loadHistory()
    .slice(-30)
    .map((h) => h.topic || h.title)
    .filter(Boolean);

  let feedback = '';
  const attempts = Math.max(cfg.maxRetries, 3);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    log.info(STAGE, `Calling ${cfg.geminiModel} (attempt ${attempt}/${attempts})...`);
    const prompt = buildPrompt({
      niche: cfg.niche,
      language: cfg.lang.label,
      topic: research.topic,
      context: research.context,
      recentTitles,
      feedback,
    });

    let parsed;
    try {
      const response = await withRetry(
        () =>
          ai.models.generateContent({
            model: cfg.geminiModel,
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema,
              temperature: 0.9,
            },
          }),
        { stage: STAGE, label: 'Gemini request', retries: 3, baseDelayMs: 4000, shouldRetry: isRetryableApiError },
      );
      parsed = parseJsonStrict(response.text);
    } catch (err) {
      if (err instanceof SyntaxError || /no JSON object/.test(err.message)) {
        feedback = 'Your previous reply was not valid JSON. Return ONLY one valid JSON object matching the schema.';
        log.warn(STAGE, `Invalid JSON from model: ${err.message}`);
        continue;
      }
      throw err;
    }

    const { value, problems, wordCount } = validateAndNormalize(parsed);
    if (problems.length === 0) {
      log.info(STAGE, `OK: "${value.title}" | ${wordCount} words | ${value.captionLines.length} caption lines | ${value.tags.length} tags`);
      return { ...value, topic: research.topic || value.title };
    }
    feedback = problems.join('; ') + '.';
    log.warn(STAGE, `Validation failed: ${feedback}`);
  }
  throw new Error(`Gemini did not produce a valid script after ${attempts} attempts.`);
}

/** Built-in English sample used by `npm run test-render` when no GEMINI_API_KEY is configured. */
export function sampleScript() {
  const voiceoverScript =
    'Did you know that honey never spoils? Archaeologists have opened ancient Egyptian tombs and found jars of honey over three thousand years old, still perfectly edible. ' +
    'The secret is chemistry. Honey contains very little water, so bacteria cannot survive in it. It is also naturally acidic, and bees add an enzyme that slowly produces a tiny amount of hydrogen peroxide. ' +
    'Together, these three things create a food that can last for thousands of years. ' +
    'Here is another surprise. To make just one pound of honey, a hive of bees must fly the distance of several times around the Earth. ' +
    'Next time you stir honey into your tea, remember that you are tasting one of the most patient miracles in nature. Follow for more amazing facts every day!';
  const { value } = validateAndNormalize({
    title: 'Why Honey Never Spoils',
    description: 'A quick look at the chemistry that lets honey last for thousands of years.',
    tags: ['facts', 'honey', 'science', 'amazingfacts', 'didyouknow', 'learn', 'nature'],
    voiceoverScript,
    captionLines: [],
  });
  return { ...value, topic: 'Why honey never spoils', _sample: true };
}