/**
 * Shared Web Standard helpers for ICSE PoDha Cloudflare Pages Functions.
 * Zero Node-only dependencies — runs identically on Cloudflare Workers & Node 18+ tests.
 */

const FILE_META_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes bounded cache for rapid PDF.js Range chunks
const NEGATIVE_META_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_FILE_META_CACHE_ENTRIES = 500;

const fileMetaCache = new Map();
const inFlightFileMeta = new Map();
let cachedCatalogIndex = { map: null, loadedAt: 0 };
const CATALOG_INDEX_TTL_MS = 10 * 60 * 1000;

export function sanitizeErrorMessage(msg) {
  if (!msg || typeof msg !== 'string') return 'Upstream service error';
  return msg
    .replace(/https?:\/\/api\.telegram\.org[^\s'"]*/gi, '[REDACTED_UPSTREAM_URL]')
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, 'bot[REDACTED]')
    .replace(/([?&](?:api|key)=)[^&\s]+/gi, '$1[REDACTED]');
}

export function isValidFileId(fileId) {
  return typeof fileId === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(fileId);
}

export function jsonResponse(payload, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  return new Response(JSON.stringify(payload), { status, headers });
}

export function isSecureRequest(request) {
  try {
    const url = new URL(request.url);
    if (url.protocol === 'https:') return true;
  } catch {}
  const forwardedProto = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  return forwardedProto === 'https';
}

export function getRequestOrigin(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return '';
  }
}

export function getAllowedOrigins(request, env = {}) {
  const allowed = new Set();
  const reqOrigin = getRequestOrigin(request);
  if (reqOrigin) allowed.add(reqOrigin.toLowerCase());
  const base = String(env.BASE_URL || '').trim();
  if (base) {
    try {
      allowed.add(new URL(base).origin.toLowerCase());
    } catch {}
  }
  return allowed;
}

export function getSameOriginCorsOrigin(request, env = {}) {
  const originHeader = (request.headers.get('origin') || '').trim();
  if (!originHeader || originHeader.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(originHeader);
    if (getAllowedOrigins(request, env).has(parsed.origin.toLowerCase())) {
      return parsed.origin;
    }
  } catch {}
  return null;
}

/**
 * Enforces same-origin hotlink protection for PDF resolution and streaming.
 * Allows same-origin browser/PDF.js requests and blocks cross-site Origin, Referer, or Sec-Fetch-Site.
 */
export function isSameOriginMediaRequestAllowed(request, env = {}) {
  const secFetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase().trim();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
    return false;
  }

  const allowedOrigins = getAllowedOrigins(request, env);

  const originHeader = (request.headers.get('origin') || '').trim();
  if (originHeader) {
    if (originHeader.toLowerCase() === 'null') return false;
    try {
      const parsedOrigin = new URL(originHeader).origin.toLowerCase();
      if (!allowedOrigins.has(parsedOrigin)) return false;
    } catch {
      return false;
    }
  }

  const refererHeader = (request.headers.get('referer') || '').trim();
  if (refererHeader) {
    try {
      const parsedRefOrigin = new URL(refererHeader).origin.toLowerCase();
      if (!allowedOrigins.has(parsedRefOrigin)) return false;
    } catch {
      return false;
    }
  }

  return true;
}

export function resolveSafeTelegramChannelUrl(env = {}) {
  const direct = String(env.TELEGRAM_CHANNEL_URL || env.TELEGRAM_CHANNEL_LINK || '').trim();
  if (direct && /^https:\/\/t\.me\/[A-Za-z0-9_/+.-]+$/i.test(direct)) {
    return direct;
  }
  const channelId = String(env.TELEGRAM_CHANNEL_ID || '').trim();
  if (channelId.startsWith('-100') && /^\-100\d+$/.test(channelId)) {
    return `https://t.me/c/${channelId.slice(4)}`;
  }
  if (channelId.startsWith('@') && /^@[A-Za-z0-9_]{4,}$/.test(channelId)) {
    return `https://t.me/${channelId.slice(1)}`;
  }
  return null;
}

function decodeBase64UrlJson(segment) {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    const decoded = atob(padded);
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

export function resolveSafeSupabaseConfig(env = {}) {
  const disabled = {
    supabaseEnabled: false,
    supabaseUrl: null,
    supabasePublishableKey: null
  };

  const rawUrl = String((env && env.SUPABASE_URL) || '').trim();
  const rawKey = String((env && env.SUPABASE_PUBLISHABLE_KEY) || '').trim();
  if (!rawUrl || !rawKey) return disabled;

  // Validate Supabase project URL strictly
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
  } catch {
    return disabled;
  }

  // Strictly reject secret / service_role keys (new sb_secret_ format & legacy JWT format)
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

export function sanitizePublicFallbackUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.hostname.toLowerCase().includes('telegram.org')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function indexCatalogTree(obj, map) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (item && typeof item.fileId === 'string') {
        const safeUrl = item.isLargeFile ? sanitizePublicFallbackUrl(item.fallbackUrl) : null;
        if (safeUrl) {
          map.set(item.fileId, { isLargeFile: true, fallbackUrl: safeUrl });
        }
      }
    }
  }
  for (const key of Object.keys(obj)) {
    if (key !== 'files' && obj[key] && typeof obj[key] === 'object') {
      indexCatalogTree(obj[key], map);
    }
  }
}

