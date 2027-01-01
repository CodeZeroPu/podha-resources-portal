#!/usr/bin/env node
/**
 * PoDha Auto-Ingest CLI (scripts/ingest.mjs)
 *
 * Automates ingesting ICSE Class 10 study PDFs from:
 *  - Local folders or single PDF files (--local "<path>")
 *  - Public Google Drive folders, shortcuts, or single files (--drive "<url-or-id>")
 *  - Private Telegram Intake channel/chat (--intake, --find-intake)
 *  - Existing local study_library hash seeding (--seed-manifest)
 *  - Manual review queue confirmation (--from-review)
 *
 * Features:
 *  - SHA-256 manifest deduplication (data/ingest_manifest.json) + catalog title deduplication
 *  - Zero-external-dependency Page 1-2 text peek via self-hosted vendor/pdfjs
 *  - Hybrid Classifier: Tier 1 deterministic ICSE regex + Tier 2 Gemini structured JSON fallback
 *  - Confidence gate (--min-confidence, default 0.78) -> data/ingest_review.json
 *  - 48 MiB Telegram Bot API size guard (Ghostscript + qpdf compression & <45 MiB balanced splitting)
 *  - Safe --dry-run default; --apply uploads to CHAT_ID, updates catalog.json incrementally, and runs build + check
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

export const DEFAULT_CATALOG_PATH = path.join(ROOT_DIR, 'catalog.json');
export const DEFAULT_MANIFEST_PATH = path.join(ROOT_DIR, 'data', 'ingest_manifest.json');
export const DEFAULT_REVIEW_PATH = path.join(ROOT_DIR, 'data', 'ingest_review.json');
export const DEFAULT_TMP_DIR = path.join(ROOT_DIR, 'data', 'ingest_tmp');
export const DEFAULT_STUDY_LIBRARY_DIR = path.join(ROOT_DIR, 'study_library');

export const MAX_TELEGRAM_UPLOAD_BYTES = 48 * 1024 * 1024; // 48 MiB safety ceiling under 50 MiB Bot API cap
export const SPLIT_TARGET_MAX_BYTES = 45 * 1024 * 1024;    // 45 MiB target per split part
export const TELEGRAM_GETFILE_LIMIT_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MIN_CONFIDENCE = 0.78;
export const TIER1_HIGH_CONFIDENCE = 0.85;
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash'
];
export const UPLOAD_PACE_DELAY_MS = 1200;
export const DRIVE_DOWNLOAD_PACE_MS = 300;

export const CANONICAL_SUBJECTS = [
  'Physics',
  'Chemistry',
  'Biology',
  'Maths',
  'English language',
  'English literature',
  'History & Civics',
  'Geography',
  'Computer Application',
  'Robotics and AI',
  'Physical Education',
  'Commercial Studies',
  'Commercial Applications',
  'Economics',
  'Economic Applications',
  'Environmental Science',
  'Home Science',
  'Art',
  'Technical Drawing',
  'Hindi',
  'Kannada',
  'All Books / Multi-Subject'
];

export const CANONICAL_SECTIONS = [
  '2026-27 Prelims',
  'Prelims & School Papers',
  'Previous Year Papers',
  'Formula Sheets',
  'Notes',
  'Question Banks',
  'Sample Papers',
  'Solutions',
  'Specimen Papers'
];

export const ALLOWED_YEARS = ['2026-27', '2025-26', 'earlier', 'timeless'];

const WINGET_INSTALL_HINT =
  'winget install --id ArtifexSoftware.Ghostscript -e ; winget install --id QPDF.QPDF -e';

// ============================================================================
// 1. ENVIRONMENT, SECRET REDACTION & WINDOWS EXTENDED-PATH UTILITIES
// ============================================================================

export function redactSecrets(rawMsg) {
  if (!rawMsg) return '';
  return String(rawMsg)
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, 'bot[REDACTED]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(AIza[0-9A-Za-z_-]{20,})/g, '[REDACTED_GOOGLE_KEY]');
}

export function loadEnvFile(envPath = path.join(ROOT_DIR, '.env'), targetEnv = process.env) {
  if (!fs.existsSync(envPath)) return targetEnv;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && targetEnv[key] === undefined) {
        targetEnv[key] = val;
      }
    }
  } catch (err) {
    console.warn(`[ingest] Warning: could not parse .env (${redactSecrets(err.message)})`);
  }
  return targetEnv;
}

export function resolveRuntimeConfig(env = process.env) {
  return {
    botToken: String(env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN || '').trim(),
    chatId: String(env.CHAT_ID || env.TELEGRAM_CHANNEL_ID || '').trim(),
    intakeChatId: String(env.INTAKE_CHAT_ID || '').trim(),
    driveApiKey: String(env.GOOGLE_DRIVE_API_KEY || '').trim(),
    geminiApiKey: String(env.GEMINI_API_KEY || '').trim(),
    geminiModel: String(env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL
  };
}

/**
 * Windows Win32 API strips trailing spaces on folder names (such as
 * "ICSE PoDha STUDY MATERIALS ") unless prefixed with \\?\.
 */
export function toFsPath(inputPath) {
  const abs = path.resolve(inputPath);
  if (process.platform === 'win32' && !abs.startsWith('\\\\?\\')) {
    if (abs.startsWith('\\\\')) {
      return '\\\\?\\UNC\\' + abs.slice(2);
    }
    return '\\\\?\\' + abs;
  }
  return abs;
}

export function stripWinExtendedPrefix(p) {
  const str = String(p || '');
  if (str.startsWith('\\\\?\\UNC\\')) return '\\\\' + str.slice(8);
  if (str.startsWith('\\\\?\\')) return str.slice(4);
  return str;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// 2. CLI ARGUMENT PARSER
// ============================================================================

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    localPaths: [],
    driveTargets: [],
    intake: false,
    findIntake: false,
    seedManifest: false,
    fromReview: false,
    approveAllReview: false,
    apply: false,
    dryRun: true,
    keepTmp: false,
    noAi: false,
    allowTitleDups: false,
    skipBuild: false,
    minConfidence: DEFAULT_MIN_CONFIDENCE,
    limit: Infinity,
    libraryPath: DEFAULT_STUDY_LIBRARY_DIR,
    catalogPath: DEFAULT_CATALOG_PATH,
    manifestPath: DEFAULT_MANIFEST_PATH,
    reviewPath: DEFAULT_REVIEW_PATH,
    tmpDir: DEFAULT_TMP_DIR,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--local') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --local "<path>"');
      opts.localPaths.push(next);
    } else if (arg.startsWith('--local=')) {
      opts.localPaths.push(arg.slice('--local='.length));
    } else if (arg === '--drive') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --drive "<url-or-id>"');
      opts.driveTargets.push(next);
    } else if (arg.startsWith('--drive=')) {
      opts.driveTargets.push(arg.slice('--drive='.length));
    } else if (arg === '--intake') {
      opts.intake = true;
    } else if (arg === '--find-intake') {
      opts.findIntake = true;
    } else if (arg === '--seed-manifest') {
      opts.seedManifest = true;
    } else if (arg === '--from-review') {
      opts.fromReview = true;
    } else if (arg === '--approve-all') {
      opts.approveAllReview = true;
    } else if (arg === '--apply') {
      opts.apply = true;
      opts.dryRun = false;
    } else if (arg === '--dry-run') {
      opts.apply = false;
      opts.dryRun = true;
    } else if (arg === '--keep-tmp') {
      opts.keepTmp = true;
    } else if (arg === '--no-ai') {
      opts.noAi = true;
    } else if (arg === '--allow-title-dups') {
      opts.allowTitleDups = true;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--min-confidence') {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        throw new Error('--min-confidence must be a number between 0 and 1');
      }
      opts.minConfidence = val;
    } else if (arg.startsWith('--min-confidence=')) {
      const val = Number(arg.slice('--min-confidence='.length));
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        throw new Error('--min-confidence must be a number between 0 and 1');
      }
      opts.minConfidence = val;
    } else if (arg === '--limit') {
      const val = parseInt(argv[++i], 10);
      if (!Number.isFinite(val) || val < 1) throw new Error('--limit must be a positive integer');
      opts.limit = val;
    } else if (arg.startsWith('--limit=')) {
      const val = parseInt(arg.slice('--limit='.length), 10);
      if (!Number.isFinite(val) || val < 1) throw new Error('--limit must be a positive integer');
      opts.limit = val;
    } else if (arg === '--library') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --library "<path>"');
      opts.libraryPath = path.resolve(next);
    } else if (arg === '--catalog') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --catalog "<path>"');
      opts.catalogPath = path.resolve(next);
    } else if (arg === '--manifest') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --manifest "<path>"');
      opts.manifestPath = path.resolve(next);
    } else if (arg === '--review-file') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --review-file "<path>"');
      opts.reviewPath = path.resolve(next);
    } else {
      throw new Error(`Unknown CLI argument: ${arg} (pass --help for usage)`);
    }
  }

  return opts;
}

export function printHelp() {
  console.log(`
PoDha Auto-Ingest CLI (scripts/ingest.mjs)
==========================================
Default mode is ALWAYS safe --dry-run (no Telegram uploads, no catalog.json edits).
Pass --apply to upload approved PDFs to CHAT_ID, update catalog.json, and rebuild public/.

Input Sources & Utilities:
  --local "<path>"          Recursively scan a local directory or single .pdf file
  --drive "<url-or-id>"     Recursively crawl a public Google Drive folder or file (Drive API v3)
  --intake                  Poll private Telegram Intake channel/chat (strictly INTAKE_CHAT_ID)
  --find-intake             List recent chat/channel IDs from getUpdates to configure INTAKE_CHAT_ID
  --seed-manifest           Hash existing local study_library/ PDFs into data/ingest_manifest.json
  --from-review             Process manually confirmed/edited entries from data/ingest_review.json

Options:
  --apply                   Upload approved PDFs, update catalog.json & manifest, run build + check
  --dry-run                 Preview classifications and duplicates only (default)
  --min-confidence <0..1>   Confidence gate threshold (default: ${DEFAULT_MIN_CONFIDENCE})
  --keep-tmp                Preserve downloaded/compressed temp files in data/ingest_tmp/
  --no-ai                   Use Tier-1 deterministic classifier only (skip Gemini API fallback)
  --approve-all             With --from-review, approve all entries where isIcseClass10 is true
  --allow-title-dups        Allow uploading items whose normalized title already exists in subject
  --limit <N>               Process at most N discovered PDFs
  --help, -h                Show this help guide
`.trim());
}

// ============================================================================
// 3. MANIFEST, REVIEW QUEUE & SHA-256 DEDUPLICATION
// ============================================================================

export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  if (!fs.existsSync(manifestPath)) {
    return { version: 1, lastUpdateId: 0, updatedAt: null, files: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return {
      version: 1,
      lastUpdateId: Number.isSafeInteger(Number(parsed.lastUpdateId)) ? Number(parsed.lastUpdateId) : 0,
      updatedAt: parsed.updatedAt || null,
      files: (parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) ? parsed.files : {}
    };
  } catch (err) {
    console.warn(`[ingest] Warning: could not parse ${manifestPath}, starting fresh (${err.message})`);
    return { version: 1, lastUpdateId: 0, updatedAt: null, files: {} };
  }
}

export function saveManifest(manifest, manifestPath = DEFAULT_MANIFEST_PATH) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

