/**
 * ICSE PoDha Study Portal - Live API & Web Server
 * 
 * Provides:
 *  - GET /healthz            : Live health & configuration status (zero secrets exposed)
 *  - GET /api/config         : Public non-secret client configuration
 *  - GET /api/youtube-search : 24h server-cached ICSE video search (YouTube Data API v3 + curated fallback)
 *  - GET /api/files          : Sanitized flattened catalog list for search & browsing
 *  - GET /api/stream/:fileId : Direct streaming proxy for Telegram PDFs (rate-limited + same-origin protected)
 *  - GET /api/resolve/:fileId: Resolves Telegram file metadata (rate-limited + same-origin protected)
 *  - GET /api/catalog        : Sanitized hierarchical catalog from catalog.json
   *  - GET /api/stats          : Summary statistics (total files, folders, subjects)
 *  - GET & POST /api/ai-paper  : Signed-in CISCE AI Test Paper Generator (Supabase Auth + Quota + Gemini)
 *  - POST /api/files         : Ingest new files uploaded via Telegram bot in real-time
 *  - Static file serving     : Separated static frontend assets from ./public/ (Cloudflare Pages ready)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// Load local .env file if present (zero-dependency loader; production uses platform env vars)
(function loadLocalEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex === -1) continue;
      const key = line.slice(0, eqIndex).trim();
      let val = line.slice(eqIndex + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.warn('[Env] Failed to read .env file:', err.message);
  }
})();

const PORT = Number(process.env.PORT) || 3000;
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CATALOG_PATH = path.join(__dirname, 'catalog.json');
const SERVER_STARTED_AT = Date.now();

// Optional YouTube Data API v3 Key (server-side only; falls back to curated ICSE catalog when unset or quota exceeded)
const YOUTUBE_API_KEY = (process.env.YOUTUBE_API_KEY || '').trim();

// Telegram Bot Configuration (Kept secure on backend via environment variables, never hardcoded)
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
const TELEGRAM_CHANNEL_ID = (process.env.TELEGRAM_CHANNEL_ID || process.env.CHAT_ID || '').trim();
const TELEGRAM_CHANNEL_LINK = (process.env.TELEGRAM_CHANNEL_URL || process.env.TELEGRAM_CHANNEL_LINK || '').trim() || deriveTelegramChannelLink(TELEGRAM_CHANNEL_ID);

function deriveTelegramChannelLink(channelId) {
  if (!channelId) return '';
  if (channelId.startsWith('-100') && channelId.length > 4) {
    return `https://t.me/c/${channelId.slice(4)}`;
  }
  if (channelId.startsWith('@') && channelId.length > 1) {
    return `https://t.me/${channelId.slice(1)}`;
  }
  return '';
}

function getEffectiveBaseUrl(req) {
  if (BASE_URL) return BASE_URL;
  if (req && req.headers && req.headers.host) {
    const protoHeader = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = protoHeader || (req.socket && req.socket.encrypted ? 'https' : 'http');
    return `${proto}://${req.headers.host}`;
  }
  return '';
}

// Reverse Proxy Trust (matches Express `trust proxy = 1` for Render / reverse proxies)
const TRUST_PROXY_HOPS = Math.max(
  0,
  Number.isFinite(Number(process.env.TRUST_PROXY_HOPS))
    ? Math.floor(Number(process.env.TRUST_PROXY_HOPS))
    : 1
);

// ============================================================================
// ZERO-DEPENDENCY IN-MEMORY RATE LIMITER (Per-IP Sliding Window + Bounded Map)
// ============================================================================
const RATE_LIMIT_BUCKETS = new Map();
const MAX_RATE_LIMIT_ENTRIES = 10000;

const RATE_LIMIT_POLICIES = {
  stream: {
    key: 'stream',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_STREAM_MAX) || 600),
    message: 'Too many PDF stream requests. Please wait a moment before loading more pages.'
  },
  resolve: {
    key: 'resolve',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_RESOLVE_MAX) || 60),
    message: 'Too many document lookup requests. Please wait a moment and try again.'
  },
  ingest: {
    key: 'ingest',
    windowMs: 15 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_INGEST_MAX) || 30),
    message: 'Too many file ingest requests.'
  },
  youtubeSearch: {
    key: 'youtube-search',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_YOUTUBE_MAX) || 45),
    message: 'Too many video search requests. Please wait a moment and try again.'
  },
  aiPaper: {
    key: 'ai-paper',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_AI_PAPER_MAX) || 45),
    message: 'Too many test paper requests from this network. Please wait a moment and try again.'
  },
  aiEvaluate: {
    key: 'ai-evaluate',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_AI_EVAL_MAX) || 40),
    message: 'Too many script evaluation requests from this network. Please wait a moment and try again.'
  },
  billing: {
    key: 'billing',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_BILLING_MAX) || 60),
    message: 'Too many billing requests. Please wait a moment and try again.'
  }
};

const pagesFunctionModuleCache = new Map();
function loadPagesFunctionModule(relSegments) {
  const cacheKey = relSegments.join('/');
  if (!pagesFunctionModuleCache.has(cacheKey)) {
    const { pathToFileURL } = require('url');
    const modUrl = pathToFileURL(path.join(__dirname, 'functions', ...relSegments)).href;
    pagesFunctionModuleCache.set(cacheKey, import(modUrl));
  }
  return pagesFunctionModuleCache.get(cacheKey);
}

function dispatchPagesFunction(req, res, reqUrl, relSegments, handlerName, maxBodyBytes = 32 * 1024) {
  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  req.on('data', chunk => {
    totalBytes += chunk.length;
    if (totalBytes > maxBodyBytes) {
      aborted = true;
      res.writeHead(maxBodyBytes > 1024 * 1024 ? 400 : 413, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ error: 'Request payload exceeds allowed size limit.' }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (aborted) return;
    const rawBody = Buffer.concat(chunks).toString('utf8');
    loadPagesFunctionModule(relSegments)
      .then(mod => {
        const webHeaders = new Headers();
        for (const [hk, hv] of Object.entries(req.headers || {})) {
          if (Array.isArray(hv)) {
            webHeaders.set(hk, hv.join(', '));
          } else if (typeof hv === 'string') {
            webHeaders.set(hk, hv);
          }
        }
        const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
        const webRequest = new Request(reqUrl.toString(), {
          method: req.method,
          headers: webHeaders,
          body: hasBody ? rawBody : undefined
        });
        return mod[handlerName](webRequest, process.env);
      })
      .then(async webRes => {
        const outHeaders = {};
        webRes.headers.forEach((v, k) => {
          outHeaders[k] = v;
        });
        const bodyText = await webRes.text();
        if (!res.headersSent) {
          res.writeHead(webRes.status, outHeaders);
          res.end(bodyText);
        }
      })
      .catch(err => {
        console.error(`[PagesBridge:${handlerName}] Error:`, sanitizeErrorMessage(err && err.message));
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Internal server error handling request.' }));
        }
      });
  });
}

function getClientIp(req) {
  if (TRUST_PROXY_HOPS > 0 && req && req.headers && typeof req.headers['x-forwarded-for'] === 'string') {
    const parts = req.headers['x-forwarded-for']
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      // Pick the IP appended by our trusted reverse proxy hop (prevents client XFF spoofing)
      const idx = Math.max(0, parts.length - TRUST_PROXY_HOPS);
      return parts[idx];
    }
  }
  return (req && req.socket && req.socket.remoteAddress) || 'unknown';
}

function pruneRateLimitBuckets(now) {
  for (const [k, entry] of RATE_LIMIT_BUCKETS.entries()) {
    if (!entry || entry.resetAt <= now) {
      RATE_LIMIT_BUCKETS.delete(k);
    }
  }
  if (RATE_LIMIT_BUCKETS.size > MAX_RATE_LIMIT_ENTRIES) {
    const overflow = RATE_LIMIT_BUCKETS.size - MAX_RATE_LIMIT_ENTRIES;
    let removed = 0;
    for (const k of RATE_LIMIT_BUCKETS.keys()) {
      RATE_LIMIT_BUCKETS.delete(k);
      removed++;
      if (removed >= overflow) break;
    }
  }
}

function applyRateLimit(req, res, policy) {
  if (!policy) return true;
  const now = Date.now();
  if (RATE_LIMIT_BUCKETS.size > 500) {
    pruneRateLimitBuckets(now);
  }

  const clientIp = getClientIp(req);
  const bucketKey = `${policy.key}:${clientIp}`;
  let entry = RATE_LIMIT_BUCKETS.get(bucketKey);

  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + policy.windowMs };
    RATE_LIMIT_BUCKETS.set(bucketKey, entry);
  }

  entry.count += 1;
  const remaining = Math.max(0, policy.max - entry.count);
  const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

  res.setHeader('RateLimit-Limit', String(policy.max));
  res.setHeader('RateLimit-Remaining', String(remaining));
  res.setHeader('RateLimit-Reset', String(retryAfterSeconds));

  if (entry.count > policy.max) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    res.writeHead(429, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({
      ok: false,
      success: false,
      error: 'RATE_LIMITED',
      message: policy.message,
      retryAfterSeconds
    }));
    return false;
  }
  return true;
}

function sanitizeErrorMessage(msg) {
  if (!msg || typeof msg !== 'string') return 'Upstream service error';
  return msg
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, 'bot[REDACTED]')
    .replace(/([?&](?:api|key)=)[^&\s]+/gi, '$1[REDACTED]');
}

const PORTAL_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://i.ytimg.com https://lh3.googleusercontent.com https://*.googleusercontent.com",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://cdnjs.cloudflare.com https://cloudflareinsights.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'"
].join('; ');

function decodeBase64UrlJson(segment) {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function resolveSafeSupabaseConfig(env = process.env) {
  const disabled = {
    supabaseEnabled: false,
    supabaseUrl: null,
    supabasePublishableKey: null
  };

  const rawUrl = String((env && env.SUPABASE_URL) || '').trim();
  const rawKey = String((env && env.SUPABASE_PUBLISHABLE_KEY) || '').trim();
  if (!rawUrl || !rawKey) return disabled;

  let cleanUrl = null;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== 'https:' ||
      !host.endsWith('.supabase.co') ||
      host.length <= '.supabase.co'.length ||
      parsed.username ||
      parsed.password
    ) {
      return disabled;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    cleanUrl = `${parsed.origin}${cleanPath}`.replace(/\/+$/, '');
  } catch (_) {
    return disabled;
  }

  if (/\s/.test(rawKey)) return disabled;
  if (/^sb_secret_/i.test(rawKey)) return disabled;
  if (/service_role/i.test(rawKey)) return disabled;

  const jwtParts = rawKey.split('.');
  if (jwtParts.length === 3) {
    const payload = decodeBase64UrlJson(jwtParts[1]);
    if (!payload || typeof payload !== 'object') return disabled;
    if (String(payload.role || '').toLowerCase() === 'service_role') {
      return disabled;
    }
  }

  return {
    supabaseEnabled: true,
    supabaseUrl: cleanUrl,
    supabasePublishableKey: rawKey
  };
}

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', PORTAL_CSP);
  if (isSecureRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function getAllowedOrigins(req) {
  const origins = new Set();
  const effective = getEffectiveBaseUrl(req);
  if (effective) {
    try { origins.add(new URL(effective).origin.toLowerCase()); } catch (_) {}
  }
  if (BASE_URL) {
    try { origins.add(new URL(BASE_URL).origin.toLowerCase()); } catch (_) {}
  }
  if (req && req.headers && req.headers.host) {
    origins.add(`http://${req.headers.host}`.toLowerCase());
    origins.add(`https://${req.headers.host}`.toLowerCase());
  }
  return origins;
}

function isSameOriginMediaRequestAllowed(req) {
  const secFetchSite = (req.headers['sec-fetch-site'] || '').toLowerCase().trim();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
    return false;
  }

  const allowedOrigins = getAllowedOrigins(req);

  const originHeader = (req.headers.origin || '').trim();
  if (originHeader) {
    if (originHeader.toLowerCase() === 'null') return false;
    try {
      const parsedOrigin = new URL(originHeader).origin.toLowerCase();
      if (!allowedOrigins.has(parsedOrigin)) return false;
    } catch (_) {
      return false;
    }
  }

  const refererHeader = (req.headers.referer || '').trim();
  if (refererHeader) {
    try {
      const parsedRefOrigin = new URL(refererHeader).origin.toLowerCase();
      if (!allowedOrigins.has(parsedRefOrigin)) return false;
    } catch (_) {
      return false;
    }
  }

  return true;
}

function getSameOriginCorsOrigin(req) {
  const originHeader = (req && req.headers && req.headers.origin || '').trim();
  if (!originHeader || originHeader.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(originHeader);
    if (getAllowedOrigins(req).has(parsed.origin.toLowerCase())) {
      return parsed.origin;
    }
  } catch (_) {}
  return null;
}

function sanitizePublicFallbackUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.hostname.toLowerCase().includes('telegram.org')) return null;
    return parsed.href;
  } catch (_) {
    return null;
  }
}

function sanitizeCatalogTree(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const clean = {};
  for (const key of Object.keys(obj)) {
    if (key === 'files' && Array.isArray(obj[key])) {
      clean.files = obj[key]
        .filter(item => item && typeof item === 'object' && typeof item.fileId === 'string' && item.fileId.trim())
        .map(item => {
          const safeItem = {
            title: String(item.title || 'Untitled Document'),
            fileId: item.fileId.trim()
          };
          if (item.date) safeItem.date = String(item.date);
          if (typeof item.year === 'string' && item.year.trim()) {
            safeItem.year = item.year.trim().slice(0, 32);
          }
          if (typeof item.addedAt === 'string' && item.addedAt.trim()) {
            safeItem.addedAt = item.addedAt.trim().slice(0, 32);
          }
          if (item.isLargeFile) safeItem.isLargeFile = true;
          const safeFallback = sanitizePublicFallbackUrl(item.fallbackUrl);
          if (safeFallback) safeItem.fallbackUrl = safeFallback;
          if (typeof item.fileSize === 'number' && Number.isFinite(item.fileSize)) {
            safeItem.fileSize = item.fileSize;
          } else if (typeof item.size === 'number' && Number.isFinite(item.size)) {
            safeItem.fileSize = item.size;
          }
          return safeItem;
        });
    } else if (obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key])) {
      clean[key] = sanitizeCatalogTree(obj[key]);
    }
  }
  return clean;
}

function isSecureRequest(req) {
  if (TRUST_PROXY_HOPS > 0 && req && req.headers) {
    const protoHeader = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (protoHeader === 'https') return true;
  }
  if (req && req.socket && req.socket.encrypted) return true;
  if (BASE_URL && BASE_URL.toLowerCase().startsWith('https://')) return true;
  return false;
}

if (!TELEGRAM_BOT_TOKEN) {
  console.warn('[Config] WARNING: TELEGRAM_BOT_TOKEN is not set. Telegram streaming endpoints will fail until configured.');
}
if (!TELEGRAM_CHANNEL_ID) {
  console.warn('[Config] WARNING: TELEGRAM_CHANNEL_ID is not set.');
}

// Bounded In-Memory Cache for Telegram File Metadata (15-min TTL so PDF.js Range chunks don't re-hit getFile)
const filePathCache = new Map();
const fileMetaInFlight = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_FILE_PATH_CACHE_ENTRIES = 500;

function setBoundedFilePathCache(fileId, entry) {
  if (filePathCache.size >= MAX_FILE_PATH_CACHE_ENTRIES && !filePathCache.has(fileId)) {
    const oldestKey = filePathCache.keys().next().value;
    if (oldestKey) filePathCache.delete(oldestKey);
  }
  filePathCache.set(fileId, entry);
}

/**
 * Resolves Telegram { filePath, fileSize } by file_id with bounded caching & in-flight deduplication.
 * Only rejects with FILE_TOO_LARGE if Telegram's getFile API itself rejects with "file is too big".
 */
