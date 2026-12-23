// Uploads the rendered Short to YouTube with the Data API v3 using an OAuth2 refresh token.
import fs from 'node:fs';
import { google } from 'googleapis';
import { getConfig, log, withRetry } from './utils.js';

const STAGE = 'upload';
const VALID_PRIVACY = ['private', 'unlisted', 'public'];

function buildMetadata({ title, description, tags }) {
  const SUFFIX = ' #Shorts';
  let cleanTitle = title.replace(/#shorts/gi, '').replace(/\s+/g, ' ').trim();
  if (cleanTitle.length > 100 - SUFFIX.length) cleanTitle = cleanTitle.slice(0, 100 - SUFFIX.length - 3).trimEnd() + '...';
  const finalTitle = cleanTitle + SUFFIX;

  const hashtags = tags
    .slice(0, 3)
    .map((t) => '#' + t.replace(/[^\p{L}\p{N}_]/gu, ''))
    .filter((t) => t.length > 1);
  const finalDescription = [description.replace(/#shorts/gi, '').trim(), '', ['#Shorts', ...hashtags].join(' ')]
    .join('\n')
    .slice(0, 4900);

  // YouTube limits total tag characters to 500 (and each tag to 30). Keep a safe margin.
  const finalTags = [];
  let total = 0;
  for (const t of ['Shorts', ...tags]) {
    const tag = t.replace(/[<>]/g, '').trim();
    if (!tag || tag.length > 30 || finalTags.some((x) => x.toLowerCase() === tag.toLowerCase())) continue;
    if (total + tag.length + 2 > 450) break;
    finalTags.push(tag);
    total += tag.length + 2;
  }
  return { finalTitle, finalDescription, finalTags };
}

function isRetryable(err) {
  const status = err?.code ?? err?.response?.status;
  const reason = err?.errors?.[0]?.reason || err?.response?.data?.error?.errors?.[0]?.reason || '';
  if (/quotaExceeded|dailyLimitExceeded|uploadLimitExceeded|forbidden|unauthorized|invalid_grant|invalid_client/i.test(reason + ' ' + err?.message)) {
    return false; // retrying cannot help, and wastes quota
  }
  if (typeof status === 'number') return status >= 500 || status === 429 || status === 408;
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|aborted/i.test(String(err?.message));
}

function explain(err) {
  const msg = String(err?.message || err);
  if (/invalid_grant/i.test(msg)) {
    return 'The refresh token was rejected (invalid_grant). If your OAuth consent screen is in "Testing" mode, tokens expire after 7 days: publish the app to "In production", then run `npm run auth` again.';
  }
  if (/quotaExceeded|uploadLimitExceeded/i.test(msg)) {
    return 'YouTube API quota or daily upload limit reached. An upload costs ~1600 of the 10,000 free daily units; try again after midnight Pacific Time.';
  }
  if (/accessNotConfigured|has not been used|disabled/i.test(msg)) {
    return 'YouTube Data API v3 is not enabled for this Google Cloud project (see README step 3).';
  }
  return msg;
}

/**
 * @param {{videoFile:string, title:string, description:string, tags:string[]}} p
 * @returns {Promise<{id:string, url:string, privacyStatus:string}>}
 */
export async function uploadShort({ videoFile, title, description, tags }) {
  const cfg = getConfig();
  const { clientId, clientSecret, refreshToken } = cfg.youtube;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('CLIENT_ID, CLIENT_SECRET and REFRESH_TOKEN must be set in .env (run `npm run auth` first).');
  }
  if (!fs.existsSync(videoFile)) throw new Error(`Video file not found: ${videoFile}`);
  const privacyStatus = VALID_PRIVACY.includes(cfg.privacyStatus) ? cfg.privacyStatus : 'private';
  if (privacyStatus !== cfg.privacyStatus) log.warn(STAGE, `Invalid PRIVACY_STATUS "${cfg.privacyStatus}", using "private".`);

  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: refreshToken });
  const youtube = google.youtube({ version: 'v3', auth: oauth2 });

  const { finalTitle, finalDescription, finalTags } = buildMetadata({ title, description, tags });
  const sizeMb = (fs.statSync(videoFile).size / 1024 / 1024).toFixed(1);
  log.info(STAGE, `Uploading "${finalTitle}" (${sizeMb} MB, privacy=${privacyStatus})...`);

  try {
    const res = await withRetry(
      () =>
        youtube.videos.insert(
          {
            part: ['snippet', 'status'],
            notifySubscribers: false,
            requestBody: {
              snippet: {
                title: finalTitle,
                description: finalDescription,
                tags: finalTags,
                categoryId: cfg.categoryId,
                defaultLanguage: cfg.lang.code,
                defaultAudioLanguage: cfg.lang.code,
              },
              status: {
                privacyStatus,
                selfDeclaredMadeForKids: false,
                embeddable: true,
              },
            },
            // A fresh stream per attempt (a consumed stream cannot be re-read).
            media: { body: fs.createReadStream(videoFile) },
          },
          {
            onUploadProgress: (evt) => {
              const pct = Math.round((evt.bytesRead / fs.statSync(videoFile).size) * 100);
              if (pct % 25 === 0) process.stdout.write(`  upload ${pct}%\r`);
            },
          },
        ),
      {
        stage: STAGE,
        label: 'YouTube upload',
        retries: cfg.maxRetries,
        baseDelayMs: 5000,
        shouldRetry: isRetryable,
      },
    );
    const id = res.data.id;
    const url = `https://youtube.com/shorts/${id}`;
    log.info(STAGE, `Uploaded successfully: ${url}`);
    if (privacyStatus === 'private') {
      log.info(STAGE, 'Video is PRIVATE. Set PRIVACY_STATUS=public in .env once your API project is verified (see README).');
    }
    return { id, url, privacyStatus };
  } catch (err) {
    throw new Error(explain(err));
  }
}
