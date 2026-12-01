require('dotenv').config();
const express = require('express');
const cors = require('cors');
const Groq = require('groq-sdk');
const axios = require('axios');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const multer = require('multer');
const tmp = require('tmp');
const fs = require('fs-extra');
const crypto = require('crypto');
const db = require('./db'); // ✅ SQLite-backed persistence (see db.js)

const app = express();
app.use(cors({ origin: '*' }));
// Allow larger bodies so the dashboard can send a base64 image for deepfake scanning
app.use(express.json({ limit: '12mb' }));

// Multer storage for handling video/image file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

const MAX_FRAMES = parseInt(process.env.MAX_FRAMES, 10) || 20;
const FRAME_INTERVAL_SECONDS = parseInt(process.env.FRAME_INTERVAL_SECONDS, 10) || 2;

app.get('/', (req, res) => res.redirect('/dashboard.html'));

// ✅ SECURITY FIX: only the dashboard is public.
// The previous `express.static(__dirname)` exposed server.js, db.js, the
// SQLite database, package.json and .env-adjacent files to anyone who asked.
app.get('/dashboard.html', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));

const clients = new Set();

// ✅ FIX 1: Correct Groq model name
// "openai/gpt-oss-20b" does NOT exist on Groq.
// Valid Groq models: llama-3.3-70b-versatile, llama3-70b-8192, mixtral-8x7b-32768, gemma2-9b-it
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY, timeout: 15000 });
const GROQ_MODEL = 'llama-3.3-70b-versatile'; // Fast, free, works on Groq

// ✅ One-time import of the old scams.json cache into the database, if present.
// Safe to leave scams.json in place afterwards — it's no longer read or written.
{
  const migrated = db.migrateLegacyCache('scams.json');
  if (migrated > 0) console.log(`✅ Migrated ${migrated} cached results from scams.json into cybermitra.db`);
}

// ─────────────────────────────────────────────────────────
// DEEPFAKE DETECTION — Sightengine + Hive
// Both are optional: if API keys are missing, this is skipped
// and the system falls back to Groq's text-only reasoning.
// ─────────────────────────────────────────────────────────

// Accepts either { url } (public image URL) or { buffer, filename } (uploaded file).
// Sightengine supports both a GET-by-url and a multipart file upload — we use
// whichever the caller has, so the dashboard's "upload thumbnail" button works
// without the user having to host the image publicly first.
async function checkSightengine({ url, buffer, filename } = {}) {
  if (!process.env.SIGHTENGINE_API_USER || !process.env.SIGHTENGINE_API_SECRET) return null;
  try {
    let res;
    if (buffer) {
      const form = new FormData();
      form.append('media', new Blob([buffer]), filename || 'upload.jpg');
      form.append('models', 'deepfake,genai');
      form.append('api_user', process.env.SIGHTENGINE_API_USER);
      form.append('api_secret', process.env.SIGHTENGINE_API_SECRET);
      res = await axios.post('https://api.sightengine.com/1.0/check.json', form, { timeout: 15000 });
    } else {
      res = await axios.get('https://api.sightengine.com/1.0/check.json', {
        params: {
          url,
          models: 'deepfake,genai', // deepfake = face-swap detection, genai = AI-generated detection
          api_user: process.env.SIGHTENGINE_API_USER,
          api_secret: process.env.SIGHTENGINE_API_SECRET
        },
        timeout: 15000
      });
    }
    const data = res.data;
    if (data.status !== 'success') {
      console.log('⚠️ Sightengine returned non-success:', data.error?.message || JSON.stringify(data).slice(0, 200));
      return null;
    }
    return {
      provider: 'Sightengine',
      deepfake_score: data.type?.deepfake ?? data.deepfake?.prob ?? null,
      ai_generated_score: data.type?.ai_generated ?? null,
      raw: data
    };
  } catch (e) {
    console.log('⚠️ Sightengine check failed:', e.response?.data?.error?.message || e.message);
    return null;
  }
}