function resolveTelegramFileMeta(fileId) {
  const now = Date.now();
  const cached = filePathCache.get(fileId);
  if (cached && cached.expiresAt > now) {
    if (cached.isTooLarge) {
      const err = new Error('File exceeds Telegram Bot API transfer limit. Please open directly in Telegram.');
      err.code = 'FILE_TOO_LARGE';
      err.fileId = fileId;
      err.fileSize = cached.fileSize || null;
      return Promise.reject(err);
    }
    return Promise.resolve(cached);
  }

  if (!TELEGRAM_BOT_TOKEN) {
    return Promise.reject(new Error('Server misconfiguration: TELEGRAM_BOT_TOKEN environment variable is not set'));
  }

  if (fileMetaInFlight.has(fileId)) {
    return fileMetaInFlight.get(fileId);
  }

  const work = new Promise((resolve, reject) => {
    const apiUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`;
    https.get(apiUrl, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.ok && json.result && json.result.file_path) {
            const entry = {
              filePath: json.result.file_path,
              fileSize: typeof json.result.file_size === 'number' ? json.result.file_size : null,
              isTooLarge: false,
              expiresAt: Date.now() + CACHE_TTL_MS
            };
            setBoundedFilePathCache(fileId, entry);
            resolve(entry);
          } else {
            const description = String(json.description || '');
            if (description.toLowerCase().includes('file is too big') || (json.error_code === 400 && description.toLowerCase().includes('too big'))) {
              setBoundedFilePathCache(fileId, {
                isTooLarge: true,
                fileSize: null,
                expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS
              });
              const err = new Error('File exceeds Telegram Bot API transfer limit. Please open directly in Telegram.');
              err.code = 'FILE_TOO_LARGE';
              err.fileId = fileId;
              return reject(err);
            }
            reject(new Error(description || 'Telegram Bot API rejected getFile request'));
          }
        } catch (e) {
          reject(new Error(`Failed to parse Telegram API response: ${e.message}`));
        }
      });
    }).on('error', (err) => {
      reject(new Error(`Telegram API connection error: ${err.message}`));
    });
  });

  fileMetaInFlight.set(fileId, work);
  work.finally(() => {
    fileMetaInFlight.delete(fileId);
  }).catch(() => {});
  return work;
}

function resolveTelegramFilePath(fileId) {
  return resolveTelegramFileMeta(fileId).then(meta => meta.filePath);
}

/**
 * Streams binary PDF (GET or HEAD, full or 206 Partial Content Range) from Telegram CDN to client
 * without buffering in memory. Explicitly sets Accept-Ranges: bytes and Content-Length.
 */
function streamTelegramFile(meta, clientReq, clientRes) {
  const filePath = typeof meta === 'string' ? meta : meta.filePath;
  const knownFileSize = (meta && typeof meta.fileSize === 'number') ? meta.fileSize : null;
  const isHead = clientReq.method === 'HEAD';
  const fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`;

  const upstreamHeaders = {};
  if (clientReq.headers.range) {
    upstreamHeaders['Range'] = clientReq.headers.range;
  }

  let activeUpstreamRes = null;
  const tgReq = https.request(fileUrl, { method: isHead ? 'HEAD' : 'GET', headers: upstreamHeaders }, (tgRes) => {
    activeUpstreamRes = tgRes;

    // Handle HTTP Redirects if any
    if (tgRes.statusCode >= 300 && tgRes.statusCode < 400 && tgRes.headers.location) {
      tgRes.resume();
      const redirectReq = https.request(tgRes.headers.location, { method: isHead ? 'HEAD' : 'GET', headers: upstreamHeaders }, (redirectRes) => {
        activeUpstreamRes = redirectRes;
        pipeTelegramResponse(redirectRes, knownFileSize, isHead, clientReq, clientRes);
      });
      redirectReq.on('error', (err) => {
        console.error('[Stream] Redirect error:', sanitizeErrorMessage(err.message));
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          clientRes.end(JSON.stringify({ error: 'Failed to stream document from upstream CDN.' }));
        }
      });
      clientReq.on('close', () => redirectReq.destroy());
      redirectReq.end();
      return;
    }

    // Fallback if upstream CDN rejects HEAD directly when we already know exact fileSize from getFile
    if (isHead && tgRes.statusCode >= 400 && knownFileSize && !clientReq.headers.range) {
      tgRes.resume();
      const fallbackHeadHeaders = buildStreamResponseHeaders(null, knownFileSize, 200, clientReq);
      clientRes.writeHead(200, fallbackHeadHeaders);
      clientRes.end();
      return;
    }

    pipeTelegramResponse(tgRes, knownFileSize, isHead, clientReq, clientRes);
  });

  tgReq.on('error', (err) => {
    console.error('[Stream] Upstream connection error:', sanitizeErrorMessage(err.message));
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      clientRes.end(JSON.stringify({ error: 'Failed to connect to upstream document storage.' }));
    }
  });

  clientReq.on('close', () => {
    tgReq.destroy();
    if (activeUpstreamRes && !activeUpstreamRes.complete) {
      activeUpstreamRes.destroy();
    }
  });

  tgReq.end();
}