export function loadReviewQueue(reviewPath = DEFAULT_REVIEW_PATH) {
  if (!fs.existsSync(reviewPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveReviewQueue(items, reviewPath = DEFAULT_REVIEW_PATH) {
  fs.mkdirSync(path.dirname(reviewPath), { recursive: true });
  fs.writeFileSync(reviewPath, JSON.stringify(items, null, 2) + '\n', 'utf8');
}

export async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(toFsPath(filePath));
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function isPdfMagicHeader(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(toFsPath(filePath), 'r');
    const buf = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, buf, 0, 8, 0);
    if (bytesRead < 4) return false;
    return buf.toString('latin1', 0, bytesRead).includes('%PDF');
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function normalizeTitleForDedup(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/\bcopy\s+of\b/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

// ============================================================================
// 4. PDF CONTENT PEEK (PAGES 1-2 VIA SELF-HOSTED VENDOR/PDFJS)
// ============================================================================

let cachedPdfJsLib = null;

function getPdfJsLib() {
  if (cachedPdfJsLib) return cachedPdfJsLib;
  const req = createRequire(import.meta.url);
  const workerPath = path.join(ROOT_DIR, 'vendor', 'pdfjs', 'pdf.worker.min.js');
  const libPath = path.join(ROOT_DIR, 'vendor', 'pdfjs', 'pdf.min.js');
  if (!fs.existsSync(libPath)) {
    return null;
  }
  if (fs.existsSync(workerPath) && !globalThis.pdfjsWorker) {
    globalThis.pdfjsWorker = req(workerPath);
  }
  cachedPdfJsLib = req(libPath);
  return cachedPdfJsLib;
}

/**
 * Extracts text from Pages 1-2 of a PDF cleanly using self-hosted vendor/pdfjs.
 * Never crashes on scanned image-only, encrypted, or malformed PDFs.
 */
export async function extractPdfPreviewText(filePath, maxChars = 3500) {
  const pdfjs = getPdfJsLib();
  if (!pdfjs) {
    return { extractedText: '', numPages: 0 };
  }

  let loadingTask = null;
  let doc = null;
  try {
    const rawBuf = fs.readFileSync(toFsPath(filePath));
    // Copy into an unpooled Uint8Array so PDF.js worker transfer never detaches Node's shared 8KB Buffer slab
    const data = new Uint8Array(rawBuf);
    loadingTask = pdfjs.getDocument({
      data,
      disableFontFace: true,
      isEvalSupported: false,
      useSystemFonts: false,
      stopAtErrors: false,
      verbosity: 0
    });
    doc = await loadingTask.promise;
    const numPages = Number(doc.numPages) || 0;
    const pagesToRead = Math.min(2, numPages);
    const pageTexts = [];

    for (let p = 1; p <= pagesToRead; p++) {
      try {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const items = Array.isArray(content && content.items) ? content.items : [];
        const line = items
          .map((it) => (it && typeof it.str === 'string' ? it.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (line) pageTexts.push(line);
        if (typeof page.cleanup === 'function') page.cleanup();
      } catch {
        // Ignore single-page decode error and continue
      }
    }

    const joined = pageTexts.join('\n').trim().slice(0, maxChars);
    return { extractedText: joined, numPages };
  } catch {
    return { extractedText: '', numPages: 0 };
  } finally {
    if (doc && typeof doc.destroy === 'function') {
      try { await doc.destroy(); } catch {}
    } else if (loadingTask && typeof loadingTask.destroy === 'function') {
      try { await loadingTask.destroy(); } catch {}
    }
  }
}

// ============================================================================
// 5. DYNAMIC CATALOG TAXONOMY & FOLDER RESOLVER
// ============================================================================

const SUBJECT_FOLDER_ALIASES = {
  'Physics': ['physics'],
  'Chemistry': ['chemistry'],
  'Biology': ['biology'],
  'Maths': ['maths', 'mathematics', 'math'],
  'English language': ['english language', 'english 1', 'ep1'],
  'English literature': ['english literature', 'english 2', 'ep2'],
  'History & Civics': ['history and civics', 'history & civics', 'history civics'],
  'Geography': ['geography'],
  'Computer Application': ['computer applications', 'computer application'],
  'Robotics and AI': ['robotics and ai', 'robotics & ai'],
  'Physical Education': ['physical education', 'physical educational', 'pe', 'p e'],
  'Commercial Studies': ['commercial studies'],
  'Commercial Applications': ['commercial applications', 'commercial application'],
  'Economics': ['economics'],
  'Economic Applications': ['economic applications', 'economic application'],
  'Environmental Science': ['environmental science', 'evs'],
  'Home Science': ['home science'],
  'Art': ['art', 'fine art', 'fine arts'],
  'Technical Drawing': ['technical drawing', 'technical drawing application', 'technical drawing applications'],
  'Hindi': ['hindi'],
  'Kannada': ['kannada'],
  'All Books / Multi-Subject': ['all books']
};

const SECTION_FOLDER_ALIASES = {
  '2026-27 Prelims': ['2026-27 prelims', 'ay 26-27', 'prelims 2026-27'],
  'Prelims & School Papers': ['prelims and school papers', 'prelims & school papers', 'school papers'],
  'Previous Year Papers': ['previous year papers', 'previous year question papers'],
  'Formula Sheets': ['formula sheets', 'formula sheet', 'formulas', 'cheatsheet', 'cheat sheets'],
  'Notes': ['notes'],
  'Question Banks': ['question banks', 'question bank'],
  'Sample Papers': ['sample papers', 'sample paper'],
  'Solutions': ['solutions', 'answer keys'],
  'Specimen Papers': ['specimen papers', 'specimen paper']
};

function normalizeFolderKey(k) {
  return String(k || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function inferCanonicalSubjectFromCatalogPath(folderPath) {
  const lower = String(folderPath || '').toLowerCase();
  if (lower.includes('english language') || /\bep1\b/.test(lower)) return 'English language';
  if (lower.includes('english literature') || /\bep2\b/.test(lower)) return 'English literature';
  if (lower.includes('physics') || /\bphy\b/.test(lower)) return 'Physics';
  if (lower.includes('chemistry') || /\bchem\b/.test(lower)) return 'Chemistry';
  if (lower.includes('biology') || /\bbio\b/.test(lower)) return 'Biology';
  if (lower.includes('math')) return 'Maths';
  if (lower.includes('robotics') || /\brai\b/.test(lower)) return 'Robotics and AI';
  if (lower.includes('computer') || /\bcomp\b/.test(lower)) return 'Computer Application';
  if (lower.includes('physical education') || /\bp\.?\s*e\.?\b/.test(lower)) return 'Physical Education';
  if (lower.includes('commercial application')) return 'Commercial Applications';
  if (lower.includes('commercial studies')) return 'Commercial Studies';
  if (lower.includes('economic application')) return 'Economic Applications';
  if (lower.includes('economics')) return 'Economics';
  if (lower.includes('environmental science') || /\bevs\b/.test(lower)) return 'Environmental Science';
  if (lower.includes('home science')) return 'Home Science';
  if (lower.includes('technical drawing')) return 'Technical Drawing';
  if (/(?:^|\/|\s)art(?:\s|$|\/)/.test(lower)) return 'Art';
  if (lower.includes('geography') || /\bgeo\b/.test(lower)) return 'Geography';
  if (lower.includes('history') || lower.includes('civics') || /\bhis\b/.test(lower)) return 'History & Civics';
  if (lower.includes('hindi')) return 'Hindi';
  if (lower.includes('kannada')) return 'Kannada';
  return 'All Books / Multi-Subject';
}

export function detectJsonIndent(rawJsonText) {
  const match = String(rawJsonText || '').match(/^\{\r?\n([ \t]+)"/);
  return match ? match[1] : 4;
}

/**
 * Dynamically inspects catalog.json to discover exact existing root/branch/subject/section keys
 * (preserving trailing spaces & exact casing in catalog.json) and indexes existing titles for dedup.
 */
export function buildCatalogTaxonomy(catalogObj) {
  const topKeys = Object.keys(catalogObj || {}).filter((k) => k !== 'files' && typeof catalogObj[k] === 'object');
  const rootKey =
    topKeys.find((k) => /^icse podha study materials$/i.test(k.trim())) ||
    topKeys[0] ||
    'ICSE PoDha STUDY MATERIALS ';

  const rootObj = (catalogObj && catalogObj[rootKey]) || {};
  const branchKeys = Object.keys(rootObj).filter((k) => k !== 'files' && typeof rootObj[k] === 'object');

  const curatedKey =
    branchKeys.find((k) => /^curated material$/i.test(k.trim())) ||
    'CURATED MATERIAL ';
  const allBooksKey =
    branchKeys.find((k) => /^all books$/i.test(k.trim())) ||
    'ALL BOOKS';
  const topSchoolsKey =
    branchKeys.find((k) => /^top schools qp and prelims$/i.test(k.trim())) ||
    'TOP SCHOOLS QP AND PRELIMS';

  const curatedObj = rootObj[curatedKey] || {};
  const existingCuratedSubjectKeys = Object.keys(curatedObj).filter(
    (k) => k !== 'files' && typeof curatedObj[k] === 'object'
  );

  const subjectKeyMap = {};
  for (const canonicalSubj of CANONICAL_SUBJECTS) {
    if (canonicalSubj === 'All Books / Multi-Subject') continue;
    const aliases = SUBJECT_FOLDER_ALIASES[canonicalSubj] || [normalizeFolderKey(canonicalSubj)];
    const matched = existingCuratedSubjectKeys.find((existingKey) =>
      aliases.includes(normalizeFolderKey(existingKey))
    );
    subjectKeyMap[canonicalSubj] = matched || canonicalSubj;
  }

  // Index existing fileIds and normalized titles per canonical subject
  const existingFileIds = new Set();
  const existingTitlesBySubject = new Map();
  for (const s of CANONICAL_SUBJECTS) {
    existingTitlesBySubject.set(s, new Set());
  }

  function walkIndex(node, trail = []) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.files)) {
      const joinedPath = trail.join(' / ');
      const subj = inferCanonicalSubjectFromCatalogPath(joinedPath);
      const set = existingTitlesBySubject.get(subj);
      for (const item of node.files) {
        if (!item || typeof item !== 'object') continue;
        if (item.fileId) existingFileIds.add(String(item.fileId).trim());
        const normTitle = normalizeTitleForDedup(item.title);
        if (normTitle && set) set.add(normTitle);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'files') continue;
      if (node[key] && typeof node[key] === 'object' && !Array.isArray(node[key])) {
        walkIndex(node[key], [...trail, key]);
      }
    }
  }
  walkIndex(catalogObj, []);

  return {
    rootKey,
    curatedKey,
    allBooksKey,
    topSchoolsKey,
    subjectKeyMap,
    existingFileIds,
    existingTitlesBySubject
  };
}

/**
 * Resolves exact nested folder path segments inside catalog.json for (subject, section).
 */
export function resolveTargetCatalogPath(catalogObj, taxonomy, subject, section) {
  const safeSubject = CANONICAL_SUBJECTS.includes(subject) ? subject : 'All Books / Multi-Subject';
  const safeSection = CANONICAL_SECTIONS.includes(section) ? section : 'Notes';

  const rootObj = (catalogObj && catalogObj[taxonomy.rootKey]) || {};

  if (safeSubject === 'All Books / Multi-Subject') {
    const booksObj = rootObj[taxonomy.allBooksKey] || {};
    const existingBookSubfolders = Object.keys(booksObj).filter(
      (k) => k !== 'files' && typeof booksObj[k] === 'object'
    );
    const aliases = SECTION_FOLDER_ALIASES[safeSection] || [normalizeFolderKey(safeSection)];
    const matchedSection = existingBookSubfolders.find((k) => aliases.includes(normalizeFolderKey(k)));
    const sectionFolder = matchedSection || safeSection;
    return [taxonomy.rootKey, taxonomy.allBooksKey, sectionFolder];
  }

  const curatedObj = rootObj[taxonomy.curatedKey] || {};
  const subjFolder = taxonomy.subjectKeyMap[safeSubject] || safeSubject;
  const subjObj = curatedObj[subjFolder] || {};
  const existingSubfolders = Object.keys(subjObj).filter(
    (k) => k !== 'files' && typeof subjObj[k] === 'object'
  );

  const aliases = SECTION_FOLDER_ALIASES[safeSection] || [normalizeFolderKey(safeSection)];
  const matchedSection = existingSubfolders.find((k) => aliases.includes(normalizeFolderKey(k)));
  const sectionFolder = matchedSection || safeSection;

  return [taxonomy.rootKey, taxonomy.curatedKey, subjFolder, sectionFolder];
}

export function formatDisplayTargetFolder(pathSegments) {
  return pathSegments
    .slice(1)
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' / ');
}

export function insertIntoCatalogTree(catalogObj, pathSegments, itemRecord) {
  let cursor = catalogObj;
  for (const seg of pathSegments) {
    if (!cursor[seg] || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg];
  }
  if (!Array.isArray(cursor.files)) {
    cursor.files = [];
  }

  const entry = {
    title: String(itemRecord.title || 'Untitled Document').trim(),
    fileId: String(itemRecord.fileId).trim(),
    year: String(itemRecord.year || 'timeless').trim(),
    addedAt: String(itemRecord.addedAt || getTodayIsoDate()).trim()
  };

  const existingIdx = cursor.files.findIndex((f) => f && f.fileId === entry.fileId);
  if (existingIdx >= 0) {
    cursor.files[existingIdx] = { ...cursor.files[existingIdx], ...entry };
  } else {
    cursor.files.push(entry);
  }
  return entry;
}

// ============================================================================
// 6. CLEAN TITLE & HYBRID CLASSIFIER (TIER 1 REGEX + TIER 2 GEMINI FALLBACK)
// ============================================================================

const UPPERCASE_ACRONYMS = new Set([
  'ICSE', 'CISCE', 'ISC', 'MCQ', 'MCQS', 'PYQ', 'PYQS', 'QP', 'QPS', 'SQP', 'SQPS',
  'AI', 'GST', 'HCG', 'DNA', 'RNA', 'ATP', 'AC', 'DC', 'EMF', 'HCL', 'HNO3', 'H2SO4',
  'NH3', 'IUPAC', 'OOP', 'JAVA', 'KISA', 'DAIS', 'JNS', 'CNV', 'DPS', 'CMS', 'PW',
  'II', 'III', 'IV', 'VI', 'VII', 'VIII', 'IX', 'XI', 'XII', 'AY', 'MS', 'CFPQ'
]);

const LOWERCASE_WORDS = new Set(['of', 'in', 'on', 'and', 'for', 'to', 'by', 'with', 'the', 'a', 'an']);

export function isOpaqueFilename(rawFilename) {
  const stem = String(rawFilename || '')
    .replace(/\.pdf$/i, '')
    .replace(/\(\d+\)/g, '')
    .trim();
  if (!stem || stem.length < 3) return true;
  if (/^(?:scan|img|image|doc|document|whatsapp[\s_-]*image|whatsapp[\s_-]*doc|camscanner|adobe[\s_-]*scan|untitled|file|download|pdf|page)[\s_.-]*\d*$/i.test(stem)) {
    return true;
  }
  if (/^(?:DOC|IMG|VID|AUD)[-_]?\d{6,}(?:[-_]WA\d+)?$/i.test(stem)) {
    return true;
  }
  if (/^[0-9a-f]{12,}$/i.test(stem.replace(/[\s_-]/g, ''))) {
    return true;
  }
  // Very short generic names without subject context, e.g. "Prelim1.pdf", "Paper_2.pdf", "Notes1.pdf"
  if (/^(?:prelim|prelims|preboard|paper|test|notes|sheet|qp|sol|solutions|ans)[\s_.-]*\d{0,2}$/i.test(stem)) {
    return true;
  }
  return false;
}

export function cleanDocumentTitle(rawName, fallbackMeta = {}) {
  let s = String(rawName || '').replace(/\.pdf$/i, '').trim();

  // Strip hex/hash prefixes before "##" (e.g. "6853Bf6D... ## Absorption By Roots 251201 211654")
  s = s.replace(/^[0-9a-f]{16,}\s*#+\s*/i, '');
  // Strip "Copy of"
  s = s.replace(/^(?:copy\s+of[\s_-]*)+/i, '');
  // Strip WhatsApp / scanner prefix only if followed by real words
  s = s.replace(/^(?:DOC-\d{8}-WA\d+|IMG_\d{8}_\d+|CamScanner[\s_-]*\d{2}[-_]\d{2}[-_]\d{4}[\s_-]*\d*)[\s_.-]+(?=[A-Za-z]{3,})/i, '');
  // Strip Telegram handles & promotional tags
  s = s.replace(/@[A-Za-z0-9_]{3,}/g, ' ');
  // Strip trailing timestamps & duplicate markers like (1)(1), _final, _scanned
  s = s.replace(/\b\d{6}\s+\d{6}\b/g, ' ');
  s = s.replace(/(?:\s*\(\d+\))+\s*$/g, '');
  s = s.replace(/[\s_-]+(?:final|scanned|compressed|merged|v\d+)\s*$/gi, '');
  // Normalize separators while keeping year ranges (2026-27) & hyphenated compounds intact
  s = s.replace(/[_]+/g, ' ');
  s = s.replace(/(\d{2,4})\s*[-–]\s*(\d{2,4})/g, '$1-$2');
  s = s.replace(/\s+[-–—]\s+/g, ' - ');
  s = s.replace(/\s+/g, ' ').replace(/^[\s\-–—.:]+|[\s\-–—.:]+$/g, '').trim();

  if (!s || isOpaqueFilename(s)) {
    const parts = [];
    if (fallbackMeta.school) parts.push(fallbackMeta.school);
    if (fallbackMeta.subject && fallbackMeta.subject !== 'All Books / Multi-Subject') {
      parts.push(fallbackMeta.subject);
    }
    if (fallbackMeta.section) parts.push(fallbackMeta.section);
    if (fallbackMeta.year && fallbackMeta.year !== 'timeless' && !String(fallbackMeta.section || '').includes(fallbackMeta.year)) {
      parts.push(fallbackMeta.year);
    }
    if (parts.length >= 2) {
      s = parts.join(' - ');
    } else if (!s) {
      s = 'ICSE Class 10 Study Document';
    }
  }

  // Title-case tokens while preserving acronyms & year ranges like 2026-27
  const tokens = s.split(' ');
  const formatted = tokens.map((tok, idx) => {
    if (!tok || tok === '-') return tok;
    if (/^\d{4}[-–]\d{2,4}$/.test(tok)) return tok.replace('–', '-');
    if (/^\d+(?:st|nd|rd|th)$/i.test(tok)) return tok.toLowerCase();

    const cleanAlpha = tok.replace(/[^A-Za-z0-9]/g, '');
    const upper = cleanAlpha.toUpperCase();
    if (UPPERCASE_ACRONYMS.has(upper)) {
      if (upper === 'MCQS') return tok.replace(/mcqs/i, 'MCQs');
      if (upper === 'PYQS') return tok.replace(/pyqs/i, 'PYQs');
      if (upper === 'SQPS') return tok.replace(/sqps/i, 'SQPs');
      if (upper === 'QPS') return tok.replace(/qps/i, 'QPs');
      return tok.replace(new RegExp(cleanAlpha, 'i'), upper);
    }

    const lower = tok.toLowerCase();
    if (idx > 0 && LOWERCASE_WORDS.has(lower)) {
      return lower;
    }
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  });

  return formatted.join(' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

const KNOWN_ICSE_SCHOOLS = [
  { pattern: /\bbombay\s+scottish\b/i, label: 'Bombay Scottish' },
  { pattern: /\bcathedral\b/i, label: 'Cathedral & John Connon' },
  { pattern: /\bdhirubhai\s+ambani\b|\bdais\b/i, label: 'DAIS' },
  { pattern: /\bjamnabai\s+narsee\b|\bjns\b/i, label: 'Jamnabai Narsee' },
  { pattern: /\bkisa\b/i, label: 'KISA' },
  { pattern: /\bvibgyor\b/i, label: 'Vibgyor High' },
  { pattern: /\bpawar\s+public\b|\bpawar\b/i, label: 'Pawar Public School' },
  { pattern: /\bryan\s+international\b|\bryan\b/i, label: 'Ryan International' },
  { pattern: /\bcampion\b/i, label: 'Campion School' },
  { pattern: /\bst\.?\s*mary'?s\b/i, label: "St. Mary's" },
  { pattern: /\bst\.?\s*gregorios\b/i, label: 'St. Gregorios' },
  { pattern: /\bsmt\.?\s*sulochanadevi\s+singhania\b|\bsinghania\b/i, label: 'Singhania School' },
  { pattern: /\bla\s+martiniere\b/i, label: 'La Martiniere' },
  { pattern: /\bbishop\s+cotton\b/i, label: 'Bishop Cotton' },
  { pattern: /\bcity\s+montessori\b|\bcms\s+lucknow\b/i, label: 'City Montessori' },
  { pattern: /\blilavatibai\s+podar\b|\bpodar\b/i, label: 'Lilavatibai Podar' },
  { pattern: /\bmaneckji\s+cooper\b/i, label: 'Maneckji Cooper' }
];

const SUBJECT_RULES = [
  {
    subject: 'Robotics and AI',
    strong: [/\brobotics\s*(?:&|and)\s*(?:ai|artificial\s+intelligence)\b/i, /\bartificial\s+intelligence\s+and\s+robotics\b/i, /\bprimer\s+for\s+rai\b/i],
    medium: [/\brai\b/i, /\bcobots?\b/i, /\bautonomous\s+robots?\b/i]
  },
  {
    subject: 'Computer Application',
    strong: [/\bcomputer\s+applications?\b/i, /\bgroup\s*iii\b.*\bcomputer\b/i, /\bbluej\b/i, /\bjava\s+programming\b/i],
    medium: [/\bcomp(?:uter)?\s+apps?\b/i, /\bstring\s+handling\b/i, /\bobject\s+oriented\s+programming\b/i, /\bencapsulation\b/i, /\barrays?\s+in\s+java\b/i, /\bconstructors?\b.*\bclass\b/i]
  },
  {
    subject: 'English language',
    strong: [/\benglish\s+language\b/i, /\benglish\s*paper\s*[-–:]?\s*1\b/i, /\blanguage\s+paper\s*[-–:]?\s*1\b/i, /\beng(?:lish)?\s*[-–]?\s*1\b/i, /\bep\s*1\b/i],
    medium: [/\bnotice\s+and\s+email\b/i, /\bletter\s+writing\b/i, /\bfunctional\s+grammar\b/i, /\bwrite\s+an\s+original\s+short\s+story\b/i, /\bprepositions?\b.*\bphrasal\b/i]
  },
  {
    subject: 'English literature',
    strong: [/\benglish\s+literature\b/i, /\bliterature\s+in\s+english\b/i, /\benglish\s*paper\s*[-–:]?\s*2\b/i, /\beng(?:lish)?\s*[-–]?\s*2\b/i, /\bep\s*2\b/i],
    medium: [/\bjulius\s+caesar\b/i, /\btreasure\s+chest\b/i, /\bmark\s+antony\b/i, /\bbrutus\b.*\bcassius\b/i]
  },
  {
    subject: 'Physics',
    strong: [/\bphysics\b/i, /\bscience\s*paper\s*[-–:]?\s*1\b/i],
    medium: [/\bphy\b/i, /\bcalorimetry\b/i, /\belectromagnetism\b/i, /\bradioactivity\b/i, /\brefraction\s+of\s+light\b/i, /\bhousehold\s+circuits\b/i, /\bcurrent\s+electricity\b/i, /\bwork\s*,?\s*energy\s+and\s+power\b/i]
  },
  {
    subject: 'Chemistry',
    strong: [/\bchemistry\b/i, /\bscience\s*paper\s*[-–:]?\s*2\b/i],
    medium: [/\bchem\b/i, /\bperiodic\s+table\b/i, /\bmole\s+concept\b/i, /\bstoichiometry\b/i, /\belectrolysis\b/i, /\bmetallurgy\b/i, /\borganic\s+chemistry\b/i, /\bstudy\s+of\s+compounds\b/i, /\bsulphuric\s+acid\b/i]
  },
  {
    subject: 'Biology',
    strong: [/\bbiology\b/i, /\bscience\s*paper\s*[-–:]?\s*3\b/i],
    medium: [/\bbio\b/i, /\btranspiration\b/i, /\bphotosynthesis\b/i, /\bcirculatory\s+system\b/i, /\bexcretory\s+system\b/i, /\bendocrine\s+system\b/i, /\bnervous\s+system\b/i, /\bcell\s+division\b/i]
  },
  {
    subject: 'Maths',
    strong: [/\bmathematics\b/i, /\bmaths\b/i],
    medium: [/\bmath\b/i, /\bcommercial\s+mathematics\b/i, /\bquadratic\s+equations?\b/i, /\bmatrices\b/i, /\bmensuration\b/i, /\btrigonometry\b/i, /\bcoordinate\s+geometry\b/i, /\bgoods\s+and\s+services\s+tax\b/i]
  },
  {
    subject: 'History & Civics',
    strong: [/\bhistory\s*(?:&|and)\s*civics\b/i, /\bh\.?c\.?g\.?\s*paper\s*[-–:]?\s*1\b/i, /\bhistory\s*(?:&|\s)\s*civics\s*paper\s*1\b/i],
    medium: [/\bcivics\b/i, /\bfirst\s+war\s+of\s+independence\b/i, /\bunion\s+parliament\b/i, /\blok\s+sabha\b/i, /\bsupreme\s+court\b.*\bhigh\s+court\b/i, /\bunited\s+nations\b/i]
  },
  {
    subject: 'Geography',
    strong: [/\bgeography\b/i, /\bh\.?c\.?g\.?\s*paper\s*[-–:]?\s*2\b/i],
    medium: [/\bgeo\b/i, /\btoposheets?\b/i, /\btopographical\s+map\b/i, /\bsurvey\s+of\s+india\s+map\b/i, /\bclimate\s+of\s+india\b/i, /\bsoil\s+resources\b/i]
  },
  {
    subject: 'Physical Education',
    strong: [/\bphysical\s+education(?:al)?\b/i, /\bp\.\s*e\.?(?=\s|$)/i],
    metaStrong: [/\bpe\b/i, /\bp\s+e\b/i],
    medium: [/\bsports\s+training\b/i, /\bphysical\s+fitness\b/i, /\bsports\s+injuries\b/i, /\bhealth\s+education\b/i]
  },
  {
    subject: 'Commercial Applications',
    strong: [/\bcommercial\s+applications?\b/i, /\bcomm\.?\s+apps?\b/i],
    medium: [/\bpublic\s+relations\b.*\bmarketing\b/i, /\bhuman\s+resources\b.*\baccounting\b/i]
  },
  {
    subject: 'Commercial Studies',
    strong: [/\bcommercial\s+studies\b/i],
    medium: [/\bstakeholders?\s+in\s+commercial\b/i, /\bfinal\s+accounts\b.*\btrading\b/i]
  },
  {
    subject: 'Economic Applications',
    strong: [/\beconomic\s+applications?\b/i, /\becon\.?\s+apps?\b/i],
    medium: [/\bfactors\s+of\s+production\b.*\bmarket\s+structure\b/i]
  },
  {
    subject: 'Economics',
    strong: [/\beconomics\b(?!\s+applications?)/i],
    medium: [/\belasticity\s+of\s+demand\b/i, /\bcentral\s+bank\b.*\binflation\b/i, /\bmonetary\s+policy\b/i]
  },
  {
    subject: 'Environmental Science',
    strong: [/\benvironmental\s+science\b/i],
    metaStrong: [/\bevs\b/i],
    medium: [/\bbiodiversity\s+conservation\b/i, /\bsustainable\s+development\b.*\bpollution\b/i]
  },
  {
    subject: 'Home Science',
    strong: [/\bhome\s+science\b/i],
    medium: [/\bmeal\s+planning\b/i, /\bfamily\s+budget\b/i]
  },
  {
    subject: 'Technical Drawing',
    strong: [/\btechnical\s+drawing(?:\s+applications?)?\b/i],
    metaStrong: [/\btda\b/i],
    medium: [/\borthographic\s+projection\b/i, /\bisometric\s+view\b/i]
  },
  {
    subject: 'Art',
    strong: [/\bart\s+paper\s*[-–:]?\s*[1-4]\b/i, /\bicse\s+art\b/i, /\bfine\s+arts?\b/i],
    metaStrong: [/\bart\b/i],
    medium: [/\bstill\s+life\b/i, /\bnature\s+drawing\b/i]
  },
  {
    subject: 'Hindi',
    strong: [/\bhindi\b/i, /हिन्दी|हिंदी/],
    medium: [/\bsahitya\s+sagar\b/i, /\bekanki\s+sanchay\b/i, /\bnaya\s+rasta\b/i]
  },
  {
    subject: 'Kannada',
    strong: [/\bkannada\b/i, /ಕನ್ನಡ/],
    medium: []
  }
];

function detectAcademicYear(combinedText, isPrelimOrExam) {
  const t = String(combinedText || '');

  // 1. 2026-27 (2026-27, 26-27, 2026/27, 2027, or Nov/Dec 2026 prelims)
  if (
    /\b2026\s*[-–/]\s*(?:20)?27\b/i.test(t) ||
    /\b(?:AY\s*)?26\s*[-–/]\s*27\b/i.test(t) ||
    /\b2027\b/.test(t) ||
    (isPrelimOrExam && /\b(?:nov(?:ember)?|dec(?:ember)?)\s+2026\b/i.test(t))
  ) {
    return { year: '2026-27', explicit: true };
  }

  // 2. 2025-26 (2025-26, 25-26, 2025/26, or 2026 paired with exam/prelim/board/etc.)
  if (
    /\b2025\s*[-–/]\s*(?:20)?26\b/i.test(t) ||
    /\b(?:AY\s*)?25\s*[-–/]\s*26\b/i.test(t) ||
    /\b(?:icse|cisce|board|specimen|prelim(?:inary|s)?|preparatory|pre[\s-]*board|rehearsal|mock|term\s*[-–]?\s*[12]|half[\s-]*yearly|mid[\s-]*term|unit[\s-]*test|terminal|examination|exam|paper|answer\s+key)\b[^.\n]{0,45}\b2026\b/i.test(t) ||
    /\b2026\b[^.\n]{0,35}\b(?:icse|cisce|board|specimen|prelim(?:inary|s)?|preparatory|pre[\s-]*board|rehearsal|mock|term\s*[-–]?\s*[12]|half[\s-]*yearly|mid[\s-]*term|unit[\s-]*test|terminal|examination|exam|paper|answer\s+key)\b/i.test(t)
  ) {
    return { year: '2025-26', explicit: true };
  }

  // 3. Earlier (2010-2024, 22-23, 23-24, 24-25, 2005-2025, or 2025 board/exam paper)
  if (
    /\b20(?:1\d|2[0-4])\b/.test(t) ||
    /\b(?:AY\s*)?(?:1[5-9]|2[0-4])\s*[-–/]\s*(?:1[6-9]|2[1-5])\b/i.test(t) ||
    /\b200\d\s*[-–/]\s*202[0-5]\b/.test(t) ||
    /\b(?:icse|cisce|board|solved|specimen|prelim(?:inary|s)?|preparatory|pre[\s-]*board|exam(?:ination)?|paper)\b[^.\n]{0,40}\b2025\b/i.test(t) ||
    /\b2025\b[^.\n]{0,30}\b(?:icse|cisce|board|solved|specimen|prelim(?:inary|s)?|preparatory|pre[\s-]*board|exam(?:ination)?|paper)\b/i.test(t)
  ) {
    return { year: 'earlier', explicit: true };
  }

  return { year: 'timeless', explicit: false };
}

/**
 * Tier 1: Fast deterministic regex classifier using filename + parentTrail + Page 1-2 text.
 */
export function classifyDocumentTier1({ fileName = '', parentTrail = '', caption = '', extractedText = '' }) {
  const normFileName = String(fileName || '').replace(/\.pdf$/i, '').replace(/[_.]+/g, ' ');
  const normCaption = String(caption || '').replace(/[_.]+/g, ' ');
  const normTrail = String(parentTrail || '').replace(/[_.]+/g, ' ');
  const metaHeader = `${normFileName} | ${normCaption} | ${normTrail}`;
  const bodySnippet = String(extractedText || '').slice(0, 3000);
  const fullText = `${metaHeader}\n${bodySnippet}`;

  // 1. Check non-ICSE or wrong-grade signals
  const hasIcseSignal = /\b(?:icse|cisce|class\s*(?:10|x|10th)|grade\s*10|std\.?\s*(?:10|x))\b/i.test(fullText) ||
    KNOWN_ICSE_SCHOOLS.some((s) => s.pattern.test(fullText));
  const hasNonIcseBoard = /\b(?:cbse|ncert|jee\s*(?:main|advanced)|neet\s*ug|maharashtra\s+state\s+board|\bssc\s+board\b|\bisc\s+class\s*(?:11|12|xi|xii))\b/i.test(fullText);
  const hasWrongClassOnly =
    /\b(?:class|grade|std\.?)\s*(?:9|9th|ix|11|11th|xi|12|12th|xii)\b(?!\s*(?:and|&|\/|-)\s*(?:10|x|10th))/i.test(metaHeader) &&
    !/\b(?:class|grade|std\.?)\s*(?:10|10th|x)\b/i.test(metaHeader);

  if ((hasNonIcseBoard && !/\bicse\b/i.test(metaHeader)) || hasWrongClassOnly) {
    return {
      isIcseClass10: false,
      subject: 'All Books / Multi-Subject',
      section: 'Notes',
      cleanTitle: cleanDocumentTitle(fileName),
      year: 'timeless',
      confidence: 0.25,
      tier: 'tier1',
      reason: hasNonIcseBoard
        ? 'Detected non-ICSE board marker (CBSE/NCERT/ISC/JEE/NEET)'
        : 'Detected non-Class-10 grade marker (Class 9/11/12)'
    };
  }

  // 2. Score subjects (filename/caption weighted highest, parentTrail second, Page 1-2 text third)
  const scores = new Map();
  for (const rule of SUBJECT_RULES) {
    let score = 0;
    for (const rx of rule.strong) {
      if (rx.test(normFileName) || rx.test(normCaption) || rx.test(fileName)) score += 6;
      if (rx.test(normTrail) || rx.test(parentTrail)) score += 4;
      if (rx.test(bodySnippet)) score += 4;
    }
    if (Array.isArray(rule.metaStrong)) {
      for (const rx of rule.metaStrong) {
        if (rx.test(normFileName) || rx.test(normCaption)) score += 6;
        if (rx.test(normTrail)) score += 4;
      }
    }
    for (const rx of rule.medium) {
      if (rx.test(normFileName) || rx.test(normCaption)) score += 3;
      if (rx.test(normTrail)) score += 2;
      if (rx.test(bodySnippet)) score += 2;
    }
    if (score > 0) scores.set(rule.subject, score);
  }

  const multiSubjectExplicit = /\b(?:all\s+subjects?|multi[\s-]*subject|all\s+books|complete\s+package|endgame\s+notes|combined\s+prelims?|all[\s-]*in[\s-]*one)\b/i.test(metaHeader);
  const rankedSubjects = Array.from(scores.entries()).sort((a, b) => b[1] - a[1]);

  let detectedSubject = null;
  let subjectCertainty = 0;

  if (multiSubjectExplicit && (rankedSubjects.length === 0 || rankedSubjects.length >= 3)) {
    detectedSubject = 'All Books / Multi-Subject';
    subjectCertainty = 0.9;
  } else if (rankedSubjects.length >= 1) {
    const [topSubj, topScore] = rankedSubjects[0];
    const secondScore = rankedSubjects.length >= 2 ? rankedSubjects[1][1] : 0;
    detectedSubject = topSubj;
    if (topScore >= 6 && topScore >= secondScore * 1.6) {
      subjectCertainty = 0.95;
    } else if (topScore >= 4 && topScore > secondScore) {
      subjectCertainty = 0.86;
    } else {
      subjectCertainty = 0.62;
    }
  }

  // 3. Detect section & academic year
  const isSpecimen = /\b(?:specimen\s+(?:question\s+)?papers?|cisce\s+specimen)\b/i.test(fullText);
  const isSolution =
    /\b(?:answer\s+keys?|marking\s+schemes?|solutions?\b|solved\s+answers?)\b/i.test(metaHeader) &&
    !/\bwith\s+solutions?\b/i.test(metaHeader);
  const isPreviousYearPaper =
    /\b(?:solved\s+(?:board\s+|question\s+)?papers?|board\s+(?:question\s+)?papers?|previous\s+years?(?:\s+question)?\s*papers?|last\s+\d+\s+years?\s+(?:solved\s+)?papers?|past\s+years?\s+papers?|\bpyqs?\b)\b/i.test(fullText);
  const isFormulaInName = /\b(?:formula\s*(?:sheets?|booklets?|charts?|lists?)|cheat\s*sheets?|equation\s+sheets?|mind\s*maps?|flash\s*cards?|one[\s-]*page\s+revision)\b/i.test(normFileName);
  const isFormula = isFormulaInName || /\b(?:formula\s*(?:sheets?|booklets?|charts?|lists?)|cheat\s*sheets?|equation\s+sheets?|mind\s*maps?|flash\s*cards?|one[\s-]*page\s+revision)\b/i.test(fullText);
  const isQuestionBankExplicit =
    /\b(?:question\s+banks?|question\s+wizards?|chapterwise\s+(?:questions?|mcqs?|pyqs?)|important\s+(?:questions?|problems?)|must\s+know\s+questions?|worksheets?|competency\s+focused|cfpqs?|\bmcqs?\b)\b/i.test(metaHeader) ||
    /\b(?:question\s+bank|competency\s+focused\s+practice\s+questions)\b/i.test(bodySnippet);
  const isSamplePaper = /\b(?:sample\s+(?:question\s+)?papers?|\bsqps?\b|practice\s+papers?|model\s+(?:test\s+)?papers?|guess\s+papers?)\b/i.test(fullText);
  const isNotes = /\b(?:notes\b|revision\s+notes|short\s+notes|lecture\s+notes|handwritten\s+notes|study\s+guide|summary|handbook|primer)\b/i.test(fullText);
  const isSchoolExamPaper =
    /\b(?:prelim(?:inary|s)?|preparatory|pre[\s-]*boards?|rehearsal(?:\s+exam(?:ination)?)?|mock(?:\s+(?:board|test|paper|exam))?|term\s*[-–]?\s*(?:1|2|i|ii)\b|half[\s-]*yearly|mid[\s-]*term|midterm|unit[\s-]*test|terminal)\b/i.test(fullText) ||
    /\bexam(?:ination)?\b/i.test(metaHeader);

  const yearInfo = detectAcademicYear(fullText, isSchoolExamPaper);
  let year = yearInfo.year;

  let detectedSection = null;
  let sectionCertainty = 0;

  if (isPreviousYearPaper && !isQuestionBankExplicit) {
    detectedSection = 'Previous Year Papers';
    sectionCertainty = 0.94;
  } else if (isSpecimen) {
    detectedSection = 'Specimen Papers';
    sectionCertainty = 0.95;
  } else if (isSolution) {
    detectedSection = 'Solutions';
    sectionCertainty = 0.92;
  } else if (isFormulaInName) {
    detectedSection = 'Formula Sheets';
    sectionCertainty = 0.94;
  } else if (isQuestionBankExplicit) {
    detectedSection = 'Question Banks';
    sectionCertainty = 0.9;
  } else if (isSamplePaper) {
    detectedSection = 'Sample Papers';
    sectionCertainty = 0.9;
  } else if (isSchoolExamPaper) {
    if (year === '2026-27') {
      detectedSection = '2026-27 Prelims';
      sectionCertainty = 0.95;
    } else if (year === '2025-26' || year === 'earlier') {
      detectedSection = 'Prelims & School Papers';
      sectionCertainty = 0.92;
    } else {
      // Undated school/prelim paper: never pollute 2026-27 Prelims without an explicit 2026-27 date
      detectedSection = 'Prelims & School Papers';
      sectionCertainty = 0.72;
    }
  } else if (isFormula) {
    detectedSection = 'Formula Sheets';
    sectionCertainty = 0.94;
  } else if (isNotes) {
    detectedSection = 'Notes';
    sectionCertainty = 0.88;
  }

  const matchedSchool = KNOWN_ICSE_SCHOOLS.find((s) => s.pattern.test(fullText));
  const opaque = isOpaqueFilename(fileName) && !caption;

  let confidence = 0.45;
  if (detectedSubject && detectedSection) {
    confidence = Math.min(subjectCertainty, sectionCertainty);
    if (hasIcseSignal) confidence = Math.min(0.98, confidence + 0.03);
    if (opaque) {
      // Force opaque filenames (e.g., scan_04.pdf, DOC-20261215.pdf, Prelim1.pdf) through Tier 2 AI if text is sparse/ambiguous
      confidence = bodySnippet.length >= 120 && subjectCertainty >= 0.9 && sectionCertainty >= 0.9 ? 0.82 : 0.62;
    }
  } else if (detectedSubject && !detectedSection) {
    detectedSection = 'Notes';
    confidence = 0.64;
  } else if (!detectedSubject && detectedSection) {
    detectedSubject = 'All Books / Multi-Subject';
    confidence = 0.52;
  } else {
    detectedSubject = 'All Books / Multi-Subject';
    detectedSection = 'Notes';
    confidence = 0.35;
  }

  const cleanTitle = cleanDocumentTitle(caption || fileName, {
    school: matchedSchool ? matchedSchool.label : '',
    subject: detectedSubject,
    section: detectedSection,
    year
  });

  const reasons = [];
  if (matchedSchool) reasons.push(`school=${matchedSchool.label}`);
  reasons.push(`subject=${detectedSubject}`);
  reasons.push(`section=${detectedSection}`);
  if (opaque) reasons.push('opaque_filename');

  return {
    isIcseClass10: true,
    subject: detectedSubject,
    section: detectedSection,
    cleanTitle,
    year,
    confidence: Math.round(confidence * 100) / 100,
    tier: 'tier1',
    opaqueFilename: opaque,
    reason: `Tier-1 regex (${reasons.join(', ')})`
  };
}

function normalizeGeminiClassification(rawJson, fallbackTier1, originalFileName) {
  if (!rawJson || typeof rawJson !== 'object') return null;

  const isIcseClass10 = Boolean(rawJson.isIcseClass10);

  let subject = String(rawJson.subject || '').trim();
  if (!CANONICAL_SUBJECTS.includes(subject)) {
    const norm = normalizeFolderKey(subject);
    const matched = CANONICAL_SUBJECTS.find((cs) => {
      const aliases = SUBJECT_FOLDER_ALIASES[cs] || [];
      return normalizeFolderKey(cs) === norm || aliases.includes(norm);
    });
    subject = matched || fallbackTier1.subject || 'All Books / Multi-Subject';
  }

  let section = String(rawJson.section || '').trim();
  if (!CANONICAL_SECTIONS.includes(section)) {
    const norm = normalizeFolderKey(section);
    const matched = CANONICAL_SECTIONS.find((csec) => {
      const aliases = SECTION_FOLDER_ALIASES[csec] || [];
      return normalizeFolderKey(csec) === norm || aliases.includes(norm);
    });
    section = matched || fallbackTier1.section || 'Notes';
  }

  let year = String(rawJson.year || '').trim();
  if (!ALLOWED_YEARS.includes(year)) {
    year = fallbackTier1.year || 'timeless';
  }

  const rawConf = Number(rawJson.confidence);
  const confidence = Number.isFinite(rawConf)
    ? Math.round(Math.max(0, Math.min(1, rawConf)) * 100) / 100
    : fallbackTier1.confidence;

  const rawTitle = String(rawJson.cleanTitle || '').replace(/[\r\n\t]+/g, ' ').trim();
  const cleanTitle = rawTitle
    ? cleanDocumentTitle(rawTitle, { subject, section, year })
    : fallbackTier1.cleanTitle || cleanDocumentTitle(originalFileName);

  const reason = String(rawJson.reason || 'Classified via Gemini structured JSON').trim().slice(0, 240);

  return {
    isIcseClass10,
    subject,
    section,
    cleanTitle,
    year,
    confidence,
    tier: 'gemini',
    reason
  };
}

export function buildGeminiModelFallbackList(preferredModel = '', envModel = process.env.GEMINI_MODEL) {
  const candidates = [preferredModel, envModel, ...GEMINI_FALLBACK_MODELS];
  const seen = new Set();
  const out = [];
  for (const m of candidates) {
    const clean = String(m || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Tier 2: Gemini REST API structured JSON classifier fallback with automatic 404 model fallback
 * and run-level caching of the first working model.
 */
export async function classifyWithGemini({
  fileName = '',
  parentTrail = '',
  caption = '',
  extractedText = '',
  geminiApiKey = '',
  geminiModel = DEFAULT_GEMINI_MODEL,
  geminiState = null,
  retryBaseDelayMs = 2000,
  fetchImpl = globalThis.fetch
}) {
  if (!geminiApiKey || typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'GEMINI_API_KEY missing' };
  }

  const prompt = [
    'You are an archival classifier for ICSE Class 10 (CISCE India, 2026-27 academic session) study PDFs.',
    'Classify the PDF below into strict JSON with this exact schema:',
    '{',
    '  "isIcseClass10": boolean,',
    `  "subject": one of ${JSON.stringify(CANONICAL_SUBJECTS)},`,
    `  "section": one of ${JSON.stringify(CANONICAL_SECTIONS)},`,
    '  "cleanTitle": "Concise, student-friendly title without .pdf, watermarks, @handles, or scanner codes",',
    `  "year": one of ${JSON.stringify(ALLOWED_YEARS)},`,
    '  "confidence": number between 0.0 and 1.0,',
    '  "reason": "Short 1-sentence justification"',
    '}',
    '',
    'Rules:',
    '- Set isIcseClass10=false if the material is clearly for CBSE, NCERT, JEE/NEET, Class 9-only, or Class 11/12 ISC.',
    '- Prelim / Pre-Board / Rehearsal / Term / Half-Yearly / Mid-Term / Unit Test / Terminal papers dated Dec 2026, Jan 2027, 2026-27, or ICSE 2027 use year="2026-27" and section="2026-27 Prelims".',
    '- Older (2025-26 or earlier) school prelim/preparatory/term/exam papers use section="Prelims & School Papers".',
    '- Solved ICSE board papers / previous year papers (e.g., 2014-2024) use section="Previous Year Papers" and year="earlier".',
    '- Undated chapter notes or formula sheets use year="timeless".',
    '- Keep cleanTitle crisp (e.g., "Bombay Scottish Physics Prelim Paper 2026-27" or "Calorimetry Formula Sheet").',
    '',
    `Original Filename: ${fileName}`,
    `Parent Folder Trail: ${parentTrail || '(none)'}`,
    `Caption: ${caption || '(none)'}`,
    `Extracted Page 1-2 Text:\n${extractedText ? extractedText.slice(0, 2800) : '(0 chars - scanned image PDF)'}`
  ].join('\n');

  // Strictly omit unsupported legacy sampling fields (temperature, topP, topK, candidateCount)
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json'
    }
  };

  const baseModels = buildGeminiModelFallbackList(geminiModel);
  const modelsToTry = (geminiState && geminiState.cachedModel)
    ? [geminiState.cachedModel, ...baseModels.filter((m) => m !== geminiState.cachedModel)]
    : baseModels;

  let lastFailure = { ok: false, reason: 'Gemini classification failed' };

  for (const modelName of modelsToTry) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': geminiApiKey
          },
          body: JSON.stringify(body)
        });

        if (res.status === 429) {
          let errSnippet = '';
          try { errSnippet = redactSecrets((await res.text()).replace(/\s+/g, ' ').trim().slice(0, 200)); } catch {}
          if (attempt === 1) {
            await sleep(retryBaseDelayMs);
            continue;
          }
          console.warn(`[ingest] Gemini (${modelName}) HTTP 429${errSnippet ? `: ${errSnippet}` : ''}`);
          return { ok: false, status: 429, model: modelName, reason: `Gemini API rate-limited (429)${errSnippet ? ` — ${errSnippet}` : ''}` };
        }

        if (res.status === 404) {
          let errSnippet = '';
          try { errSnippet = redactSecrets((await res.text()).replace(/\s+/g, ' ').trim().slice(0, 220)); } catch {}
          console.warn(`[ingest] Gemini model "${modelName}" returned HTTP 404${errSnippet ? `: ${errSnippet}` : ''}; trying next fallback model...`);
          if (geminiState && geminiState.cachedModel === modelName) {
            geminiState.cachedModel = null;
          }
          lastFailure = {
            ok: false,
            status: 404,
            model: modelName,
            reason: `Gemini model ${modelName} HTTP 404${errSnippet ? ` — ${errSnippet}` : ''}`
          };
          break; // advance to next model in fallback list
        }

        if (!res.ok) {
          let errSnippet = '';
          try { errSnippet = redactSecrets((await res.text()).replace(/\s+/g, ' ').trim().slice(0, 240)); } catch {}
          console.warn(`[ingest] Gemini (${modelName}) HTTP ${res.status}${errSnippet ? `: ${errSnippet}` : ''}`);
          return {
            ok: false,
            status: res.status,
            model: modelName,
            reason: `Gemini API HTTP ${res.status}${errSnippet ? ` — ${errSnippet}` : ''}`
          };
        }

        const payload = await res.json();
        const textPart =
          payload &&
          Array.isArray(payload.candidates) &&
          payload.candidates[0] &&
          payload.candidates[0].content &&
          Array.isArray(payload.candidates[0].content.parts) &&
          payload.candidates[0].content.parts[0] &&
          payload.candidates[0].content.parts[0].text;

        if (!textPart) {
          return { ok: false, model: modelName, reason: 'Empty Gemini response candidate' };
        }

        const cleanedJsonText = String(textPart)
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        const parsed = JSON.parse(cleanedJsonText);
        if (geminiState) {
          geminiState.cachedModel = modelName;
        }
        return { ok: true, data: parsed, model: modelName };
      } catch (err) {
        const msg = redactSecrets(err.message);
        console.warn(`[ingest] Gemini (${modelName}) request error: ${msg}`);
        return { ok: false, model: modelName, reason: msg };
      }
    }
  }

  return lastFailure;
}

/**
 * Hybrid Classifier: Tier 1 deterministic rules first; falls back to Tier 2 Gemini
 * for ambiguous/opaque filenames or confidence < 0.85. Never crashes if Gemini is unavailable.
 */
export async function classifyDocumentHybrid(docInput, options = {}) {
  const tier1 = classifyDocumentTier1(docInput);
  const skipAi = Boolean(options.noAi);

  if (!tier1.isIcseClass10) {
    return tier1;
  }
  if (tier1.confidence >= TIER1_HIGH_CONFIDENCE && !tier1.opaqueFilename) {
    return tier1;
  }
  if (skipAi || !options.geminiApiKey) {
    return tier1;
  }

  const aiRes = await classifyWithGemini({
    ...docInput,
    geminiApiKey: options.geminiApiKey,
    geminiModel: options.geminiModel || DEFAULT_GEMINI_MODEL,
    geminiState: options.geminiState || null,
    retryBaseDelayMs: options.retryBaseDelayMs !== undefined ? options.retryBaseDelayMs : 2000,
    fetchImpl: options.fetchImpl || globalThis.fetch
  });

  if (!aiRes.ok) {
    return {
      ...tier1,
      reason: `${tier1.reason} [Gemini fallback unavailable: ${aiRes.reason}]`
    };
  }

  const normalized = normalizeGeminiClassification(aiRes.data, tier1, docInput.fileName);
  if (normalized && aiRes.model) {
    normalized.geminiModel = aiRes.model;
  }
  return normalized || tier1;
}

// ============================================================================
// 7. INPUT SOURCES: LOCAL, GOOGLE DRIVE API v3, & TELEGRAM INTAKE
// ============================================================================

export function scanLocalPdfs(inputPath) {
  const fsTarget = toFsPath(inputPath);
  if (!fs.existsSync(fsTarget)) {
    throw new Error(`Local path does not exist: ${inputPath}`);
  }
  const stat = fs.statSync(fsTarget);
  if (stat.isFile()) {
    if (!/\.pdf$/i.test(inputPath)) {
      return { pdfs: [], skippedNonPdf: 1 };
    }
    const cleanAbs = stripWinExtendedPrefix(path.resolve(inputPath));
    return {
      pdfs: [{
        filePath: cleanAbs,
        originalName: path.basename(cleanAbs),
        parentTrail: path.basename(path.dirname(cleanAbs)),
        fileSize: stat.size,
        source: { type: 'local', filePath: cleanAbs }
      }],
      skippedNonPdf: 0
    };
  }

  const rootAbs = stripWinExtendedPrefix(path.resolve(inputPath));
  const pdfs = [];
  let skippedNonPdf = 0;

  function walk(currentCleanDir) {
    const entries = fs.readdirSync(toFsPath(currentCleanDir), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const childClean = path.join(currentCleanDir, ent.name);
      if (ent.isDirectory()) {
        walk(childClean);
      } else if (ent.isFile()) {
        if (/\.pdf$/i.test(ent.name)) {
          const st = fs.statSync(toFsPath(childClean));
          const relDir = path.relative(rootAbs, currentCleanDir).replace(/\\/g, ' / ');
          const rootLabel = path.basename(rootAbs).trim();
          const parentTrail = relDir ? `${rootLabel} / ${relDir}` : rootLabel;
          pdfs.push({
            filePath: childClean,
            originalName: ent.name,
            parentTrail,
            fileSize: st.size,
            source: { type: 'local', filePath: childClean }
          });
        } else {
          skippedNonPdf++;
        }
      }
    }
  }

  walk(rootAbs);
  return { pdfs, skippedNonPdf };
}

/**
 * Parses Google Drive folder/file URLs or raw IDs:
 *  - https://drive.google.com/drive/folders/<id>
 *  - https://drive.google.com/drive/u/0/folders/<id>
 *  - https://drive.google.com/drive/u/0/mobile/folders/<parentId>/<subfolderId>
 *  - https://drive.google.com/file/d/<id>/view
 *  - https://drive.google.com/open?id=<id>
 *  - https://drive.google.com/uc?id=<id>&export=download
 *  - Raw Drive ID
 */
export function parseDriveIdFromInput(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return null;

  if (/^[A-Za-z0-9_-]{15,80}$/.test(s)) {
    return { id: s, hint: 'unknown' };
  }

  try {
    const parsed = new URL(s);
    const foldersMatch = parsed.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,}(?:\/[A-Za-z0-9_-]{10,})*)/);
    if (foldersMatch) {
      const folderSegments = foldersMatch[1].split('/').filter(Boolean);
      const targetFolderId = folderSegments[folderSegments.length - 1];
      if (targetFolderId && /^[A-Za-z0-9_-]{10,}$/.test(targetFolderId)) {
        return { id: targetFolderId, hint: 'folder' };
      }
    }

    const fileMatch = parsed.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
    if (fileMatch) return { id: fileMatch[1], hint: 'file' };

    const docMatch = parsed.pathname.match(/\/(?:document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]{10,})/);
    if (docMatch) return { id: docMatch[1], hint: 'non_pdf_doc' };

    const qId = parsed.searchParams.get('id');
    if (qId && /^[A-Za-z0-9_-]{10,}$/.test(qId)) {
      return { id: qId, hint: 'unknown' };
    }
  } catch {
    // Fallback regex extraction if pasted without clean URL wrapper
    const fallbackFolders = s.match(/\/folders\/([A-Za-z0-9_-]{10,}(?:\/[A-Za-z0-9_-]{10,})*)/);
    if (fallbackFolders) {
      const folderSegments = fallbackFolders[1].split('/').filter(Boolean);
      const targetFolderId = folderSegments[folderSegments.length - 1];
      if (targetFolderId && /^[A-Za-z0-9_-]{10,}$/.test(targetFolderId)) {
        return { id: targetFolderId, hint: 'folder' };
      }
    }
    const m = s.match(/(?:\/file\/d\/|[?&]id=)([A-Za-z0-9_-]{15,})/);
    if (m) return { id: m[1], hint: 'unknown' };
  }
  return null;
}

