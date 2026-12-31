#!/usr/bin/env node
/**
 * Builds & synchronizes the Cloudflare Pages static bundle in ./public:
 *  - Copies index.html and privacy.html into ./public/
 *  - Generates/ensures public/_headers, public/_routes.json, and public/_redirects
 *  - Removes legacy public/verify.html and public/data/reddit-releases.json if present
 *  - Writes sanitized ./public/data/catalog.json (stripping any local paths or raw Telegram URLs)
 *  - Copies ./data/icse_syllabus.json into ./public/data/icse_syllabus.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');

const ROUTES_JSON = {
  version: 1,
  include: ['/api/*', '/healthz'],
  exclude: []
};

const REDIRECTS_CONTENT = '/verify.html / 302\n/verify / 302\n';

const HEADERS_CONTENT = `# Cloudflare Pages Edge Caching & Security Headers for ICSE PoDha

/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  X-DNS-Prefetch-Control: off
  Cross-Origin-Opener-Policy: same-origin
  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://i.ytimg.com https://lh3.googleusercontent.com https://*.googleusercontent.com; connect-src 'self' https://*.supabase.co wss://*.supabase.co https://cdnjs.cloudflare.com https://cloudflareinsights.com; worker-src 'self' blob: https://cdnjs.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; object-src 'none'

/
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/index.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/privacy.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/data/catalog.json
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=300, s-maxage=1800, stale-while-revalidate=86400

/data/icse_syllabus.json
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800

/api/*
  Cache-Control: no-store
`;

function sanitizePublicFallbackUrl(rawUrl) {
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

fs.mkdirSync(DATA_DIR, { recursive: true });

// Sync index.html and privacy.html into public/
for (const htmlFile of ['index.html', 'privacy.html']) {
  const src = path.join(ROOT_DIR, htmlFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(PUBLIC_DIR, htmlFile));
  }
}

// Write Cloudflare Pages edge routing, redirect, and header rules
fs.writeFileSync(path.join(PUBLIC_DIR, '_routes.json'), JSON.stringify(ROUTES_JSON, null, 2) + '\n', 'utf8');
fs.writeFileSync(path.join(PUBLIC_DIR, '_redirects'), REDIRECTS_CONTENT, 'utf8');
fs.writeFileSync(path.join(PUBLIC_DIR, '_headers'), HEADERS_CONTENT, 'utf8');

// Clean up removed legacy artifacts if present
for (const obsoletePath of [
  path.join(PUBLIC_DIR, 'verify.html'),
  path.join(DATA_DIR, 'reddit-releases.json')
]) {
  if (fs.existsSync(obsoletePath)) {
    fs.rmSync(obsoletePath, { force: true });
  }
}

// Write sanitized catalog JSON for static edge delivery
const rawCatalogPath = path.join(ROOT_DIR, 'catalog.json');
if (fs.existsSync(rawCatalogPath)) {
  const raw = JSON.parse(fs.readFileSync(rawCatalogPath, 'utf8'));
  const sanitized = sanitizeCatalogTree(raw);
  fs.writeFileSync(path.join(DATA_DIR, 'catalog.json'), JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
}

// Copy validated ICSE syllabus JSON for static edge delivery
const syllabusSrc = path.join(ROOT_DIR, 'data', 'icse_syllabus.json');
if (fs.existsSync(syllabusSrc)) {
  const parsedSyllabus = JSON.parse(fs.readFileSync(syllabusSrc, 'utf8'));
  fs.writeFileSync(path.join(DATA_DIR, 'icse_syllabus.json'), JSON.stringify(parsedSyllabus, null, 2) + '\n', 'utf8');
}

console.log('[build_public] Built public/ (index.html, privacy.html, _headers, _redirects, _routes.json, data/catalog.json, data/icse_syllabus.json)');
