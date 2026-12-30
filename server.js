/**
 * ICSE PoDha Study Portal - Live API & Web Server
 * 
 * Provides:
 *  - GET /healthz            : Live health & configuration status (zero secrets exposed)
 *  - GET /api/config         : Public non-secret client configuration
 *  - GET /api/files          : Live flattened list of all files uploaded via Telegram bot
 *  - GET /api/stream/:fileId : Secure streaming proxy for Telegram PDFs with CORS & Range support
 *  - GET /api/resolve/:fileId: Resolves Telegram file path & metadata with caching
 *  - GET /api/catalog        : Live hierarchical catalog from catalog.json (verified session required)
 *  - GET /api/stats          : Summary statistics (total files, folders, subjects)
 *  - GET /api/shorten-url    : Issues signed verification nonce cookie & ShrinkMe redirect URL (fails closed)
 *  - POST /api/verify/complete : Validates signed nonce/token & issues 24h HttpOnly access session cookie
 *  - GET /api/verify/status  : Checks whether current HttpOnly access session cookie is valid
 *  - POST /api/verify/logout : Clears HttpOnly verification/session cookies
 *  - POST /api/files         : Ingest new files uploaded via Telegram bot in real-time
 *  - Static file serving     : index.html (verified session required), verify.html, etc.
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
const CATALOG_PATH = path.join(__dirname, 'catalog.json');
const SERVER_STARTED_AT = Date.now();

// ShrinkMe API Token & Verification Monetization Configuration (set via environment variables)
const SHRINKME_API_TOKEN = (process.env.SHRINKME_API_TOKEN || '').trim();
const SHRINKME_SHORTENED_URL = (process.env.SHRINKME_SHORTENED_URL || '').trim();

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

// Verification Handshake & Session Cookie Configuration
const VERIFY_NONCE_COOKIE = 'podha_verify_nonce';
const ACCESS_SESSION_COOKIE = 'podha_access';
const VERIFY_NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ACCESS_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MIN_STATIC_VERIFY_DELAY_MS = Math.max(
  0,
  Number.isFinite(Number(process.env.VERIFICATION_MIN_DELAY_MS))
    ? Number(process.env.VERIFICATION_MIN_DELAY_MS)
    : 5000
);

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
  const protoHeader = (req && req.headers && req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (protoHeader === 'https') return true;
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
        pipeTelegramResponse(redirectRes, clientRes);
      }).on('error', (err) => {
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'Content-Type': 'application/json' });
          clientRes.end(JSON.stringify({ error: 'Failed to stream from redirect', details: err.message }));
        }
      });
      return;
    }

    pipeTelegramResponse(tgRes, clientRes);
  });

  tgReq.on('error', (err) => {
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ error: 'Failed to connect to Telegram CDN', details: err.message }));
    }
  });

  clientReq.on('close', () => {
    tgReq.destroy();
  });
}

function pipeTelegramResponse(tgRes, clientRes) {
  const responseHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Origin, Range, Content-Type, Accept',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="study-document.pdf"',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600'
  };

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
          isLargeFile: item.isLargeFile || false,
          fallbackUrl: item.fallbackUrl || null,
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

const server = http.createServer((req, res) => {
  const effectiveBase = getEffectiveBaseUrl(req) || 'https://podha.invalid';
  const reqUrl = new URL(req.url, effectiveBase);
  const pathname = reqUrl.pathname;

  // Global CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, Range, Content-Type, Accept');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- HEALTH CHECK: GET /healthz ---
  if (pathname === '/healthz' && req.method === 'GET') {
    const catalog = readCatalog();
    const files = flattenCatalog(catalog);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'icse-podha-portal',
      uptimeSeconds: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
      timestamp: new Date().toISOString(),
      catalogFiles: files.length,
      config: {
        telegramBotConfigured: Boolean(TELEGRAM_BOT_TOKEN),
        telegramChannelConfigured: Boolean(TELEGRAM_CHANNEL_ID),
        shrinkmeConfigured: Boolean(SHRINKME_API_TOKEN || isValidExternalShrinkMeUrl(SHRINKME_SHORTENED_URL, BASE_URL)),
        baseUrlConfigured: Boolean(BASE_URL)
      }
    }));
    return;
  }

  // --- API: GET /api/config (Public non-secret client configuration) ---
  if (pathname === '/api/config' && req.method === 'GET') {
    const origin = getEffectiveBaseUrl(req);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      baseUrl: origin,
      telegramChannelLink: TELEGRAM_CHANNEL_LINK || null
    }));
    return;
  }

  // --- API: GET /api/verify/status (Checks HttpOnly signed session cookie) ---
  if (pathname === '/api/verify/status' && req.method === 'GET') {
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
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            verified: false,
            error: 'VERIFICATION_INCOMPLETE',
            message: 'Verification was not completed. Please finish the external ShrinkMe redirect before returning.'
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

  // --- API: GET /api/stream/:fileId (Live Telegram PDF Proxy - Verified Session Required) ---
  if (pathname.startsWith('/api/stream') && req.method === 'GET') {
    if (!getVerifiedSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to stream study PDFs.' }));
      return;
    }
    let fileId = reqUrl.searchParams.get('fileId');
    if (!fileId && pathname.startsWith('/api/stream/')) {
      fileId = decodeURIComponent(pathname.replace('/api/stream/', '').trim());
    }

    if (!fileId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing fileId parameter' }));
      return;
    }

    // Direct redirect if catalog item has an Internet Archive fallback mirror URL
    const catalogItemStream = findInCatalog(fileId);
    if (catalogItemStream && catalogItemStream.isLargeFile && catalogItemStream.fallbackUrl) {
      res.writeHead(302, {
        'Location': catalogItemStream.fallbackUrl,
        'Access-Control-Allow-Origin': '*'
      });
      res.end();
      return;
    }

    resolveTelegramFilePath(fileId)
      .then(filePath => {
        streamTelegramFile(filePath, req, res);
      })
      .catch(err => {
        console.error(`Streaming error for fileId [${fileId}]:`, err.message);
        if (!res.headersSent) {
          // Detect FILE_TOO_LARGE and return HTTP 413 with actionable JSON
          if (err.code === 'FILE_TOO_LARGE') {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'FILE_TOO_LARGE',
              message: 'File exceeds 20MB Telegram Bot API streaming limit. Open directly in Telegram for instant access (supports up to 2 GB).',
              fileId: fileId,
              fileSize: err.fileSize || null,
              telegramLink: TELEGRAM_CHANNEL_LINK || null
            }));
          } else {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
              error: 'Failed to resolve file from Telegram Bot API',
              details: err.message,
              fileId: fileId
            }));
          }
        }
      });
    return;
  }

  // --- API: GET /api/resolve/:fileId (Metadata & Path Resolver - Verified Session Required) ---
  if (pathname.startsWith('/api/resolve') && req.method === 'GET') {
    if (!getVerifiedSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to resolve study PDFs.' }));
      return;
    }
    let fileId = reqUrl.searchParams.get('fileId');
    if (!fileId && pathname.startsWith('/api/resolve/')) {
      fileId = decodeURIComponent(pathname.replace('/api/resolve/', '').trim());
    }

    if (!fileId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing fileId parameter' }));
      return;
    }

    const catalogItem = findInCatalog(fileId);
    if (catalogItem && catalogItem.isLargeFile && catalogItem.fallbackUrl) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        isLargeFile: true,
        streamUrl: catalogItem.fallbackUrl // Direct 24/7 Internet Archive public link
      }));
      return;
    }

    resolveTelegramFilePath(fileId)
      .then(filePath => {
        const cached = filePathCache.get(fileId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          fileId,
          filePath,
          fileSize: cached ? cached.fileSize : null,
          streamUrl: `/api/stream/${encodeURIComponent(fileId)}`
        }));
      })
      .catch(err => {
        if (err.code === 'FILE_TOO_LARGE') {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: false,
            error: 'FILE_TOO_LARGE',
            message: 'File exceeds 20MB Bot API limit. Open directly in Telegram.',
            fileId,
            fileSize: err.fileSize || null,
            telegramLink: TELEGRAM_CHANNEL_LINK || null
          }));
        } else {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message, fileId }));
        }
      });
    return;
  }

  // --- API: GET /api/files (Verified Session Required) ---
  if (pathname === '/api/files' && req.method === 'GET') {
    if (!getVerifiedSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to view study files.' }));
      return;
    }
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

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  // --- API: GET /api/catalog (Verified Session Required) ---
  if (pathname === '/api/catalog' && req.method === 'GET') {
    if (!getVerifiedSession(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to view the catalog.' }));
      return;
    }
    const catalog = readCatalog();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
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

  // --- API: GET /api/shorten-url (Issues signed verification nonce & external ShrinkMe URL; fails closed) ---
  if (pathname === '/api/shorten-url' && req.method === 'GET') {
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

  // --- API: POST /api/files (Ingest from Telegram Bot) ---
  if (pathname === '/api/files' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (!data.fileId || (!data.title && !data.name)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing required fields: fileId and title/name' }));
          return;
        }

        insertFileIntoCatalog(data);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'File cataloged successfully' }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
      }
    });
    return;
  }

  // --- STATIC FILE SERVING ---
  const requestedPath = pathname === '/' ? '/index.html' : pathname;

  // Server-side verification enforcement for the portal & catalog JSON
  if (requestedPath === '/index.html' && !getVerifiedSession(req)) {
    res.writeHead(302, { 'Location': '/verify.html', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (requestedPath === '/catalog.json' && !getVerifiedSession(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'VERIFICATION_REQUIRED', message: 'Complete 24-hour verification to access catalog data.' }));
    return;
  }

  let filePath = path.resolve(__dirname, '.' + requestedPath);

  // Block path traversal, hidden files/directories (.env, .git, etc.), and backend/script files
  const relPath = path.relative(__dirname, filePath);
  const pathSegments = relPath.split(path.sep);
  const extLower = path.extname(filePath).toLowerCase();
  const blockedFiles = new Set(['server.js', 'package.json', 'package-lock.json', 'generate_json.js', 'parse_tree.js']);
  const isHidden = pathSegments.some(seg => seg.startsWith('.'));
  const isBlockedScript = extLower === '.py' || blockedFiles.has(path.basename(filePath).toLowerCase());

  if (relPath.startsWith('..') || path.isAbsolute(relPath) || isHidden || isBlockedScript) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType });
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
  resolveTelegramFilePath,
  deriveTelegramChannelLink,
  isValidExternalShrinkMeUrl,
  signSignedPayload,
  verifySignedPayload,
  getVerifiedSession,
  BASE_URL
};