export function extractDriveUrlsFromText(text, entities = []) {
  const found = new Set();
  const raw = String(text || '');
  const urlRx = /https?:\/\/drive\.google\.com\/[^\s<>"')]+/gi;
  let match;
  while ((match = urlRx.exec(raw)) !== null) {
    found.add(match[0].replace(/[.,;!?]+$/, ''));
  }
  if (Array.isArray(entities)) {
    for (const ent of entities) {
      if (ent && typeof ent.url === 'string' && /drive\.google\.com/i.test(ent.url)) {
        found.add(ent.url.trim());
      }
    }
  }
  return Array.from(found);
}

const DRIVE_RETRYABLE_REASONS = new Set([
  'userRateLimitExceeded',
  'rateLimitExceeded',
  'backendError',
  'internalError'
]);

const DRIVE_FILE_FIELDS =
  'id,name,mimeType,size,md5Checksum,shortcutDetails,copyRequiresWriterPermission,capabilities(canDownload),webContentLink';

function parseGoogleDriveErrorFromText(httpStatus, rawBody = '', contentType = '') {
  let googleReason = '';
  let googleMessage = '';
  let isJsonError = false;

  try {
    if (rawBody) {
      const parsed = JSON.parse(rawBody);
      if (parsed && parsed.error) {
        isJsonError = true;
        const firstErr = Array.isArray(parsed.error.errors) ? parsed.error.errors[0] : null;
        googleReason = String((firstErr && firstErr.reason) || parsed.error.status || '').trim();
        googleMessage = String(parsed.error.message || (firstErr && firstErr.message) || '').trim();
      }
    }
  } catch {
    // Non-JSON error body (e.g., Google's 403 HTML "Sorry..." page)
  }

  const ctLower = String(contentType || '').toLowerCase();
  const bodySnippet = String(rawBody || '').slice(0, 1024).toLowerCase();
  const isHtmlBlock =
    !isJsonError &&
    (ctLower.includes('text/html') ||
      bodySnippet.includes('<!doctype html') ||
      bodySnippet.includes('<html') ||
      bodySnippet.includes("we're sorry") ||
      bodySnippet.includes('sorry...'));

  if (isHtmlBlock && !googleReason) {
    googleReason = 'htmlBlocked';
    googleMessage = 'Google returned an HTML error/warning page instead of PDF data';
  }

  const parts = [`HTTP ${httpStatus}`];
  if (googleReason) parts.push(`[${googleReason}]`);
  if (googleMessage) parts.push(googleMessage);

  return {
    httpStatus,
    googleReason,
    googleMessage,
    isJsonError,
    isHtmlBlock,
    summary: redactSecrets(parts.join(' '))
  };
}

export async function parseGoogleDriveErrorResponse(res) {
  const httpStatus = Number(res && res.status) || 0;
  const contentType = (res && res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
  let rawBody = '';
  try {
    rawBody = await res.text();
  } catch {}
  return parseGoogleDriveErrorFromText(httpStatus, rawBody, contentType);
}

function isRetryableDriveError(httpStatus, googleReason) {
  if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) return true;
  if (googleReason && DRIVE_RETRYABLE_REASONS.has(googleReason)) return true;
  return false;
}

function createDriveHttpError(prefix, errInfo) {
  const err = new Error(`${prefix}: ${errInfo.summary}`);
  err.httpStatus = errInfo.httpStatus;
  err.googleReason = errInfo.googleReason;
  err.googleMessage = errInfo.googleMessage;
  err.isJsonError = Boolean(errInfo.isJsonError);
  err.isHtmlBlock = Boolean(errInfo.isHtmlBlock);
  err.summary = errInfo.summary;
  return err;
}

async function driveApiGetJson(url, fetchImpl = globalThis.fetch, { maxRetries = 2, retryBaseDelayMs = 1000 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetchImpl(url);
    if (res.ok) {
      return res.json();
    }
    const errInfo = await parseGoogleDriveErrorResponse(res);
    if (attempt < maxRetries && isRetryableDriveError(errInfo.httpStatus, errInfo.googleReason)) {
      await sleep(retryBaseDelayMs * Math.pow(2, attempt));
      continue;
    }
    throw createDriveHttpError('Google Drive API error', errInfo);
  }
  throw new Error('Google Drive API request exhausted retries');
}

function decodeBasicHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/**
 * Parses Google Drive's large-file virus-scan HTML warning page (<form id="download-form">)
 * and constructs the follow-up download URL from action + hidden inputs (id, export, confirm, uuid, at).
 */
export function extractGoogleVirusScanFormUrl(html, baseUrl = 'https://drive.usercontent.google.com/download') {
  const raw = String(html || '');
  const formMatch = raw.match(/<form\b([^>]*\bid=["']download-form["'][^>]*)>([\s\S]*?)<\/form>/i);
  if (!formMatch) return null;

  const formOpenAttrs = formMatch[1];
  const formBody = formMatch[2];

  const actionMatch = formOpenAttrs.match(/\baction=["']([^"']+)["']/i);
  const rawAction = actionMatch ? decodeBasicHtmlEntities(actionMatch[1].trim()) : baseUrl;

  let targetUrl;
  try {
    targetUrl = new URL(rawAction, baseUrl);
    if (targetUrl.protocol !== 'https:') return null;
    const host = targetUrl.hostname.toLowerCase();
    if (!host.endsWith('.google.com') && !host.endsWith('.googleusercontent.com')) {
      return null;
    }
  } catch {
    return null;
  }

  const allowedFields = new Set(['id', 'export', 'confirm', 'uuid', 'at']);
  const inputRx = /<input\b([^>]+)>/gi;
  let inpMatch;
  while ((inpMatch = inputRx.exec(formBody)) !== null) {
    const attrs = inpMatch[1];
    const nameMatch = attrs.match(/\bname=["']([^"']+)["']/i);
    const valMatch = attrs.match(/\bvalue=["']([^"']*)["']/i);
    if (!nameMatch || !valMatch) continue;
    const fieldName = nameMatch[1].trim();
    if (allowedFields.has(fieldName.toLowerCase())) {
      targetUrl.searchParams.set(fieldName, decodeBasicHtmlEntities(valMatch[1]));
    }
  }

  return targetUrl.toString();
}

function isValidGoogleContentLink(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host.endsWith('.google.com') || host.endsWith('.googleusercontent.com');
  } catch {
    return false;
  }
}

/**
 * Validates that a fetch Response contains real PDF bytes (%PDF- within first 1024 bytes, non-HTML)
 * BEFORE writing anything to destPath so HTML error/warning pages never corrupt .pdf temp files.
 */
async function streamValidatedPdfToDisk(res, destPath) {
  const contentType = ((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '').toLowerCase();
  if (contentType.includes('text/html')) {
    let htmlText = '';
    try { htmlText = await res.text(); } catch {}
    return { ok: false, isHtml: true, htmlText, reason: 'htmlResponseNotPdf' };
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const arrBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    const headStr = buf.subarray(0, Math.min(1024, buf.length)).toString('latin1');
    if (!headStr.includes('%PDF-')) {
      const looksHtml = /<!doctype\s+html|<html\b|download-form/i.test(headStr);
      return {
        ok: false,
        isHtml: looksHtml,
        htmlText: looksHtml ? buf.toString('utf8') : '',
        reason: looksHtml ? 'htmlResponseNotPdf' : 'notPdfHeader'
      };
    }
    fs.writeFileSync(destPath, buf);
    return { ok: true, destPath };
  }

  const reader = res.body.getReader();
  const prefixChunks = [];
  let prefixLen = 0;
  let streamDone = false;

  try {
    while (prefixLen < 1024) {
      const { value, done } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      if (value && value.byteLength > 0) {
        const bufChunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        prefixChunks.push(bufChunk);
        prefixLen += bufChunk.length;
      }
    }

    const prefixBuf = Buffer.concat(prefixChunks);
    const headSlice = prefixBuf.subarray(0, Math.min(1024, prefixBuf.length)).toString('latin1');
    if (!headSlice.includes('%PDF-')) {
      const looksHtml = /<!doctype\s+html|<html\b|download-form/i.test(headSlice);
      let htmlText = '';
      if (looksHtml) {
        const allChunks = [prefixBuf];
        let totalRead = prefixBuf.length;
        while (!streamDone && totalRead < 256 * 1024) {
          const { value, done } = await reader.read();
          if (done) { streamDone = true; break; }
          if (value && value.byteLength > 0) {
            const c = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            allChunks.push(c);
            totalRead += c.length;
          }
        }
        htmlText = Buffer.concat(allChunks).toString('utf8');
      }
      try { await reader.cancel(); } catch {}
      return {
        ok: false,
        isHtml: looksHtml,
        htmlText,
        reason: looksHtml ? 'htmlResponseNotPdf' : 'notPdfHeader'
      };
    }

    // Verified %PDF- magic header -> stream prefix + remaining chunks cleanly to disk
    const outStream = fs.createWriteStream(destPath);
    const streamFinished = new Promise((resolve, reject) => {
      outStream.on('finish', resolve);
      outStream.on('error', reject);
    });

    if (prefixBuf.length > 0) {
      if (!outStream.write(prefixBuf)) {
        await new Promise((resolve) => outStream.once('drain', resolve));
      }
    }

    while (!streamDone) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (!outStream.write(chunk)) {
          await new Promise((resolve) => outStream.once('drain', resolve));
        }
      }
    }
    outStream.end();
    await streamFinished;
    return { ok: true, destPath };
  } catch (err) {
    try { await reader.cancel(); } catch {}
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw err;
  }
}

export async function downloadDrivePdfFile(
  fileId,
  fileName,
  apiKey,
  tmpDir,
  fetchImpl = globalThis.fetch,
  {
    maxRetries = 2,
    retryBaseDelayMs = 1000,
    webContentLink = '',
    downloadState = null
  } = {}
) {
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(fileId)) {
    throw new Error(`Invalid Google Drive fileId: ${fileId}`);
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  const safeBase = String(fileName || 'drive_document.pdf')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 90);
  const destName = `${fileId.slice(0, 12)}_${safeBase.endsWith('.pdf') ? safeBase : safeBase + '.pdf'}`;
  const destPath = path.join(tmpDir, destName);

  const candidates = [];
  if (!downloadState || !downloadState.altMediaHtmlBlocked) {
    candidates.push({
      kind: 'alt_media',
      url:
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}` +
        `?alt=media&supportsAllDrives=true&includeItemsFromAllDrives=true&key=${encodeURIComponent(apiKey)}`
    });
  }
  candidates.push({
    kind: 'usercontent',
    url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`
  });
  if (isValidGoogleContentLink(webContentLink)) {
    candidates.push({
      kind: 'web_content_link',
      url: webContentLink.trim()
    });
  }

  let lastErr = null;
  let sawHtmlOnly = false;

  for (const cand of candidates) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetchImpl(cand.url);
      if (!res.ok) {
        const errInfo = await parseGoogleDriveErrorResponse(res);

        // Retry transient 429 / 5xx / rate-limit errors with exponential backoff
        if (attempt < maxRetries && isRetryableDriveError(errInfo.httpStatus, errInfo.googleReason)) {
          await sleep(retryBaseDelayMs * Math.pow(2, attempt));
          continue;
        }

        // Candidate 1 (alt=media) returned Google's 403 HTML "Sorry..." block -> fall back & remember for this run
        if (cand.kind === 'alt_media' && errInfo.isHtmlBlock) {
          sawHtmlOnly = true;
          if (downloadState && !downloadState.altMediaHtmlBlocked) {
            downloadState.altMediaHtmlBlocked = true;
            console.warn(
              '[ingest] Notice: Google Drive alt=media returned an HTML block; switching to drive.usercontent.google.com fallback for this run.'
            );
          }
          lastErr = createDriveHttpError(`Failed to download Drive file "${fileName || fileId}"`, errInfo);
          break; // try next candidate
        }

        // Definitive Drive API JSON errors on alt=media (e.g. cannotDownloadFile, downloadQuotaExceeded, notFound)
        if (cand.kind === 'alt_media' && errInfo.isJsonError && (errInfo.httpStatus === 403 || errInfo.httpStatus === 404)) {
          throw createDriveHttpError(`Failed to download Drive file "${fileName || fileId}"`, errInfo);
        }

        if (errInfo.isHtmlBlock) sawHtmlOnly = true;
        lastErr = createDriveHttpError(`Failed to download Drive file "${fileName || fileId}"`, errInfo);
        break; // try next candidate
      }

      // HTTP 2xx: validate bytes are genuinely a PDF (%PDF- in first 1024 bytes, non-HTML)
      try {
        const validated = await streamValidatedPdfToDisk(res, destPath);
        if (validated.ok) {
          return destPath;
        }

        // Candidate 2 / 3 returned Google Drive large-file virus-scan confirmation form -> 1 follow-up GET
        if (validated.isHtml && cand.kind !== 'alt_media' && validated.htmlText) {
          const confirmUrl = extractGoogleVirusScanFormUrl(validated.htmlText, cand.url);
          if (confirmUrl) {
            const followRes = await fetchImpl(confirmUrl);
            if (followRes.ok) {
              const followValidated = await streamValidatedPdfToDisk(followRes, destPath);
              if (followValidated.ok) {
                return destPath;
              }
            }
          }
        }

        if (cand.kind === 'alt_media' && validated.isHtml && downloadState && !downloadState.altMediaHtmlBlocked) {
          downloadState.altMediaHtmlBlocked = true;
          console.warn(
            '[ingest] Notice: Google Drive alt=media returned HTML instead of PDF; switching to drive.usercontent.google.com fallback for this run.'
          );
        }
        sawHtmlOnly = true;
        lastErr = createDriveHttpError(`Failed to download Drive file "${fileName || fileId}"`, {
          httpStatus: res.status,
          googleReason: validated.reason || 'htmlResponseNotPdf',
          googleMessage: 'Response was HTML/non-PDF rather than a valid PDF binary',
          isJsonError: false,
          isHtmlBlock: true,
          summary: `HTTP ${res.status} [${validated.reason || 'htmlResponseNotPdf'}] Response was not a valid PDF`
        });
        break; // try next candidate
      } catch (streamErr) {
        try { fs.rmSync(destPath, { force: true }); } catch {}
        if (attempt < maxRetries) {
          await sleep(retryBaseDelayMs * Math.pow(2, attempt));
          continue;
        }
        lastErr = streamErr;
        break;
      }
    }
  }

  if (lastErr) {
    if (sawHtmlOnly) lastErr.isHtmlBlock = true;
    throw lastErr;
  }
  throw new Error(`Failed to download Drive file "${fileName || fileId}" after trying all download candidates`);
}

