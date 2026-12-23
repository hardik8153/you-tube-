# YouTube Shorts Automation (100 % free tools)

Generates and uploads **vertical YouTube Shorts (1080×1920, 30 fps, < 60 s)** — **1 to 10 videos per run**:

```
RSS / Google Trends  →  Gemini (script JSON)  →  Edge neural TTS  →  FFmpeg render  →  YouTube Data API v3
   research.js            script.js                 tts.js             video.js            upload.js
```

| Stage | Free tool used |
|-------|----------------|
| Topic | Google Trends RSS + niche RSS feeds (no key), duplicates skipped via `history.json` |
| Script | Gemini API free tier (`@google/genai`), strict JSON schema, 85–125-word validation with automatic retry |
| Voice | Microsoft Edge neural voices via `msedge-tts` (no key; English, Hindi, Gujarati, 100+ more). Fallback: Windows `System.Speech` / macOS `say` / Linux `espeak-ng` |
| Video | FFmpeg: animated gradient (or your images) + timed captions + progress bar + voice (+ optional music) |
| Upload | YouTube Data API v3 with an OAuth2 refresh token |

**Multi-video support**: Run `--count=3` to generate 3 unique videos in one execution (each gets a fresh topic from feeds, deduplicated via `history.json`).

> `src/utils.js` (config, logging, retry, FFmpeg helpers) is the one file added to the requested structure so these helpers are shared instead of duplicated.

---

## 1. Prerequisites

### Node.js 18+ (20 or 22 recommended)
Download from <https://nodejs.org> or use your package manager. Check with `node -v`.

### FFmpeg (with `libx264`, `libass`; version 4.4+ for the animated gradient)
| OS | Command |
|----|---------|
| Windows | `winget install Gyan.FFmpeg` (restart the terminal afterwards) |
| macOS | `brew install ffmpeg` |
| Ubuntu / Debian | `sudo apt update && sudo apt install ffmpeg` |

Verify: `ffmpeg -version` and `ffprobe -version`. If they are not on your `PATH`, set `FFMPEG_PATH` and `FFPROBE_PATH` in `.env`.

### Install the project
```bash
cd yt-shorts-automation
npm install
cp .env.example .env        # Windows: copy .env.example .env
```

### Fonts for Hindi / Gujarati (only if `LANGUAGE` is not English)
Download the free fonts from Google Fonts and drop the `.ttf` files into `assets/fonts/`:
- Hindi: **Noto Sans Devanagari**
- Gujarati: **Noto Sans Gujarati**

Captions are rendered by libass with HarfBuzz shaping, so conjunct letters display correctly. The font name used is set by `LANGUAGE` (or `CAPTION_FONT`).

---

## 2. Get a free Gemini API key
1. Open <https://aistudio.google.com/apikey> and sign in with a Google account.
2. Click **Create API key** (create it in a new or existing project).
3. Paste it into `.env` as `GEMINI_API_KEY=...`.