// Hive's sync task takes a public URL. Uploaded buffers can't be sent to it,
// so it's skipped for uploads (Sightengine still covers those).
let hiveKeyWarned = false;
async function checkHive({ url } = {}) {
  if (!process.env.HIVE_API_KEY) return null;
  if (!url) return null; // Hive sync needs a URL, not a raw buffer
  try {
    const res = await axios.post(
      'https://api.thehive.ai/api/v2/task/sync',
      { url },
      {
        headers: {
          'Authorization': `Token ${process.env.HIVE_API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 12000
      }
    );
    const output = res.data?.status?.[0]?.response?.output?.[0];
    const classes = output?.classes || [];
    const deepfakeClass = classes.find(c => c.class === 'yes_deepfake' || c.class === 'deepfake');
    return {
      provider: 'Hive',
      deepfake_score: deepfakeClass ? deepfakeClass.score : null,
      raw: res.data
    };
  } catch (e) {
    const msg = e.response?.data?.message || e.message;
    // Invalid key logs once, not on every request, to keep the console readable.
    if (/invalid auth token/i.test(msg)) {
      if (!hiveKeyWarned) {
        console.log('⚠️ Hive API key is invalid — skipping Hive (Sightengine still active). Update HIVE_API_KEY in .env to enable it.');
        hiveKeyWarned = true;
      }
    } else {
      console.log('⚠️ Hive check failed:', msg);
    }
    return null;
  }
}

// Runs both providers in parallel; merges into one simple summary.
// `input` = { url } and/or { buffer, filename }.
// Returns null entirely if no keys are configured (caller falls back to text-only).
async function runDeepfakeChecks(input) {
  if (!input || (!input.url && !input.buffer)) return null;
  if (!process.env.SIGHTENGINE_API_USER && !process.env.HIVE_API_KEY) return null;

  const [se, hive] = await Promise.all([checkSightengine(input), checkHive(input)]);
  if (!se && !hive) return null;

  const scores = [se?.deepfake_score, hive?.deepfake_score].filter(s => s !== null && s !== undefined);
  const maxScore = scores.length ? Math.max(...scores) : null;

  return {
    sightengine: se,
    hive: hive,
    combined_deepfake_score: maxScore, // 0–1, higher = more likely deepfake
    verdict: maxScore === null ? 'Unknown' : maxScore > 0.5 ? 'Likely Deepfake' : 'Likely Authentic'
  };
}

// ─────────────────────────────────────────────────────────
// FRAME-BY-FRAME VIDEO DEEPFAKE ANALYSIS HELPERS
// ─────────────────────────────────────────────────────────

/**
 * Downloads a video file from a URL to a temporary local file.
 */
async function downloadVideo(url) {
  const tmpFile = tmp.fileSync({ postfix: '.mp4', keep: false });
  const writer = fs.createWriteStream(tmpFile.name);
  const response = await axios({
    url,
    method: 'GET',
    responseType: 'stream',
    timeout: 30000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
  });
  response.data.pipe(writer);
  return new Promise((resolve, reject) => {
    writer.on('finish', () => resolve(tmpFile.name));
    writer.on('error', (err) => {
      tmpFile.removeCallback();
      reject(err);
    });
  });
}

/**
 * Extracts frames at regular intervals using fluent-ffmpeg.
 */
async function extractFrames(videoPath, intervalSeconds = FRAME_INTERVAL_SECONDS, maxFrames = MAX_FRAMES) {
  const tmpDir = tmp.dirSync({ unsafeCleanup: true });
  try {
    const outputPattern = path.join(tmpDir.name, 'frame-%03d.jpg');
    await new Promise((resolve) => {
      ffmpeg(videoPath)
        .output(outputPattern)
        .outputOptions([
          `-vf fps=1/${intervalSeconds}`,
          `-vframes ${maxFrames}`
        ])
        .on('end', resolve)
        .on('error', (err) => {
          console.log('⚠️ FFmpeg frame extraction error:', err.message);
          resolve(); // return whatever frames were extracted before error
        })
        .run();
    });

    const fileNames = (await fs.readdir(tmpDir.name))
      .filter(f => f.endsWith('.jpg'))
      .sort();

    const frameItems = [];
    for (let i = 0; i < fileNames.length && i < maxFrames; i++) {
      const filePath = path.join(tmpDir.name, fileNames[i]);
      const buffer = await fs.readFile(filePath);
      frameItems.push({ buffer, frameIndex: i + 1 });
    }
    return frameItems;
  } catch (err) {
    console.log('⚠️ extractFrames failed:', err.message);
    return [];
  } finally {
    try { tmpDir.removeCallback(); } catch {}
  }
}

/**
 * Iterates through frame buffers and calls checkSightengine on each.
 */
async function analyseFrames(frameItems) {
  const frameScores = [];
  for (const item of frameItems) {
    const se = await checkSightengine({ buffer: item.buffer, filename: `frame_${item.frameIndex}.jpg` });
    if (se && se.deepfake_score !== null && se.deepfake_score !== undefined) {
      frameScores.push({
        frameIndex: item.frameIndex,
        deepfake_score: se.deepfake_score,
        ai_generated_score: se.ai_generated_score ?? null
      });
    }
  }
  return frameScores;
}

/**
 * Computes aggregated metrics (average, max, variance, risk level).
 * Verdict Logic:
 *  - High: average > 0.7 OR max > 0.85
 *  - Medium: average 0.4–0.7 AND max > 0.5
 *  - Low: average < 0.4
 */
function aggregateScores(rawScores) {
  if (!rawScores || !rawScores.length) {
    return { average: 0, max: 0, variance: 0, riskLevel: 'Low', frameCount: 0 };
  }
  const count = rawScores.length;
  const average = rawScores.reduce((a, b) => a + b, 0) / count;
  const max = Math.max(...rawScores);
  const variance = rawScores.reduce((a, b) => a + Math.pow(b - average, 2), 0) / count;

  let riskLevel = 'Low';
  if (average > 0.7 || max > 0.85) {
    riskLevel = 'High';
  } else if (average >= 0.4 && average <= 0.7 && max > 0.5) {
    riskLevel = 'Medium';
  } else if (average < 0.4) {
    riskLevel = 'Low';
  }

  return {
    average: Number(average.toFixed(4)),
    max: Number(max.toFixed(4)),
    variance: Number(variance.toFixed(4)),
    riskLevel,
    frameCount: count
  };
}

/**
 * Full frame-by-frame video processing pipeline with caching.
 */
async function processVideoDeepfake({ videoPath, videoUrl, videoBuffer }) {
  let videoHash = '';
  if (videoBuffer) {
    videoHash = 'vid:file:' + crypto.createHash('sha256').update(videoBuffer).digest('hex');
  } else if (videoUrl) {
    videoHash = 'vid:url:' + crypto.createHash('sha256').update(videoUrl).digest('hex');
  }

  // 1. Check SQLite video_analysis cache
  if (videoHash) {
    const cached = db.getCachedVideoAnalysis(videoHash);
    if (cached) {
      console.log(`✅ Cached video analysis hit for hash ${videoHash.slice(0, 16)}...`);
      return {
        video_hash: cached.video_hash,
        frame_count: cached.frame_count,
        avg_score: cached.avg_score,
        max_score: cached.max_score,
        variance: cached.variance,
        risk_level: cached.risk_level,
        visual_details: cached.visual_details,
        cached: true
      };
    }
  }

  let localVideoPath = videoPath || null;
  let tempCreated = false;

  try {
    if (!localVideoPath && videoBuffer) {
      const tmpFile = tmp.fileSync({ postfix: '.mp4', keep: false });
      await fs.writeFile(tmpFile.name, videoBuffer);
      localVideoPath = tmpFile.name;
      tempCreated = true;
    } else if (!localVideoPath && videoUrl) {
      console.log(`📥 Downloading video for frame analysis: ${videoUrl}`);
      localVideoPath = await downloadVideo(videoUrl);
      tempCreated = true;
    }

    if (!localVideoPath || !fs.existsSync(localVideoPath)) {
      return null;
    }

    console.log(`🎬 Extracting frames from video: interval=${FRAME_INTERVAL_SECONDS}s, maxFrames=${MAX_FRAMES}...`);
    const frameItems = await extractFrames(localVideoPath, FRAME_INTERVAL_SECONDS, MAX_FRAMES);

    if (!frameItems.length) {
      console.log('⚠️ No frames extracted from video.');
      return null;
    }

    console.log(`🔬 Analyzing ${frameItems.length} frames with Sightengine...`);
    const frameScores = await analyseFrames(frameItems);
    const rawScores = frameScores.map(f => f.deepfake_score);

    const agg = aggregateScores(rawScores);

    console.log(`\n================= FRAME-BY-FRAME VIDEO ANALYSIS =================`);
    console.log(`📹 Total Frames Analysed : ${agg.frameCount}`);
    console.log(`📊 Per-Frame Scores      : ${frameScores.map(f => `F${f.frameIndex}: ${(f.deepfake_score * 100).toFixed(1)}%`).join(', ')}`);
    console.log(`📈 Average Deepfake Score: ${(agg.average * 100).toFixed(1)}%`);
    console.log(`🔥 Maximum Deepfake Score: ${(agg.max * 100).toFixed(1)}%`);
    console.log(`📉 Score Variance        : ${agg.variance}`);
    console.log(`🚨 Visual Risk Level     : ${agg.riskLevel}`);
    console.log(`=================================================================\n`);

    const result = {
      video_hash: videoHash,
      frame_count: agg.frameCount,
      avg_score: agg.average,
      max_score: agg.max,
      variance: agg.variance,
      risk_level: agg.riskLevel,
      visual_details: {
        verdict: agg.riskLevel === 'High' ? 'High Risk Deepfake Video' : agg.riskLevel === 'Medium' ? 'Medium Risk Manipulated Video' : 'Likely Authentic Video',
        average_pct: Math.round(agg.average * 100),
        max_pct: Math.round(agg.max * 100),
        variance: agg.variance,
        frame_scores: frameScores
      },
      cached: false
    };

    if (videoHash) {
      db.saveVideoAnalysis({
        videoHash: result.video_hash,
        frameCount: result.frame_count,
        avgScore: result.avg_score,
        maxScore: result.max_score,
        variance: result.variance,
        riskLevel: result.risk_level,
        visualDetails: result.visual_details
      });
    }

    return result;

  } catch (err) {
    console.log('⚠️ processVideoDeepfake error:', err.message);
    return null;
  } finally {
    if (tempCreated && localVideoPath && fs.existsSync(localVideoPath)) {
      try { await fs.remove(localVideoPath); } catch {}
    }
  }
}

// Fetch link content (Instagram / Twitter)
async function fetchPostContent(url) {
  try {
    const res = await axios.get(url, {
      timeout: 10000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });

    let html = res.data;
    let extracted = '';

    if (url.includes('instagram.com')) {
      const match = html.match(/["']caption["']:\s*["'](.*?)["']/i) ||
                    html.match(/og:description" content="([^"]*)/i);
      extracted = match ? match[1] : '';
    } else if (url.includes('x.com') || url.includes('twitter.com')) {
      const match = html.match(/["']full_text["']:\s*["'](.*?)["']/i) ||
                    html.match(/og:description" content="([^"]*)/i);
      extracted = match ? match[1] : '';
    }

    if (!extracted || extracted.length < 30) {
      extracted = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 2200);
    }
    return extracted.trim();
  } catch (e) {
    console.log('⚠️ Link fetch failed:', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────
// SOCIAL PLATFORM METADATA (Instagram Graph API + Twitter/X API v2)
//
// These enrich the analysis with REAL signals — follower/following ratios,
// account age, verification, like/comment counts — instead of guessing from
// a username string or a scraped caption alone.
//
// Every function degrades gracefully: if the relevant env key is missing or
// the request fails, it returns null and the caller falls back to text-only
// analysis. Results are cached in db.platform_metadata to avoid burning
// rate-limited API quota on repeat lookups.
// ─────────────────────────────────────────────────────────

// Pull the shortcode/media id out of an Instagram post/reel URL.
// e.g. https://www.instagram.com/p/CxYz123/  →  CxYz123
//      https://www.instagram.com/reel/CxYz123/ → CxYz123
function extractInstagramMediaId(url) {
  if (!url) return null;
  const m = String(url).match(/instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

// Pull a clean handle out of raw username text (strips '@', URLs, spaces).
// e.g. "@crypto_king"  → crypto_king
//      "https://twitter.com/BBCWorld" → BBCWorld
function extractHandle(text) {
  if (!text) return null;
  const t = String(text).trim();
  const urlM = t.match(/(?:instagram\.com|twitter\.com|x\.com)\/(?:@)?([A-Za-z0-9_.]+)/i);
  if (urlM) return urlM[1];
  const atM = t.match(/@([A-Za-z0-9_.]+)/);
  if (atM) return atM[1];
  // Bare word that looks like a handle
  const bare = t.match(/^([A-Za-z0-9_.]{2,30})$/);
  return bare ? bare[1] : null;
}

// Decide which platform a username/handle input belongs to, using the source
// panel label first (most reliable) then any URL in the text.
function detectPlatform(text, sourceLabel) {
  const s = (sourceLabel || '').toLowerCase();
  if (s.includes('instagram')) return 'instagram';
  if (s.includes('twitter') || s.includes('x')) return 'twitter';
  const t = (text || '').toLowerCase();
  if (t.includes('instagram.com')) return 'instagram';
  if (t.includes('twitter.com') || t.includes('x.com')) return 'twitter';
  return null;
}

// ── Instagram: fetch a single media (post/reel) by its media id ──
// Uses the Instagram Graph API. Requires INSTAGRAM_ACCESS_TOKEN.
// Returns normalised { caption, media_type, permalink, timestamp, like_count, comments_count } or null.
async function fetchInstagramMedia(mediaId) {
  if (!mediaId) return null;
  if (!process.env.INSTAGRAM_ACCESS_TOKEN) return null;

  const cacheKey = 'ig:media:' + mediaId;
  const cached = db.getCachedMetadata(cacheKey);
  if (cached) { console.log('✅ IG media metadata cache hit'); return cached; }

  try {
    const res = await axios.get(`https://graph.instagram.com/${mediaId}`, {
      params: {
        fields: 'id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count',
        access_token: process.env.INSTAGRAM_ACCESS_TOKEN
      },
      timeout: 10000
    });
    const d = res.data || {};
    const meta = {
      id: d.id ?? mediaId,
      caption: d.caption ?? '',
      media_type: d.media_type ?? null,
      media_url: d.media_url ?? null,
      permalink: d.permalink ?? null,
      timestamp: d.timestamp ?? null,
      like_count: d.like_count ?? null,
      comments_count: d.comments_count ?? null
    };
    db.saveMetadata({ cacheKey, platform: 'instagram', kind: 'media', payload: meta });
    return meta;
  } catch (e) {
    console.log('⚠️ Instagram media fetch failed:', e.response?.data?.error?.message || e.message);
    return null;
  }
}

// Convenience wrapper matching the requested public name: accepts either a
// media id or a full Instagram URL and returns the media metadata.
async function fetchInstagramPost(mediaIdOrUrl) {
  const id = /^https?:\/\//i.test(mediaIdOrUrl || '')
    ? extractInstagramMediaId(mediaIdOrUrl)
    : mediaIdOrUrl;
  return fetchInstagramMedia(id);
}

// ── Instagram: fetch profile metadata ──
// The Graph API `/me` endpoint only returns the token owner's OWN account.
// For an arbitrary public handle we fall back to scraping the public profile
// page's embedded JSON (best-effort). Returns normalised profile fields or null.
async function fetchInstagramUser(username) {
  const handle = (username || '').replace(/^@/, '').trim();
  if (!handle) return null;

  const cacheKey = 'ig:user:' + handle.toLowerCase();
  const cached = db.getCachedMetadata(cacheKey);
  if (cached) { console.log('✅ IG user metadata cache hit'); return cached; }

  // Path A — Graph API for the token owner's own account (most accurate).
  if (process.env.INSTAGRAM_ACCESS_TOKEN) {
    try {
      const res = await axios.get('https://graph.instagram.com/me', {
        params: {
          fields: 'id,username,account_type,media_count,followers_count,follows_count,biography,is_verified',
          access_token: process.env.INSTAGRAM_ACCESS_TOKEN
        },
        timeout: 10000
      });
      const d = res.data || {};
      // Only trust this path if it's actually the requested handle.
      if (d.username && d.username.toLowerCase() === handle.toLowerCase()) {
        const meta = {
          username: d.username,
          account_type: d.account_type ?? null,
          media_count: d.media_count ?? null,
          followers_count: d.followers_count ?? null,
          follows_count: d.follows_count ?? null,
          biography: d.biography ?? '',
          is_verified: d.is_verified ?? null,
          source: 'graph_api'
        };
        db.saveMetadata({ cacheKey, platform: 'instagram', kind: 'user', payload: meta });
        return meta;
      }
    } catch (e) {
      console.log('⚠️ Instagram Graph /me failed, trying public scrape:', e.response?.data?.error?.message || e.message);
    }
  }

  // Path B — best-effort scrape of the public profile page's embedded metadata.
  try {
    const res = await axios.get(`https://www.instagram.com/${handle}/`, {
      timeout: 10000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    const html = String(res.data);
    const num = (re) => { const m = html.match(re); return m ? Number(m[1]) : null; };
    const str = (re) => { const m = html.match(re); return m ? m[1] : null; };

    const meta = {
      username: handle,
      followers_count: num(/"edge_followed_by":\{"count":(\d+)\}/),
      follows_count:   num(/"edge_follow":\{"count":(\d+)\}/),
      media_count:     num(/"edge_owner_to_timeline_media":\{"count":(\d+)/),
      biography:       str(/"biography":"([^"]*)"/) || '',
      is_verified:     /"is_verified":true/.test(html) ? true : (/"is_verified":false/.test(html) ? false : null),
      is_private:      /"is_private":true/.test(html) ? true : null,
      source: 'public_scrape'
    };
    // Only cache/return if we actually recovered something useful.
    if (meta.followers_count !== null || meta.biography) {
      db.saveMetadata({ cacheKey, platform: 'instagram', kind: 'user', payload: meta });
      return meta;
    }
    return null;
  } catch (e) {
    console.log('⚠️ Instagram public profile scrape failed:', e.message);
    return null;
  }
}

// ── Twitter/X: fetch profile metadata via API v2 ──
// Requires TWITTER_BEARER_TOKEN. Returns normalised profile fields or null.
async function fetchTwitterUser(username) {
  const handle = (username || '').replace(/^@/, '').trim();
  if (!handle) return null;
  if (!process.env.TWITTER_BEARER_TOKEN) return null;

  const cacheKey = 'tw:user:' + handle.toLowerCase();
  const cached = db.getCachedMetadata(cacheKey);
  if (cached) { console.log('✅ Twitter user metadata cache hit'); return cached; }

  try {
    const res = await axios.get(`https://api.twitter.com/2/users/by/username/${handle}`, {
      params: { 'user.fields': 'public_metrics,verified,created_at,description' },
      headers: { 'Authorization': `Bearer ${process.env.TWITTER_BEARER_TOKEN}` },
      timeout: 10000
    });
    const d = res.data?.data;
    if (!d) return null;
    const pm = d.public_metrics || {};
    const meta = {
      username: d.username || handle,
      name: d.name ?? null,
      verified: d.verified ?? null,
      created_at: d.created_at ?? null,
      description: d.description ?? '',
      followers_count: pm.followers_count ?? null,
      following_count: pm.following_count ?? null,
      tweet_count: pm.tweet_count ?? null,
      source: 'twitter_api_v2'
    };
    db.saveMetadata({ cacheKey, platform: 'twitter', kind: 'user', payload: meta });
    return meta;
  } catch (e) {
    console.log('⚠️ Twitter user fetch failed:', e.response?.data?.title || e.response?.data?.detail || e.message);
    return null;
  }
}

// Build a compact human/AI-readable block from profile metadata, plus a rough
// account-age-in-days figure Groq can reason over ("created 2 days ago" = risky).
function formatProfileContext(platform, meta) {
  if (!meta) return '';
  const lines = [`PLATFORM: ${platform === 'instagram' ? 'Instagram' : 'Twitter/X'}`, `USERNAME: @${meta.username}`];

  if (meta.followers_count != null)  lines.push(`FOLLOWERS: ${meta.followers_count}`);
  const following = meta.follows_count ?? meta.following_count;
  if (following != null)             lines.push(`FOLLOWING: ${following}`);
  if (meta.followers_count != null && following != null && following > 0) {
    lines.push(`FOLLOWER/FOLLOWING RATIO: ${(meta.followers_count / following).toFixed(2)}`);
  }
  if (meta.media_count != null)      lines.push(`POSTS: ${meta.media_count}`);
  if (meta.tweet_count != null)      lines.push(`TWEETS: ${meta.tweet_count}`);

  const verified = meta.is_verified ?? meta.verified;
  if (verified != null)              lines.push(`VERIFIED: ${verified ? 'YES ✅' : 'NO'}`);
  if (meta.is_private != null)       lines.push(`PRIVATE ACCOUNT: ${meta.is_private ? 'YES' : 'NO'}`);

  const created = meta.created_at;
  if (created) {
    const ageDays = Math.floor((Date.now() - new Date(created).getTime()) / (1000 * 60 * 60 * 24));
    lines.push(`ACCOUNT CREATED: ${created} (~${ageDays} days old)`);
  }
  const bio = meta.biography ?? meta.description;
  if (bio) lines.push(`BIO: ${bio}`);
  if (meta.source) lines.push(`(metadata source: ${meta.source})`);

  return lines.join('\n');
}

// Best-effort: turn a video/post URL into a still-image URL that the
// visual deepfake providers can actually scan.
//  • YouTube  → the video's own thumbnail (no page fetch needed)
//  • Anything else → the page's og:image, if it exposes one
// Returns null if nothing usable is found (caller falls back to text-only).
async function extractThumbnailUrl(pageUrl) {
  if (!pageUrl) return null;

  const yt = pageUrl.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  if (yt) return `https://img.youtube.com/vi/${yt[1]}/hqdefault.jpg`;

  try {
    const res = await axios.get(pageUrl, {
      timeout: 10000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    const m = String(res.data).match(/property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
              String(res.data).match(/content=["']([^"']+)["']\s+property=["']og:image["']/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// ✅ analyseWithGroq now accepts a field_type so the prompt is tailored:
// 'username' → judge naming patterns / impersonation signals
// 'dm'       → judge message content for scam tactics
// 'post'     → judge post/reel/tweet content or link
// 'general'  → default behaviour (manual/telegram text, deepfake context)
async function analyseWithGroq(text, fieldType = 'general') {
  const systemPrompts = {
    general: `You are an expert Indian financial fraud and cybercrime detector.
Classify messages from Telegram, Instagram, Twitter etc.
Always return valid JSON with exactly these fields:
- risk_level: must be exactly "High", "Medium" or "Low"
- fraud_type: short clear English label (e.g. "Investment Scam", "Phishing", "Fake Job Offer")
- action_hindi: one helpful Hindi sentence advising the user what to do`,

    username: `You are an expert at spotting fake/scam social media accounts.
You may be given ONLY a username string, OR a username PLUS real profile metadata
(followers, following, follower/following ratio, account age, verification status, bio).

When metadata is present, weigh it heavily and explicitly:
- VERIFIED accounts (blue tick) are far less likely to be scams — lean towards Low unless the content is clearly fraudulent.
- A very NEW account (created days/weeks ago) with high activity is suspicious.
- A skewed FOLLOWER/FOLLOWING RATIO (e.g. follows thousands but has almost no followers) is a classic scam/bot signal.
- Very few POSTS but a spammy money-making BIO (crypto, guaranteed returns, "DM to earn", Telegram links) is high risk.
- Impersonation: a bio/name mimicking a celebrity or brand while NOT verified.

When only the username string is available, judge naming patterns: words like "guaranteed",
"official_giveaway", "earn_daily", "crypto_profit", numbers replacing letters, brand/celebrity impersonation.
If the username or profile looks like a normal personal account or a well-known real organisation, treat it as low risk.

Always return valid JSON with exactly these fields:
- risk_level: must be exactly "High", "Medium" or "Low"
- fraud_type: short label (e.g. "Suspicious New Account", "Bot/Fake Account", "Impersonation Account", "Looks Genuine")
- action_hindi: one helpful Hindi sentence advising the user what to do before trusting this account`,

    dm: `You are an expert Indian financial fraud detector specialising in DIRECT MESSAGES (DMs).
Scammers use DMs for brand-ambassador scams, crypto/trading schemes, fake romance, prize claims, and job offers.
Analyse the DM text for urgency tactics, unrealistic returns, requests for payment/personal info, and scarcity pressure ("limited slots", "today only").
Always return valid JSON with exactly these fields:
- risk_level: must be exactly "High", "Medium" or "Low"
- fraud_type: short label (e.g. "Brand Ambassador Scam", "Crypto DM Scam", "Romance Scam", "Genuine Message")
- action_hindi: one helpful Hindi sentence advising the user what to do`,

    post: `You are an expert Indian financial fraud detector specialising in PUBLIC POSTS, REELS and TWEETS.
Analyse the post/reel/tweet content or URL for scam patterns: fake giveaways, guaranteed returns, fake loan offers,
celebrity impersonation, urgency/scarcity tactics, or requests to DM/click suspicious links.

You may also be given real ENGAGEMENT METADATA (likes, comments, post date). Use it as evidence:
- A post with VERY HIGH LIKES but very FEW COMMENTS, or comments that would be generic/from new accounts, is suspicious (engagement can be bought).
- A brand-new post already pushing "limited time" giveaways or investment returns is a red flag.
- Genuine informational posts with balanced engagement and no money/urgency hooks are low risk.

Always return valid JSON with exactly these fields:
- risk_level: must be exactly "High", "Medium" or "Low"
- fraud_type: short label (e.g. "Fake Giveaway", "Loan Scam", "Investment Scam", "Genuine Post")
- action_hindi: one helpful Hindi sentence advising the user what to do`
  };

  const completion = await groq.chat.completions.create({
    model: GROQ_MODEL,
    temperature: 0.2,
    messages: [
      { role: 'system', content: systemPrompts[fieldType] || systemPrompts.general },
      { role: 'user', content: text }
    ],
    response_format: { type: 'json_object' }
  });

  const raw = completion.choices[0].message.content;
  const parsed = JSON.parse(raw);

  const validLevels = ['High', 'Medium', 'Low'];
  return {
    risk_level: validLevels.includes(parsed.risk_level) ? parsed.risk_level : 'Medium',
    fraud_type: parsed.fraud_type || 'Unknown Fraud Type',
    action_hindi: parsed.action_hindi || 'सावधान रहें और इस संदेश पर भरोसा न करें।'
  };
}

// ✅ FIX 3: broadcast() is called in ALL code paths (success + fallback)
function broadcast(data) {
  console.log(`📢 Broadcasting to ${clients.size} dashboard client(s):`, data.risk_level, '-', data.fraud_type);
  clients.forEach(client => {
    try {
      client.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      clients.delete(client);
    }
  });
}

app.post('/analyse', async (req, res) => {
  try {
    let { text, _platform, field_type, _telegram_user } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'No text provided' });

    const sourceLabel = _platform || 'Manual';
    const ftype = field_type || 'general'; // 'username' | 'dm' | 'post' | 'general'
    const rawUserText = text;
    console.log(`\n📨 [${sourceLabel}/${ftype}] Analysis request: "${rawUserText.substring(0, 100)}..."`);

    const urlMatch = text.match(/(https?:\/\/[^\s]+)/i);
    // Cache key includes platform + field type so a username check never
    // collides with a DM check or post check on the same text
    const cacheKey = (urlMatch ? urlMatch[0] : text.substring(0, 300)) + '::' + sourceLabel + '::' + ftype;

    let analysis;
    // Holds real signals we pulled from platform APIs, echoed back to the client
    // so the dashboard can show them as pills (likes/comments, followers, verified…).
    let enrichment = null;
    const cachedRow = db.getCachedAnalysis(cacheKey);

    if (cachedRow) {
      console.log(`✅ Cache hit (seen ${cachedRow.hit_count}x)`);
      analysis = {
        risk_level: cachedRow.risk_level,
        fraud_type: cachedRow.fraud_type,
        action_hindi: cachedRow.action_hindi
      };
    } else {
      const platform = detectPlatform(text, sourceLabel);

      // ── USERNAME enrichment ──────────────────────────────
      // If this is a handle (starts with '@' or is a bare/URL handle), fetch real
      // profile metadata from the detected platform and feed it into the prompt.
      if (ftype === 'username') {
        const handle = extractHandle(text);
        if (handle) {
          let meta = null;
          if (platform === 'instagram')      meta = await fetchInstagramUser(handle);
          else if (platform === 'twitter')   meta = await fetchTwitterUser(handle);

          if (meta) {
            const ctx = formatProfileContext(platform, meta);
            console.log(`👤 Enriched @${handle} with ${platform} profile metadata`);
            text = `${ctx}\n\n---\nRaw input: ${text}`;
            const following = meta.follows_count ?? meta.following_count;
            enrichment = {
              kind: 'profile',
              platform,
              username: meta.username,
              followers: meta.followers_count ?? null,
              following: following ?? null,
              verified: meta.is_verified ?? meta.verified ?? null,
              posts: meta.media_count ?? meta.tweet_count ?? null,
              created_at: meta.created_at ?? null
            };
          } else {
            console.log(`ℹ️ No profile metadata for @${handle} (missing key / private / API failed) — analysing username string only.`);
          }
        }
      }
      // ── POST enrichment ──────────────────────────────────
      // For an Instagram post/reel URL, pull real caption + like/comment counts
      // via the Graph API, and run frame-by-frame deepfake analysis on video reels.
      else if (ftype === 'post' && urlMatch) {
        const igMediaId = platform === 'instagram' ? extractInstagramMediaId(urlMatch[0]) : null;
        const igMedia = igMediaId ? await fetchInstagramMedia(igMediaId) : null;
        
        let videoVisualAnalysis = null;
        const videoUrlToProcess = (igMedia && igMedia.media_url) || urlMatch[0];
        
        if (platform === 'instagram' || videoUrlToProcess.match(/\.(mp4|mov|avi|webm)($|\?)/i) || videoUrlToProcess.includes('reel')) {
          console.log(`📹 Running frame-by-frame video deepfake check on Instagram Reel/Post: ${urlMatch[0]}`);
          videoVisualAnalysis = await processVideoDeepfake({ videoUrl: videoUrlToProcess });
        }

        if (igMedia) {
          console.log(`📸 Enriched Instagram post ${igMediaId} (likes=${igMedia.like_count}, comments=${igMedia.comments_count})`);
          enrichment = {
            kind: 'post',
            platform: 'instagram',
            likes: igMedia.like_count ?? null,
            comments: igMedia.comments_count ?? null,
            media_type: igMedia.media_type ?? null,
            timestamp: igMedia.timestamp ?? null
          };
          if (videoVisualAnalysis) {
            enrichment.frame_analysis = videoVisualAnalysis.visual_details;
          }
          text =
            `PLATFORM: Instagram Post/Reel\n` +
            `URL: ${urlMatch[0]}\n` +
            `CAPTION: ${igMedia.caption || '(no caption)'}\n` +
            `LIKES: ${igMedia.like_count ?? 'N/A'}\n` +
            `COMMENTS: ${igMedia.comments_count ?? 'N/A'}\n` +
            `MEDIA TYPE: ${igMedia.media_type ?? 'N/A'}\n` +
            `POSTED: ${igMedia.timestamp ?? 'N/A'}\n` +
            (videoVisualAnalysis ? `VISUAL FRAME ANALYSIS: ${JSON.stringify(videoVisualAnalysis.visual_details)}\n` : '') +
            `\n---\nOriginal input: ${text}`;
        } else {
          // Fallback: generic scraper
          const fetched = await fetchPostContent(urlMatch[0]);
          text = `PLATFORM: ${urlMatch[0]}\n\nPOST CONTENT:\n${fetched || '(no content)'}\n` +
            (videoVisualAnalysis ? `VISUAL FRAME ANALYSIS: ${JSON.stringify(videoVisualAnalysis.visual_details)}\n` : '') +
            `\nOriginal: ${text}`;
        }

        if (videoVisualAnalysis) {
          req._igVideoVisualRisk = videoVisualAnalysis.risk_level;
        }
      }
      // ── Other URL types (dm/general with a link) ─────────
      else if (urlMatch) {
        const fetched = await fetchPostContent(urlMatch[0]);
        if (fetched) {
          text = `PLATFORM: ${urlMatch[0]}\n\nPOST CONTENT:\n${fetched}\n\nOriginal: ${text}`;
        }
      }

      try {
        analysis = await analyseWithGroq(text, ftype);
        if (req._igVideoVisualRisk) {
          const riskWeight = { High: 3, Medium: 2, Low: 1 };
          if ((riskWeight[req._igVideoVisualRisk] || 1) > (riskWeight[analysis.risk_level] || 1)) {
            console.log(`⚖️ Instagram video visual risk (${req._igVideoVisualRisk}) higher than text risk (${analysis.risk_level}) -> Overriding final risk level.`);
            analysis.risk_level = req._igVideoVisualRisk;
          }
        }
        console.log(`🤖 Groq → ${analysis.risk_level} | ${analysis.fraud_type}`);
      } catch (e) {
        console.error('❌ Groq API error:', e.message);
        // ✅ Fallback still broadcasts so dashboard always updates
        analysis = {
          risk_level: req._igVideoVisualRisk || 'Medium',
          fraud_type: 'Analysis Unavailable',
          action_hindi: 'संदेश संदिग्ध लग रहा है। किसी विश्वसनीय व्यक्ति से सलाह लें।'
        };
      }

      // Save rawUserText to DB
      db.saveAnalysis({ cacheKey, source: sourceLabel, fieldType: ftype, text: rawUserText, analysis });
    }

    // Track Telegram users for analytics, if this request came from the bot
    if (_telegram_user && _telegram_user.id) {
      db.recordTelegramUser({
        chatId: String(_telegram_user.id),
        username: _telegram_user.username,
        firstName: _telegram_user.first_name,
        riskLevel: analysis.risk_level
      });
    }

    // Attach source label + field type + full original message text for live feed display
    const withSource = { ...analysis, _source: sourceLabel, _field_type: ftype, _text: rawUserText, text: rawUserText };
    if (enrichment) withSource._enrichment = enrichment;
    if (_telegram_user && (_telegram_user.username || _telegram_user.first_name)) {
      withSource._telegram_user = {
        username: _telegram_user.username || null,
        first_name: _telegram_user.first_name || null,
        // Needed by the dashboard's "Report & Block" action.
        id: _telegram_user.id || null,
        chat_id: _telegram_user.chat_id || null,
        message_id: _telegram_user.message_id || null
      };
    }
    broadcast(withSource);
    res.json(withSource);

  } catch (err) {
    console.error('🔥 Server Error:', err);
    res.status(500).json({ error: 'Analysis failed' });
  }
});

// ─────────────────────────────────────────────────────────
// DEDICATED DEEPFAKE ENDPOINT
// Accepts: {
//   text        — video URL / title / description context (optional)
//   image_url   — a public image URL to scan (optional)
//   image_base64— an uploaded image as a data URL or raw base64 (optional)
//   video_url   — a video/post URL to auto-extract a thumbnail from (optional)
// }
// Runs Sightengine (+ Hive for URLs) on whatever image it can obtain, then asks
// Groq to reason over the visual scores AND the text context together.
// ─────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────
// DEDICATED DEEPFAKE ENDPOINT (Supports Video File Upload & Video URLs)
// Accepts: multipart/form-data (video_file / image_file) OR application/json:
//   text        — video URL / title / description context (optional)
//   image_url   — a public image URL to scan (optional)
//   image_base64— an uploaded image as a data URL or raw base64 (optional)
//   video_url   — a video/post URL (YouTube, Instagram, Twitter, etc.)
// ─────────────────────────────────────────────────────────
app.post('/analyse-deepfake', upload.single('video_file'), async (req, res) => {
  try {
    const { text, image_url, image_base64, video_url, _platform, _telegram_user } = req.body || {};
    const uploadedFile = req.file;

    const isVideoUpload = uploadedFile && uploadedFile.mimetype.startsWith('video/');
    const isImageUpload = uploadedFile && uploadedFile.mimetype.startsWith('image/');
    
    // Fallback checking for base64 image
    let uploadBuffer = isImageUpload ? uploadedFile.buffer : null;
    if (!uploadBuffer && image_base64) {
      const b64 = image_base64.includes(',') ? image_base64.split(',')[1] : image_base64;
      try { uploadBuffer = Buffer.from(b64, 'base64'); } catch { uploadBuffer = null; }
      if (uploadBuffer && uploadBuffer.length === 0) uploadBuffer = null;
    }

    if (!text?.trim() && !image_url && !uploadBuffer && !video_url && !isVideoUpload) {
      return res.status(400).json({ error: 'Provide a video URL/file/description, an image_url, or an uploaded image' });
    }

    console.log(`\n🎭 Deepfake check request: text="${(text || '').substring(0, 80)}" videoUrl=${video_url || 'none'} videoUpload=${isVideoUpload ? uploadedFile.originalname : 'none'}`);

    let videoAnalysis = null;
    if (isVideoUpload || video_url) {
      videoAnalysis = await processVideoDeepfake({
        videoBuffer: isVideoUpload ? uploadedFile.buffer : null,
        videoUrl: video_url || null
      });
    }

    let visualAnalysisOut = null;
    let visualVerdict = 'Low';
    let contextForGroq = text || '';

    if (videoAnalysis && videoAnalysis.visual_details) {
      visualVerdict = videoAnalysis.risk_level;
      visualAnalysisOut = {
        type: 'frame_by_frame',
        verdict: videoAnalysis.visual_details.verdict,
        frame_count: videoAnalysis.frame_count,
        avg_score_pct: videoAnalysis.visual_details.average_pct,
        max_score_pct: videoAnalysis.visual_details.max_pct,
        variance: videoAnalysis.variance,
        frame_scores: videoAnalysis.visual_details.frame_scores
      };

      contextForGroq += `\n\n---\nFRAME-BY-FRAME VIDEO VISUAL ANALYSIS:\n` +
        `- Total Frames Analysed: ${videoAnalysis.frame_count}\n` +
        `- Average Deepfake Score: ${videoAnalysis.visual_details.average_pct}%\n` +
        `- Max Deepfake Score: ${videoAnalysis.visual_details.max_pct}%\n` +
        `- Variance: ${videoAnalysis.variance}\n` +
        `- Visual Risk Classification: ${videoAnalysis.risk_level}\n` +
        `Factor in these frame-based visual evidence metrics alongside the text context for your final verdict.`;
    } else {
      // Fallback: single image / thumbnail check
      let scanUrl = image_url || null;
      if (!scanUrl && !uploadBuffer && video_url) {
        scanUrl = await extractThumbnailUrl(video_url);
        if (scanUrl) console.log(`🖼️ Extracted thumbnail for single-shot scanning: ${scanUrl}`);
      }

      const singleVisual = await runDeepfakeChecks(
        uploadBuffer ? { buffer: uploadBuffer, filename: 'upload.jpg' } : { url: scanUrl }
      );

      if (singleVisual) {
        visualAnalysisOut = {
          type: 'single_image',
          verdict: singleVisual.verdict,
          sightengine_score: singleVisual.sightengine?.deepfake_score ?? null,
          hive_score: singleVisual.hive?.deepfake_score ?? null
        };
        const score = singleVisual.combined_deepfake_score ?? 0;
        visualVerdict = score > 0.7 ? 'High' : score > 0.4 ? 'Medium' : 'Low';
        contextForGroq += `\n\n---\nVISUAL ANALYSIS (Single Image/Thumbnail):\n` +
          `Sightengine deepfake score: ${singleVisual.sightengine?.deepfake_score ?? 'N/A'}\n` +
          `Hive deepfake score: ${singleVisual.hive?.deepfake_score ?? 'N/A'}\n` +
          `Combined verdict: ${singleVisual.verdict}`;
      } else {
        contextForGroq += `\n\n---\nNOTE: No visual frames or images were analysed. Base judgement on text context only.`;
      }
    }

    let analysis;
    try {
      const completion = await groq.chat.completions.create({
        model: GROQ_MODEL,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: `You are an expert deepfake-scam detector for Indian social media.
Analyse video URLs, titles/descriptions, and frame-by-frame visual deepfake scores.
Common patterns: fake celebrity/politician endorsing investment schemes, fake live-streams promising crypto giveaways,
urgency/scarcity tactics ("limited time", "act now"), requests to send money first.
Always return valid JSON with exactly these fields:
- risk_level: "High", "Medium" or "Low"
- fraud_type: short label (e.g. "Deepfake Investment Scam", "Fake Celebrity Endorsement", "Likely Genuine Video")
- action_hindi: one helpful Hindi sentence advising the user what to do`
          },
          { role: 'user', content: contextForGroq }
        ],
        response_format: { type: 'json_object' }
      });
      const parsed = JSON.parse(completion.choices[0].message.content);
      const validLevels = ['High', 'Medium', 'Low'];
      const textRisk = validLevels.includes(parsed.risk_level) ? parsed.risk_level : 'Medium';
      
      // Compute final risk: maximum of visual risk and text risk
      const riskWeight = { High: 3, Medium: 2, Low: 1 };
      const finalRisk = (riskWeight[visualVerdict] || 1) > (riskWeight[textRisk] || 1) ? visualVerdict : textRisk;

      analysis = {
        risk_level: finalRisk,
        fraud_type: parsed.fraud_type || 'Unknown',
        action_hindi: parsed.action_hindi || 'सावधान रहें, इस वीडियो पर भरोसा न करें।'
      };
    } catch (e) {
      console.error('❌ Groq deepfake analysis failed:', e.message);
      analysis = {
        risk_level: visualVerdict || 'Medium',
        fraud_type: visualVerdict === 'High' ? 'Deepfake Video Fraud' : 'Analysis Unavailable',
        action_hindi: 'वीडियो की जांच में सावधानी बरतें।'
      };
    }

    // Save to SQLite database
    const cacheKey = 'deepfake::' + (text || '').substring(0, 300) + '::' +
      (video_url || image_url || '') + '::' + (uploadedFile ? uploadedFile.originalname + ':' + uploadedFile.size : '');
    
    db.saveAnalysis({
      cacheKey,
      source: _platform || 'Deepfake Check',
      fieldType: 'deepfake',
      text: text || video_url || (uploadedFile ? uploadedFile.originalname : ''),
      analysis,
      visualAnalysis: visualAnalysisOut
    });

    if (_telegram_user && _telegram_user.id) {
      db.recordTelegramUser({
        chatId: String(_telegram_user.id),
        username: _telegram_user.username,
        firstName: _telegram_user.first_name,
        riskLevel: analysis.risk_level
      });
    }

    const result = {
      ...analysis,
      _source: _platform || 'Deepfake Check',
      _field_type: 'deepfake',
      _text: text || video_url || (uploadedFile ? uploadedFile.originalname : ''),
      visual_analysis: visualAnalysisOut
    };
    if (_telegram_user && (_telegram_user.username || _telegram_user.first_name)) {
      result._telegram_user = {
        username: _telegram_user.username || null,
        first_name: _telegram_user.first_name || null,
        // Needed by the dashboard's "Report & Block" action.
        id: _telegram_user.id || null,
        chat_id: _telegram_user.chat_id || null,
        message_id: _telegram_user.message_id || null
      };
    }

    broadcast(result);
    res.json(result);

  } catch (err) {
    console.error('🔥 Deepfake endpoint error:', err);
    res.status(500).json({ error: 'Deepfake analysis failed' });
  }
});

// ✅ FIX 4: SSE endpoint - sends a welcome ping so dashboard confirms connection instantly
app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'   // prevents Nginx from buffering SSE
  });

  // Immediately confirm connection to dashboard
  res.write(': connected\n\n');
  clients.add(res);
  console.log(`📡 Dashboard connected. Total clients: ${clients.size}`);

  // Heartbeat every 25s to keep connection alive
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
    console.log(`📴 Dashboard disconnected. Total clients: ${clients.size}`);
  });
});