function isDrivePdfLocked(meta) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.copyRequiresWriterPermission === true) return true;
  if (meta.capabilities && meta.capabilities.canDownload === false) return true;
  return false;
}

/**
 * Recursively crawls a Google Drive folder or single file using Drive API v3,
 * handling pagination (nextPageToken), shortcuts (application/vnd.google-apps.shortcut),
 * view-only/locked PDFs, resilient alt=media -> usercontent -> webContentLink fallbacks,
 * and graceful per-file error recovery.
 */
export async function crawlGoogleDriveTarget(targetInput, {
  driveApiKey,
  tmpDir = DEFAULT_TMP_DIR,
  limit = Infinity,
  fetchImpl = globalThis.fetch,
  retryBaseDelayMs = 1000,
  downloadPaceMs = DRIVE_DOWNLOAD_PACE_MS,
  downloadState = { altMediaHtmlBlocked: false }
}) {
  if (!driveApiKey) {
    throw new Error('GOOGLE_DRIVE_API_KEY is required in .env for --drive crawling.');
  }
  const parsed = parseDriveIdFromInput(targetInput);
  if (!parsed || !/^[A-Za-z0-9_-]{10,100}$/.test(parsed.id)) {
    throw new Error(`Could not parse a valid Google Drive folder/file ID from: ${targetInput}`);
  }

  const visitedIds = new Set();
  const discoveredEntries = [];
  const skippedFiles = [];
  let skippedNonPdf = 0;

  async function fetchMeta(id) {
    const url =
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}` +
      `?fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}` +
      `&supportsAllDrives=true&includeItemsFromAllDrives=true` +
      `&key=${encodeURIComponent(driveApiKey)}`;
    return driveApiGetJson(url, fetchImpl, { maxRetries: 2, retryBaseDelayMs });
  }

  async function processNode(meta, parentTrail) {
    if (!meta || !meta.id || (discoveredEntries.length + skippedFiles.length) >= limit) return;

    if (meta.mimeType === 'application/vnd.google-apps.shortcut') {
      const targetId = meta.shortcutDetails && meta.shortcutDetails.targetId;
      if (!targetId || !/^[A-Za-z0-9_-]{10,100}$/.test(targetId) || visitedIds.has(targetId)) {
        return;
      }
      try {
        const resolvedMeta = await fetchMeta(targetId);
        // Preserve shortcut's name if resolved target is a folder
        if (resolvedMeta.mimeType === 'application/vnd.google-apps.folder' && meta.name) {
          resolvedMeta.name = meta.name;
        }
        await processNode(resolvedMeta, parentTrail);
      } catch (err) {
        const skipStatus = err && err.httpStatus === 403 && !err.isHtmlBlock ? 'SKIPPED_403' : 'SKIPPED_ERROR';
        const reasonDetail = (err && (err.summary || err.message)) || 'Shortcut target inaccessible';
        console.warn(`[ingest] Warning: skipping Drive shortcut "${meta.name || targetId}" (${skipStatus} — ${redactSecrets(reasonDetail)})`);
        skippedFiles.push({
          filePath: null,
          originalName: meta.name || `${targetId}.pdf`,
          parentTrail: parentTrail || 'Google Drive',
          fileSize: Number(meta.size) || 0,
          skipStatus,
          skipReason: err && err.googleReason ? `${err.httpStatus || ''} ${err.googleReason}`.trim() : redactSecrets(reasonDetail),
          googleReason: (err && err.googleReason) || '',
          googleMessage: (err && err.googleMessage) || '',
          httpStatus: (err && err.httpStatus) || 0,
          source: { type: 'drive', driveFileId: targetId, originalName: meta.name || `${targetId}.pdf` }
        });
      }
      return;
    }

    if (visitedIds.has(meta.id)) return;
    visitedIds.add(meta.id);

    if (meta.mimeType === 'application/vnd.google-apps.folder') {
      const nextTrail = parentTrail ? `${parentTrail} / ${meta.name}` : (meta.name || 'Drive Folder');
      let pageToken = '';
      do {
        const q = `'${meta.id}' in parents and trashed = false`;
        const fields = `nextPageToken,files(${DRIVE_FILE_FIELDS})`;
        let listUrl =
          `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
          `&pageSize=1000&fields=${encodeURIComponent(fields)}` +
          `&supportsAllDrives=true&includeItemsFromAllDrives=true` +
          `&key=${encodeURIComponent(driveApiKey)}`;
        if (pageToken) {
          listUrl += `&pageToken=${encodeURIComponent(pageToken)}`;
        }
        const page = await driveApiGetJson(listUrl, fetchImpl, { maxRetries: 2, retryBaseDelayMs });
        const files = Array.isArray(page.files) ? page.files : [];
        files.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

        for (const child of files) {
          if ((discoveredEntries.length + skippedFiles.length) >= limit) break;
          await processNode(child, nextTrail);
        }
        pageToken = page.nextPageToken || '';
      } while (pageToken && (discoveredEntries.length + skippedFiles.length) < limit);
      return;
    }

    if (meta.mimeType === 'application/pdf') {
      const name = meta.name || `${meta.id}.pdf`;
      const size = Number(meta.size) || 0;
      const trail = parentTrail || 'Google Drive';

      if (isDrivePdfLocked(meta)) {
        const lockReason = meta.copyRequiresWriterPermission === true
          ? 'copyRequiresWriterPermission'
          : 'capabilities.canDownload=false';
        console.warn(`[ingest] Warning: skipping locked/view-only Drive PDF "${name}" (SKIPPED_LOCKED — ${lockReason})`);
        skippedFiles.push({
          filePath: null,
          originalName: name,
          parentTrail: trail,
          fileSize: size,
          skipStatus: 'SKIPPED_LOCKED',
          skipReason: `locked: ${lockReason}`,
          googleReason: lockReason,
          googleMessage: 'Download disabled by owner (view-only)',
          httpStatus: 403,
          source: { type: 'drive', driveFileId: meta.id, originalName: name }
        });
        return;
      }

      discoveredEntries.push({
        id: meta.id,
        name,
        size,
        parentTrail: trail,
        webContentLink: meta.webContentLink || ''
      });
    } else {
      skippedNonPdf++;
    }
  }

  const rootMeta = await fetchMeta(parsed.id);
  await processNode(rootMeta, '');

  const pdfs = [];
  for (let dlIdx = 0; dlIdx < discoveredEntries.length; dlIdx++) {
    const item = discoveredEntries[dlIdx];
    if (dlIdx > 0 && downloadPaceMs > 0) {
      await sleep(downloadPaceMs);
    }
    try {
      const localTmpPath = await downloadDrivePdfFile(
        item.id,
        item.name,
        driveApiKey,
        tmpDir,
        fetchImpl,
        {
          maxRetries: 2,
          retryBaseDelayMs,
          webContentLink: item.webContentLink,
          downloadState
        }
      );
      if (!isPdfMagicHeader(localTmpPath)) {
        try { fs.rmSync(localTmpPath, { force: true }); } catch {}
        skippedNonPdf++;
        continue;
      }
      const st = fs.statSync(localTmpPath);
      pdfs.push({
        filePath: localTmpPath,
        originalName: item.name,
        parentTrail: item.parentTrail,
        fileSize: st.size,
        source: {
          type: 'drive',
          driveFileId: item.id,
          originalName: item.name
        }
      });
    } catch (err) {
      const httpStatus = Number(err && err.httpStatus) || 0;
      const googleReason = String((err && err.googleReason) || '').trim();
      const googleMessage = String((err && err.googleMessage) || '').trim();
      const skipStatus = (httpStatus === 403 && !err.isHtmlBlock) ? 'SKIPPED_403' : 'SKIPPED_ERROR';
      const detail = (err && (err.summary || err.message)) || 'Download failed';
      console.warn(`[ingest] Warning: skipping Drive PDF "${item.name}" (${skipStatus} — ${redactSecrets(detail)})`);
      skippedFiles.push({
        filePath: null,
        originalName: item.name,
        parentTrail: item.parentTrail,
        fileSize: item.size,
        skipStatus,
        skipReason: googleReason
          ? `HTTP ${httpStatus || '?'} ${googleReason}`
          : redactSecrets(googleMessage || detail).slice(0, 36),
        googleReason,
        googleMessage,
        httpStatus,
        source: {
          type: 'drive',
          driveFileId: item.id,
          originalName: item.name
        }
      });
    }
  }

  return { pdfs, skippedFiles, skippedNonPdf };
}

