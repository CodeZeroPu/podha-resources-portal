/**
 * ICSE PoDha Study Portal - Live API & Web Server
 * 
 * Provides:
 *  - GET /healthz            : Live health & configuration status (zero secrets exposed)
 *  - GET /api/config         : Public non-secret client configuration
 *  - GET /api/youtube-search : Server-cached ICSE video search (YouTube Data API v3 + curated fallback)
 *  - GET /api/reddit-releases: Cached r/ICSE study-material releases feed
 *  - GET /api/files          : Sanitized flattened catalog list for search & browsing
 *  - GET /api/stream/:fileId : Secure streaming proxy for Telegram PDFs (verified session required)
 *  - GET /api/resolve/:fileId: Resolves Telegram file metadata (verified session required)
 *  - GET /api/catalog        : Sanitized hierarchical catalog from catalog.json
 *  - GET /api/stats          : Summary statistics (total files, folders, subjects)
 *  - GET /api/shorten-url    : Issues signed verification nonce cookie & ShrinkMe redirect URL (fails closed)
 *  - POST /api/verify/complete : Validates signed nonce/token & issues 24h HttpOnly access session cookie
 *  - GET /api/verify/status  : Checks whether current HttpOnly access session cookie is valid
 *  - POST /api/verify/logout : Clears HttpOnly verification/session cookies
 *  - POST /api/files         : Ingest new files uploaded via Telegram bot in real-time
 *  - Static file serving     : Separated static frontend assets from ./public/ (Cloudflare Pages ready)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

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
const REDDIT_RELEASES_PATH = path.join(PUBLIC_DIR, 'data', 'reddit-releases.json');
const SERVER_STARTED_AT = Date.now();

// ShrinkMe API Token & Verification Monetization Configuration (set via environment variables)
const SHRINKME_API_TOKEN = (process.env.SHRINKME_API_TOKEN || '').trim();
const SHRINKME_SHORTENED_URL = (process.env.SHRINKME_SHORTENED_URL || '').trim();

// Optional YouTube Data API v3 Key (server-side only; falls back to curated ICSE catalog when unset)
const YOUTUBE_API_KEY = (process.env.YOUTUBE_API_KEY || '').trim();

// Telegram Bot Configuration (Kept secure on backend via environment variables, never hardcoded)
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
const TELEGRAM_CHANNEL_ID = (process.env.TELEGRAM_CHANNEL_ID || process.env.CHAT_ID || '').trim();
const TELEGRAM_CHANNEL_LINK = (process.env.TELEGRAM_CHANNEL_LINK || '').trim() || deriveTelegramChannelLink(TELEGRAM_CHANNEL_ID);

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

// Verification Handshake & Session Cookie Configuration
const VERIFY_NONCE_COOKIE = 'podha_verify_nonce';
const ACCESS_SESSION_COOKIE = 'podha_access';
const VERIFY_NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ACCESS_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Static shortlink mode delay: keeps fast legitimate users unlocked while blocking instant script bypasses
// (API vtoken mode always enforces cryptographic signed vtoken strictly regardless of delay)
const MIN_STATIC_VERIFY_DELAY_MS = Math.max(
  0,
  Number.isFinite(Number(process.env.VERIFICATION_MIN_DELAY_MS))
    ? Number(process.env.VERIFICATION_MIN_DELAY_MS)
    : 2000
);

// ============================================================================
// ZERO-DEPENDENCY IN-MEMORY RATE LIMITER (Per-IP Sliding Window + Bounded Map)
// ============================================================================
const RATE_LIMIT_BUCKETS = new Map();
const MAX_RATE_LIMIT_ENTRIES = 10000;

const RATE_LIMIT_POLICIES = {
  shorten: {
    key: 'shorten',
    windowMs: 15 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_SHORTEN_MAX) || 15),
    message: 'Too many verification link requests. Please wait a few minutes before retrying.'
  },
  verifyWrite: {
    key: 'verify-write',
    windowMs: 15 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_VERIFY_MAX) || 20),
    message: 'Too many verification attempts. Please wait a few minutes before retrying.'
  },
  verifyStatus: {
    key: 'verify-status',
    windowMs: 15 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_VERIFY_STATUS_MAX) || 60),
    message: 'Too many session status checks. Please slow down.'
  },
  stream: {
    key: 'stream',
    windowMs: 5 * 60 * 1000,
    max: Math.max(1, Number(process.env.RATE_LIMIT_STREAM_MAX) || 45),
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
  }
};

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

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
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

const VERIFICATION_SECRET = (
  (process.env.VERIFICATION_SECRET || '').trim() ||
  (process.env.SESSION_SECRET || '').trim() ||
  (TELEGRAM_BOT_TOKEN ? crypto.createHash('sha256').update(`podha-verify:${TELEGRAM_BOT_TOKEN}`).digest('hex') : '') ||
  crypto.randomBytes(32).toString('hex')
);

const pendingVerificationNonces = new Map();

function pruneExpiredNonces() {
  const now = Date.now();
  for (const [nonce, meta] of pendingVerificationNonces.entries()) {
    if (!meta || meta.exp <= now) {
      pendingVerificationNonces.delete(nonce);
    }
  }
}

function signSignedPayload(payloadObj) {
  const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', VERIFICATION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySignedPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac('sha256', VERIFICATION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object' || !payload.exp || payload.exp <= Date.now()) {
      return null;
    }
    return payload;
  } catch (_) {
    return null;
  }
}

function parseCookies(req) {
  const header = req && req.headers && req.headers.cookie;
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch (_) {
        result[key] = val;
      }
    }
  }
  return result;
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

function buildCookieHeader(name, value, { maxAgeSeconds = 0, secure = false } = {}) {
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

function getVerifiedSession(req) {
  const cookies = parseCookies(req);
  const raw = cookies[ACCESS_SESSION_COOKIE];
  const payload = verifySignedPayload(raw);
  if (!payload || payload.type !== 'access_session') return null;
  return payload;
}

function isValidExternalShrinkMeUrl(candidateUrl, ownOrigin) {
  if (!candidateUrl || typeof candidateUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(candidateUrl.trim());
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (ownOrigin) {
    try {
      const own = new URL(ownOrigin);
      if (parsed.hostname.toLowerCase() === own.hostname.toLowerCase()) return false;
    } catch (_) {}
  }
  const host = parsed.hostname.toLowerCase();
  const isShrinkMeHost = /^(?:[a-z0-9-]+\.)*(?:shrinkme\.[a-z]{2,}|shrinke\.me)$/i.test(host);
  if (!isShrinkMeHost) return false;
  if (!parsed.pathname || parsed.pathname === '/' || parsed.pathname.toLowerCase().includes('verify.html')) {
    return false;
  }
  return true;
}

function shortenWithShrinkMeApi(returnUrl) {
  return new Promise((resolve) => {
    if (!SHRINKME_API_TOKEN || !returnUrl) {
      return resolve('');
    }
    const endpoint = `https://shrinkme.io/api?api=${encodeURIComponent(SHRINKME_API_TOKEN)}&url=${encodeURIComponent(returnUrl)}`;
    https.get(endpoint, (apiRes) => {
      let body = '';
      apiRes.on('data', chunk => { body += chunk; });
      apiRes.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          const shortUrl = parsed && parsed.status === 'success' ? (parsed.shortenedUrl || '').trim() : '';
          resolve(shortUrl);
        } catch (err) {
          console.warn('[ShrinkMe] Failed to parse API response:', err.message);
          resolve('');
        }
      });
    }).on('error', (err) => {
      console.warn('[ShrinkMe] API request error:', err.message);
      resolve('');
    });
  });
}

if (!TELEGRAM_BOT_TOKEN) {
  console.warn('[Config] WARNING: TELEGRAM_BOT_TOKEN is not set. Telegram streaming endpoints will fail until configured.');
}
if (!TELEGRAM_CHANNEL_ID) {
  console.warn('[Config] WARNING: TELEGRAM_CHANNEL_ID is not set.');
}

// In-Memory Cache for Telegram File Paths (TTL: 50 minutes to stay fresh before Telegram's 1h expiry)
const filePathCache = new Map();
const CACHE_TTL_MS = 50 * 60 * 1000;

/**
 * Resolves Telegram file_path by file_id with caching
 */