function buildStreamResponseHeaders(tgRes, knownFileSize, statusCode, clientReq) {
  const responseHeaders = {
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="study-document.pdf"',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=1800, no-transform',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Vary': 'Origin'
  };

  const allowedOrigin = getSameOriginCorsOrigin(clientReq);
  if (allowedOrigin) {
    responseHeaders['Access-Control-Allow-Origin'] = allowedOrigin;
    responseHeaders['Access-Control-Allow-Credentials'] = 'true';
    responseHeaders['Access-Control-Expose-Headers'] = 'Content-Length, Content-Range, Accept-Ranges';
  }

  if (tgRes && tgRes.headers['content-range']) {
    responseHeaders['Content-Range'] = tgRes.headers['content-range'];
  }
  if (tgRes && tgRes.headers['content-length']) {
    responseHeaders['Content-Length'] = tgRes.headers['content-length'];
  } else if (statusCode === 200 && knownFileSize && knownFileSize > 0) {
    responseHeaders['Content-Length'] = String(knownFileSize);
  }

  return responseHeaders;
}

function pipeTelegramResponse(tgRes, knownFileSize, isHead, clientReq, clientRes) {
  const statusCode = tgRes.statusCode || 200;
  if (statusCode >= 400 && statusCode !== 416) {
    tgRes.resume();
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      clientRes.end(JSON.stringify({ error: 'Upstream storage returned an error status.' }));
    }
    return;
  }

  const responseHeaders = buildStreamResponseHeaders(tgRes, knownFileSize, statusCode, clientReq);
  clientRes.writeHead(statusCode, responseHeaders);

  if (isHead || statusCode === 416) {
    tgRes.resume();
    clientRes.end();
    return;
  }

  tgRes.pipe(clientRes);
}