/**
 * Utility mode (--find-intake): lists recent chats/channels seen by the bot via getUpdates
 * without advancing/consuming update offsets.
 */
export async function findTelegramIntakeChats(botToken, fetchImpl = globalThis.fetch) {
  if (!botToken) {
    throw new Error('BOT_TOKEN (or TELEGRAM_BOT_TOKEN) is required in .env for --find-intake.');
  }
  const url = `https://api.telegram.org/bot${botToken}/getUpdates?limit=100`;
  const res = await fetchImpl(url);
  const data = await res.json();
  if (!data || !data.ok) {
    throw new Error(`Telegram getUpdates failed: ${redactSecrets((data && data.description) || `HTTP ${res.status}`)}`);
  }

  const updates = Array.isArray(data.result) ? data.result : [];
  const chats = new Map();

  for (const upd of updates) {
    const msg =
      upd.message ||
      upd.channel_post ||
      upd.edited_message ||
      upd.edited_channel_post ||
      (upd.my_chat_member && upd.my_chat_member.chat ? { chat: upd.my_chat_member.chat, text: '[membership update]' } : null);
    if (!msg || !msg.chat) continue;
    const chat = msg.chat;
    const title =
      chat.title ||
      (chat.username ? `@${chat.username}` : '') ||
      [chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
      'Untitled Chat';
    const sample = String(
      msg.text ||
      msg.caption ||
      (msg.document && `[PDF: ${msg.document.file_name || msg.document.mime_type}]`) ||
      '[media/event]'
    ).replace(/\s+/g, ' ').slice(0, 60);

    chats.set(String(chat.id), {
      chatId: chat.id,
      type: chat.type || 'unknown',
      title,
      lastSample: sample
    });
  }

  return { updateCount: updates.length, chats: Array.from(chats.values()) };
}

export async function downloadTelegramDocumentToTmp(botToken, telegramFileId, fileName, tmpDir, fetchImpl = globalThis.fetch) {
  const metaUrl = `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(telegramFileId)}`;
  const metaRes = await fetchImpl(metaUrl);
  const metaJson = await metaRes.json();
  if (!metaJson || !metaJson.ok || !metaJson.result || !metaJson.result.file_path) {
    const desc = String((metaJson && metaJson.description) || `HTTP ${metaRes.status}`);
    const err = new Error(`Telegram getFile failed: ${redactSecrets(desc)}`);
    if (desc.toLowerCase().includes('file is too big')) {
      err.code = 'TELEGRAM_GETFILE_TOO_BIG';
    }
    throw err;
  }

  fs.mkdirSync(tmpDir, { recursive: true });
  const safeBase = String(fileName || 'intake_document.pdf')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 90);
  const destPath = path.join(
    tmpDir,
    `tg_${crypto.createHash('sha1').update(telegramFileId).digest('hex').slice(0, 10)}_${safeBase.endsWith('.pdf') ? safeBase : safeBase + '.pdf'}`
  );

  const fileUrl = `https://api.telegram.org/file/bot${botToken}/${metaJson.result.file_path}`;
  const dlRes = await fetchImpl(fileUrl);
  if (!dlRes.ok || !dlRes.body) {
    throw new Error(`Telegram file download failed (HTTP ${dlRes.status})`);
  }
  await pipeline(Readable.fromWeb(dlRes.body), fs.createWriteStream(destPath));
  return destPath;
}

