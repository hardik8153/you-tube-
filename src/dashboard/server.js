// Dashboard Server - Express + Socket.IO for real-time updates
// Serves the analytics dashboard and provides API endpoints for YouTube data

import express from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { google } from 'googleapis';
import { getConfig, log, sleep, ROOT } from '../utils.js';
import { loadHistory } from '../research.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_PORT = process.env.DASHBOARD_PORT || 3000;
const STAGE = 'dashboard';
const TEMP_DIR = path.join(__dirname, '..', '..', 'temp');

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: '*' } });

// Optional password (HTTP Basic auth). Set DASHBOARD_PASSWORD whenever the dashboard is reachable
// by others: it can start uploads to your YouTube channel.
const PASSWORD = process.env.DASHBOARD_PASSWORD;
const authorized = (req) => {
  if (!PASSWORD) return true;
  const encoded = (req.headers.authorization || '').replace(/^Basic /, '');
  const decoded = Buffer.from(encoded, 'base64').toString();
  return decoded.slice(decoded.indexOf(':') + 1) === PASSWORD;
};
app.use((req, res, next) => {
  if (authorized(req)) return next();
  res.set('WWW-Authenticate', 'Basic realm="Dashboard"').status(401).send('Password required');
});
// Socket.IO requests bypass Express, so check them separately.
io.engine.opts.allowRequest = (req, done) => done(null, authorized(req));

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// Serve generated video files
app.use('/videos', express.static(TEMP_DIR, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.mp4')) {
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'video/mp4');
    }
  }
}));

// Job queue for video generation
const jobQueue = [];
let isProcessing = false;
const jobStatus = new Map(); // jobId -> { status, progress, logs, result, error }

// ============================================================
// YouTube Analytics API Client
// ============================================================
let youtubeAnalytics = null;
let youtubeData = null;

function initYouTubeClients() {
  const cfg = getConfig();
  const { clientId, clientSecret, refreshToken } = cfg.youtube;
  if (!clientId || !clientSecret || !refreshToken) return false;

  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: refreshToken });

  youtubeAnalytics = google.youtubeAnalytics({ version: 'v2', auth: oauth2 });
  youtubeData = google.youtube({ version: 'v3', auth: oauth2 });
  return true;
}

// ============================================================
// Data Fetching Functions
// ============================================================

/** Fetch video list from our history + YouTube Data API */
async function getVideoList() {
  const history = loadHistory();
  if (!youtubeData) return history.map(h => ({ ...h, metrics: null }));

  try {
    const videoIds = history.map(h => h.videoId).filter(Boolean);
    if (!videoIds.length) return history.map(h => ({ ...h, metrics: null }));

    const res = await youtubeData.videos.list({
      part: ['snippet', 'statistics', 'contentDetails'],
      id: videoIds.join(','),
      maxResults: 50,
    });

    const ytVideos = new Map(res.data.items?.map(v => [v.id, v]) || []);
    return history.map(h => ({
      ...h,
      youtube: ytVideos.get(h.videoId) || null,
      metrics: ytVideos.get(h.videoId) ? {
        views: parseInt(ytVideos.get(h.videoId).statistics?.viewCount || '0'),
        likes: parseInt(ytVideos.get(h.videoId).statistics?.likeCount || '0'),
        comments: parseInt(ytVideos.get(h.videoId).statistics?.commentCount || '0'),
      } : null,
    }));
  } catch (err) {
    log.error(STAGE, `Failed to fetch video list: ${err.message}`);
    return history.map(h => ({ ...h, metrics: null }));
  }
}