// Helper to flatten nested folder catalog into an array of file records
function flattenCatalog(obj, currentPath = '') {
  let files = [];
  if (!obj || typeof obj !== 'object') return files;

  for (const key of Object.keys(obj)) {
    if (key === 'files' && Array.isArray(obj[key])) {
      const cleanFolder = currentPath.replace(/^ICSE PoDha STUDY MATERIALS\s*[\/\\]?/, '').trim() || 'General';
      for (const item of obj[key]) {
        if (!item || !item.fileId) continue;
        
        let subject = 'General';
        const folderLower = cleanFolder.toLowerCase();
        if (folderLower.includes('physics') || folderLower.includes('phy')) subject = 'Physics';
        else if (folderLower.includes('chemistry') || folderLower.includes('chem')) subject = 'Chemistry';
        else if (folderLower.includes('biology') || folderLower.includes('bio')) subject = 'Biology';
        else if (folderLower.includes('math')) subject = 'Mathematics';
        else if (folderLower.includes('comp') || folderLower.includes('java')) subject = 'Computer Applications';
        else if (folderLower.includes('geo')) subject = 'Geography';
        else if (folderLower.includes('history') || folderLower.includes('civics')) subject = 'History & Civics';
        else if (folderLower.includes('english') || folderLower.includes('ep1') || folderLower.includes('ep2')) subject = 'English';
        else if (folderLower.includes('robotics') || folderLower.includes('rai')) subject = 'Robotics & AI';
        else if (folderLower.includes('top school') || folderLower.includes('prelim')) subject = 'Top Schools Prelims';
        else if (folderLower.includes('all books') || folderLower.includes('arihant') || folderLower.includes('oswaal') || folderLower.includes('educart')) subject = 'All Books';

        files.push({
          id: item.fileId,
          fileId: item.fileId,
          name: item.title || 'Untitled Document',
          folder: cleanFolder,
          subject: subject,
          description: `${item.title || 'Document'} in ${cleanFolder}`,
          date: item.date || '2026-11',
          year: typeof item.year === 'string' && item.year.trim() ? item.year.trim() : null,
          addedAt: typeof item.addedAt === 'string' && item.addedAt.trim() ? item.addedAt.trim() : null,
          isLargeFile: Boolean(item.isLargeFile),
          fallbackUrl: sanitizePublicFallbackUrl(item.fallbackUrl),
          fileSize: item.fileSize || item.size || null
        });
      }
    } else if (typeof obj[key] === 'object' && obj[key] !== null) {
      const nextPath = currentPath ? `${currentPath} / ${key}` : key;
      files = files.concat(flattenCatalog(obj[key], nextPath));
    }
  }
  return files;
}

// Read current catalog from disk
function readCatalog() {
  try {
    if (!fs.existsSync(CATALOG_PATH)) return {};
    const raw = fs.readFileSync(CATALOG_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('Error reading catalog.json:', err.message);
    return {};
  }
}

// Helper to look up a specific file record in the catalog hierarchy by fileId
function findInCatalog(fileId) {
  const catalog = readCatalog();
  function search(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj.files)) {
      for (const item of obj.files) {
        if (item && item.fileId === fileId) {
          return item;
        }
      }
    }
    for (const key of Object.keys(obj)) {
      if (key !== 'files') {
        const found = search(obj[key]);
        if (found) return found;
      }
    }
    return null;
  }
  return search(catalog);
}

// Append or update a file in the catalog
function insertFileIntoCatalog(fileRecord) {
  const catalog = readCatalog();
  const folderPath = fileRecord.folder || 'General';
  const parts = folderPath.split(/[\/\\]/).map(p => p.trim()).filter(Boolean);

  let curr = catalog;
  for (const part of parts) {
    if (!curr[part] || typeof curr[part] !== 'object') {
      curr[part] = {};
    }
    curr = curr[part];
  }

  if (!Array.isArray(curr.files)) {
    curr.files = [];
  }

  const fileData = {
    title: fileRecord.title || fileRecord.name,
    fileId: fileRecord.fileId
  };
  if (typeof fileRecord.year === 'string' && fileRecord.year.trim()) fileData.year = fileRecord.year.trim();
  if (typeof fileRecord.addedAt === 'string' && fileRecord.addedAt.trim()) fileData.addedAt = fileRecord.addedAt.trim();
  if (fileRecord.isLargeFile) fileData.isLargeFile = fileRecord.isLargeFile;
  if (fileRecord.fallbackUrl) fileData.fallbackUrl = fileRecord.fallbackUrl;
  if (fileRecord.fileSize) fileData.fileSize = fileRecord.fileSize;

  const existingIdx = curr.files.findIndex(f => f.fileId === fileRecord.fileId);
  if (existingIdx >= 0) {
    curr.files[existingIdx] = Object.assign(curr.files[existingIdx], fileData);
  } else {
    curr.files.push(fileData);
  }

  fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 2), 'utf8');
  return true;
}