The free tier has per-minute and per-day request limits, which one video per day stays far below. If Google retires the default model, set another available model in `GEMINI_MODEL` (see <https://ai.google.dev/gemini-api/docs/models>).

---

## 3. Enable YouTube Data API v3 in Google Cloud Console
1. Go to <https://console.cloud.google.com> and **create a project** (top bar → project picker → *New project*), e.g. `yt-shorts-bot`.
2. Menu → **APIs & Services → Library** → search **YouTube Data API v3** → **Enable**.

## 4. Configure OAuth2 credentials
1. **APIs & Services → OAuth consent screen** (may be called *Google Auth Platform*):
   - User type: **External**. App name: anything. Add your e-mail as support/developer contact.
   - Scopes: add `https://www.googleapis.com/auth/youtube.upload`.
   - **Test users:** add the Google account that owns your YouTube channel.
   - ⚠️ **Publishing status: click “Publish app” (set to *In production*).** While an app is in *Testing*, Google **expires refresh tokens after 7 days**, and your daily job would stop working. For personal use you do not need Google verification; you will just see an “unverified app” warning once during login (*Advanced → Go to … (unsafe)*).
2. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Application type: **Desktop app**. Name: anything.
   - Copy the **Client ID** and **Client secret** into `.env` (`CLIENT_ID`, `CLIENT_SECRET`).
3. Get the refresh token (one time):
   ```bash
   npm run auth
   ```
   A browser window opens → choose your channel's Google account → allow access. The terminal prints
   `REFRESH_TOKEN=...` → paste that line into `.env`.
   (If the browser does not open, copy the URL printed in the terminal. Choose the *brand account / channel* you want to upload to if asked.)

### Important YouTube policy notes
- **Unverified API projects upload as private.** Since July 2020, videos uploaded through the API by a project that has not passed YouTube's API compliance audit are locked to **private**, regardless of `PRIVACY_STATUS`. Options: (a) keep `PRIVACY_STATUS=private` and publish manually from YouTube Studio after a glance, which is also a good quality-control habit, or (b) apply for the audit at <https://support.google.com/youtube/contact/yt_api_form>.
- **Quota:** the free quota is 10,000 units/day; one upload costs ~1,600 units, so one Short/day is safe (up to ~6 uploads/day).
- Shorts must be vertical/square and ≤ 60 s (≤ 3 min on newer accounts). This pipeline always produces < 60 s. `#Shorts` is added automatically to the title and description.
- Content is AI-generated: review YouTube's policies on altered/synthetic content and disclose where required.

---

## 5. Configure `.env`
Open `.env` and set at least:

```ini
NICHE=Amazing Facts          # e.g. Daily Tech Tips / Motivation
LANGUAGE=English             # English | Hindi | Gujarati
GEMINI_API_KEY=...
CLIENT_ID=...
CLIENT_SECRET=...
REFRESH_TOKEN=...
PRIVACY_STATUS=private       # private | unlisted | public
```
Every variable is documented in `.env.example`.

---

## 6. Test locally (no upload)
```bash
npm run test-render
```
This runs the whole pipeline except the upload and leaves the MP4 at `temp/run-<timestamp>/short.mp4` (the path is printed). It does not touch `history.json`.
If `GEMINI_API_KEY` is empty, a built-in English sample script is used so you can test FFmpeg and TTS alone.

## 7. Real run

### Single video (default)
```bash
npm start
```

### Multiple videos per run
```bash
# Generate 3 videos in one run
npm run start:3

# Or specify custom count
node src/index.js --count=5

# Dry run with 3 videos (no upload)
npm run test-render:3
```

### Configure default count in `.env`
```ini
VIDEO_COUNT=3   # Default videos per run (1-10)
```

On success each Short is uploaded, topics stored in `history.json`, and `temp/` cleaned. Failed videos don't stop the rest — others continue. `DEBUG=1 npm start` prints stack traces.

### Customising
- **Backgrounds:** drop `.jpg/.png` files into `assets/backgrounds/` (a random one is used with a slow zoom). Empty = animated gradient.
- **Music:** drop `.mp3/.wav` into `assets/music/` (mixed at low volume; use royalty-free tracks only, e.g. YouTube Audio Library).
- **Feeds:** set `RSS_FEEDS=https://feed1,https://feed2` to use your own topic sources.
- **Voice:** set `TTS_VOICE` (any Microsoft Edge neural voice name) (e.g. `hi-IN-SwaraNeural`, `gu-IN-DhwaniNeural`, `en-US-AriaNeural`).
- **Multi-video:** `VIDEO_COUNT=3` in `.env` or `--count=3` flag

### Reliability Settings (in `.env`)
```ini
# Auto-retry failed videos (Gemini 503, TTS glitches, etc.)
MAX_RETRIES=3

# Allow local OS TTS fallback when Edge TTS fails (for Hindi/Gujarati)
# 1 = enabled (default), 0 = disabled
# OS voices: Windows (SAPI), macOS (say), Linux (espeak-ng). Quality varies.
TTS_FALLBACK=1

# Default videos per run (1-10). Override with --count=N
VIDEO_COUNT=3
```

### Reliability Improplemented (v2.1+)
- **Per-video retry**: Each video retries up to `MAX_RETRIES` times on failure (10s/20s/30s backoff)
- **Longer inter-video delay**: 15s between videos (was 5s) to avoid rate limits
- **Gemini 503 handling**: Now treated as retryable with exponential backoff
- **TTS fallback for Hindi/Gujarati**: `TTS_FALLBACK=1` enables OS voice when Edge TTS fails
- **Failure isolation**: One video failing doesn't stop the others

---

## 8. Schedule it daily

### For 3 videos/day — run once daily with `--count=3`

#### Windows – Task Scheduler
```bat
schtasks /Create /TN "YT Shorts Daily (3x)" /SC DAILY /ST 09:00 /F ^
  /TR "cmd /c cd /d C:\path\to\yt-shorts-automation && node src\index.js --count=3 >> run.log 2>&1"
```
Or set `VIDEO_COUNT=3` in `.env` and use the simpler command:
```bat
schtasks /Create /TN "YT Shorts Daily" /SC DAILY /ST 09:00 /F ^
  /TR "cmd /c cd /d C:\path\to\yt-shorts-automation && node src\index.js >> run.log 2>&1"
```

#### Linux / macOS – cron
```cron
# Runs at 9 AM daily, generates 3 videos
0 9 * * * cd /home/you/yt-shorts-automation && /usr/bin/node src/index.js --count=3 >> /home/you/yt-shorts-automation/run.log 2>&1
```

### Alternative: Run 3x per day at different times
If you prefer spreading uploads (e.g., 9 AM, 2 PM, 9 PM):
```cron
0 9 * * * cd /home/you/yt-shorts-automation && /usr/bin/node src/index.js >> run.log 2>&1
0 14 * * * cd /home/you/yt-shorts-automation && /usr/bin/node src/index.js >> run.log 2>&1
0 21 * * * cd /home/you/yt-shorts-automation && /usr/bin/node src/index.js >> run.log 2>&1
```
> Each run gets fresh topics (deduplicated via `history.json`). YouTube quota: ~1,600 units/upload → 3 uploads = ~4,800 units (well under 10,000 daily limit).

> Tip: a free alternative to a home PC is a scheduled GitHub Actions workflow or any always-on Linux VM; install FFmpeg and run `npm start` with your `.env` values as secrets.

---

## Troubleshooting
| Symptom | Fix |
|---------|-----|
| `Binary not found: "ffmpeg"` | Install FFmpeg, reopen the terminal, or set `FFMPEG_PATH`. |
| Captions show boxes (▯) for Hindi/Gujarati | Put the Noto font `.ttf` into `assets/fonts/` and keep `CAPTION_FONT` empty (or set it to the exact family name). |
| `Edge TTS unavailable … Falling back` | The Edge endpoint is unofficial and may be rate-limited or blocked on your network. The OS fallback is used (English voice quality only; on Linux install `espeak-ng`). Re-run later or change `TTS_VOICE`. |
| `invalid_grant` on upload | Token expired/revoked. Make sure the consent screen is *In production*, then re-run `npm run auth`. |
| `quotaExceeded` / `uploadLimitExceeded` | Wait until the quota resets (midnight Pacific Time) or use fewer uploads per day. |
| Upload stays private | See the *unverified API project* note in section 4. |
| Gemini returns 429 | Free-tier rate limit; the pipeline retries with backoff. Try another `GEMINI_MODEL` if it persists. |
| Gradient background is static | Your FFmpeg is older than 4.4: upgrade it, or add images in `assets/backgrounds/`. |

## 9. Analytics Dashboard (NEW!)

A real-time web dashboard to analyze your Shorts performance, discover viral content patterns, **and generate new videos directly from the browser**.

### Start the Dashboard
```bash
# Option 1: npm script
npm run dashboard

# Option 2: Direct (Windows)
start-dashboard.bat

# Option 3: Direct (PowerShell)
.\start-dashboard.ps1
```

Then open **http://localhost:3000** (or your `DASHBOARD_PORT`) in your browser.

### Dashboard Features

| Tab | Description |
|-----|-------------|
| **Overview** | Key metrics, views/engagement charts, top videos, best posting days |
| **Viral Analysis** | Viral score ranking, top tags/keywords, tag performance charts |
| **Trending Topics** | Real-time trending topics from Google Trends, Reddit, news sites - scored for your niche |
| **All Videos** | Complete sortable table with views, engagement, viral score, tags |
| **A/B Insights** | Hook type analysis, video length vs retention, best posting times, caption style impact |
| **Create Videos** | **Generate new Shorts directly from dashboard** — select count, toggle upload, watch real-time logs |

### Create Videos Tab (NEW!)

The **Create Videos** tab lets you generate Shorts without touching the terminal:

1. **Select video count** (1-5)
2. **Toggle "Upload to YouTube"** — unchecked = dry run (saves MP4 locally), checked = uploads to channel
3. **Click "Generate Videos"** — job starts immediately
4. **Watch live progress** — progress bar, real-time logs, status updates
5. **Auto-refresh** — dashboard updates with new video data when job completes

#### Features:
- **Auto-retry** on failure (Gemini 503, TTS glitches, etc.)
- **Real-time logs** via WebSocket — see every pipeline step
- **Job history** — view past runs with status, progress, timestamps
- **Non-blocking** — queue multiple jobs, they process sequentially

### Key Metrics Explained

- **Viral Score** = Views ÷ Days Since Publish (higher = more viral velocity)
- **Engagement Rate** = (Likes + Comments) ÷ Views × 100%
- **Top Tags/Keywords** = Tags and title words that correlate with highest average views
- **Trending Score** = Relevance to your niche + source authority + recency

### Real-time Updates
The dashboard connects via WebSocket and auto-refreshes when you run a new pipeline or click "Refresh". It also polls every 5 minutes.

### API Endpoints (for custom integrations)
- `GET /api/health` - Server status
- `GET /api/videos` - All videos with YouTube metrics
- `GET /api/videos/:id/analytics` - Detailed analytics (retention, traffic sources, demographics)
- `GET /api/analysis/viral` - Aggregated viral pattern analysis
- `GET /api/trending` - Trending topics for content ideation
- `POST /api/refresh` - Trigger fresh data fetch
- `POST /api/generate` - Start video generation job `{count, upload}`
- `GET /api/generate` - List recent jobs
- `GET /api/generate/:jobId` - Get job status & logs

### WebSocket Events
- `data-updated` - Dashboard data refreshed
- `job-created` - New job queued
- `job-status` - Job progress/status update
- `job-log` - Real-time log line

---

## Project layout
```
src/index.js              orchestration, error handling, temp cleanup
src/research.js           RSS / Google Trends topic + history.json de-duplication
src/script.js             Gemini structured JSON, validation (85–125 words), caption splitting
src/tts.js                Edge neural TTS + OS fallback, loudness-normalised MP3
src/video.js              FFmpeg render (libx264 / yuv420p / aac, 1080x1920, 30fps) with ASS captions
src/upload.js             YouTube Data API v3 upload (#Shorts), retry, clear errors
src/utils.js              shared config, logging, retry, FFmpeg helpers
src/dashboard/server.js   Analytics dashboard backend (Express + Socket.IO)
src/public/index.html     Dashboard frontend (Chart.js, Tailwind, real-time)
scripts/get-token.js      one-time OAuth2 refresh-token helper
```