export async function lookupLargeFallbackMirror(fileId, request, env = {}) {
  if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== 'function') return null;
  const now = Date.now();
  if (!cachedCatalogIndex.map || now - cachedCatalogIndex.loadedAt > CATALOG_INDEX_TTL_MS) {
    try {
      const origin = getRequestOrigin(request) || 'https://podha.invalid';
      const assetRes = await env.ASSETS.fetch(new Request(`${origin}/data/catalog.json`));
      if (assetRes.ok) {
        const tree = await assetRes.json();
        const map = new Map();
        indexCatalogTree(tree, map);
        cachedCatalogIndex = { map, loadedAt: now };
      }
    } catch {
      return null;
    }
  }
  return cachedCatalogIndex.map ? (cachedCatalogIndex.map.get(fileId) || null) : null;
}

export async function resolveTelegramFileMeta(fileId, botToken, fetchImpl = fetch) {
  const now = Date.now();
  const cached = fileMetaCache.get(fileId);
  if (cached && cached.expiresAt > now) {
    if (cached.isTooLarge) {
      const err = new Error('File exceeds Telegram Bot API transfer limit.');
      err.code = 'FILE_TOO_LARGE';
      err.fileSize = cached.fileSize || null;
      throw err;
    }
    return cached;
  }

  if (!botToken) {
    const err = new Error('Telegram bot token is not configured.');
    err.code = 'MISCONFIGURED';
    throw err;
  }

  if (inFlightFileMeta.has(fileId)) {
    return inFlightFileMeta.get(fileId);
  }

  const lookupPromise = (async () => {
    const apiUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/getFile?file_id=${encodeURIComponent(fileId)}`;
    const res = await fetchImpl(apiUrl, { method: 'GET' });
    const data = await res.json().catch(() => null);

    if (!data || !data.ok || !data.result || !data.result.file_path) {
      const desc = String((data && data.description) || '');
      if (desc.toLowerCase().includes('file is too big') || ((data && data.error_code === 400) && desc.toLowerCase().includes('too big'))) {
        setFileMetaCache(fileId, { isTooLarge: true, fileSize: null, expiresAt: Date.now() + NEGATIVE_META_CACHE_TTL_MS });
        const err = new Error('File exceeds Telegram Bot API transfer limit.');
        err.code = 'FILE_TOO_LARGE';
        err.fileSize = null;
        throw err;
      }
      const err = new Error(sanitizeErrorMessage(desc || 'Telegram getFile request rejected.'));
      err.code = 'UPSTREAM_ERROR';
      throw err;
    }

    const filePath = String(data.result.file_path);
    const fileSize = typeof data.result.file_size === 'number' ? data.result.file_size : null;

    const entry = {
      filePath,
      fileSize,
      isTooLarge: false,
      expiresAt: Date.now() + FILE_META_CACHE_TTL_MS
    };
    setFileMetaCache(fileId, entry);
    return entry;
  })();

  inFlightFileMeta.set(fileId, lookupPromise);
  try {
    return await lookupPromise;
  } finally {
    inFlightFileMeta.delete(fileId);
  }
}

function setFileMetaCache(fileId, entry) {
  if (fileMetaCache.size >= MAX_FILE_META_CACHE_ENTRIES) {
    const oldestKey = fileMetaCache.keys().next().value;
    if (oldestKey) fileMetaCache.delete(oldestKey);
  }
  fileMetaCache.set(fileId, entry);
}

export function clearFileMetaCache() {
  fileMetaCache.clear();
}

// ============================================================================
// LOCKED SERVER-SIDE BILLING CATALOG & WEB CRYPTO HMAC HELPERS
// ============================================================================
export const STARTER_47_PACK = Object.freeze({
  id: 'starter_47',
  name: 'PoDha Board Starter Pack',
  amountPaise: 4700,
  amountInr: 47,
  currency: 'INR',
  paperCredits: 20,
  evalCredits: 10,
  gatewayFeeEstPaise: 111,
  aiReservePaise: 940,
  netProfitEstPaise: 3649
});

/**
 * Validates server-only Supabase URL + SUPABASE_SERVICE_ROLE_KEY for privileged billing operations.
 * Never exposed to client endpoints.
 */
export function resolveSupabaseServiceRoleConfig(env = {}) {
  const rawUrl = String((env && env.SUPABASE_URL) || '').trim();
  const serviceKey = String((env && env.SUPABASE_SERVICE_ROLE_KEY) || '').trim();
  if (!rawUrl || !serviceKey || /\s/.test(serviceKey)) return null;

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
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const cleanUrl = `${parsed.origin}${cleanPath}`.replace(/\/+$/, '');
    return {
      supabaseUrl: cleanUrl,
      serviceRoleKey: serviceKey
    };
  } catch {
    return null;
  }
}

/**
 * Verifies Razorpay x-razorpay-signature using Web Crypto HMAC-SHA256 + constant-time comparison.
 */
export async function verifyRazorpayWebhookSignature(rawBody, signatureHeader, webhookSecret) {
  const provided = String(signatureHeader || '').trim().toLowerCase();
  const secret = String(webhookSecret || '').trim();
  if (!secret || !provided || !/^[0-9a-f]{64}$/.test(provided) || typeof rawBody !== 'string') {
    return false;
  }

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(rawBody));
  const bytes = new Uint8Array(sigBuffer);
  let expectedHex = '';
  for (let i = 0; i < bytes.length; i++) {
    expectedHex += bytes[i].toString(16).padStart(2, '0');
  }

  if (expectedHex.length !== provided.length) return false;
  let diff = 0;
  for (let i = 0; i < expectedHex.length; i++) {
    diff |= expectedHex.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return diff === 0;
}