/** Fetch detailed analytics for a specific video from YouTube Analytics API */
async function getVideoAnalytics(videoId, startDate = '2024-01-01') {
  if (!youtubeAnalytics) return null;
  const endDate = new Date().toISOString().split('T')[0];

  try {
    const [overview, retention, trafficSources, demographics] = await Promise.allSettled([
      // Overview metrics
      youtubeAnalytics.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        metrics: 'views,estimatedMinutesWatched,averageViewDuration,likes,comments,shares,subscribersGained',
        dimensions: 'day',
        filters: `video==${videoId}`,
        sort: 'day',
      }),
      // Audience retention (percent watched at each point)
      youtubeAnalytics.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        metrics: 'averageViewPercentage',
        dimensions: 'elapsedVideoTimeRatio',
        filters: `video==${videoId}`,
      }),
      // Traffic sources
      youtubeAnalytics.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        metrics: 'views',
        dimensions: 'trafficSourceType',
        filters: `video==${videoId}`,
        sort: '-views',
      }),
      // Demographics
      youtubeAnalytics.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        metrics: 'views',
        dimensions: 'ageGroup,gender',
        filters: `video==${videoId}`,
      }),
    ]);

    return {
      overview: overview.status === 'fulfilled' ? overview.value.data : null,
      retention: retention.status === 'fulfilled' ? retention.value.data : null,
      trafficSources: trafficSources.status === 'fulfilled' ? trafficSources.value.data : null,
      demographics: demographics.status === 'fulfilled' ? demographics.value.data : null,
    };
  } catch (err) {
    log.warn(STAGE, `Analytics fetch failed for ${videoId}: ${err.message}`);
    return null;
  }
}

/** Analyze viral patterns across all videos */
function analyzeViralPatterns(videos) {
  const withMetrics = videos.filter(v => v.metrics && v.metrics.views > 0);
  if (!withMetrics.length) return null;

  // Sort by views
  const sorted = [...withMetrics].sort((a, b) => b.metrics.views - a.metrics.views);
  const top10 = sorted.slice(0, 10);
  const bottom10 = sorted.slice(-10).reverse();

  // Tag analysis
  const tagPerformance = {};
  for (const v of withMetrics) {
    const tags = v.youtube?.snippet?.tags || [];
    for (const tag of tags) {
      if (!tagPerformance[tag]) tagPerformance[tag] = { views: 0, count: 0, videos: [] };
      tagPerformance[tag].views += v.metrics.views;
      tagPerformance[tag].count += 1;
      tagPerformance[tag].videos.push({ id: v.videoId, title: v.title, views: v.metrics.views });
    }
  }

  const topTags = Object.entries(tagPerformance)
    .map(([tag, data]) => ({ tag, avgViews: Math.round(data.views / data.count), totalViews: data.views, count: data.count }))
    .sort((a, b) => b.avgViews - a.avgViews)
    .slice(0, 20);

  // Topic/title keyword analysis
  const keywordPerformance = {};
  for (const v of withMetrics) {
    const words = (v.topic || v.title || '').toLowerCase().match(/\b\w{4,}\b/g) || [];
    for (const word of words) {
      if (!keywordPerformance[word]) keywordPerformance[word] = { views: 0, count: 0 };
      keywordPerformance[word].views += v.metrics.views;
      keywordPerformance[word].count += 1;
    }
  }

  const topKeywords = Object.entries(keywordPerformance)
    .filter(([, data]) => data.count >= 2)
    .map(([keyword, data]) => ({ keyword, avgViews: Math.round(data.views / data.count), totalViews: data.views, count: data.count }))
    .sort((a, b) => b.avgViews - a.avgViews)
    .slice(0, 20);

  // Time-based patterns (day of week, hour)
  const dayPerformance = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  for (const v of withMetrics) {
    const date = new Date(v.date || v.youtube?.snippet?.publishedAt);
    if (!isNaN(date)) {
      dayPerformance[date.getDay()].push(v.metrics.views);
    }
  }
  const bestDays = Object.entries(dayPerformance)
    .map(([day, views]) => ({ day: ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][day], avgViews: views.length ? Math.round(views.reduce((a,b)=>a+b,0)/views.length) : 0, count: views.length }))
    .sort((a,b) => b.avgViews - a.avgViews);

  // Viral score calculation (views per day since publish)
  for (const v of withMetrics) {
    const pubDate = new Date(v.youtube?.snippet?.publishedAt || v.date);
    const daysSince = Math.max(1, (Date.now() - pubDate) / (1000*60*60*24));
    v.viralScore = Math.round(v.metrics.views / daysSince);
  }
  const viralRanking = [...withMetrics].sort((a,b) => b.viralScore - a.viralScore).slice(0, 10);

  return {
    totalVideos: withMetrics.length,
    totalViews: withMetrics.reduce((sum, v) => sum + v.metrics.views, 0),
    avgViews: Math.round(withMetrics.reduce((sum, v) => sum + v.metrics.views, 0) / withMetrics.length),
    topVideos: top10.map(v => ({ id: v.videoId, title: v.title, views: v.metrics.views, viralScore: v.viralScore, date: v.date })),
    bottomVideos: bottom10.map(v => ({ id: v.videoId, title: v.title, views: v.metrics.views, date: v.date })),
    topTags,
    topKeywords,
    bestDays,
    viralRanking: viralRanking.map(v => ({ id: v.videoId, title: v.title, viralScore: v.viralScore, views: v.metrics.views, daysSincePublish: Math.round((Date.now() - new Date(v.youtube?.snippet?.publishedAt || v.date)) / (1000*60*60*24)) })),
  };
}