/**
 * Polls Telegram getUpdates strictly filtered to Number(INTAKE_CHAT_ID).
 * Ignores all messages from any other chat/user.
 */
export async function pollTelegramIntake({
  botToken,
  intakeChatId,
  driveApiKey = '',
  lastUpdateId = 0,
  isApply = false,
  tmpDir = DEFAULT_TMP_DIR,
  limit = Infinity,
  fetchImpl = globalThis.fetch
}) {
  if (!botToken) {
    throw new Error('BOT_TOKEN (or TELEGRAM_BOT_TOKEN) is required in .env for --intake.');
  }
  const allowedChatId = Number(intakeChatId);
  if (!intakeChatId || !Number.isSafeInteger(allowedChatId) || allowedChatId === 0) {
    throw new Error('Valid numeric INTAKE_CHAT_ID is required in .env for --intake (run --find-intake to discover it).');
  }

  let nextOffset = lastUpdateId > 0 ? lastUpdateId + 1 : 0;
  let maxSeenUpdateId = lastUpdateId;
  let ignoredOtherChats = 0;
  let skippedNonPdf = 0;
  const pdfs = [];
  const driveLinks = new Set();

  // In --dry-run, only fetch a single batch without advancing offset on Telegram's server
  // so none of the pending updates get consumed/confirmed prematurely.
  const maxPages = isApply ? 20 : 1;

  for (let pageIdx = 0; pageIdx < maxPages && pdfs.length < limit; pageIdx++) {
    const allowedUpdatesParam = encodeURIComponent(JSON.stringify(['message', 'channel_post']));
    const offsetParam = nextOffset > 0 ? `&offset=${nextOffset}` : '';
    const url = `https://api.telegram.org/bot${botToken}/getUpdates?limit=100${offsetParam}&allowed_updates=${allowedUpdatesParam}`;

    const res = await fetchImpl(url);
    const data = await res.json();
    if (!data || !data.ok) {
      throw new Error(`Telegram getUpdates failed: ${redactSecrets((data && data.description) || `HTTP ${res.status}`)}`);
    }

    const updates = Array.isArray(data.result) ? data.result : [];
    if (updates.length === 0) break;

    for (const upd of updates) {
      if (typeof upd.update_id === 'number' && upd.update_id > maxSeenUpdateId) {
        maxSeenUpdateId = upd.update_id;
      }

      const msg = upd.message || upd.channel_post;
      if (!msg || !msg.chat) continue;

      // CRITICAL SECURITY BOUNDARY: Strictly ignore every chat except Number(INTAKE_CHAT_ID)
      if (Number(msg.chat.id) !== allowedChatId) {
        ignoredOtherChats++;
        continue;
      }

      const textBody = String(msg.text || msg.caption || '');
      const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
      for (const link of extractDriveUrlsFromText(textBody, entities)) {
        driveLinks.add(link);
      }

      if (msg.document && pdfs.length < limit) {
        const doc = msg.document;
        const mime = String(doc.mime_type || '').toLowerCase();
        const fname = String(doc.file_name || `telegram_${doc.file_unique_id || upd.update_id}.pdf`);
        if (mime === 'application/pdf' || /\.pdf$/i.test(fname)) {
          const docSize = Number(doc.file_size) || 0;
          if (docSize > MAX_TELEGRAM_UPLOAD_BYTES) {
            pdfs.push({
              filePath: null,
              originalName: fname,
              caption: String(msg.caption || ''),
              parentTrail: msg.chat.title || 'Telegram Intake',
              fileSize: docSize,
              oversizeTelegramIntake: true,
              source: {
                type: 'intake',
                telegramFileId: doc.file_id,
                telegramUniqueId: doc.file_unique_id || '',
                messageId: msg.message_id
              }
            });
            continue;
          }

          try {
            const localPath = await downloadTelegramDocumentToTmp(botToken, doc.file_id, fname, tmpDir, fetchImpl);
            const st = fs.statSync(localPath);
            pdfs.push({
              filePath: localPath,
              originalName: fname,
              caption: String(msg.caption || ''),
              parentTrail: msg.chat.title || 'Telegram Intake',
              fileSize: st.size,
              source: {
                type: 'intake',
                telegramFileId: doc.file_id,
                telegramUniqueId: doc.file_unique_id || '',
                messageId: msg.message_id
              }
            });
          } catch (dlErr) {
            if (dlErr.code === 'TELEGRAM_GETFILE_TOO_BIG' && docSize <= MAX_TELEGRAM_UPLOAD_BYTES) {
              // 20-48 MiB PDF already hosted on Telegram: classify from caption + filename & forward file_id on --apply
              pdfs.push({
                filePath: null,
                telegramPassthroughFileId: doc.file_id,
                syntheticSha256: crypto.createHash('sha256').update(`tg_unique:${doc.file_unique_id || doc.file_id}`).digest('hex'),
                originalName: fname,
                caption: String(msg.caption || ''),
                parentTrail: msg.chat.title || 'Telegram Intake',
                fileSize: docSize,
                source: {
                  type: 'intake',
                  telegramFileId: doc.file_id,
                  telegramUniqueId: doc.file_unique_id || '',
                  messageId: msg.message_id
                }
              });
            } else {
              console.warn(`[ingest] Warning: skipped intake PDF "${fname}" (${redactSecrets(dlErr.message)})`);
            }
          }
        } else {
          skippedNonPdf++;
        }
      }
    }

    if (updates.length < 100) break;
    nextOffset = maxSeenUpdateId + 1;
  }

  for (const driveUrl of driveLinks) {
    if (pdfs.length >= limit) break;
    if (!driveApiKey) {
      console.warn(`[ingest] Skipping Drive link in intake message (GOOGLE_DRIVE_API_KEY not set): ${driveUrl}`);
      continue;
    }
    try {
      const crawled = await crawlGoogleDriveTarget(driveUrl, {
        driveApiKey,
        tmpDir,
        limit: limit - pdfs.length,
        fetchImpl
      });
      pdfs.push(...crawled.pdfs, ...(crawled.skippedFiles || []));
      skippedNonPdf += crawled.skippedNonPdf;
    } catch (err) {
      console.warn(`[ingest] Failed crawling Drive link from intake (${redactSecrets(err.message)})`);
    }
  }

  return {
    pdfs,
    skippedNonPdf,
    ignoredOtherChats,
    maxSeenUpdateId
  };
}

// ============================================================================
// 8. 48 MiB TELEGRAM SIZE GUARD (GHOSTSCRIPT + QPDF COMPRESS & SPLIT)
// ============================================================================

let cachedPdfCliTools = null;

function findExecutableOnSystem(candidates, winProgramDirs = []) {
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
    if (!probe.error && (probe.status === 0 || probe.status === 1)) {
      return cmd;
    }
  }
  if (process.platform === 'win32') {
    for (const baseDir of winProgramDirs) {
      if (!fs.existsSync(baseDir)) continue;
      try {
        const subdirs = fs.readdirSync(baseDir).sort().reverse();
        for (const sub of subdirs) {
          for (const exe of candidates) {
            const full = path.join(baseDir, sub, 'bin', exe.endsWith('.exe') ? exe : `${exe}.exe`);
            if (fs.existsSync(full)) return full;
          }
        }
      } catch {}
    }
  }
  return null;
}

