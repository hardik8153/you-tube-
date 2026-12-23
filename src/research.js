// Fetches a fresh daily topic from free RSS feeds (Google Trends RSS + niche feeds),
// skipping anything already stored in history.json.
import fs from 'node:fs';
import { XMLParser } from 'fast-xml-parser';
import { getConfig, HISTORY_FILE, log, withRetry, pickRandom } from './utils.js';

const STAGE = 'research';
const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, trimValues: true });

/** Default feeds per niche keyword. Override with RSS_FEEDS in .env (comma separated). */
function defaultFeeds(niche, geo) {
  const n = niche.toLowerCase();
  const feeds = [`https://trends.google.com/trending/rss?geo=${geo}`];
  if (/tech|gadget|ai|software|code|programming/.test(n)) {
    feeds.push('https://hnrss.org/frontpage', 'https://www.theverge.com/rss/index.xml', 'https://feeds.arstechnica.com/arstechnica/index');
  } else if (/fact|science|space|nature|history|knowledge/.test(n)) {
    feeds.push(
      'https://www.sciencedaily.com/rss/top.xml',
      'https://www.nasa.gov/feed/',
      'https://www.livescience.com/feeds.xml',
    );
  } else if (/motiv|inspir|success|mindset|self/.test(n)) {
    feeds.push('https://www.psychologytoday.com/us/rss.xml', 'https://zenhabits.net/feed/');
  } else {
    feeds.push('https://www.sciencedaily.com/rss/top.xml', 'https://hnrss.org/frontpage');
  }
  return feeds;
}

/* ---------------------------- history ------------------------------ */
export function loadHistory() {
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHistoryEntry(entry) {
  const history = loadHistory();
  history.push({ ...entry, date: new Date().toISOString() });
  // Write atomically so a crash never leaves a corrupted file.
  const tmp = `${HISTORY_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(history, null, 2));
  fs.renameSync(tmp, HISTORY_FILE);
}

const normalize = (s) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function tokenSet(s) {
  return new Set(normalize(s).split(' ').filter((w) => w.length > 2));
}

/** True when a candidate topic is (nearly) identical to anything used before. */
export function isDuplicate(topic, history) {
  const norm = normalize(topic);
  if (!norm) return true;
  const a = tokenSet(topic);
  for (const h of history) {
    const prev = h.topic || h.title || '';
    const pn = normalize(prev);
    if (pn === norm) return true;
    const b = tokenSet(prev);
    if (!a.size || !b.size) continue;
    let inter = 0;
    for (const t of a) if (b.has(t)) inter++;
    const jaccard = inter / (a.size + b.size - inter);
    if (jaccard >= 0.5) return true;
  }
  return false;
}

/* ------------------------------ feeds ------------------------------ */
const asArray = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const text = (v) => (typeof v === 'object' && v !== null ? v['#text'] ?? '' : String(v ?? ''));
const stripHtml = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

async function fetchFeed(url) {
  return withRetry(
    async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15_000);
      try {
        const res = await fetch(url, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; yt-shorts-automation/1.0)', Accept: 'application/rss+xml, application/xml, text/xml, */*' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const xml = await res.text();
        const doc = parser.parse(xml);
        const items = asArray(doc?.rss?.channel?.item);
        const entries = asArray(doc?.feed?.entry); // Atom
        const out = [];
        for (const it of items) {
          const title = stripHtml(text(it.title));
          const context = stripHtml(text(it.description || it.news_item?.news_item_title || '')).slice(0, 400);
          if (title) out.push({ title, context });
        }
        for (const it of entries) {
          const title = stripHtml(text(it.title));
          const context = stripHtml(text(it.summary || it.content || '')).slice(0, 400);
          if (title) out.push({ title, context });
        }
        if (!out.length) throw new Error('feed contained no items');
        return out;
      } finally {
        clearTimeout(timer);
      }
    },
    { stage: STAGE, label: `fetch ${url}`, retries: 2, baseDelayMs: 1500 },
  );
}

/**
 * @returns {Promise<{topic: string|null, context: string, source: string}>}
 * topic === null means "no usable feed item": script.js will let Gemini invent a fresh topic.
 */
export async function getDailyTopic() {
  const cfg = getConfig();
  const history = loadHistory();
  const feeds = cfg.rssFeeds.length ? cfg.rssFeeds : defaultFeeds(cfg.niche, cfg.lang.trendsGeo);
  log.info(STAGE, `Checking ${feeds.length} feed(s); ${history.length} topic(s) already used.`);

  const candidates = [];
  for (const url of feeds) {
    try {
      const items = await fetchFeed(url);
      log.info(STAGE, `  ✓ ${url} -> ${items.length} items`);
      for (const it of items) candidates.push({ ...it, source: url });
    } catch (err) {
      log.warn(STAGE, `  ✗ ${url} -> ${err.message}`);
    }
  }

  const fresh = candidates.filter((c) => c.title.length >= 8 && !isDuplicate(c.title, history));
  if (fresh.length) {
    // Prefer the top of each feed, but add randomness so we don't always pick the same feed.
    const pool = fresh.slice(0, Math.min(fresh.length, 25));
    const pick = pickRandom(pool);
    log.info(STAGE, `Selected topic: "${pick.title}"`);
    return { topic: pick.title, context: pick.context, source: pick.source };
  }

  log.warn(STAGE, 'No fresh feed item available; Gemini will choose an original topic.');
  return { topic: null, context: '', source: 'gemini-free-choice' };
}