// MIME types for static assets
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// ============================================================================
// SERVER-CACHED YOUTUBE VIDEO SEARCH (24H TTL FOR 100/DAY FREE QUOTA)
// ============================================================================
const youtubeSearchCache = new Map();
const youtubeInFlight = new Map();
const YOUTUBE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const YOUTUBE_QUOTA_FALLBACK_TTL_MS = 15 * 60 * 1000; // 15 minutes when quota/upstream errors occur
const MAX_YOUTUBE_CACHE_ENTRIES = 1000;

function normalizeYoutubeQuery(rawQuery) {
  return String(rawQuery || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 100);
}

const CURATED_ICSE_VIDEOS = [
  {
    videoId: 'MCOOJymaubo',
    title: 'Calorimetry Complete Chapter in One Shot | Class 10 Physics | ICSE Board',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'Physics',
    tags: ['physics', 'calorimetry', 'heat', 'specific heat', 'latent heat', 'numericals', 'one shot']
  },
  {
    videoId: '428ft-CQwpM',
    title: 'Refraction of Light at Plane Surfaces Complete Chapter | ICSE Class 10 Physics',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'Physics',
    tags: ['physics', 'refraction', 'light', 'optics', 'prism', 'critical angle', 'tir', 'ray diagram']
  },
  {
    videoId: 'ac_2nsn6pNI',
    title: 'Electricity Full Chapter in 30 Mins — Important Concepts & Questions | ICSE Class 10',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'Physics',
    tags: ['physics', 'electricity', 'current', 'circuits', 'resistance', 'ohm', 'power']
  },
  {
    videoId: 'n6mqxJEp06c',
    title: 'Organic Chemistry One Shot | Complete Chapter Revision | ICSE Class 10 Chemistry',
    channel: 'Sir Tarun Rupani',
    subject: 'Chemistry',
    tags: ['chemistry', 'organic', 'iupac', 'alkanes', 'alkenes', 'alkynes', 'alcohols', 'carboxylic']
  },
  {
    videoId: 'eZxqMDr6cwE',
    title: 'Study of Compounds — Ammonia, Nitric & Sulphuric Acid in One Shot | ICSE Class 10',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'Chemistry',
    tags: ['chemistry', 'compounds', 'ammonia', 'nitric acid', 'sulphuric acid', 'hcl', 'haber', 'ostwald']
  },
  {
    videoId: 'xpM28trfzSo',
    title: 'Genetics: Some Basic Fundamentals Complete Chapter | ICSE Class 10 Biology',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'Biology',
    tags: ['biology', 'genetics', 'mendel', 'punnett', 'chromosomes', 'inheritance', 'dna']
  },
  {
    videoId: 'Ld4AJz2ayww',
    title: 'Circulatory System Complete Chapter | ICSE Class 10 Biology',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'Biology',
    tags: ['biology', 'circulatory', 'heart', 'blood', 'double circulation', 'diagrams']
  },
  {
    videoId: 'TGT0rQRGoiw',
    title: 'Master Trigonometry in One Shot — ICSE Class 10 Maths in 30 Minutes',
    channel: 'ICSE 9 & 10 by Unacademy',
    subject: 'Mathematics',
    tags: ['maths', 'mathematics', 'trigonometry', 'identities', 'heights and distances']
  },
  {
    videoId: 'JwLBFvw5owU',
    title: 'Matrices One Shot | ICSE Class 10 Maths | PYQs & Competency Questions',
    channel: 'Clarify Knowledge',
    subject: 'Mathematics',
    tags: ['maths', 'mathematics', 'matrices', 'algebra', 'multiplication', 'pyqs']
  },
  {
    videoId: 'ETzNsabQ26M',
    title: 'Complete Topography in One Shot — 10 Marks Guaranteed | ICSE Class 10 Geography',
    channel: 'ICSE 9 & 10 by Unacademy',
    subject: 'Geography',
    tags: ['geography', 'topography', 'toposheet', 'g43s7', 'g43s10', 'grid reference', 'map']
  },
  {
    videoId: 'QqI-D79u794',
    title: 'Objects & OOP in Java Explained with Examples | ICSE Computer Applications',
    channel: 'SkillUni By Abbas',
    subject: 'Computer Applications',
    tags: ['computer', 'java', 'oop', 'objects', 'classes', 'bluej', 'programming']
  },
  {
    videoId: 'RcFDrt8YSug',
    title: 'The First War of Independence 1857 Complete Chapter | ICSE Class 10 History',
    channel: 'ICSE Wallah 9 & 10',
    subject: 'History & Civics',
    tags: ['history', 'civics', '1857', 'revolt', 'independence', 'nationalism']
  },
  {
    videoId: 'V-RO5dFTaf4',
    title: 'Julius Caesar Act 3 Complete Explanation & Scene Analysis | ICSE Class 10 English',
    channel: 'ICSE Class 9 & 10',
    subject: 'English',
    tags: ['english', 'literature', 'julius caesar', 'act 3', 'shakespeare', 'drama', 'treasure chest']
  }
];

function decodeBasicEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#039;|&apos;/g, "'")
    .trim();
}

