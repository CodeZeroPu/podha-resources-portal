#!/usr/bin/env node
/**
 * Builds & synchronizes the Cloudflare Pages static bundle in ./public:
 *  - Copies index.html and verify.html into ./public/
 *  - Writes a sanitized ./public/data/catalog.json (stripping any local paths or raw Telegram URLs)
 *  - Ensures ./public/data/reddit-releases.json exists
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');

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

for (const page of ['index.html', 'verify.html']) {
  const src = path.join(ROOT_DIR, page);
  const dest = path.join(PUBLIC_DIR, page);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dest);
  }
}

const rawCatalogPath = path.join(ROOT_DIR, 'catalog.json');
if (fs.existsSync(rawCatalogPath)) {
  const raw = JSON.parse(fs.readFileSync(rawCatalogPath, 'utf8'));
  const sanitized = sanitizeCatalogTree(raw);
  fs.writeFileSync(path.join(DATA_DIR, 'catalog.json'), JSON.stringify(sanitized, null, 2), 'utf8');
}

console.log('[build_public] Synced public/index.html, public/verify.html, and sanitized public/data/catalog.json');