export function detectPdfCompressionTools(forceRefresh = false) {
  if (cachedPdfCliTools && !forceRefresh) return cachedPdfCliTools;
  const gsBin = findExecutableOnSystem(
    process.platform === 'win32' ? ['gswin64c', 'gswin32c', 'gs'] : ['gs'],
    ['C:\\Program Files\\gs', 'C:\\Program Files (x86)\\gs']
  );
  const qpdfBin = findExecutableOnSystem(
    ['qpdf'],
    ['C:\\Program Files\\qpdf', 'C:\\Program Files']
  );
  cachedPdfCliTools = { gsBin, qpdfBin, available: Boolean(gsBin && qpdfBin) };
  return cachedPdfCliTools;
}

/**
 * Enforces <= 48 MiB Telegram Bot upload ceiling:
 *  - <= 48 MiB: returns single part directly
 *  - > 48 MiB with Ghostscript + qpdf: compresses (-dPDFSETTINGS=/ebook) + linearizes;
 *    if still > 48 MiB, splits into balanced < 45 MiB parts ("Title (Part 1)", "Title (Part 2)", ...)
 *  - > 48 MiB without tools: returns status NEEDS_COMPRESSION + winget command without failing run
 */
export async function enforcePdfSizeLimit(filePath, cleanTitle, {
  tmpDir = DEFAULT_TMP_DIR,
  maxBytes = MAX_TELEGRAM_UPLOAD_BYTES,
  splitTargetBytes = SPLIT_TARGET_MAX_BYTES,
  toolsOverride = null
} = {}) {
  const st = fs.statSync(toFsPath(filePath));
  if (st.size <= maxBytes) {
    return {
      ok: true,
      compressed: false,
      split: false,
      parts: [{ filePath, title: cleanTitle, fileSize: st.size }]
    };
  }

  const tools = toolsOverride || detectPdfCompressionTools();
  if (!tools.available) {
    return {
      ok: false,
      status: 'NEEDS_COMPRESSION',
      wingetHint: WINGET_INSTALL_HINT,
      reason: `PDF is ${formatBytes(st.size)} (> 48 MiB) and Ghostscript/qpdf are not installed. Install via: ${WINGET_INSTALL_HINT}`
    };
  }

  fs.mkdirSync(tmpDir, { recursive: true });
  const uid = crypto.randomBytes(5).toString('hex');
  const gsOut = path.join(tmpDir, `gs_${uid}.pdf`);
  const linOut = path.join(tmpDir, `lin_${uid}.pdf`);

  try {
    execFileSync(tools.gsBin, [
      '-sDEVICE=pdfwrite',
      '-dCompatibilityLevel=1.5',
      '-dPDFSETTINGS=/ebook',
      '-dNOPAUSE',
      '-dQUIET',
      '-dBATCH',
      `-sOutputFile=${gsOut}`,
      stripWinExtendedPrefix(filePath)
    ], { stdio: 'ignore', windowsHide: true });

    try {
      execFileSync(tools.qpdfBin, ['--linearize', gsOut, linOut], { stdio: 'ignore', windowsHide: true });
    } catch (qErr) {
      // qpdf exits with code 3 on warnings while still writing valid output
      if (!fs.existsSync(linOut)) throw qErr;
    }

    const workingPath = fs.existsSync(linOut) ? linOut : gsOut;
    const compSize = fs.statSync(workingPath).size;

    if (compSize <= maxBytes) {
      return {
        ok: true,
        compressed: true,
        split: false,
        parts: [{ filePath: workingPath, title: cleanTitle, fileSize: compSize }]
      };
    }

    // Still > 48 MiB -> split into balanced < 45 MiB page ranges via qpdf
    const npagesRaw = execFileSync(tools.qpdfBin, ['--show-npages', workingPath], {
      encoding: 'utf8',
      windowsHide: true
    }).trim();
    const totalPages = parseInt(npagesRaw, 10) || 0;
    if (totalPages < 2) {
      return {
        ok: false,
        status: 'NEEDS_COMPRESSION',
        wingetHint: WINGET_INSTALL_HINT,
        reason: `Single-page PDF remains ${formatBytes(compSize)} after /ebook compression`
      };
    }

    const numParts = Math.max(2, Math.ceil(compSize / splitTargetBytes));
    const pagesPerPart = Math.ceil(totalPages / numParts);
    const ranges = [];
    for (let start = 1; start <= totalPages; start += pagesPerPart) {
      ranges.push([start, Math.min(totalPages, start + pagesPerPart - 1)]);
    }

    // Subdivide any range whose output still exceeds maxBytes (e.g., dense image chapters)
    const finalParts = [];
    let queue = ranges;
    while (queue.length > 0) {
      const [startPage, endPage] = queue.shift();
      const partTmp = path.join(tmpDir, `split_${uid}_${startPage}_${endPage}.pdf`);
      try {
        execFileSync(tools.qpdfBin, [
          '--linearize',
          workingPath,
          '--pages', '.', `${startPage}-${endPage}`, '--',
          partTmp
        ], { stdio: 'ignore', windowsHide: true });
      } catch (qErr) {
        if (!fs.existsSync(partTmp)) throw qErr;
      }

      const partSize = fs.statSync(partTmp).size;
      if (partSize > maxBytes && endPage > startPage) {
        fs.rmSync(partTmp, { force: true });
        const mid = Math.floor((startPage + endPage) / 2);
        queue.unshift([mid + 1, endPage]);
        queue.unshift([startPage, mid]);
      } else if (partSize > maxBytes) {
        return {
          ok: false,
          status: 'NEEDS_COMPRESSION',
          wingetHint: WINGET_INSTALL_HINT,
          reason: `Page ${startPage} alone exceeds 48 MiB (${formatBytes(partSize)})`
        };
      } else {
        finalParts.push({ filePath: partTmp, fileSize: partSize });
      }
    }

    return {
      ok: true,
      compressed: true,
      split: true,
      parts: finalParts.map((pt, idx) => ({
        filePath: pt.filePath,
        fileSize: pt.fileSize,
        title: `${cleanTitle} (Part ${idx + 1})`
      }))
    };
  } catch (err) {
    return {
      ok: false,
      status: 'NEEDS_COMPRESSION',
      wingetHint: WINGET_INSTALL_HINT,
      reason: `Compression/split failed: ${redactSecrets(err.message)}`
    };
  }
}

// ============================================================================
// 9. TELEGRAM STORAGE CHANNEL UPLOADER (WITH 429 RETRY_AFTER & PACING)
// ============================================================================

export async function uploadPdfToTelegramStorage({
  botToken,
  chatId,
  filePath,
  passthroughTelegramFileId = null,
  fileName,
  caption,
  fetchImpl = globalThis.fetch
}) {
  if (!botToken || !chatId) {
    throw new Error('BOT_TOKEN and CHAT_ID are required for --apply uploads.');
  }

  const endpoint = `https://api.telegram.org/bot${botToken}/sendDocument`;
  const safeCaption = String(caption || '').slice(0, 1020);
  const uploadFilename = /\.pdf$/i.test(String(fileName || '')) ? fileName : `${fileName || 'document'}.pdf`;

  for (let attempt = 1; attempt <= 4; attempt++) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (safeCaption) form.append('caption', safeCaption);

    if (passthroughTelegramFileId && !filePath) {
      form.append('document', passthroughTelegramFileId);
    } else {
      let blob;
      try {
        blob = await fs.openAsBlob(stripWinExtendedPrefix(filePath), { type: 'application/pdf' });
      } catch {
        const buf = fs.readFileSync(toFsPath(filePath));
        blob = new Blob([buf], { type: 'application/pdf' });
      }
      form.append('document', blob, uploadFilename);
    }

    const res = await fetchImpl(endpoint, { method: 'POST', body: form });
    let json = null;
    try {
      json = await res.json();
    } catch {
      throw new Error(`Telegram sendDocument returned non-JSON response (HTTP ${res.status})`);
    }

    if (res.status === 429 || (json && json.error_code === 429)) {
      const retryAfterSec = Number(json && json.parameters && json.parameters.retry_after) || 3;
      console.warn(`[ingest] Telegram 429 rate-limit: waiting ${retryAfterSec + 1}s before retry (${attempt}/4)...`);
      await sleep((retryAfterSec + 1) * 1000);
      continue;
    }

    if (!json || !json.ok || !json.result || !json.result.document || !json.result.document.file_id) {
      throw new Error(
        `Telegram sendDocument failed: ${redactSecrets((json && json.description) || `HTTP ${res.status}`)}`
      );
    }

    return {
      fileId: json.result.document.file_id,
      fileUniqueId: json.result.document.file_unique_id || '',
      messageId: json.result.message_id
    };
  }

  throw new Error('Telegram sendDocument exhausted 429 retry attempts.');
}

// ============================================================================
// 10. ASCII SUMMARY TABLE & UTILITY COMMANDS (--seed-manifest, --find-intake)
// ============================================================================

function padCell(str, width) {
  const s = String(str ?? '');
  if (s.length > width) return s.slice(0, Math.max(1, width - 1)) + '…';
  return s + ' '.repeat(width - s.length);
}

export function formatAsciiSummaryTable(rows) {
  const cols = [
    { key: 'idx', label: '#', width: 4 },
    { key: 'status', label: 'Status', width: 17 },
    { key: 'size', label: 'Size', width: 10 },
    { key: 'title', label: 'Clean Title', width: 34 },
    { key: 'folder', label: 'Target Folder', width: 36 },
    { key: 'year', label: 'Year', width: 8 },
    { key: 'conf', label: 'Conf', width: 5 }
  ];

  const sep = '+' + cols.map((c) => '-'.repeat(c.width + 2)).join('+') + '+';
  const header = '|' + cols.map((c) => ' ' + padCell(c.label, c.width) + ' ').join('|') + '|';
  const lines = [sep, header, sep];

  for (const r of rows) {
    lines.push('|' + cols.map((c) => ' ' + padCell(r[c.key], c.width) + ' ').join('|') + '|');
  }
  lines.push(sep);
  return lines.join('\n');
}

export async function runSeedManifest({
  libraryPath = DEFAULT_STUDY_LIBRARY_DIR,
  manifestPath = DEFAULT_MANIFEST_PATH
} = {}) {
  const fsLib = toFsPath(libraryPath);
  if (!fs.existsSync(fsLib)) {
    console.log(`[ingest] study_library directory not found at ${libraryPath}; nothing to seed.`);
    return { scanned: 0, added: 0, existing: 0 };
  }

  const manifest = loadManifest(manifestPath);
  const { pdfs } = scanLocalPdfs(libraryPath);
  let added = 0;
  let existing = 0;

  console.log(`[ingest] Hashing ${pdfs.length} PDF(s) in ${libraryPath}...`);
  for (const item of pdfs) {
    const sha256 = await computeFileSha256(item.filePath);
    if (manifest.files[sha256]) {
      existing++;
      continue;
    }
    manifest.files[sha256] = {
      sha256,
      title: cleanDocumentTitle(item.originalName),
      originalName: item.originalName,
      fileSize: item.fileSize,
      fileId: null,
      targetFolder: item.parentTrail,
      year: 'earlier',
      source: 'seed',
      addedAt: getTodayIsoDate()
    };
    added++;
  }

  saveManifest(manifest, manifestPath);
  console.log(
    `[ingest] Seeded manifest (${manifestPath}): scanned=${pdfs.length}, newly_recorded=${added}, already_present=${existing}`
  );
  return { scanned: pdfs.length, added, existing };
}

// ============================================================================
// 11. MAIN INGESTION PIPELINE
// ============================================================================

async function materializeReviewItemFile(revItem, config, tmpDir, fetchImpl) {
  const src = revItem && revItem.source;
  if (src && src.filePath && fs.existsSync(toFsPath(src.filePath))) {
    return src.filePath;
  }
  if (src && src.type === 'drive' && src.driveFileId) {
    if (!config.driveApiKey) {
      throw new Error(`GOOGLE_DRIVE_API_KEY required to re-download Drive review item ${src.driveFileId}`);
    }
    return downloadDrivePdfFile(src.driveFileId, revItem.originalName, config.driveApiKey, tmpDir, fetchImpl);
  }
  if (src && src.type === 'intake' && src.telegramFileId) {
    if (!config.botToken) {
      throw new Error(`BOT_TOKEN required to re-download Telegram intake review item`);
    }
    return downloadTelegramDocumentToTmp(config.botToken, src.telegramFileId, revItem.originalName, tmpDir, fetchImpl);
  }
  throw new Error(`Source PDF is no longer on disk for review item "${revItem.originalName || revItem.cleanTitle}"`);
}

