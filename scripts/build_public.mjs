#!/usr/bin/env node
/**
 * Builds & synchronizes the Cloudflare Pages static bundle in ./public:
 *  - Copies all 7 standalone HTML pages into ./public/
 *  - Copies shared ./css/*, ./js/*, and ./vendor/* modules into ./public/
 *  - Generates/ensures public/_headers, public/_routes.json, and public/_redirects
 *  - Preserves public/google8da456322053b663.html
 *  - Removes legacy public/verify.html and public/data/reddit-releases.json if present
 *  - Writes sanitized ./public/data/catalog.json (stripping any local paths or raw Telegram URLs)
 *  - Copies ./data/icse_syllabus.json into ./public/data/icse_syllabus.json
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');

const HTML_PAGES = [
  'index.html',
  'vault.html',
  'prep.html',
  'papers.html',
  'evaluate.html',
  'goals.html',
  'videos.html',
  'dashboard.html',
  'privacy.html'
];

const ASSET_DIRS = ['css', 'js', 'vendor'];
const SEO_ROOT_FILES = ['robots.txt', 'sitemap.xml'];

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

/vault
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/vault.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/prep
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/prep.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/papers
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/papers.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/evaluate
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/evaluate.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/goals
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/goals.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/videos
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/videos.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/dashboard
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/dashboard.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/privacy
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/privacy.html
  Cache-Control: public, max-age=0, s-maxage=300, must-revalidate

/css/*
  Content-Type: text/css; charset=utf-8
  Cache-Control: public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800

/js/*
  Content-Type: application/javascript; charset=utf-8
  Cache-Control: public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800

/vendor/pdfjs/*.js
  Content-Type: application/javascript; charset=utf-8
  Cache-Control: public, max-age=86400, s-maxage=604800, immutable

/vendor/pdfjs/*.mjs
  Content-Type: application/javascript; charset=utf-8
  Cache-Control: public, max-age=86400, s-maxage=604800, immutable

/data/catalog.json
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=300, s-maxage=1800, stale-while-revalidate=86400

/data/icse_syllabus.json
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800

/robots.txt
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=300, s-maxage=3600

/sitemap.xml
  Content-Type: application/xml; charset=utf-8
  Cache-Control: public, max-age=300, s-maxage=3600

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

function copyDirectoryClean(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return [];
  fs.mkdirSync(destDir, { recursive: true });
  const copied = [];
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copied.push(...copyDirectoryClean(srcPath, destPath));
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      copied.push(path.relative(PUBLIC_DIR, destPath).replace(/\\/g, '/'));
    }
  }
  return copied;
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// Compute deterministic content-hash cache-busting tokens for /css/* and /js/*
const assetVersionMap = new Map();
for (const bustDir of ['css', 'js']) {
  const fullBustDir = path.join(ROOT_DIR, bustDir);
  if (!fs.existsSync(fullBustDir)) continue;
  for (const entry of fs.readdirSync(fullBustDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const buf = fs.readFileSync(path.join(fullBustDir, entry.name));
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
    assetVersionMap.set(`/${bustDir}/${entry.name}`, hash);
  }
}

function applyAssetCacheBusting(htmlContent) {
  return htmlContent.replace(
    /(["'])(\/(?:css|js)\/[A-Za-z0-9._-]+)(?:\?v=[A-Za-z0-9._-]+)?\1/g,
    (fullMatch, quote, assetPath) => {
      const hash = assetVersionMap.get(assetPath);
      if (!hash) return fullMatch;
      return `${quote}${assetPath}?v=${hash}${quote}`;
    }
  );
}

// Sync all HTML pages into public/ with content-hashed CSS/JS URLs
for (const htmlFile of HTML_PAGES) {
  const src = path.join(ROOT_DIR, htmlFile);
  if (!fs.existsSync(src)) {
    throw new Error(`[build_public] Missing required HTML page: ${htmlFile}`);
  }
  const rawHtml = fs.readFileSync(src, 'utf8');
  const bustedHtml = applyAssetCacheBusting(rawHtml);
  fs.writeFileSync(path.join(PUBLIC_DIR, htmlFile), bustedHtml, 'utf8');
}

// Validate & sync robots.txt and sitemap.xml into public/
for (const seoFile of SEO_ROOT_FILES) {
  const src = path.join(ROOT_DIR, seoFile);
  if (!fs.existsSync(src)) {
    throw new Error(`[build_public] Missing required SEO file: ${seoFile}`);
  }
  const content = fs.readFileSync(src, 'utf8');
  if (seoFile === 'robots.txt') {
    if (!/Sitemap:\s*https:\/\/icse-podha\.pages\.dev\/sitemap\.xml/i.test(content)) {
      throw new Error('[build_public] robots.txt is missing canonical Sitemap directive');
    }
  } else if (seoFile === 'sitemap.xml') {
    if (!content.includes('<urlset') || !content.includes('</urlset>')) {
      throw new Error('[build_public] sitemap.xml is missing <urlset> root element');
    }
    if (content.includes('/dashboard')) {
      throw new Error('[build_public] sitemap.xml must not include /dashboard');
    }
  }
  fs.copyFileSync(src, path.join(PUBLIC_DIR, seoFile));
}

// Sync css/ and js/ into public/css/ and public/js/
const copiedAssets = [];
for (const dir of ASSET_DIRS) {
  const srcDir = path.join(ROOT_DIR, dir);
  const destDir = path.join(PUBLIC_DIR, dir);
  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  copiedAssets.push(...copyDirectoryClean(srcDir, destDir));
}

// Write Cloudflare Pages edge routing, redirect, and header rules
fs.writeFileSync(path.join(PUBLIC_DIR, '_routes.json'), JSON.stringify(ROUTES_JSON, null, 2) + '\n', 'utf8');
fs.writeFileSync(path.join(PUBLIC_DIR, '_redirects'), REDIRECTS_CONTENT, 'utf8');
fs.writeFileSync(path.join(PUBLIC_DIR, '_headers'), HEADERS_CONTENT, 'utf8');

// Clean up removed legacy artifacts or reference prototypes if present
for (const obsoletePath of [
  path.join(PUBLIC_DIR, 'verify.html'),
  path.join(PUBLIC_DIR, 'reference_world_tree.html'),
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

console.log(
  `[build_public] Built public/ (${HTML_PAGES.length} HTML pages, ${copiedAssets.length} css/js/vendor assets, robots.txt, sitemap.xml, _headers, _redirects, _routes.json, data/catalog.json, data/icse_syllabus.json)`
);