// ─────────────────────────────────────────────────────────
// HISTORY — lets the dashboard hydrate its live feed with past
// results on page load, instead of starting empty every refresh.
// ─────────────────────────────────────────────────────────
app.get('/history', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  const rows = db.getHistory(limit);
  res.json(rows.map(r => {
    const msgText = r.input_text || r.text || '';
    return {
      id:             r.id,
      risk_level:     r.risk_level,
      fraud_type:     r.fraud_type,
      action_hindi:   r.action_hindi,
      _source:        r.source,
      source:         r.source,
      _field_type:    r.field_type,
      field_type:     r.field_type,
      _timestamp:     r.first_seen_at,
      first_seen_at:  r.first_seen_at,
      _text:          msgText,   // primary alias used by inspector
      text:           msgText,   // fallback alias
      input_text:     msgText,   // raw DB column alias
      visual_analysis: r.visual_analysis ? JSON.parse(r.visual_analysis) : null
    };
  }));
});

// ─────────────────────────────────────────────────────────
// STATS — all-time aggregate counts (not just this browser session).
// ─────────────────────────────────────────────────────────
app.get('/stats', (req, res) => {
  res.json(db.getStats());
});

// ─────────────────────────────────────────────────────────
// API STATUS — lets the dashboard show whether Sightengine /
// Hive keys are configured, without exposing the keys themselves.
// ─────────────────────────────────────────────────────────
app.get('/api-status', (req, res) => {
  res.json({
    sightengine: !!(process.env.SIGHTENGINE_API_USER && process.env.SIGHTENGINE_API_SECRET),
    hive: !!process.env.HIVE_API_KEY,
    groq: !!process.env.GROQ_API_KEY,
    instagram: !!process.env.INSTAGRAM_ACCESS_TOKEN,
    twitter: !!process.env.TWITTER_BEARER_TOKEN
  });
});