/** Get trending topics from multiple sources for content ideation */
async function getTrendingTopics() {
  const cfg = getConfig();
  const niche = cfg.niche.toLowerCase();
  
  const sources = [
    { name: 'Google Trends', url: `https://trends.google.com/trending/rss?geo=${cfg.lang.trendsGeo}` },
    { name: 'Hacker News', url: 'https://hnrss.org/frontpage' },
    { name: 'Reddit r/technology', url: 'https://www.reddit.com/r/technology/.rss' },
    { name: 'Reddit r/science', url: 'https://www.reddit.com/r/science/.rss' },
  ];

  // Add niche-specific feeds
  if (/tech|ai|gadget|software|code/.test(niche)) {
    sources.push({ name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' });
    sources.push({ name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index' });
  }
  if (/fact|science|space|nature/.test(niche)) {
    sources.push({ name: 'ScienceDaily', url: 'https://www.sciencedaily.com/rss/top.xml' });
    sources.push({ name: 'NASA', url: 'https://www.nasa.gov/feed/' });
  }

  const results = [];
  const { XMLParser } = await import('fast-xml-parser');
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, trimValues: true });

  for (const source of sources) {
    try {
      const res = await fetch(source.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; yt-shorts-dashboard/1.0)' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const doc = parser.parse(xml);
      const items = doc?.rss?.channel?.item || doc?.feed?.entry || [];
      for (const it of items.slice(0, 10)) {
        const title = (it.title?.['#text'] || it.title || '').replace(/<[^>]*>/g, '').trim();
        if (title && title.length > 10) {
          results.push({ title, source: source.name, url: it.link || it.id });
        }
      }
    } catch (err) {
      log.warn(STAGE, `Trending fetch failed for ${source.name}: ${err.message}`);
    }
  }

  // Score by keyword relevance to niche
  const nicheKeywords = niche.split(/[\s,]+/);
  return results
    .map(r => ({
      ...r,
      score: nicheKeywords.reduce((s, kw) => s + (r.title.toLowerCase().includes(kw) ? 2 : 0), 0) + Math.random()
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 30);
}

// ============================================================
// API Routes
// ============================================================

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', youtubeConnected: !!youtubeAnalytics });
});

app.get('/api/videos', async (req, res) => {
  const videos = await getVideoList();
  res.json(videos);
});

app.get('/api/videos/:videoId/analytics', async (req, res) => {
  const analytics = await getVideoAnalytics(req.params.videoId);
  res.json(analytics);
});

app.get('/api/analysis/viral', async (req, res) => {
  const videos = await getVideoList();
  const analysis = analyzeViralPatterns(videos);
  res.json(analysis);
});

app.get('/api/trending', async (req, res) => {
  const trending = await getTrendingTopics();
  res.json(trending);
});

app.post('/api/refresh', async (req, res) => {
  // Trigger a fresh data fetch and broadcast to connected clients
  const videos = await getVideoList();
  const analysis = analyzeViralPatterns(videos);
  io.emit('data-updated', { videos, analysis, timestamp: Date.now() });
  res.json({ success: true });
});

// ============================================================
// Video Generation Job Queue
// ============================================================

function addLog(jobId, message, level = 'info') {
  const job = jobStatus.get(jobId);
  if (job) {
    job.logs.push({ time: new Date().toISOString(), level, message });
    io.emit('job-log', { jobId, log: job.logs[job.logs.length - 1] });
  }
}

function updateJobStatus(jobId, updates) {
  const job = jobStatus.get(jobId);
  if (job) {
    Object.assign(job, updates);
    io.emit('job-status', { jobId, ...updates });
  }
}

async function processJobQueue() {
  if (isProcessing || jobQueue.length === 0) return;
  
  isProcessing = true;
  const job = jobQueue.shift();
  const jobId = job.id;
  
  updateJobStatus(jobId, { status: 'running', progress: 0, startedAt: Date.now() });
  addLog(jobId, `Starting video generation: ${job.count} video(s)`, 'info');
  
  try {
    // Spawn the pipeline process
    const args = ['src/index.js'];
    if (!job.upload) args.push('--dry-run');
    if (job.count > 1) args.push(`--count=${job.count}`);
    
    addLog(jobId, `Command: node ${args.join(' ')}`, 'info');
    
    const child = spawn('node', args, {
      cwd: ROOT,
      env: { ...process.env, FORCE_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    
    let outputBuffer = '';
    
    child.stdout.on('data', (data) => {
      const text = data.toString();
      outputBuffer += text;
      
      // Parse progress from pipeline logs
      const lines = text.split('\n').filter(l => l.trim());
      for (const line of lines) {
        addLog(jobId, line, 'info');
        
        // Extract progress hints
        if (line.includes('Video ') && line.includes('/') && line.includes('===')) {
          const match = line.match(/Video (\d+)\/(\d+)/);
          if (match) {
            const current = parseInt(match[1]);
            const total = parseInt(match[2]);
            updateJobStatus(jobId, { progress: Math.round((current - 1) / total * 100), currentVideo: current, totalVideos: total });
          }
        } else if (line.includes('completed in') || line.includes('completed')) {
          updateJobStatus(jobId, { progress: Math.min(100, (job.progress || 0) + 10) });
        }
      }
    });
    
    child.stderr.on('data', (data) => {
      const text = data.toString();
      const lines = text.split('\n').filter(l => l.trim());
      for (const line of lines) {
        addLog(jobId, line, 'warn');
      }
    });
    
    const exitCode = await new Promise((resolve) => {
      child.on('close', resolve);
    });
    
    if (exitCode === 0) {
      // Success - refresh data
      addLog(jobId, 'Pipeline completed successfully!', 'success');
      updateJobStatus(jobId, { status: 'completed', progress: 100, completedAt: Date.now() });
      
      // Refresh dashboard data
      const videos = await getVideoList();
      const analysis = analyzeViralPatterns(videos);
      io.emit('data-updated', { videos, analysis, timestamp: Date.now() });
      
      jobStatus.set(jobId, { ...jobStatus.get(jobId), result: { success: true, output: outputBuffer } });
    } else {
      throw new Error(`Process exited with code ${exitCode}`);
    }
    
  } catch (err) {
    addLog(jobId, `Error: ${err.message}`, 'error');
    updateJobStatus(jobId, { status: 'failed', error: err.message, completedAt: Date.now() });
    jobStatus.set(jobId, { ...jobStatus.get(jobId), result: { success: false, error: err.message } });
  } finally {
    isProcessing = false;
    // Process next job
    setImmediate(processJobQueue);
  }
}

/** Create a new video generation job */
app.post('/api/generate', (req, res) => {
  const { count = 1, upload = false, dryRun } = req.body;
  const videoCount = Math.max(1, Math.min(parseInt(count) || 1, 10));
  const shouldUpload = upload === true || dryRun === false;
  
  const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  
  const job = {
    id: jobId,
    count: videoCount,
    upload: shouldUpload,
    createdAt: Date.now(),
    status: 'queued',
    progress: 0,
    logs: [],
  };
  
  jobStatus.set(jobId, job);
  jobQueue.push(job);
  
  addLog(jobId, `Job queued: ${videoCount} video(s), ${shouldUpload ? 'upload' : 'dry-run'}`, 'info');
  io.emit('job-created', job);
  
  // Start processing if not already
  processJobQueue();
  
  res.json({ jobId, status: 'queued' });
});

/** Get job status */
app.get('/api/generate/:jobId', (req, res) => {
  const job = jobStatus.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

/** List recent jobs */
app.get('/api/generate', (req, res) => {
  const jobs = Array.from(jobStatus.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 20);
  res.json(jobs);
});

// ============================================================
// Generated Videos API
// ============================================================

/** List all generated video files from temp directory */
app.get('/api/generated-videos', async (req, res) => {
  try {
    if (!fs.existsSync(TEMP_DIR)) {
      return res.json([]);
    }
    
    const runDirs = fs.readdirSync(TEMP_DIR)
      .filter(d => d.startsWith('run-'))
      .sort((a, b) => b.localeCompare(a)); // Newest first
    
    const videos = [];
    
    for (const runDir of runDirs) {
      const runPath = path.join(TEMP_DIR, runDir);
      const stat = fs.statSync(runPath);
      
      // Check for video-* subdirectories (multi-video runs)
      const subDirs = fs.readdirSync(runPath)
        .filter(d => d.startsWith('video-') && fs.statSync(path.join(runPath, d)).isDirectory());
      
      if (subDirs.length > 0) {
        // Multi-video run
        for (const subDir of subDirs.sort()) {
          const videoPath = path.join(runPath, subDir);
          const videoFile = path.join(videoPath, 'short.mp4');
          const scriptFile = path.join(videoPath, 'script.json');
          
          if (fs.existsSync(videoFile)) {
            const videoStat = fs.statSync(videoFile);
            let script = {};
            if (fs.existsSync(scriptFile)) {
              try {
                script = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
              } catch {}
            }
            
            videos.push({
              id: `${runDir}/${subDir}`,
              runDir,
              subDir,
              title: script.title || subDir,
              topic: script.topic || '',
              filePath: `/videos/${runDir}/${subDir}/short.mp4`,
              scriptPath: `/videos/${runDir}/${subDir}/script.json`,
              size: videoStat.size,
              sizeMb: (videoStat.size / 1024 / 1024).toFixed(1),
              createdAt: videoStat.mtimeMs,
              createdAtISO: videoStat.mtime.toISOString(),
              duration: script.duration || null,
              isMulti: true,
            });
          }
        }
      } else {
        // Single video run (legacy)
        const videoFile = path.join(runPath, 'short.mp4');
        const scriptFile = path.join(runPath, 'script.json');
        
        if (fs.existsSync(videoFile)) {
          const videoStat = fs.statSync(videoFile);
          let script = {};
          if (fs.existsSync(scriptFile)) {
            try {
              script = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
            } catch {}
          }
          
          videos.push({
            id: runDir,
            runDir,
            subDir: null,
            title: script.title || runDir,
            topic: script.topic || '',
            filePath: `/videos/${runDir}/short.mp4`,
            scriptPath: `/videos/${runDir}/script.json`,
            size: videoStat.size,
            sizeMb: (videoStat.size / 1024 / 1024).toFixed(1),
            createdAt: videoStat.mtimeMs,
            createdAtISO: videoStat.mtime.toISOString(),
            duration: script.duration || null,
            isMulti: false,
          });
        }
      }
    }
    
    // Sort by creation date, newest first
    videos.sort((a, b) => b.createdAt - a.createdAt);
    
    res.json(videos);
  } catch (err) {
    log.error(STAGE, `Failed to list generated videos: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

/** Get details of a specific generated video - single video runs */
app.get('/api/generated-videos/:runDir', (req, res) => {
  try {
    const runDir = req.params.runDir;
    const videoPath = path.join(TEMP_DIR, runDir, 'short.mp4');
    const scriptPath = path.join(TEMP_DIR, runDir, 'script.json');
    
    if (!fs.existsSync(videoPath)) {
      return res.status(404).json({ error: 'Video not found' });
    }
    
    const videoStat = fs.statSync(videoPath);
    let script = {};
    if (fs.existsSync(scriptPath)) {
      try {
        script = JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
      } catch {}
    }
    
    res.json({
      id: runDir,
      title: script.title || runDir,
      topic: script.topic || '',
      filePath: `/videos/${runDir}/short.mp4`,
      scriptPath: `/videos/${runDir}/script.json`,
      size: videoStat.size,
      sizeMb: (videoStat.size / 1024 / 1024).toFixed(1),
      createdAt: videoStat.mtimeMs,
      createdAtISO: videoStat.mtime.toISOString(),
      duration: script.duration || null,
      script,
    });
  } catch (err) {
    log.error(STAGE, `Failed to get video details: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

/** Get details of a specific generated video - multi-video runs */
app.get('/api/generated-videos/:runDir/:subDir', (req, res) => {
  try {
    const { runDir, subDir } = req.params;
    const videoPath = path.join(TEMP_DIR, runDir, subDir, 'short.mp4');
    const scriptPath = path.join(TEMP_DIR, runDir, subDir, 'script.json');
    
    if (!fs.existsSync(videoPath)) {
      return res.status(404).json({ error: 'Video not found' });
    }
    
    const videoStat = fs.statSync(videoPath);
    let script = {};
    if (fs.existsSync(scriptPath)) {
      try {
        script = JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
      } catch {}
    }
    
    res.json({
      id: `${runDir}/${subDir}`,
      title: script.title || subDir,
      topic: script.topic || '',
      filePath: `/videos/${runDir}/${subDir}/short.mp4`,
      scriptPath: `/videos/${runDir}/${subDir}/script.json`,
      size: videoStat.size,
      sizeMb: (videoStat.size / 1024 / 1024).toFixed(1),
      createdAt: videoStat.mtimeMs,
      createdAtISO: videoStat.mtime.toISOString(),
      duration: script.duration || null,
      script,
    });
  } catch (err) {
    log.error(STAGE, `Failed to get video details: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// Socket.IO for real-time updates
// ============================================================
io.on('connection', (socket) => {
  log.info(STAGE, `Client connected: ${socket.id}`);
  socket.on('disconnect', () => log.info(STAGE, `Client disconnected: ${socket.id}`));
});

// ============================================================
// Start Server
// ============================================================
function start() {
  initYouTubeClients();
  
  httpServer.listen(DASHBOARD_PORT, () => {
    log.info(STAGE, `Dashboard running at http://localhost:${DASHBOARD_PORT}`);
    log.info(STAGE, `API available at http://localhost:${DASHBOARD_PORT}/api/`);
  });
}

start();

export { app, io, getVideoList, getVideoAnalytics, analyzeViralPatterns, getTrendingTopics };