function formatVideoCard(entry) {
  const id = String(entry.videoId || '').trim();
  return {
    videoId: id,
    title: decodeBasicEntities(entry.title || 'ICSE Study Lecture'),
    channel: decodeBasicEntities(entry.channel || 'ICSE Educator'),
    subject: entry.subject || 'ICSE Class 10',
    thumbnailUrl: `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`,
    watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`
  };
}

function searchCuratedIcseVideos(rawQuery) {
  const q = String(rawQuery || '').toLowerCase().trim();
  if (!q) {
    return CURATED_ICSE_VIDEOS.slice(0, 9).map(formatVideoCard);
  }
  const keywords = q.split(/\s+/).filter(Boolean);
  const scored = CURATED_ICSE_VIDEOS.map(video => {
    const haystack = `${video.title} ${video.subject} ${video.channel} ${(video.tags || []).join(' ')}`.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (video.subject.toLowerCase().includes(kw)) score += 4;
      if ((video.tags || []).some(t => t.includes(kw))) score += 3;
      if (video.title.toLowerCase().includes(kw)) score += 3;
      else if (haystack.includes(kw)) score += 1;
    }
    return { video, score };
  }).filter(entry => entry.score > 0);

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 9).map(entry => formatVideoCard(entry.video));
}

function fetchYoutubeApiSearch(normalizedQuery) {
  return new Promise((resolve, reject) => {
    if (!YOUTUBE_API_KEY) {
      return resolve(null);
    }
    const cleanQ = normalizeYoutubeQuery(normalizedQuery);
    const scopedQ = cleanQ
      ? (/icse/i.test(cleanQ) ? cleanQ : `ICSE Class 10 ${cleanQ}`)
      : 'ICSE Class 10 one shot revision';

    const apiUrl =
      `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&safeSearch=strict&maxResults=9&relevanceLanguage=en` +
      `&q=${encodeURIComponent(scopedQ)}&key=${encodeURIComponent(YOUTUBE_API_KEY)}`;

    https.get(apiUrl, (apiRes) => {
      let body = '';
      apiRes.on('data', chunk => { body += chunk; });
      apiRes.on('end', () => {
        if (apiRes.statusCode !== 200) {
          let reason = '';
          try {
            const errJson = JSON.parse(body);
            reason = (errJson && errJson.error && errJson.error.errors && errJson.error.errors[0] && errJson.error.errors[0].reason) || '';
          } catch (_) {}
          const err = new Error(`YouTube API status ${apiRes.statusCode}${reason ? ` (${reason})` : ''}`);
          err.statusCode = apiRes.statusCode;
          err.reason = reason;
          err.isQuotaError = apiRes.statusCode === 403 || /quota|limit/i.test(reason);
          return reject(err);
        }
        try {
          const parsed = JSON.parse(body);
          const items = Array.isArray(parsed.items) ? parsed.items : [];
          const cards = items
            .filter(it => it && it.id && typeof it.id.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(it.id.videoId))
            .map(it => formatVideoCard({
              videoId: it.id.videoId,
              title: it.snippet && it.snippet.title,
              channel: it.snippet && it.snippet.channelTitle,
              subject: cleanQ ? cleanQ.replace(/\b\w/g, c => c.toUpperCase()) : 'ICSE Class 10'
            }));
          resolve(cards);
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

async function resolveYoutubeSearch(rawQuery) {
  const normalizedQ = normalizeYoutubeQuery(rawQuery);
  const cacheKey = `${YOUTUBE_API_KEY ? 'api' : 'curated'}:${normalizedQ}`;
  const now = Date.now();

  const cached = youtubeSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { items: cached.items, source: cached.source, cached: true, query: normalizedQ };
  }

  if (youtubeInFlight.has(cacheKey)) {
    return youtubeInFlight.get(cacheKey);
  }

  const workPromise = (async () => {
    if (YOUTUBE_API_KEY) {
      try {
        const apiItems = await fetchYoutubeApiSearch(normalizedQ);
        if (Array.isArray(apiItems) && apiItems.length > 0) {
          if (youtubeSearchCache.size >= MAX_YOUTUBE_CACHE_ENTRIES) {
            const oldestKey = youtubeSearchCache.keys().next().value;
            if (oldestKey) youtubeSearchCache.delete(oldestKey);
          }
          youtubeSearchCache.set(cacheKey, {
            items: apiItems,
            source: 'youtube-api',
            expiresAt: Date.now() + YOUTUBE_CACHE_TTL_MS
          });
          return { items: apiItems, source: 'youtube-api', cached: false, query: normalizedQ };
        }
      } catch (err) {
        console.warn('[YouTubeSearch] Falling back to curated ICSE catalog:', sanitizeErrorMessage(err.message));
      }
    }

    const curatedItems = searchCuratedIcseVideos(normalizedQ);
    const fallbackTtl = YOUTUBE_API_KEY ? YOUTUBE_QUOTA_FALLBACK_TTL_MS : YOUTUBE_CACHE_TTL_MS;
    if (youtubeSearchCache.size >= MAX_YOUTUBE_CACHE_ENTRIES) {
      const oldestKey = youtubeSearchCache.keys().next().value;
      if (oldestKey) youtubeSearchCache.delete(oldestKey);
    }
    youtubeSearchCache.set(cacheKey, {
      items: curatedItems,
      source: 'curated-icse',
      expiresAt: Date.now() + fallbackTtl
    });
    return { items: curatedItems, source: 'curated-icse', cached: false, query: normalizedQ };
  })();

  youtubeInFlight.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    youtubeInFlight.delete(cacheKey);
  }
}

// Lightweight cached catalog count for fast, unthrottled /healthz responses
let cachedHealthCatalogCount = { mtimeMs: -1, count: 0 };
function getFastCatalogFileCount() {
  try {
    if (!fs.existsSync(CATALOG_PATH)) return 0;
    const stat = fs.statSync(CATALOG_PATH);
    if (cachedHealthCatalogCount.mtimeMs === stat.mtimeMs) {
      return cachedHealthCatalogCount.count;
    }
    const count = flattenCatalog(readCatalog()).length;
    cachedHealthCatalogCount = { mtimeMs: stat.mtimeMs, count };
    return count;
  } catch (_) {
    return 0;
  }
}

const server = http.createServer((req, res) => {
  const effectiveBase = getEffectiveBaseUrl(req) || 'https://podha.invalid';
  const reqUrl = new URL(req.url, effectiveBase);
  const pathname = reqUrl.pathname;

  // Apply explicit security headers to every response
  applySecurityHeaders(req, res);

  // Scoped Same-Origin CORS (never wildcard '*' on authenticated/streamed routes)
  const sameOriginCors = getSameOriginCorsOrigin(req);
  if (sameOriginCors) {
    res.setHeader('Access-Control-Allow-Origin', sameOriginCors);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, Range, Content-Type, Accept, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  if (req.method === 'OPTIONS') {
    if ((pathname.startsWith('/api/stream') || pathname.startsWith('/api/resolve')) && !isSameOriginMediaRequestAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin access is not permitted.' }));
      return;
    }
    res.writeHead(204);
    res.end();
    return;
  }

  // --- HEALTH CHECK: GET /healthz (Lightweight & Unthrottled) ---
  if (pathname === '/healthz' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      status: 'ok',
      runtime: 'node-local',
      service: 'icse-podha-portal',
      uptimeSeconds: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
      timestamp: new Date().toISOString(),
      catalogFiles: getFastCatalogFileCount(),
      config: {
        telegramBotConfigured: Boolean(TELEGRAM_BOT_TOKEN),
        telegramChannelConfigured: Boolean(TELEGRAM_CHANNEL_ID),
        youtubeApiConfigured: Boolean(YOUTUBE_API_KEY),
        baseUrlConfigured: Boolean(BASE_URL)
      }
    }));
    return;
  }

  // --- API: GET /api/config (Public non-secret client configuration) ---
  if (pathname === '/api/config' && req.method === 'GET') {
    const origin = getEffectiveBaseUrl(req);
    const safeTelegramLink = TELEGRAM_CHANNEL_LINK && TELEGRAM_CHANNEL_LINK.startsWith('https://t.me/')
      ? TELEGRAM_CHANNEL_LINK
      : null;
    const supabaseConfig = resolveSafeSupabaseConfig(process.env);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      baseUrl: origin,
      telegramChannelLink: safeTelegramLink,
      ...supabaseConfig
    }));
    return;
  }

  // --- LEGACY REDIRECT: /verify.html -> / (Ad-wall removed) ---
  if (pathname === '/verify.html' || pathname === '/verify') {
    res.writeHead(302, { 'Location': '/', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  // --- API: GET & HEAD /api/stream/:fileId (Live Telegram PDF Range Proxy - Direct Open Access + Same-Origin + Rate Limited) ---
  if (pathname.startsWith('/api/stream') && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.stream)) return;
    if (!isSameOriginMediaRequestAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin hotlinking to PDF streams is not permitted.' }));
      return;
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    let fileId = reqUrl.searchParams.get('fileId');
    if (!fileId && pathname.startsWith('/api/stream/')) {
      fileId = decodeURIComponent(pathname.replace('/api/stream/', '').trim());
    }

    if (!fileId) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: 'Missing fileId parameter' }));
      return;
    }

    resolveTelegramFileMeta(fileId)
      .then(meta => {
        streamTelegramFile(meta, req, res);
      })
      .catch(err => {
        console.error(`Streaming error for fileId [${fileId}]:`, sanitizeErrorMessage(err.message));
        if (!res.headersSent) {
          if (err.code === 'FILE_TOO_LARGE') {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
              error: 'FILE_TOO_LARGE',
              message: 'File exceeds Telegram Bot API transfer limit. Open directly in Telegram for full access.',
              fileId: fileId,
              fileSize: err.fileSize || null,
              telegramLink: TELEGRAM_CHANNEL_LINK || null
            }));
          } else {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
              error: 'Failed to resolve document stream.',
              fileId: fileId
            }));
          }
        }
      });
    return;
  }

  // --- API: GET /api/resolve/:fileId (Metadata Resolver - Direct Open Access + Same-Origin + Rate Limited) ---
  if (pathname.startsWith('/api/resolve') && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.resolve)) return;
    if (!isSameOriginMediaRequestAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin access to document resolver is not permitted.' }));
      return;
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    let fileId = reqUrl.searchParams.get('fileId');
    if (!fileId && pathname.startsWith('/api/resolve/')) {
      fileId = decodeURIComponent(pathname.replace('/api/resolve/', '').trim());
    }

    if (!fileId) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Missing fileId parameter' }));
      return;
    }

    resolveTelegramFileMeta(fileId)
      .then(meta => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          fileId,
          fileSize: meta ? meta.fileSize : null,
          streamUrl: `/api/stream/${encodeURIComponent(fileId)}`
        }));
      })
      .catch(err => {
        console.error(`Resolve error for fileId [${fileId}]:`, sanitizeErrorMessage(err.message));
        if (err.code === 'FILE_TOO_LARGE') {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            ok: false,
            error: 'FILE_TOO_LARGE',
            message: 'File exceeds Telegram Bot API transfer limit. Open directly in Telegram.',
            fileId,
            fileSize: err.fileSize || null,
            telegramLink: TELEGRAM_CHANNEL_LINK || null
          }));
        } else {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'Failed to resolve document metadata.', fileId }));
        }
      });
    return;
  }

  // --- API: GET & POST /api/ai-paper (Signed-In CISCE Auto Test Paper Generator — Full Parity with Pages Function) ---
  if (pathname === '/api/ai-paper' && (req.method === 'GET' || req.method === 'POST')) {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.aiPaper)) return;
    dispatchPagesFunction(req, res, reqUrl, ['api', 'ai-paper.js'], 'handleAiPaperRequest', 32 * 1024);
    return;
  }

  // --- API: GET, POST & DELETE /api/ai-evaluate (Signed-In CISCE Handwritten Script Evaluator & Analytics) ---
  if (pathname === '/api/ai-evaluate' && (req.method === 'GET' || req.method === 'POST' || req.method === 'DELETE')) {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.aiEvaluate)) return;
    dispatchPagesFunction(req, res, reqUrl, ['api', 'ai-evaluate.js'], 'handleAiEvaluateRequest', Math.floor(7.6 * 1024 * 1024));
    return;
  }

  // --- API: GET /api/billing/status, POST /api/billing/create-link, POST /api/billing/webhook ---
  if (pathname === '/api/billing/status' && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.billing)) return;
    dispatchPagesFunction(req, res, reqUrl, ['api', 'billing', 'status.js'], 'handleBillingStatusRequest', 8 * 1024);
    return;
  }
  if (pathname === '/api/billing/create-link' && req.method === 'POST') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.billing)) return;
    dispatchPagesFunction(req, res, reqUrl, ['api', 'billing', 'create-link.js'], 'handleBillingCreateLinkRequest', 16 * 1024);
    return;
  }
  if (pathname === '/api/billing/webhook' && req.method === 'POST') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.billing)) return;
    dispatchPagesFunction(req, res, reqUrl, ['api', 'billing', 'webhook.js'], 'handleBillingWebhookRequest', 256 * 1024);
    return;
  }

  // --- API: GET /api/youtube-search?q= (Server-cached + Curated ICSE fallback) ---
  if (pathname === '/api/youtube-search' && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.youtubeSearch)) return;
    const rawQuery = reqUrl.searchParams.get('q') || '';
    resolveYoutubeSearch(rawQuery)
      .then(result => {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300, stale-while-revalidate=900'
        });
        res.end(JSON.stringify({
          ok: true,
          query: result.query,
          source: result.source,
          cached: result.cached,
          items: result.items
        }));
      })
      .catch(err => {
        console.error('[YouTubeSearch] Unexpected error:', sanitizeErrorMessage(err.message));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=120'
        });
        res.end(JSON.stringify({
          ok: true,
          query: rawQuery,
          source: 'curated-icse',
          cached: false,
          items: searchCuratedIcseVideos(rawQuery)
        }));
      });
    return;
  }

  // --- API: GET /api/files (Sanitized catalog metadata for edge-speed search & browsing) ---
  if (pathname === '/api/files' && req.method === 'GET') {
    const catalog = readCatalog();
    const files = flattenCatalog(catalog);

    // Server-side search filter support
    const query = (reqUrl.searchParams.get('q') || '').toLowerCase().trim();
    let result = files;
    if (query) {
      const keywords = query.split(/\s+/);
      result = files.filter(f => {
        const fn = (f.name || '').toLowerCase();
        const fo = (f.folder || '').toLowerCase();
        const fd = (f.description || '').toLowerCase();
        return keywords.every(kw => fn.includes(kw) || fo.includes(kw) || fd.includes(kw));
      });
    }

    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=120, stale-while-revalidate=600'
    });
    res.end(JSON.stringify(result));
    return;
  }

  // --- API: GET /api/catalog (Sanitized hierarchical catalog) ---
  if (pathname === '/api/catalog' && req.method === 'GET') {
    const catalog = sanitizeCatalogTree(readCatalog());
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=1800'
    });
    res.end(JSON.stringify(catalog));
    return;
  }

  // --- API: GET /api/stats ---
  if (pathname === '/api/stats' && req.method === 'GET') {
    const catalog = readCatalog();
    const files = flattenCatalog(catalog);
    const subjects = new Set(files.map(f => f.subject));
    const folders = new Set(files.map(f => f.folder));

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      totalFiles: files.length,
      totalFolders: folders.size,
      totalSubjects: subjects.size,
      subjects: Array.from(subjects)
    }));
    return;
  }

  // --- API: POST /api/files (Ingest from Telegram Bot - Rate Limited + Body Cap) ---
  if (pathname === '/api/files' && req.method === 'POST') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.ingest)) return;
    let body = '';
    let aborted = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 64 * 1024) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const data = JSON.parse(body);
        if (!data.fileId || (!data.title && !data.name)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Missing required fields: fileId and title/name' }));
          return;
        }

        insertFileIntoCatalog(data);
        res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, message: 'File cataloged successfully' }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
      }
    });
    return;
  }

  // --- STATIC FRONTEND SERVING (Separated into ./public for Cloudflare Pages parity) ---
  const rawPathBeforeNorm = String(req.url || '').split('?')[0];
  let decodedRawPath = rawPathBeforeNorm;
  try {
    decodedRawPath = decodeURIComponent(rawPathBeforeNorm);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // Strict path-traversal guard before URL normalization
  if (
    rawPathBeforeNorm.includes('..') ||
    decodedRawPath.includes('..') ||
    rawPathBeforeNorm.includes('\\') ||
    decodedRawPath.includes('\\') ||
    decodedRawPath.includes('\0')
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  const STATIC_PAGE_ROUTES = {
    '/': '/index.html',
    '/index.html': '/index.html',
    '/vault': '/vault.html',
    '/vault.html': '/vault.html',
    '/prep': '/prep.html',
    '/prep.html': '/prep.html',
    '/papers': '/papers.html',
    '/papers.html': '/papers.html',
    '/evaluate': '/evaluate.html',
    '/evaluate.html': '/evaluate.html',
    '/goals': '/goals.html',
    '/goals.html': '/goals.html',
    '/videos': '/videos.html',
    '/videos.html': '/videos.html',
    '/dashboard': '/dashboard.html',
    '/dashboard.html': '/dashboard.html',
    '/privacy': '/privacy.html',
    '/privacy.html': '/privacy.html'
  };

  const normalizedRoutePath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

  // Fixed-path static SEO assets (/robots.txt and /sitemap.xml)
  if ((normalizedRoutePath === '/robots.txt' || normalizedRoutePath === '/sitemap.xml') && req.method === 'GET') {
    const seoFilename = normalizedRoutePath === '/robots.txt' ? 'robots.txt' : 'sitemap.xml';
    const seoContentType = seoFilename === 'robots.txt'
      ? 'text/plain; charset=utf-8'
      : 'application/xml; charset=utf-8';
    const publicSeoPath = path.join(PUBLIC_DIR, seoFilename);
    const rootSeoPath = path.join(__dirname, seoFilename);
    const resolvedSeoPath = fs.existsSync(publicSeoPath) ? publicSeoPath : rootSeoPath;
    if (!fs.existsSync(resolvedSeoPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': seoContentType,
      'Cache-Control': 'public, max-age=300, s-maxage=3600'
    });
    fs.createReadStream(resolvedSeoPath).pipe(res);
    return;
  }

  const requestedPath = STATIC_PAGE_ROUTES[normalizedRoutePath] || pathname;

  // Serve sanitized catalog JSON at both /data/catalog.json and legacy /catalog.json
  if (requestedPath === '/data/catalog.json' || requestedPath === '/catalog.json') {
    const sanitized = sanitizeCatalogTree(readCatalog());
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=3600'
    });
    res.end(JSON.stringify(sanitized));
    return;
  }

  // Never serve Cloudflare _headers / _redirects / _routes.json config files over HTTP
  if (path.basename(requestedPath).startsWith('_')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  // Resolve strictly inside ./public (with bounded fallback ONLY for allowlisted pages and /css, /js, /data)
  let filePath = path.resolve(PUBLIC_DIR, '.' + requestedPath);
  const relPublic = path.relative(PUBLIC_DIR, filePath);
  const isInsidePublic = !relPublic.startsWith('..') && !path.isAbsolute(relPublic);
  const pathSegments = relPublic.split(path.sep);
  const isHidden = pathSegments.some(seg => seg.startsWith('.'));

  if (!isInsidePublic || isHidden) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath)) {
    if (Object.values(STATIC_PAGE_ROUTES).includes(requestedPath)) {
      const rootPageCandidate = path.resolve(__dirname, '.' + requestedPath);
      if (path.dirname(rootPageCandidate) === __dirname && fs.existsSync(rootPageCandidate)) {
        filePath = rootPageCandidate;
      }
    } else if (
      requestedPath.startsWith('/css/') ||
      requestedPath.startsWith('/js/') ||
      requestedPath.startsWith('/vendor/') ||
      requestedPath.startsWith('/data/')
    ) {
      const allowedRootDir = path.join(__dirname, requestedPath.split('/')[1]);
      const rootAssetCandidate = path.resolve(__dirname, '.' + requestedPath);
      const relAsset = path.relative(allowedRootDir, rootAssetCandidate);
      if (!relAsset.startsWith('..') && !path.isAbsolute(relAsset) && fs.existsSync(rootAssetCandidate)) {
        filePath = rootAssetCandidate;
      }
    }
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl = ext === '.html'
      ? 'public, max-age=0, s-maxage=300, must-revalidate'
      : ext === '.json'
        ? 'public, max-age=300, stale-while-revalidate=1800'
        : 'public, max-age=3600';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    const displayUrl = BASE_URL || `http://0.0.0.0:${PORT}`;
    console.log(`\n======================================================`);
    console.log(`🚀 ICSE PoDha Live Portal Server running on port ${PORT}`);
    console.log(`🌐 Base URL            : ${displayUrl}`);
    console.log(`❤️  Health Check        : ${displayUrl}/healthz`);
    console.log(`📡 Live API Files      : ${displayUrl}/api/files`);
    console.log(`🎬 YouTube Search API  : ${displayUrl}/api/youtube-search?q=physics`);
    console.log(`⚡ Secure Stream Proxy : ${displayUrl}/api/stream/:fileId`);
    console.log(`📊 Catalog Statistics  : ${displayUrl}/api/stats`);
    console.log(`======================================================\n`);
  });
}

module.exports = {
  server,
  flattenCatalog,
  readCatalog,
  findInCatalog,
  sanitizeCatalogTree,
  sanitizePublicFallbackUrl,
  sanitizeErrorMessage,
  resolveTelegramFileMeta,
  resolveTelegramFilePath,
  resolveSafeSupabaseConfig,
  deriveTelegramChannelLink,
  isSameOriginMediaRequestAllowed,
  applyRateLimit,
  RATE_LIMIT_BUCKETS,
  RATE_LIMIT_POLICIES,
  YOUTUBE_CACHE_TTL_MS,
  youtubeSearchCache,
  normalizeYoutubeQuery,
  CURATED_ICSE_VIDEOS,
  searchCuratedIcseVideos,
  resolveYoutubeSearch,
  BASE_URL
};