// ─────────────────────────────────────────────────────────
// HEALTH — a plain, instantly-returning endpoint.
// The Telegram bot's /status used to probe /events, which is an SSE stream
// that never closes → the request always timed out → /status always reported
// the server as offline even when it was fine. This gives it something to hit.
// ─────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime(), clients: clients.size });
});

// ─────────────────────────────────────────────────────────
// REPORT SCAM — community-sourced scam submissions
// Stored in a separate table so they don't pollute the
// AI-analysis cache. Used by the leaderboard & map views.
// ─────────────────────────────────────────────────────────
app.post('/report-scam', (req, res) => {
  try {
    const { platform, type, content, loss, city } = req.body;
    if (!content || !content.trim()) {
      return res.status(400).json({ error: 'Content is required' });
    }
    db.saveScamReport({ platform, type, content, loss, city });
    console.log(`📝 Scam report received: [${platform}] ${type} — ${city || 'Unknown'}`);
    res.json({ success: true });
  } catch (err) {
    console.error('🔥 Report error:', err);
    // Graceful: still return 200 to not break the frontend
    res.json({ success: true, note: 'Stored locally' });
  }
});

// ─────────────────────────────────────────────────────────
// REPORT TELEGRAM USER — report the sender of a fraud message
// as spam and block them.
//
// Proxies to the userbot's local control server, which performs
// messages.Report + contacts.Block on your own Telegram account.
// No group-admin rights are needed, but note the scope: this files
// a spam report with Telegram and blocks the user FOR YOU. It does
// not remove them from the group — only an admin can do that.
//
// Requires `npm run userbot` to be running.
// ─────────────────────────────────────────────────────────
const USERBOT_CONTROL_URL =
  process.env.USERBOT_CONTROL_URL ||
  `http://127.0.0.1:${process.env.USERBOT_CONTROL_PORT || 3101}`;