function resolveTelegramFilePath(fileId) {
  return new Promise((resolve, reject) => {
    // Check cache
    const cached = filePathCache.get(fileId);
    if (cached && cached.expiresAt > Date.now()) {
      if (cached.isTooLarge) {
        const err = new Error('File exceeds 20MB Bot API limit. Please open directly in Telegram.');
        err.code = 'FILE_TOO_LARGE';
        err.fileId = fileId;
        err.fileSize = cached.fileSize;
        return reject(err);
      }
      return resolve(cached.filePath);
    }

    if (!TELEGRAM_BOT_TOKEN) {
      return reject(new Error('Server misconfiguration: TELEGRAM_BOT_TOKEN environment variable is not set'));
    }

    const apiUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`;
    https.get(apiUrl, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.ok && json.result && json.result.file_path) {
            const filePath = json.result.file_path;
            const fileSize = json.result.file_size;

            // Enforce 20MB threshold (20,000,000 bytes)
            if (fileSize && fileSize > 20000000) {
              filePathCache.set(fileId, {
                isTooLarge: true,
                fileSize,
                expiresAt: Date.now() + CACHE_TTL_MS
              });
              const err = new Error('File exceeds 20MB Bot API limit. Please open directly in Telegram.');
              err.code = 'FILE_TOO_LARGE';
              err.fileId = fileId;
              err.fileSize = fileSize;
              return reject(err);
            }

            filePathCache.set(fileId, {
              filePath,
              fileSize,
              isTooLarge: false,
              expiresAt: Date.now() + CACHE_TTL_MS
            });
            resolve(filePath);
          } else {
            const description = json.description || '';
            // Check if Telegram reported file is too big (400 Bad Request: file is too big)
            if (description.toLowerCase().includes('file is too big') || (json.error_code === 400 && description.includes('too big'))) {
              filePathCache.set(fileId, {
                isTooLarge: true,
                expiresAt: Date.now() + CACHE_TTL_MS
              });
              const err = new Error('File exceeds 20MB Bot API limit. Please open directly in Telegram.');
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
}

/**
 * Streams binary PDF from Telegram CDN to client with CORS, Range support, and inline disposition
 */
function streamTelegramFile(filePath, clientReq, clientRes) {
  const fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`;
  
  const headers = {};
  if (clientReq.headers.range) {
    headers['range'] = clientReq.headers.range;
  }

  const tgReq = https.get(fileUrl, { headers }, (tgRes) => {
    // Handle HTTP Redirects if any
    if (tgRes.statusCode >= 300 && tgRes.statusCode < 400 && tgRes.headers.location) {
      https.get(tgRes.headers.location, { headers }, (redirectRes) => {
        pipeTelegramResponse(redirectRes, clientReq, clientRes);
      }).on('error', (err) => {
        console.error('[Stream] Redirect error:', sanitizeErrorMessage(err.message));
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          clientRes.end(JSON.stringify({ error: 'Failed to stream document from upstream CDN.' }));
        }
      });
      return;
    }

    pipeTelegramResponse(tgRes, clientReq, clientRes);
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
  });
}

function pipeTelegramResponse(tgRes, clientReq, clientRes) {
  const responseHeaders = {
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="study-document.pdf"',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=1800',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Vary': 'Origin'
  };

  const allowedOrigin = getSameOriginCorsOrigin(clientReq);
  if (allowedOrigin) {
    responseHeaders['Access-Control-Allow-Origin'] = allowedOrigin;
    responseHeaders['Access-Control-Allow-Credentials'] = 'true';
    responseHeaders['Access-Control-Expose-Headers'] = 'Content-Length, Content-Range, Accept-Ranges';
  }

  if (tgRes.headers['content-range']) {
    responseHeaders['Content-Range'] = tgRes.headers['content-range'];
  }
  if (tgRes.headers['content-length']) {
    responseHeaders['Content-Length'] = tgRes.headers['content-length'];
  }

  clientRes.writeHead(tgRes.statusCode, responseHeaders);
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
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// ============================================================================
// SERVER-CACHED YOUTUBE VIDEO SEARCH + CURATED ICSE CLASS 10 FALLBACK CATALOG
// ============================================================================
const youtubeSearchCache = new Map();
const YOUTUBE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_YOUTUBE_CACHE_ENTRIES = 250;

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

function fetchYoutubeApiSearch(rawQuery) {
  return new Promise((resolve, reject) => {
    if (!YOUTUBE_API_KEY) {
      return resolve(null);
    }
    const cleanQ = String(rawQuery || '').trim();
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
          return reject(new Error(`YouTube API status ${apiRes.statusCode}`));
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
              subject: cleanQ || 'ICSE Class 10'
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
  const normalizedQ = String(rawQuery || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const cacheKey = `${YOUTUBE_API_KEY ? 'api' : 'curated'}:${normalizedQ.toLowerCase()}`;
  const now = Date.now();

  const cached = youtubeSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { items: cached.items, source: cached.source, cached: true, query: normalizedQ };
  }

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
          expiresAt: now + YOUTUBE_CACHE_TTL_MS
        });
        return { items: apiItems, source: 'youtube-api', cached: false, query: normalizedQ };
      }
    } catch (err) {
      console.warn('[YouTubeSearch] Falling back to curated ICSE catalog:', sanitizeErrorMessage(err.message));
    }
  }

  const curatedItems = searchCuratedIcseVideos(normalizedQ);
  youtubeSearchCache.set(cacheKey, {
    items: curatedItems,
    source: 'curated-icse',
    expiresAt: now + YOUTUBE_CACHE_TTL_MS
  });
  return { items: curatedItems, source: 'curated-icse', cached: false, query: normalizedQ };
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
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, Range, Content-Type, Accept');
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
      status: 'ok',
      service: 'icse-podha-portal',
      uptimeSeconds: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
      timestamp: new Date().toISOString(),
      catalogFiles: getFastCatalogFileCount(),
      config: {
        telegramBotConfigured: Boolean(TELEGRAM_BOT_TOKEN),
        telegramChannelConfigured: Boolean(TELEGRAM_CHANNEL_ID),
        shrinkmeConfigured: Boolean(SHRINKME_API_TOKEN || isValidExternalShrinkMeUrl(SHRINKME_SHORTENED_URL, BASE_URL)),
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
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      baseUrl: origin,
      telegramChannelLink: safeTelegramLink
    }));
    return;
  }

  // --- API: GET /api/verify/status (Checks HttpOnly signed session cookie) ---
  if (pathname === '/api/verify/status' && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.verifyStatus)) return;
    const session = getVerifiedSession(req);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    if (session) {
      res.end(JSON.stringify({
        verified: true,
        verifiedAt: session.iat,
        expiresAt: session.exp
      }));
    } else {
      res.end(JSON.stringify({ verified: false }));
    }
    return;
  }

  // --- API: POST /api/verify/complete (Validates server-issued nonce/token & grants 24h HttpOnly session) ---
  if (pathname === '/api/verify/complete' && req.method === 'POST') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.verifyWrite)) return;
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 16 * 1024) req.destroy();
    });
    req.on('end', () => {
      pruneExpiredNonces();
      let parsedBody = {};
      try {
        parsedBody = body ? JSON.parse(body) : {};
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ verified: false, error: 'INVALID_PAYLOAD', message: 'Invalid JSON payload.' }));
        return;
      }

      const cookies = parseCookies(req);
      const noncePayload = verifySignedPayload(cookies[VERIFY_NONCE_COOKIE]);
      if (!noncePayload || noncePayload.type !== 'verify_nonce' || !noncePayload.nonce) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          verified: false,
          error: 'MISSING_OR_INVALID_NONCE',
          message: 'No active verification handshake was found. Please click Start Verification and complete the ShrinkMe redirect.'
        }));
        return;
      }

      const record = pendingVerificationNonces.get(noncePayload.nonce);
      if (!record || record.exp <= Date.now()) {
        pendingVerificationNonces.delete(noncePayload.nonce);
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          verified: false,
          error: 'NONCE_EXPIRED_OR_USED',
          message: 'This verification request has expired or was already used. Please start verification again.'
        }));
        return;
      }

      const vtoken = typeof parsedBody.vtoken === 'string' ? parsedBody.vtoken.trim() : '';
      if (record.requiresUrlToken || vtoken) {
        const returnPayload = verifySignedPayload(vtoken);
        if (!returnPayload || returnPayload.type !== 'verify_return' || returnPayload.nonce !== noncePayload.nonce) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            verified: false,
            error: 'INVALID_RETURN_TOKEN',
            message: 'Verification return token is missing or invalid. Complete the ShrinkMe redirect to unlock access.'
          }));
          return;
        }
      } else {
        const elapsedMs = Date.now() - record.issuedAt;
        if (elapsedMs < MIN_STATIC_VERIFY_DELAY_MS) {
          const waitMs = Math.max(0, MIN_STATIC_VERIFY_DELAY_MS - elapsedMs);
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            verified: false,
            error: 'VERIFICATION_INCOMPLETE',
            retryAfterMs: waitMs,
            message: 'Please finish the external ShrinkMe redirect before returning to unlock access.'
          }));
          return;
        }
      }

      // Consume one-time nonce and issue 24h HttpOnly signed access session cookie
      pendingVerificationNonces.delete(noncePayload.nonce);
      const now = Date.now();
      const expiresAt = now + ACCESS_SESSION_TTL_MS;
      const accessToken = signSignedPayload({ type: 'access_session', iat: now, exp: expiresAt });
      const secure = isSecureRequest(req);

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': [
          buildCookieHeader(VERIFY_NONCE_COOKIE, '', { maxAgeSeconds: 0, secure }),
          buildCookieHeader(ACCESS_SESSION_COOKIE, accessToken, { maxAgeSeconds: ACCESS_SESSION_TTL_MS / 1000, secure })
        ]
      });
      res.end(JSON.stringify({ verified: true, verifiedAt: now, expiresAt }));
    });
    return;
  }

  // --- API: POST /api/verify/logout (Clears HttpOnly access session cookie) ---
  if (pathname === '/api/verify/logout' && req.method === 'POST') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.verifyWrite)) return;
    const secure = isSecureRequest(req);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': [
        buildCookieHeader(ACCESS_SESSION_COOKIE, '', { maxAgeSeconds: 0, secure }),
        buildCookieHeader(VERIFY_NONCE_COOKIE, '', { maxAgeSeconds: 0, secure })
      ]
    });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  // --- API: GET /api/stream/:fileId (Live Telegram PDF Proxy - Verified Session + Same-Origin + Rate Limited) ---
  if (pathname.startsWith('/api/stream') && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.stream)) return;
    if (!isSameOriginMediaRequestAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin hotlinking to PDF streams is not permitted.' }));
      return;
    }
    if (!getVerifiedSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to stream study PDFs.' }));
      return;
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    let fileId = reqUrl.searchParams.get('fileId');
    if (!fileId && pathname.startsWith('/api/stream/')) {
      fileId = decodeURIComponent(pathname.replace('/api/stream/', '').trim());
    }

    if (!fileId) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Missing fileId parameter' }));
      return;
    }

    // Direct redirect if catalog item has a safe Internet Archive fallback mirror URL
    const catalogItemStream = findInCatalog(fileId);
    const safeStreamFallback = catalogItemStream && catalogItemStream.isLargeFile
      ? sanitizePublicFallbackUrl(catalogItemStream.fallbackUrl)
      : null;
    if (safeStreamFallback) {
      res.writeHead(302, {
        'Location': safeStreamFallback,
        'Cache-Control': 'no-store'
      });
      res.end();
      return;
    }

    resolveTelegramFilePath(fileId)
      .then(filePath => {
        streamTelegramFile(filePath, req, res);
      })
      .catch(err => {
        console.error(`Streaming error for fileId [${fileId}]:`, sanitizeErrorMessage(err.message));
        if (!res.headersSent) {
          // Detect FILE_TOO_LARGE and return HTTP 413 with actionable JSON
          if (err.code === 'FILE_TOO_LARGE') {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({
              error: 'FILE_TOO_LARGE',
              message: 'File exceeds 20MB Telegram Bot API streaming limit. Open directly in Telegram for instant access (supports up to 2 GB).',
              fileId: fileId,
              fileSize: err.fileSize || null,
              telegramLink: TELEGRAM_CHANNEL_LINK || null
            }));
          } else {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({
              error: 'Failed to resolve document stream.',
              fileId: fileId
            }));
          }
        }
      });
    return;
  }

  // --- API: GET /api/resolve/:fileId (Metadata Resolver - Verified Session + Same-Origin + Rate Limited) ---
  if (pathname.startsWith('/api/resolve') && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.resolve)) return;
    if (!isSameOriginMediaRequestAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin access to document resolver is not permitted.' }));
      return;
    }
    if (!getVerifiedSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to resolve study PDFs.' }));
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

    const catalogItem = findInCatalog(fileId);
    const safeResolveFallback = catalogItem && catalogItem.isLargeFile
      ? sanitizePublicFallbackUrl(catalogItem.fallbackUrl)
      : null;
    if (safeResolveFallback) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        isLargeFile: true,
        streamUrl: safeResolveFallback
      }));
      return;
    }

    resolveTelegramFilePath(fileId)
      .then(() => {
        const cached = filePathCache.get(fileId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          fileId,
          fileSize: cached ? cached.fileSize : null,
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
            message: 'File exceeds 20MB Bot API limit. Open directly in Telegram.',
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

  // --- API: GET /api/reddit-releases (Edge-cacheable r/ICSE study feed) ---
  if (pathname === '/api/reddit-releases' && req.method === 'GET') {
    try {
      if (fs.existsSync(REDDIT_RELEASES_PATH)) {
        const rawFeed = fs.readFileSync(REDDIT_RELEASES_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300, stale-while-revalidate=1800'
        });
        res.end(rawFeed);
        return;
      }
    } catch (_) {}
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60'
    });
    res.end(JSON.stringify({ subreddit: 'r/ICSE', updatedAt: null, count: 0, items: [] }));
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

  // --- API: GET /api/shorten-url (Issues signed verification nonce & external ShrinkMe URL; rate-limited & fails closed) ---
  if (pathname === '/api/shorten-url' && req.method === 'GET') {
    if (!applyRateLimit(req, res, RATE_LIMIT_POLICIES.shorten)) return;
    const origin = getEffectiveBaseUrl(req);
    const hasStaticShrinkMe = isValidExternalShrinkMeUrl(SHRINKME_SHORTENED_URL, origin);
    const hasShrinkMeApi = Boolean(SHRINKME_API_TOKEN && origin);

    if (!hasShrinkMeApi && !hasStaticShrinkMe) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        success: false,
        error: 'VERIFICATION_UNAVAILABLE',
        message: 'Verification shortener is not configured on the server. Configure SHRINKME_API_TOKEN or a valid external SHRINKME_SHORTENED_URL.'
      }));
      return;
    }

    pruneExpiredNonces();
    const nonce = crypto.randomBytes(16).toString('hex');
    const issuedAt = Date.now();
    const exp = issuedAt + VERIFY_NONCE_TTL_MS;
    const secure = isSecureRequest(req);

    const finishWithShortUrl = (shortenedUrl, requiresUrlToken) => {
      if (!isValidExternalShrinkMeUrl(shortenedUrl, origin)) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          success: false,
          error: 'INVALID_SHORTENER_URL',
          message: 'ShrinkMe did not return a valid external verification URL. Please try again shortly.'
        }));
        return;
      }

      pendingVerificationNonces.set(nonce, { issuedAt, exp, requiresUrlToken });
      const nonceCookieVal = signSignedPayload({ type: 'verify_nonce', nonce, iat: issuedAt, exp, requiresUrlToken });

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': buildCookieHeader(VERIFY_NONCE_COOKIE, nonceCookieVal, {
          maxAgeSeconds: VERIFY_NONCE_TTL_MS / 1000,
          secure
        })
      });
      res.end(JSON.stringify({
        success: true,
        shortenedUrl,
        isShortened: true,
        mode: requiresUrlToken ? 'signed-api' : 'static-shortlink',
        expiresAt: exp
      }));
    };

    if (hasShrinkMeApi) {
      const returnToken = signSignedPayload({ type: 'verify_return', nonce, iat: issuedAt, exp });
      const verificationReturnUrl = `${origin}/verify.html?verified=true&vtoken=${encodeURIComponent(returnToken)}`;
      shortenWithShrinkMeApi(verificationReturnUrl).then((apiShortUrl) => {
        if (isValidExternalShrinkMeUrl(apiShortUrl, origin)) {
          finishWithShortUrl(apiShortUrl, true);
        } else if (hasStaticShrinkMe) {
          finishWithShortUrl(SHRINKME_SHORTENED_URL, false);
        } else {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            success: false,
            error: 'SHORTENER_UPSTREAM_ERROR',
            message: 'Unable to generate ShrinkMe verification link right now. Please retry in a moment.'
          }));
        }
      });
    } else {
      finishWithShortUrl(SHRINKME_SHORTENED_URL, false);
    }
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
  const requestedPath = pathname === '/' ? '/index.html' : pathname;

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

  // Never serve Cloudflare _headers config file itself over HTTP
  if (path.basename(requestedPath).startsWith('_')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  // Resolve strictly inside ./public (with safe fallback ONLY for index.html / verify.html at root)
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

  if (!fs.existsSync(filePath) && (requestedPath === '/index.html' || requestedPath === '/verify.html')) {
    filePath = path.resolve(__dirname, '.' + requestedPath);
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
    console.log(`📰 r/ICSE Releases     : ${displayUrl}/data/reddit-releases.json`);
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
  resolveTelegramFilePath,
  deriveTelegramChannelLink,
  isValidExternalShrinkMeUrl,
  isSameOriginMediaRequestAllowed,
  applyRateLimit,
  RATE_LIMIT_BUCKETS,
  RATE_LIMIT_POLICIES,
  CURATED_ICSE_VIDEOS,
  searchCuratedIcseVideos,
  resolveYoutubeSearch,
  signSignedPayload,
  verifySignedPayload,
  getVerifiedSession,
  BASE_URL
};