export async function runIngestPipeline(opts, runtimeOverrides = {}) {
  const config = runtimeOverrides.config || resolveRuntimeConfig(process.env);
  const fetchImpl = runtimeOverrides.fetchImpl || globalThis.fetch;
  const toolsOverride = runtimeOverrides.toolsOverride || null;

  if (!fs.existsSync(opts.catalogPath)) {
    throw new Error(`catalog.json not found at ${opts.catalogPath}`);
  }

  if (opts.apply) {
    if (!config.botToken || !config.chatId) {
      throw new Error('BOT_TOKEN and CHAT_ID must be configured in .env before running with --apply.');
    }
    if (config.intakeChatId && String(config.chatId).trim() === String(config.intakeChatId).trim()) {
      throw new Error('Safety check failed: INTAKE_CHAT_ID and CHAT_ID must be distinct channels/chats.');
    }
  }

  const rawCatalogText = fs.readFileSync(opts.catalogPath, 'utf8');
  const catalogIndent = detectJsonIndent(rawCatalogText);
  const catalogObj = JSON.parse(rawCatalogText);
  const taxonomy = buildCatalogTaxonomy(catalogObj);
  const manifest = loadManifest(opts.manifestPath);
  const existingReviewQueue = loadReviewQueue(opts.reviewPath);
  const reviewMap = new Map(existingReviewQueue.filter((x) => x && x.sha256).map((x) => [x.sha256, x]));

  const candidates = [];
  let totalSkippedNonPdf = 0;
  let ignoredOtherChats = 0;
  let intakeMaxUpdateId = manifest.lastUpdateId;
  let createdTmpDir = false;

  try {
    // 1. Collect candidates from requested input sources
    for (const localTarget of opts.localPaths) {
      if (candidates.length >= opts.limit) break;
      const { pdfs, skippedNonPdf } = scanLocalPdfs(localTarget);
      totalSkippedNonPdf += skippedNonPdf;
      candidates.push(...pdfs.slice(0, opts.limit - candidates.length));
    }

    const driveDownloadState = { altMediaHtmlBlocked: false };
    for (const driveTarget of opts.driveTargets) {
      if (candidates.length >= opts.limit) break;
      createdTmpDir = true;
      const { pdfs, skippedFiles, skippedNonPdf } = await crawlGoogleDriveTarget(driveTarget, {
        driveApiKey: config.driveApiKey,
        tmpDir: opts.tmpDir,
        limit: opts.limit - candidates.length,
        fetchImpl,
        retryBaseDelayMs: runtimeOverrides.retryBaseDelayMs !== undefined ? runtimeOverrides.retryBaseDelayMs : 1000,
        downloadPaceMs: runtimeOverrides.downloadPaceMs !== undefined ? runtimeOverrides.downloadPaceMs : DRIVE_DOWNLOAD_PACE_MS,
        downloadState: driveDownloadState
      });
      totalSkippedNonPdf += skippedNonPdf;
      candidates.push(...pdfs, ...(skippedFiles || []));
    }

    if (opts.intake && candidates.length < opts.limit) {
      createdTmpDir = true;
      const intakeRes = await pollTelegramIntake({
        botToken: config.botToken,
        intakeChatId: config.intakeChatId,
        driveApiKey: config.driveApiKey,
        lastUpdateId: manifest.lastUpdateId,
        isApply: opts.apply,
        tmpDir: opts.tmpDir,
        limit: opts.limit - candidates.length,
        fetchImpl
      });
      totalSkippedNonPdf += intakeRes.skippedNonPdf;
      ignoredOtherChats += intakeRes.ignoredOtherChats;
      intakeMaxUpdateId = intakeRes.maxSeenUpdateId;
      candidates.push(...intakeRes.pdfs);
    }

    if (opts.fromReview && candidates.length < opts.limit) {
      const eligible = existingReviewQueue.filter((item) => {
        if (!item || item.isIcseClass10 === false) return false;
        if (item.approved === true || opts.approveAllReview) return true;
        return Number(item.confidence) >= opts.minConfidence;
      });

      if (eligible.length === 0 && existingReviewQueue.length > 0) {
        console.log(
          `[ingest] ${existingReviewQueue.length} item(s) in ${opts.reviewPath}, ` +
          'but none are marked "approved": true (set "approved": true after editing or pass --approve-all).'
        );
      }

      for (const rev of eligible.slice(0, opts.limit - candidates.length)) {
        createdTmpDir = true;
        const resolvedPath = await materializeReviewItemFile(rev, config, opts.tmpDir, fetchImpl);
        const st = fs.statSync(toFsPath(resolvedPath));
        candidates.push({
          filePath: resolvedPath,
          originalName: rev.originalName || `${rev.cleanTitle}.pdf`,
          parentTrail: rev.parentTrail || '',
          fileSize: st.size,
          source: rev.source || { type: 'local', filePath: resolvedPath },
          preClassified: {
            isIcseClass10: Boolean(rev.isIcseClass10),
            subject: CANONICAL_SUBJECTS.includes(rev.subject) ? rev.subject : 'All Books / Multi-Subject',
            section: CANONICAL_SECTIONS.includes(rev.section) ? rev.section : 'Notes',
            cleanTitle: cleanDocumentTitle(rev.cleanTitle || rev.originalName),
            year: ALLOWED_YEARS.includes(rev.year) ? rev.year : 'timeless',
            confidence: 1.0,
            tier: 'review',
            reason: 'Confirmed via ingest_review.json'
          }
        });
      }
    }

    // 2. Deduplicate, peek Pages 1-2, classify, & run 48 MiB size guard
    const seenBatchHashes = new Set();
    const geminiState = { cachedModel: null };
    const summaryRows = [];
    const approvedQueue = [];
    let needsCompressionHint = false;
    const stats = {
      discovered: candidates.length,
      skippedNonPdf: totalSkippedNonPdf,
      skippedLocked: 0,
      skippedErrors: 0,
      ignoredOtherChats,
      ready: 0,
      uploaded: 0,
      duplicateHash: 0,
      duplicateTitle: 0,
      reviewQueued: 0,
      needsCompression: 0,
      invalidPdf: 0
    };

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const idxLabel = String(i + 1);

      if (cand.skipStatus) {
        if (cand.skipStatus === 'SKIPPED_LOCKED') stats.skippedLocked++;
        else stats.skippedErrors++;
        summaryRows.push({
          idx: idxLabel,
          status: cand.skipStatus,
          size: formatBytes(cand.fileSize),
          title: cleanDocumentTitle(cand.originalName),
          folder: cand.skipReason || '-',
          year: '-',
          conf: '-'
        });
        continue;
      }

      if (cand.oversizeTelegramIntake) {
        stats.needsCompression++;
        summaryRows.push({
          idx: idxLabel,
          status: 'TOO_LARGE_INTAKE',
          size: formatBytes(cand.fileSize),
          title: cleanDocumentTitle(cand.originalName),
          folder: '-',
          year: '-',
          conf: '-'
        });
        continue;
      }

      if (cand.filePath && !isPdfMagicHeader(cand.filePath)) {
        stats.invalidPdf++;
        totalSkippedNonPdf++;
        summaryRows.push({
          idx: idxLabel,
          status: 'INVALID_PDF',
          size: formatBytes(cand.fileSize),
          title: cand.originalName,
          folder: '-',
          year: '-',
          conf: '-'
        });
        continue;
      }

      const sha256 = cand.syntheticSha256 || await computeFileSha256(cand.filePath);

      if (manifest.files[sha256] || seenBatchHashes.has(sha256)) {
        stats.duplicateHash++;
        const existingRec = manifest.files[sha256];
        summaryRows.push({
          idx: idxLabel,
          status: 'DUPLICATE_HASH',
          size: formatBytes(cand.fileSize),
          title: (existingRec && existingRec.title) || cleanDocumentTitle(cand.originalName),
          folder: (existingRec && existingRec.targetFolder) || '(already in manifest)',
          year: (existingRec && existingRec.year) || '-',
          conf: '1.00'
        });
        continue;
      }
      seenBatchHashes.add(sha256);

      // Extract Pages 1-2 text if local/downloaded binary is available
      const preview = cand.filePath
        ? await extractPdfPreviewText(cand.filePath)
        : { extractedText: '', numPages: 0 };

      const classification = cand.preClassified || await classifyDocumentHybrid(
        {
          fileName: cand.originalName,
          parentTrail: cand.parentTrail || '',
          caption: cand.caption || '',
          extractedText: preview.extractedText
        },
        {
          noAi: opts.noAi,
          geminiApiKey: config.geminiApiKey,
          geminiModel: config.geminiModel,
          geminiState,
          retryBaseDelayMs: runtimeOverrides.retryBaseDelayMs !== undefined ? runtimeOverrides.retryBaseDelayMs : 2000,
          fetchImpl
        }
      );

      const pathSegments = resolveTargetCatalogPath(
        catalogObj,
        taxonomy,
        classification.subject,
        classification.section
      );
      const displayFolder = formatDisplayTargetFolder(pathSegments);

      // Confidence & ICSE Class 10 Gate
      if (!classification.isIcseClass10 || classification.confidence < opts.minConfidence) {
        stats.reviewQueued++;
        const statusLabel = !classification.isIcseClass10 ? 'REVIEW_NON_ICSE' : 'REVIEW_LOW_CONF';
        reviewMap.set(sha256, {
          id: sha256.slice(0, 12),
          approved: false,
          isIcseClass10: classification.isIcseClass10,
          subject: classification.subject,
          section: classification.section,
          cleanTitle: classification.cleanTitle,
          year: classification.year,
          confidence: classification.confidence,
          tier: classification.tier,
          reason: classification.reason,
          originalName: cand.originalName,
          parentTrail: cand.parentTrail || '',
          extractedPreview: preview.extractedText.slice(0, 280),
          sha256,
          fileSize: cand.fileSize,
          source: cand.source,
          queuedAt: new Date().toISOString()
        });

        summaryRows.push({
          idx: idxLabel,
          status: statusLabel,
          size: formatBytes(cand.fileSize),
          title: classification.cleanTitle,
          folder: displayFolder,
          year: classification.year,
          conf: classification.confidence.toFixed(2)
        });
        continue;
      }

      // Title duplicate check against existing catalog.json entries in the same subject
      const subjTitleSet = taxonomy.existingTitlesBySubject.get(classification.subject);
      const normClean = normalizeTitleForDedup(classification.cleanTitle);
      const normRaw = normalizeTitleForDedup(cand.originalName);
      const isTitleDup =
        !opts.allowTitleDups &&
        subjTitleSet &&
        ((normClean && subjTitleSet.has(normClean)) || (normRaw && normRaw.length >= 6 && subjTitleSet.has(normRaw)));

      if (isTitleDup) {
        stats.duplicateTitle++;
        summaryRows.push({
          idx: idxLabel,
          status: 'DUPLICATE_TITLE',
          size: formatBytes(cand.fileSize),
          title: classification.cleanTitle,
          folder: displayFolder,
          year: classification.year,
          conf: classification.confidence.toFixed(2)
        });
        continue;
      }

      // Size guard (<= 48 MiB)
      if (cand.filePath) {
        createdTmpDir = createdTmpDir || cand.fileSize > MAX_TELEGRAM_UPLOAD_BYTES;
        const sizeCheck = await enforcePdfSizeLimit(cand.filePath, classification.cleanTitle, {
          tmpDir: opts.tmpDir,
          toolsOverride
        });

        if (!sizeCheck.ok) {
          stats.needsCompression++;
          needsCompressionHint = true;
          summaryRows.push({
            idx: idxLabel,
            status: 'NEEDS_COMPRESSION',
            size: formatBytes(cand.fileSize),
            title: classification.cleanTitle,
            folder: displayFolder,
            year: classification.year,
            conf: classification.confidence.toFixed(2)
          });
          continue;
        }

        stats.ready++;
        const statusTag = sizeCheck.split
          ? `READY_SPLIT(${sizeCheck.parts.length})`
          : (sizeCheck.compressed ? 'READY_COMPRESSED' : (opts.apply ? 'APPLY_READY' : 'DRY_RUN_READY'));

        summaryRows.push({
          idx: idxLabel,
          status: statusTag,
          size: formatBytes(sizeCheck.parts.reduce((acc, p) => acc + p.fileSize, 0)),
          title: classification.cleanTitle,
          folder: displayFolder,
          year: classification.year,
          conf: classification.confidence.toFixed(2)
        });

        approvedQueue.push({
          rowIdx: summaryRows.length - 1,
          originalSha256: sha256,
          originalName: cand.originalName,
          originalSize: cand.fileSize,
          sourceType: (cand.source && cand.source.type) || 'local',
          classification,
          pathSegments,
          displayFolder,
          parts: sizeCheck.parts
        });
      } else if (cand.telegramPassthroughFileId) {
        stats.ready++;
        summaryRows.push({
          idx: idxLabel,
          status: opts.apply ? 'APPLY_READY' : 'DRY_RUN_READY',
          size: formatBytes(cand.fileSize),
          title: classification.cleanTitle,
          folder: displayFolder,
          year: classification.year,
          conf: classification.confidence.toFixed(2)
        });

        approvedQueue.push({
          rowIdx: summaryRows.length - 1,
          originalSha256: sha256,
          originalName: cand.originalName,
          originalSize: cand.fileSize,
          sourceType: 'intake',
          classification,
          pathSegments,
          displayFolder,
          parts: [{
            filePath: null,
            passthroughTelegramFileId: cand.telegramPassthroughFileId,
            fileSize: cand.fileSize,
            title: classification.cleanTitle
          }]
        });
      }
    }

    // Persist any newly queued review items to data/ingest_review.json
    if (stats.reviewQueued > 0) {
      saveReviewQueue(Array.from(reviewMap.values()), opts.reviewPath);
    }

    // 3. Execute Telegram uploads & incremental catalog/manifest persistence ONLY when --apply is set
    if (opts.apply && approvedQueue.length > 0) {
      const todayIso = getTodayIsoDate();
      let uploadCounter = 0;

      for (const job of approvedQueue) {
        const uploadedFileIds = [];
        for (const part of job.parts) {
          if (uploadCounter > 0) {
            await sleep(UPLOAD_PACE_DELAY_MS);
          }
          const caption = `[${job.classification.subject} • ${job.classification.section}] ${part.title}`;
          const uploaded = await uploadPdfToTelegramStorage({
            botToken: config.botToken,
            chatId: config.chatId,
            filePath: part.filePath,
            passthroughTelegramFileId: part.passthroughTelegramFileId || null,
            fileName: `${part.title}.pdf`,
            caption,
            fetchImpl
          });
          uploadCounter++;
          uploadedFileIds.push(uploaded.fileId);

          insertIntoCatalogTree(catalogObj, job.pathSegments, {
            title: part.title,
            fileId: uploaded.fileId,
            year: job.classification.year,
            addedAt: todayIso
          });

          const subjSet = taxonomy.existingTitlesBySubject.get(job.classification.subject);
          if (subjSet) subjSet.add(normalizeTitleForDedup(part.title));

          // Persist catalog.json immediately so interrupted runs never lose uploaded file_ids
          fs.writeFileSync(
            opts.catalogPath,
            JSON.stringify(catalogObj, null, catalogIndent) + '\n',
            'utf8'
          );

          if (part.filePath) {
            const partSha = await computeFileSha256(part.filePath);
            manifest.files[partSha] = {
              sha256: partSha,
              title: part.title,
              originalName: job.originalName,
              fileSize: part.fileSize,
              fileId: uploaded.fileId,
              targetFolder: job.displayFolder,
              year: job.classification.year,
              source: job.sourceType,
              addedAt: todayIso
            };
          }
        }

        // Record original pre-compression/pre-split SHA-256 in manifest immediately
        manifest.files[job.originalSha256] = {
          sha256: job.originalSha256,
          title: job.classification.cleanTitle,
          originalName: job.originalName,
          fileSize: job.originalSize,
          fileId: uploadedFileIds[0],
          partFileIds: uploadedFileIds.length > 1 ? uploadedFileIds : undefined,
          targetFolder: job.displayFolder,
          year: job.classification.year,
          source: job.sourceType,
          addedAt: todayIso
        };
        saveManifest(manifest, opts.manifestPath);

        if (reviewMap.has(job.originalSha256)) {
          reviewMap.delete(job.originalSha256);
          saveReviewQueue(Array.from(reviewMap.values()), opts.reviewPath);
        }

        summaryRows[job.rowIdx].status = uploadedFileIds.length > 1
          ? `UPLOADED(${uploadedFileIds.length})`
          : 'UPLOADED';
        stats.uploaded += uploadedFileIds.length;
      }
    }

    // Persist Telegram intake lastUpdateId ONLY on --apply
    if (opts.apply && opts.intake && intakeMaxUpdateId > manifest.lastUpdateId) {
      manifest.lastUpdateId = intakeMaxUpdateId;
      saveManifest(manifest, opts.manifestPath);
    }

    // 4. Print ASCII summary table & report
    const modeBanner = opts.apply ? 'APPLY MODE (LIVE UPLOAD + CATALOG UPDATE)' : 'DRY-RUN PREVIEW (NO UPLOADS, NO CATALOG EDITS)';
    console.log(`\n[PoDha Auto-Ingest] ${modeBanner}`);
    if (summaryRows.length > 0) {
      console.log(formatAsciiSummaryTable(summaryRows));
    } else {
      console.log('[ingest] No PDF files discovered from the specified source(s).');
    }

    console.log(
      `[ingest] Summary: discovered=${stats.discovered} | ready=${stats.ready} | uploaded=${stats.uploaded} | ` +
      `dup_hash=${stats.duplicateHash} | dup_title=${stats.duplicateTitle} | review=${stats.reviewQueued} | ` +
      `needs_compression=${stats.needsCompression} | skipped_locked=${stats.skippedLocked} | ` +
      `skipped_errors=${stats.skippedErrors} | skipped_non_pdf=${stats.skippedNonPdf}` +
      (opts.intake ? ` | ignored_other_chats=${stats.ignoredOtherChats}` : '')
    );

    if (stats.reviewQueued > 0) {
      console.log(
        `[ingest] Queued ${stats.reviewQueued} low-confidence/non-ICSE item(s) in ${opts.reviewPath}. ` +
        'Edit & set "approved": true, then re-run with --from-review.'
      );
    }

    if (needsCompressionHint) {
      console.log(`[ingest] One or more PDFs exceed 48 MiB. Install Ghostscript + qpdf via:\n  ${WINGET_INSTALL_HINT}`);
    }

    // 5. Run npm run build & npm run check automatically after --apply uploads
    if (opts.apply && stats.uploaded > 0 && !opts.skipBuild) {
      console.log('\n[ingest] Running `npm run build` and `npm run check`...');
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const buildRes = spawnSync(npmCmd, ['run', 'build'], { cwd: ROOT_DIR, stdio: 'inherit', shell: process.platform === 'win32' });
      if (buildRes.status !== 0) {
        throw new Error('`npm run build` exited with non-zero status');
      }
      const checkRes = spawnSync(npmCmd, ['run', 'check'], { cwd: ROOT_DIR, stdio: 'inherit', shell: process.platform === 'win32' });
      if (checkRes.status !== 0) {
        throw new Error('`npm run check` exited with non-zero status');
      }
      console.log('[ingest] Done! Review changes with `git diff --stat` before pushing manually.');
    }

    return { stats, rows: summaryRows };
  } finally {
    if (!opts.keepTmp && (createdTmpDir || fs.existsSync(opts.tmpDir))) {
      try {
        fs.rmSync(opts.tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

// ============================================================================
// 12. CLI ENTRYPOINT
// ============================================================================

async function main() {
  loadEnvFile();
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.findIntake) {
    const config = resolveRuntimeConfig(process.env);
    const { updateCount, chats } = await findTelegramIntakeChats(config.botToken);
    console.log(`[ingest] Fetched ${updateCount} recent Telegram update(s). Discovered chats/channels:`);
    if (chats.length === 0) {
      console.log('  (No recent updates found. Send a test message in your private Intake channel where the bot is admin, then re-run --find-intake.)');
      return;
    }
    for (const c of chats) {
      console.log(`  INTAKE_CHAT_ID=${c.chatId}  |  type=${c.type}  |  title="${c.title}"  |  sample="${c.lastSample}"`);
    }
    console.log('\nCopy your private intake channel line (e.g. INTAKE_CHAT_ID=-100...) into .env.');
    return;
  }

  if (opts.seedManifest) {
    await runSeedManifest({
      libraryPath: opts.libraryPath,
      manifestPath: opts.manifestPath
    });
    if (opts.localPaths.length === 0 && opts.driveTargets.length === 0 && !opts.intake && !opts.fromReview) {
      return;
    }
  }

  const hasInputSource =
    opts.localPaths.length > 0 ||
    opts.driveTargets.length > 0 ||
    opts.intake ||
    opts.fromReview;

  if (!hasInputSource) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  await runIngestPipeline(opts);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  main().catch((err) => {
    console.error(`[ingest] ERROR: ${redactSecrets(err && err.message ? err.message : String(err))}`);
    process.exitCode = 1;
  });
}