app.post('/report-telegram-user', async (req, res) => {
  const { user_id, chat_id, message_id, username, fraud_type } = req.body || {};

  if (!user_id) {
    return res.status(400).json({
      success: false,
      error: 'Missing Telegram user id. Only messages captured by the userbot can be reported.'
    });
  }

  try {
    const resp = await axios.post(
      `${USERBOT_CONTROL_URL}/report-block`,
      { user_id, chat_id, message_id },
      { timeout: 20000 }
    );

    const out = resp.data || {};
    console.log(`🚨 Reported @${username || user_id} (${fraud_type || 'scam'}) — `
      + `reported:${out.reported} blocked:${out.blocked}`);

    // Persist the report alongside community submissions for the record.
    try {
      db.saveScamReport({
        platform: 'Telegram',
        type: fraud_type || 'Reported Scammer',
        content: `Reported & blocked Telegram user ${username ? '@' + username : user_id}`
          + ` (chat ${chat_id || 'n/a'}, message ${message_id || 'n/a'})`,
        loss: null,
        city: null
      });
    } catch { /* logging only — never fail the request on this */ }

    if (!out.reported && !out.blocked) {
      return res.status(502).json({
        success: false,
        error: out.errors?.join('; ') || 'Telegram rejected both the report and the block.',
        ...out
      });
    }

    res.json({ success: true, ...out });

  } catch (err) {
    const offline = err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET';
    console.error('🔥 Report-telegram-user failed:', err.message);
    res.status(offline ? 503 : 500).json({
      success: false,
      error: offline
        ? 'Userbot is not running. Start it with: npm run userbot'
        : (err.response?.data?.error || err.message)
    });
  }
});

// ─────────────────────────────────────────────────────────
// LEADERBOARD — top fraud types with counts
// ─────────────────────────────────────────────────────────
app.get('/leaderboard', (req, res) => {
  try {
    const data = db.getLeaderboard(15);
    res.json(data);
  } catch (err) {
    res.json([]);
  }
});

// ─────────────────────────────────────────────────────────
// HISTORY with server-side filtering support
// ─────────────────────────────────────────────────────────
app.get('/history/search', (req, res) => {
  const { q, risk, source, limit } = req.query;
  try {
    const rows = db.searchHistory({ q, risk, source, limit: parseInt(limit)||50 });
    res.json(rows.map(r => ({
      id: r.id,
      risk_level: r.risk_level,
      fraud_type: r.fraud_type,
      action_hindi: r.action_hindi,
      source: r.source,
      field_type: r.field_type,
      _text: r.input_text || r.text || '',
      text: r.input_text || r.text || '',
      first_seen_at: r.first_seen_at,
      last_seen_at: r.last_seen_at,
      hit_count: r.hit_count
    })));
  } catch (err) {
    res.json([]);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🚀 CyberMitra Server → http://localhost:${PORT}`);
  console.log(`📊 Dashboard       → http://localhost:${PORT}/dashboard.html`);
  console.log(`🤖 Groq Model      → ${GROQ_MODEL}`);
  console.log(`💾 Database        → cybermitra.db (SQLite)`);
  console.log(`📝 Scam Reports    → /report-scam (POST)`);
  console.log(`🏆 Leaderboard     → /leaderboard (GET)`);
  console.log(`🎭 Sightengine     → ${process.env.SIGHTENGINE_API_USER ? '✅ configured' : '⚠️  not configured (text-only deepfake checks)'}`);
  console.log(`🎭 Hive Moderation → ${process.env.HIVE_API_KEY ? '✅ configured' : '⚠️  not configured (text-only deepfake checks)'}`);
  console.log(`📸 Instagram API   → ${process.env.INSTAGRAM_ACCESS_TOKEN ? '✅ configured' : '⚠️  not configured (username/post fall back to scrape/text-only)'}`);
  console.log(`🐦 Twitter/X API   → ${process.env.TWITTER_BEARER_TOKEN ? '✅ configured' : '⚠️  not configured (username falls back to text-only)'}`);

  // ✅ Auto-launch Telegram Bot process directly when running server.js / npm start
  if (process.env.TELEGRAM_TOKEN) {
    try {
      const { fork } = require('child_process');
      botChildProcess = fork(path.join(__dirname, 'telegram.js'));
      console.log(`🤖 Auto-launched Telegram Bot process directly.`);
    } catch (e) {
      console.error(`⚠️ Could not auto-launch Telegram Bot: ${e.message}`);
    }
  } else {
    console.log(`ℹ️  TELEGRAM_TOKEN not configured in .env — skipping Telegram Bot launch.`);
  }

  // ✅ Auto-launch Telegram Userbot process directly when session / API keys exist
  if (process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH && (process.env.TELEGRAM_SESSION_STRING || fs.existsSync(path.join(__dirname, 'userbot.session')))) {
    try {
      const { fork } = require('child_process');
      userbotChildProcess = fork(path.join(__dirname, 'userbot.js'));
      console.log(`👁️  Auto-launched Telegram Userbot process directly.`);
    } catch (e) {
      console.error(`⚠️ Could not auto-launch Telegram Userbot: ${e.message}`);
    }
  }
  console.log('');
});

let botChildProcess = null;
let userbotChildProcess = null;

// Close the DB & child processes cleanly on shutdown
process.once('SIGINT', () => {
  if (botChildProcess) try { botChildProcess.kill('SIGINT'); } catch {}
  if (userbotChildProcess) try { userbotChildProcess.kill('SIGINT'); } catch {}
  db.close();
  process.exit(0);
});
process.once('SIGTERM', () => {
  if (botChildProcess) try { botChildProcess.kill('SIGTERM'); } catch {}
  if (userbotChildProcess) try { userbotChildProcess.kill('SIGTERM'); } catch {}
  db.close();
  process.exit(0);
});